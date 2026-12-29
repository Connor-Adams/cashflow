/**
 * Re-importing a file the parser now reads more of (sqlite-backed).
 *
 * `commitStatementImport` short-circuits on a content hash that already
 * imported rows, so a statement can't double-write the ledger. But when a
 * parser fix makes the SAME file yield rows it used to miss, that
 * short-circuit made the fix unreachable: the Wealthsimple 2026-09 chequing
 * statement first imported 12 of its 16 rows (pdfjs split "11" into "1 1" and
 * four lines were skipped), and re-importing it after the fix still reported
 * "already imported" and inserted nothing — the +10,000 and +4,500 transfers
 * stayed missing.
 *
 * Contract: if the new parse finds MORE rows than the prior import saw
 * (inserted + skipped as duplicates), run the normal row-level dedup so only
 * the missing rows land. Otherwise keep the short-circuit.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedCashTransaction, StatementPreview } from './statementTypes';
import { rowFingerprint } from './fingerprint';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let models: typeof import('../models/index.js');
let commitStatementImport: typeof import('./commitStatementImport.js').commitStatementImport;
let importCsvFile: typeof import('./runImport.js').importCsvFile;

before(async () => {
  models = await import('../models/index.js');
  await resetTestDb(models.sequelize);
  commitStatementImport = (await import('./commitStatementImport.js')).commitStatementImport;
  importCsvFile = (await import('./runImport.js')).importCsvFile;
});

beforeEach(async () => {
  await resetTestDb(models.sequelize);
});

after(async () => {
  await models.sequelize.close();
});

async function seedAccount(): Promise<{ householdId: number; accountId: number }> {
  const hh = await models.Household.create({ name: 'Reimport HH' } as never);
  const acc = await models.Account.create({
    name: 'Wealthsimple Chequing',
    owner: 'me',
    householdId: hh.id,
    defaultCurrency: 'CAD',
    accountType: 'checking',
    visibility: 'private',
  } as never);
  return { householdId: hh.id as number, accountId: acc.id as number };
}

function row(date: string, merchant: string, amount: number): NormalizedCashTransaction {
  return {
    date,
    merchantRaw: merchant,
    merchantClean: merchant,
    amount,
    currency: 'CAD',
    sourceReference: null,
  };
}

const KNOWN = [
  row('2026-09-01', 'Interest earned', 2.27),
  row('2026-09-06', 'Transfer out to Credit Card', -1234.56),
];
const MISSED = [
  row('2026-09-06', 'Transfer in from CDG Labs Inc.', 10000),
  row('2026-09-09', 'Transfer in from Business Investing', 4500),
];

function preview(
  accountId: number,
  householdId: number,
  contentHash: string,
  transactions: NormalizedCashTransaction[],
): StatementPreview {
  const nonce = `${Date.now()}-${Math.random()}`;
  return {
    previewToken: `tok-${nonce}`,
    fileName: 'Chequing-monthly-statement-WK3DD9X35CAD-2026-09-v_0.pdf',
    contentHash,
    accountId,
    householdId,
    importBatch: `batch-${nonce}`,
    usedParser: 'pdf',
    // Fingerprints as the real preview path computes them.
    transactions: transactions.map((t) => ({
      ...t,
      sourceRowFingerprint: rowFingerprint({ accountId, ...t }),
    })),
    investmentActivities: [],
    holdings: [],
    warnings: [],
    rowErrors: 0,
    parseErrors: [],
    duplicateCounts: { transactions: 0, investmentActivities: 0, holdings: 0 },
  };
}

test('re-importing a file the parser now reads more of inserts only the rows it used to miss', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;

  const first = await commitStatementImport(preview(accountId, householdId, hash, KNOWN), null, householdId);
  assert.equal(first.insertedTransactions, 2);

  const again = await commitStatementImport(
    preview(accountId, householdId, hash, [...KNOWN, ...MISSED]),
    null,
    householdId,
  );

  assert.equal(again.insertedTransactions, 2, JSON.stringify(again.warnings));
  assert.equal(again.skippedDuplicates, 2);
  const amounts = (await models.Transaction.findAll({ where: { accountId } }))
    .map((t) => Number(t.amount))
    .sort((a, b) => a - b);
  assert.deepEqual(amounts, [-1234.56, 2.27, 4500, 10000]);
});

test('re-importing the same file with the same rows still short-circuits', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;

  await commitStatementImport(preview(accountId, householdId, hash, KNOWN), null, householdId);
  const again = await commitStatementImport(preview(accountId, householdId, hash, KNOWN), null, householdId);

  assert.equal(again.insertedTransactions, 0);
  assert.ok(again.warnings.some((w) => /already imported/i.test(w)));
  assert.equal(await models.Transaction.count({ where: { accountId } }), 2);
});

/** Two identical bag fees among other charges, as one statement lists them. */
const BAG_FEE = row('2026-09-10', 'Airline bag fee', -45);
const WITH_REPEAT = [...KNOWN, BAG_FEE, BAG_FEE];

/**
 * Import a statement the way the old importer did: it stored one copy of a
 * repeated charge and counted the other as a skipped duplicate.
 */
async function importDroppingTheRepeat(
  accountId: number,
  householdId: number,
  hash: string,
): Promise<void> {
  await commitStatementImport(
    preview(accountId, householdId, hash, [...KNOWN, BAG_FEE]),
    null,
    householdId,
  );
  await models.ImportHistory.update(
    { skippedDuplicateCount: 1, rowScope: null },
    { where: { contentHash: hash } },
  );
}

const amountsIn = async (accountId: number): Promise<number[]> =>
  (await models.Transaction.findAll({ where: { accountId } }))
    .map((t) => Number(t.amount))
    .sort((a, b) => a - b);

test('re-importing a statement adds the repeat charge its first import dropped', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);

  const again = await commitStatementImport(
    preview(accountId, householdId, hash, WITH_REPEAT),
    null,
    householdId,
  );
  assert.equal(again.insertedTransactions, 1, JSON.stringify(again.warnings));
  assert.equal(again.skippedDuplicates, 3);
  assert.ok(again.warnings.some((w) => /only repeat charges/i.test(w)));
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, -45, 2.27]);

  const third = await commitStatementImport(
    preview(accountId, householdId, hash, WITH_REPEAT),
    null,
    householdId,
  );
  assert.equal(third.inserted, 0, 'nothing is left to add');
  assert.ok(third.warnings.some((w) => /already imported successfully/i.test(w)));
  assert.equal((await amountsIn(accountId)).length, 4);
});

test('re-importing for a dropped repeat does not bring back a deleted row', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);
  await models.Transaction.destroy({ where: { accountId, amount: 2.27 } });

  await commitStatementImport(preview(accountId, householdId, hash, WITH_REPEAT), null, householdId);

  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, -45]);
});

test('a repeat charge deleted after an import that kept both stays deleted', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await commitStatementImport(preview(accountId, householdId, hash, WITH_REPEAT), null, householdId);
  const copies = await models.Transaction.findAll({ where: { accountId, amount: -45 } });
  assert.equal(copies.length, 2);
  await copies[1].destroy();

  const again = await commitStatementImport(
    preview(accountId, householdId, hash, WITH_REPEAT),
    null,
    householdId,
  );

  assert.equal(again.inserted, 0);
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, 2.27]);
});

test('uploading a card CSV again adds a dropped repeat, then reports it as already imported', async () => {
  const { householdId, accountId } = await seedAccount();
  const csv = [
    'Date,Description,Amount',
    '2026-09-10,AIRLINE BAG FEE,-45',
    '2026-09-10,AIRLINE BAG FEE,-45',
    '2026-09-12,GROCER,-20',
    '',
  ].join('\n');
  const upload = () =>
    importCsvFile({
      buffer: Buffer.from(csv),
      fileName: 'card.csv',
      accountId,
      householdId,
      profileId: 'auto',
    });
  assert.equal((await upload()).inserted, 3);

  // Put the ledger and the history in the state the old importer left them in.
  const copies = await models.Transaction.findAll({
    where: { accountId, amount: -45 },
    order: [['id', 'ASC']],
  });
  await copies[1].destroy();
  await models.ImportHistory.update(
    { rowCount: 2, insertedCount: 2, skippedDuplicateCount: 1, rowScope: null },
    { where: { accountId } },
  );

  const again = await upload();
  assert.equal(again.inserted, 1, JSON.stringify(again));
  assert.equal(again.skippedDuplicates, 2);
  assert.deepEqual(await amountsIn(accountId), [-45, -45, -20]);

  const third = await upload();
  assert.equal(third.reason, 'already_imported');
  assert.equal((await amountsIn(accountId)).length, 3);
});

test('a repeat deleted after a re-import added it stays deleted', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);
  const upload = () =>
    commitStatementImport(preview(accountId, householdId, hash, WITH_REPEAT), null, householdId);
  assert.equal((await upload()).insertedTransactions, 1);
  const copies = await models.Transaction.findAll({ where: { accountId, amount: -45 } });
  await copies[1].destroy();

  assert.equal((await upload()).inserted, 0);
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, 2.27]);
});

test('a repeat stays deleted when the import that kept it skipped another file\'s row', async () => {
  const { householdId, accountId } = await seedAccount();
  await commitStatementImport(
    preview(accountId, householdId, `hash-${Math.random()}`, [KNOWN[0]]), null, householdId,
  );
  const hash = `hash-${Math.random()}`;
  const upload = () =>
    commitStatementImport(preview(accountId, householdId, hash, WITH_REPEAT), null, householdId);
  assert.equal((await upload()).skippedDuplicates, 1);
  const copies = await models.Transaction.findAll({ where: { accountId, amount: -45 } });
  await copies[1].destroy();

  assert.equal((await upload()).inserted, 0);
  assert.equal((await amountsIn(accountId)).length, 3);
});

test('adding dropped repeats does not stop the file being imported after a rollback', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);
  const upload = () =>
    commitStatementImport(preview(accountId, householdId, hash, WITH_REPEAT), null, householdId);
  await upload();
  // What rolling back the first import leaves: its rows gone, its run marked.
  const [first] = await models.ImportHistory.findAll({ where: { accountId }, order: [['id', 'ASC']] });
  await models.Transaction.destroy({ where: { accountId, importHistoryId: first.id } });
  await first.update({ status: 'rolled_back' });
  assert.deepEqual(await amountsIn(accountId), [-45]);

  await upload();
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, -45, 2.27]);
});

test('a plain upload adds dropped repeats only, even if the file now reads as longer', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);
  await models.Transaction.destroy({ where: { accountId, amount: 2.27 } });
  const longer = [...WITH_REPEAT, row('2026-09-20', 'New to the parser', -9)];

  const out = await commitStatementImport(
    preview(accountId, householdId, hash, longer), null, householdId, { onlyDroppedRepeats: true },
  );

  assert.equal(out.insertedTransactions, 1);
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, -45]);
});

const reimport = (accountId: number, householdId: number, hash: string, rows: NormalizedCashTransaction[]) =>
  commitStatementImport(preview(accountId, householdId, hash, rows), null, householdId);

test('a removed row does not come back when the file now reads as longer', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await reimport(accountId, householdId, hash, KNOWN);
  await models.Transaction.destroy({ where: { accountId, amount: 2.27 } });

  const again = await reimport(accountId, householdId, hash, [...KNOWN, ...MISSED]);

  assert.equal(again.inserted, 0);
  assert.ok(again.warnings.some((w) => /have since been removed/.test(w)), JSON.stringify(again.warnings));
  assert.deepEqual(await amountsIn(accountId), [-1234.56]);
  assert.equal(await models.ImportHistory.count({ where: { accountId } }), 1, 'the refused run leaves no record');
});

test('a longer file with a dropped repeat gets both its new rows and the repeat', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);

  const again = await reimport(accountId, householdId, hash, [...WITH_REPEAT, ...MISSED]);

  assert.equal(again.insertedTransactions, 3, JSON.stringify(again.warnings));
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, -45, 2.27, 4500, 10000]);
});

test('a removed row still lets a dropped repeat in, and nothing else', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await importDroppingTheRepeat(accountId, householdId, hash);
  await models.Transaction.destroy({ where: { accountId, amount: 2.27 } });

  const again = await reimport(accountId, householdId, hash, [...WITH_REPEAT, ...MISSED]);

  assert.equal(again.insertedTransactions, 1);
  assert.ok(again.warnings.some((w) => /have since been removed/.test(w)));
  assert.deepEqual(await amountsIn(accountId), [-1234.56, -45, -45]);
});

test('a removed investment row does not come back either', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  const activity = (activityType: string, tradeDate: string, amount: number) => ({
    activityType,
    tradeDate,
    settlementDate: null,
    description: activityType,
    quantity: null,
    price: null,
    amount,
    fees: null,
    currency: 'CAD',
    sourceReference: null,
    security: null,
    sourceRowFingerprint: `${accountId}-${activityType}-${tradeDate}`,
  });
  const contribution = activity('contribution', '2026-03-02', 1000);
  const eft = activity('withdrawal', '2026-03-09', -640);
  const commit = (investmentActivities: unknown[]) =>
    commitStatementImport(
      { ...preview(accountId, householdId, hash, []), investmentActivities } as StatementPreview,
      null,
      householdId,
    );
  assert.equal((await commit([contribution])).insertedInvestmentActivities, 1);
  await models.InvestmentActivity.destroy({ where: { accountId } });

  const again = await commit([contribution, eft]);

  assert.equal(again.inserted, 0);
  assert.equal(await models.InvestmentActivity.count({ where: { accountId } }), 0);
});

const holding = (accountId: number, symbol: string, marketValue: number) => ({
  statementDate: '2026-03-31',
  security: { symbol, name: symbol, assetType: 'etf', currency: 'CAD' },
  quantity: 10,
  price: marketValue / 10,
  marketValue,
  costBasis: null,
  unrealizedGainLoss: null,
  currency: 'CAD',
  sourceReference: null,
  sourceRowFingerprint: `${accountId}-2026-03-31-${symbol}`,
});
const commitWithHoldings = (accountId: number, householdId: number, hash: string, holdings: unknown[]) =>
  commitStatementImport(
    { ...preview(accountId, householdId, hash, KNOWN), holdings } as StatementPreview, null, householdId,
  );

test('holdings the parser only now reads are added even if another row was removed', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  const known = holding(accountId, 'AAA', 100);
  const both = [known, holding(accountId, 'BBB', 200)];
  await commitWithHoldings(accountId, householdId, hash, [known]);
  await models.Transaction.destroy({ where: { accountId } });

  const again = await commitWithHoldings(accountId, householdId, hash, both);
  assert.equal(again.insertedHoldings, 1, JSON.stringify(again.warnings));
  assert.equal(again.insertedTransactions, 0, 'the removed rows stay removed');
  assert.equal(again.skippedDuplicates, 3);
  assert.ok(again.warnings.some((w) => /only holdings/i.test(w)), JSON.stringify(again.warnings));
  assert.ok(!again.warnings.some((w) => /only repeat charges/i.test(w)));

  const third = await commitWithHoldings(accountId, householdId, hash, both);
  assert.equal(third.inserted, 0);
  assert.equal(await models.HoldingSnapshot.count({ where: { accountId } }), 2);
});

test('a holding whose security was merged into another is not added again', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await commitWithHoldings(accountId, householdId, hash, [holding(accountId, 'AAA.X', 100)]);
  // What merging AAA.X into AAA leaves: the new symbol, the old fingerprint.
  await models.Security.update({ symbol: 'AAA' }, { where: { symbol: 'AAA.X' } });
  await models.Transaction.destroy({ where: { accountId } });

  const again = await commitWithHoldings(accountId, householdId, hash, [
    holding(accountId, 'AAA', 100), holding(accountId, 'CAD', 5),
  ]);

  assert.equal(again.insertedHoldings, 1, 'only the cash is new');
  assert.equal(await models.HoldingSnapshot.count({ where: { accountId } }), 2);
});

test('added holdings do not make room for a removed row on the next upload', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await commitWithHoldings(accountId, householdId, hash, []);
  await models.Transaction.destroy({ where: { accountId, amount: 2.27 } });
  const upload = () => commitWithHoldings(accountId, householdId, hash, [holding(accountId, 'AAA', 100)]);

  assert.equal((await upload()).insertedHoldings, 1);
  assert.equal((await upload()).inserted, 0);
  assert.deepEqual(await amountsIn(accountId), [-1234.56]);
});

test('a longer file gets its new rows and new holdings, but no second copy of a merged one', async () => {
  const { householdId, accountId } = await seedAccount();
  const hash = `hash-${Math.random()}`;
  await commitWithHoldings(accountId, householdId, hash, [holding(accountId, 'AAA.X', 100)]);
  await models.Security.update({ symbol: 'AAA' }, { where: { symbol: 'AAA.X' } });

  const again = await commitStatementImport(
    {
      ...preview(accountId, householdId, hash, [...KNOWN, ...MISSED]),
      holdings: [holding(accountId, 'AAA', 100), holding(accountId, 'CAD', 5)],
    } as unknown as StatementPreview,
    null,
    householdId,
  );

  assert.equal(again.insertedTransactions, 2, JSON.stringify(again.warnings));
  assert.equal(again.insertedHoldings, 1);
  assert.equal(again.skippedDuplicates, 3);
});
