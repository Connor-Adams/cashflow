/**
 * Pending-promotion idempotency (sqlite-backed).
 *
 * Bug: `promotePending` flipped status (and backfilled sourceReference) but
 * left the row's pending-era `date` and `sourceIdentityFingerprint` in place.
 * The settled charge carries the posted date, so when a SECOND source later
 * presents the same settled transaction (CSV first, then the same statement
 * as PDF — the exact cross-format case the dedup chain exists for), every
 * tier missed:
 *   - identity-fingerprint lookup → fp was computed from the pending date
 *   - pending-window tier        → row is now status 'posted'
 *   - cross-parser drift tier    → requires exact date equality
 * and the formerly-pending charge was inserted a second time, double-counting
 * spend.
 *
 * The fix makes promotion adopt the incoming posted identity (date +
 * sourceIdentityFingerprint) so a re-presented settled charge hits the
 * fingerprint tier and dedup is idempotent.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let models: typeof import('../models/index.js');
let findExistingForDedup: typeof import('./dedupExisting.js').findExistingForDedup;
let stableIdentityFingerprint: typeof import('./fingerprint.js').stableIdentityFingerprint;

before(async () => {
  models = await import('../models/index.js');
  await resetTestDb(models.sequelize);
  findExistingForDedup = (await import('./dedupExisting.js')).findExistingForDedup;
  stableIdentityFingerprint = (await import('./fingerprint.js')).stableIdentityFingerprint;
});

beforeEach(async () => {
  await resetTestDb(models.sequelize);
});

after(async () => {
  await models.sequelize.close();
});

const HOUSEHOLD_ID = 777;

async function makeAccount(): Promise<number> {
  const acc = await models.Account.create({
    name: `Pending Promo Card ${Date.now()}-${Math.random()}`,
    owner: 'me',
    householdId: HOUSEHOLD_ID,
    defaultCurrency: 'CAD',
    accountType: 'credit',
    visibility: 'private',
  } as never);
  return acc.id as number;
}

async function seedPending(opts: {
  accountId: number;
  date: string;
  amount: number;
  merchantRaw: string;
}): Promise<InstanceType<typeof models.Transaction>> {
  const identityFp = stableIdentityFingerprint({
    accountId: opts.accountId,
    date: opts.date,
    amount: opts.amount,
    currency: 'CAD',
    merchantRaw: opts.merchantRaw,
  });
  return models.Transaction.create({
    accountId: opts.accountId,
    householdId: HOUSEHOLD_ID,
    createdByUserId: null,
    visibility: 'private',
    ownershipType: 'me',
    ownershipContactId: null,
    importBatch: 'pending-promo-test',
    date: opts.date,
    merchantRaw: opts.merchantRaw,
    merchantClean: opts.merchantRaw,
    amount: String(opts.amount),
    currency: 'CAD',
    status: 'pending',
    notes: null,
    sourceReference: null,
    sourceRowFingerprint: `row-fp-${Math.random()}`,
    sourceIdentityFingerprint: identityFp,
    txnType: 'purchase',
    reviewFlag: false,
    isRecurring: false,
  } as never) as never;
}

test('promotion via the pending-window tier adopts the posted date + identity fingerprint', async () => {
  const accountId = await makeAccount();
  const pending = await seedPending({
    accountId,
    date: '2026-05-01',
    amount: -123.45,
    merchantRaw: 'HOTEL PENDING HOLD',
  });

  const postedFp = stableIdentityFingerprint({
    accountId,
    date: '2026-05-03',
    amount: -123.45,
    currency: 'CAD',
    merchantRaw: 'HOTEL PENDING HOLD',
  });
  const outcome = await models.sequelize.transaction((t) =>
    findExistingForDedup({
      accountId,
      sourceIdentityFingerprint: postedFp,
      sourceReference: 'csv-ref-1',
      t,
      incomingStatus: 'posted',
      incomingDate: '2026-05-03',
      incomingAmount: -123.45,
      incomingCurrency: 'CAD',
      incomingMerchantRaw: 'HOTEL PENDING HOLD',
    }),
  );
  assert.deepEqual(outcome, { kind: 'pending-promoted', existingId: pending.id });

  await pending.reload();
  assert.equal(pending.status, 'posted');
  assert.equal(pending.sourceReference, 'csv-ref-1');
  assert.equal(pending.date, '2026-05-03', 'promotion must adopt the settled (posted) date');
  assert.equal(
    pending.sourceIdentityFingerprint,
    postedFp,
    'promotion must adopt the posted identity fingerprint',
  );
});

test('dedup is idempotent after promotion: a second source re-presenting the settled charge is a duplicate', async () => {
  const accountId = await makeAccount();
  const pending = await seedPending({
    accountId,
    date: '2026-05-01',
    amount: -123.45,
    merchantRaw: 'HOTEL PENDING HOLD',
  });

  const postedFp = stableIdentityFingerprint({
    accountId,
    date: '2026-05-03',
    amount: -123.45,
    currency: 'CAD',
    merchantRaw: 'HOTEL PENDING HOLD',
  });
  const incoming = {
    accountId,
    sourceIdentityFingerprint: postedFp,
    incomingStatus: 'posted' as const,
    incomingDate: '2026-05-03',
    incomingAmount: -123.45,
    incomingCurrency: 'CAD',
    incomingMerchantRaw: 'HOTEL PENDING HOLD',
  };

  // First source (CSV): promotes the pending hold.
  const first = await models.sequelize.transaction((t) =>
    findExistingForDedup({ ...incoming, sourceReference: 'csv-ref-1', t }),
  );
  assert.deepEqual(first, { kind: 'pending-promoted', existingId: pending.id });

  // Second source (PDF, no source reference) presents the same settled charge.
  const second = await models.sequelize.transaction((t) =>
    findExistingForDedup({ ...incoming, sourceReference: null, t }),
  );
  assert.equal(
    second.kind,
    'duplicate',
    `re-presented settled charge must dedup, got '${second.kind}'`,
  );

  // Third source carrying the same reference is an exact duplicate too.
  const third = await models.sequelize.transaction((t) =>
    findExistingForDedup({ ...incoming, sourceReference: 'csv-ref-1', t }),
  );
  assert.equal(third.kind, 'duplicate', `same-ref re-import must dedup, got '${third.kind}'`);

  const count = await models.Transaction.count({ where: { accountId } });
  assert.equal(count, 1, 'the settled charge must exist exactly once');
});

test('pending-window promotion respects currency: a posted USD row does NOT promote a pending CAD row', async () => {
  // Currency-blind window tier bug: the pending-window tier matched on
  // accountId + status='pending' + date window + amount + merchantText but
  // NOT currency, so a posted row in one currency could promote/absorb a
  // pending hold in another currency with the same numeric amount + merchant.
  const accountId = await makeAccount();
  // Seed a pending hold in CAD (seedPending always uses CAD).
  await seedPending({
    accountId,
    date: '2026-05-01',
    amount: -123.45,
    merchantRaw: 'FX HOTEL HOLD',
  });

  // Incoming posted row carries the SAME amount + merchant but a DIFFERENT
  // currency (USD). Its fingerprint differs (currency is hashed in), so the
  // exact-fingerprint tier misses and it falls through to the window tier.
  const postedUsdFp = stableIdentityFingerprint({
    accountId,
    date: '2026-05-03',
    amount: -123.45,
    currency: 'USD',
    merchantRaw: 'FX HOTEL HOLD',
  });
  const outcome = await models.sequelize.transaction((t) =>
    findExistingForDedup({
      accountId,
      sourceIdentityFingerprint: postedUsdFp,
      sourceReference: 'usd-ref-1',
      t,
      incomingStatus: 'posted',
      incomingDate: '2026-05-03',
      incomingAmount: -123.45,
      incomingCurrency: 'USD',
      incomingMerchantRaw: 'FX HOTEL HOLD',
    }),
  );
  assert.equal(
    outcome.kind,
    'no-match',
    'a posted USD row must NOT promote a pending CAD hold of the same amount/merchant',
  );
});

test('promotion via the exact-fingerprint tier leaves the (already-correct) date untouched', async () => {
  const accountId = await makeAccount();
  // Pending row whose fingerprint already matches the incoming posted row
  // (same date — e.g. the hold settled same-day).
  const pending = await seedPending({
    accountId,
    date: '2026-05-07',
    amount: -55.0,
    merchantRaw: 'SAME DAY SETTLE',
  });
  const fp = pending.sourceIdentityFingerprint;

  const outcome = await models.sequelize.transaction((t) =>
    findExistingForDedup({
      accountId,
      sourceIdentityFingerprint: fp,
      sourceReference: 'ref-9',
      t,
      incomingStatus: 'posted',
      incomingDate: '2026-05-07',
      incomingAmount: -55.0,
      incomingCurrency: 'CAD',
      incomingMerchantRaw: 'SAME DAY SETTLE',
    }),
  );
  assert.deepEqual(outcome, { kind: 'pending-promoted', existingId: pending.id });
  await pending.reload();
  assert.equal(pending.status, 'posted');
  assert.equal(pending.date, '2026-05-07');
  assert.equal(pending.sourceIdentityFingerprint, fp);
});

/**
 * A bank-issued transaction id is a stronger identity than any text we parse.
 *
 * `stableIdentityFingerprint` hashes `merchantRaw`, so when a parser's
 * description output changes — a fixed wrap, a new normalisation rule, a
 * vendor rewording a memo — every previously imported row gets a "new"
 * fingerprint and the re-import inserts duplicates. That is exactly what the
 * Wise inline-column parser fix caused: two rows re-imported with the same
 * account, date, amount AND `source_reference`, differing only in description,
 * and dedup let them through because the fingerprint lookup returned no
 * candidates for the reference check to run against.
 */
async function seedPosted(opts: {
  accountId: number;
  date: string;
  amount: number;
  merchantRaw: string;
  sourceReference: string | null;
}): Promise<InstanceType<typeof models.Transaction>> {
  return models.Transaction.create({
    accountId: opts.accountId,
    householdId: HOUSEHOLD_ID,
    createdByUserId: null,
    visibility: 'private',
    ownershipType: 'me',
    ownershipContactId: null,
    importBatch: 'ref-dedup-test',
    date: opts.date,
    merchantRaw: opts.merchantRaw,
    merchantClean: opts.merchantRaw,
    amount: String(opts.amount),
    currency: 'CAD',
    status: 'posted',
    notes: null,
    sourceReference: opts.sourceReference,
    sourceRowFingerprint: `row-fp-${Math.random()}`,
    sourceIdentityFingerprint: stableIdentityFingerprint({
      accountId: opts.accountId,
      date: opts.date,
      amount: opts.amount,
      currency: 'CAD',
      merchantRaw: opts.merchantRaw,
    }),
    txnType: 'purchase',
    reviewFlag: false,
    isRecurring: false,
  } as never) as never;
}

test('same account + source_reference + amount is a duplicate even when the description changed', async () => {
  const accountId = await makeAccount();
  const existing = await seedPosted({
    accountId,
    date: '2026-05-29',
    amount: 2499.27,
    merchantRaw: '021000029746357',
    sourceReference: 'TRANSFER-2160462218',
  });

  // Re-imported by the fixed parser: same money, fuller description.
  const merchantRaw = 'Received money from AURELIUS TECHNOL with reference 021000029746357';
  const outcome = await models.sequelize.transaction((t) =>
    findExistingForDedup({
      accountId,
      sourceIdentityFingerprint: stableIdentityFingerprint({
        accountId, date: '2026-05-29', amount: 2499.27, currency: 'CAD', merchantRaw,
      }),
      sourceReference: 'TRANSFER-2160462218',
      incomingStatus: 'posted',
      incomingDate: '2026-05-29',
      incomingAmount: 2499.27,
      incomingCurrency: 'CAD',
      incomingMerchantRaw: merchantRaw,
      t,
    }),
  );

  assert.equal(outcome.kind, 'duplicate');
  assert.equal((outcome as { existingId: number }).existingId, existing.id);
});

test('the same reference on a DIFFERENT amount is not a duplicate', async () => {
  // Wise prints one reference per leg, but a provider that reuses an id across
  // genuinely distinct charges must not collapse them.
  const accountId = await makeAccount();
  await seedPosted({
    accountId, date: '2026-05-29', amount: 2499.27,
    merchantRaw: 'Leg one', sourceReference: 'SHARED-REF',
  });

  const merchantRaw = 'Leg two';
  const outcome = await models.sequelize.transaction((t) =>
    findExistingForDedup({
      accountId,
      sourceIdentityFingerprint: stableIdentityFingerprint({
        accountId, date: '2026-05-29', amount: 99.99, currency: 'CAD', merchantRaw,
      }),
      sourceReference: 'SHARED-REF',
      incomingStatus: 'posted',
      incomingDate: '2026-05-29',
      incomingAmount: 99.99,
      incomingCurrency: 'CAD',
      incomingMerchantRaw: merchantRaw,
      t,
    }),
  );

  assert.equal(outcome.kind, 'no-match');
});

/**
 * Amex prints a foreign purchase's original amount on its own line. The PDF
 * reader keeps it as a note after the merchant (pdf/amexCommon.ts); the CSV
 * export of the same statement has no such note, so the two texts differed and
 * a period imported from both was stored twice.
 */
const FOREIGN_SHOP = 'SAMPLE DINER 0042 SPRINGFIELD';
const FOREIGN_SHOP_NOTED = `${FOREIGN_SHOP} [UNITED STATES DOLLAR 10.00 @ 1.4]`;

/** Plan a file of same-day -14.00 charges against what the account already holds. */
async function planCharges(accountId: number, merchants: string[]) {
  const { planCashRows } = await import('./planCashRows.js');
  const { rowFingerprint } = await import('./fingerprint.js');
  const plan = await models.sequelize.transaction((t) =>
    planCashRows({
      accountId,
      rows: merchants.map((merchantRaw) => {
        const row = {
          date: '2026-01-15',
          merchantRaw,
          merchantClean: merchantRaw,
          amount: -14,
          currency: 'CAD',
          sourceReference: null,
        };
        return { ...row, sourceRowFingerprint: rowFingerprint({ accountId, ...row }) };
      }),
      sourceTier: 'authoritative',
      importHistoryId: 1,
      t,
    }),
  );
  return plan.rows.map((row) => row.action);
}

async function storeCharges(merchants: string[], overrides = {}): Promise<number> {
  const accountId = await makeAccount();
  for (const merchantRaw of merchants) {
    await seedPosted({
      accountId, date: '2026-01-15', amount: -14, merchantRaw, sourceReference: null, ...overrides,
    });
  }
  return accountId;
}

for (const [order, stored, incoming] of [
  ['CSV after PDF', FOREIGN_SHOP_NOTED, FOREIGN_SHOP],
  ['PDF after CSV', FOREIGN_SHOP, FOREIGN_SHOP_NOTED],
]) {
  test(`${order}: an Amex foreign purchase is recognised without its currency note`, async () => {
    const accountId = await storeCharges([stored]);
    assert.deepEqual(await planCharges(accountId, [incoming]), ['skip']);
  });

  test(`${order}: two identical foreign purchases and one stored row leave one new row`, async () => {
    const accountId = await storeCharges([stored]);
    assert.deepEqual(await planCharges(accountId, [incoming, incoming]), ['skip', 'insert']);
  });

  test(`${order}: two identical foreign purchases both stored leave nothing new`, async () => {
    const accountId = await storeCharges([stored, stored]);
    assert.deepEqual(await planCharges(accountId, [incoming, incoming]), ['skip', 'skip']);
  });

  test(`${order}: date and amount still have to match`, async () => {
    const otherDay = await storeCharges([stored], { date: '2026-01-16' });
    assert.deepEqual(await planCharges(otherDay, [incoming]), ['insert']);
    const otherAmount = await storeCharges([stored], { amount: -14.01 });
    assert.deepEqual(await planCharges(otherAmount, [incoming]), ['insert']);
  });
}

test('two foreign purchases with different currency notes are two purchases', async () => {
  const accountId = await storeCharges([FOREIGN_SHOP_NOTED]);
  const otherNote = `${FOREIGN_SHOP} [UNITED STATES DOLLAR 10.01 @ 1.3986]`;
  assert.deepEqual(await planCharges(accountId, [otherNote]), ['insert']);
});

test('brackets that belong to the merchant name are not a currency note', async () => {
  for (const name of [
    'SAMPLE DINER [NORTH]',
    'SAMPLE DINER [UNIT 10.00 @ MALL]',
    'SAMPLE DINER [UNITED STATES DOLLAR 10.00]',
    'SAMPLE DINER [UNITED STATES DOLLAR 10.00 @ 1.4] NORTH',
  ]) {
    const stored = await storeCharges([name]);
    assert.deepEqual(await planCharges(stored, ['SAMPLE DINER']), ['insert'], `${name} stored`);
    const plain = await storeCharges(['SAMPLE DINER']);
    assert.deepEqual(await planCharges(plain, [name]), ['insert'], `${name} incoming`);
  }
});

test('a merchant with brackets in its name matches once its currency note is set aside', async () => {
  const accountId = await storeCharges(['SAMPLE DINER [NORTH] [EUROPEAN UNION EURO 9.00 @ 1.55555]']);
  assert.deepEqual(await planCharges(accountId, ['SAMPLE DINER [SOUTH]']), ['insert']);
  assert.deepEqual(await planCharges(accountId, ['SAMPLE DINER [NORTH]']), ['skip']);
});
