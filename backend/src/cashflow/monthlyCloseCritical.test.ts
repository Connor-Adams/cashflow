/**
 * Colocated unit tests for `detectMonthlyCloseCritical`'s outstanding-
 * partner-balance detector.
 *
 * The detector reads the production balance (`summary/partnerBalance.ts`): per
 * (contact, currency) bucket,
 *
 *   net = rawNet(shared spend) + settledAmount(iPaid − partnerPaid)
 *
 * from the start of time through period_end, where a bank transfer that counts
 * settles like a recorded settlement. Two failure modes
 * are pinned here because each one was a real bug when the detector
 * summed settlement rows alone:
 *
 *  - FALSE NEGATIVE: unsettled shared spend with zero settlement rows
 *    must still warn (that is the scenario the warning exists for);
 *  - PERMANENT FALSE POSITIVE: a one-directional settlement that fully
 *    squares the balance must NOT warn forever after.
 *
 * Uses the per-process SQLite test DB (backend/test/setup.ts).
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  sequelize,
  Account,
  Contact,
  Household,
  PartnerSettlement,
  Transaction,
} from '../models';
import { detectMonthlyCloseCritical } from './monthlyCloseCritical';

let accountId: number;

/** Each test gets its own household so buckets never bleed across tests. */
async function createHousehold(name: string): Promise<{
  householdId: number;
  contactId: number;
}> {
  const household = await Household.create({ name } as never);
  const contact = await Contact.create({
    householdId: household.id,
    name: `${name} Partner`,
    isPartner: true,
  } as never);
  return { householdId: household.id, contactId: contact.id };
}

async function createSharedTxn(opts: {
  householdId: number;
  contactId: number | null;
  date: string;
  amount: number;
  partnerShare: number;
  currency?: string;
}): Promise<void> {
  const fp = crypto.randomBytes(16).toString('hex');
  await Transaction.create({
    accountId,
    householdId: opts.householdId,
    visibility: 'shared',
    importBatch: 'monthly-close-critical-test',
    date: opts.date,
    amount: opts.amount.toFixed(4),
    currency: opts.currency ?? 'CAD',
    merchantRaw: 'Shared Merchant',
    merchantClean: 'Shared Merchant',
    sourceRowFingerprint: fp,
    sourceIdentityFingerprint: fp,
    txnType: 'purchase',
    reviewFlag: false,
    ownershipType: 'shared_50_50',
    ownershipContactId: opts.contactId,
    finalSplitType: 'shared_50_50',
    myShareAmount: (opts.amount - opts.partnerShare).toFixed(4),
    partnerShareAmount: opts.partnerShare.toFixed(4),
  } as never);
}

before(async () => {
  await sequelize.sync({ force: true });
  const base = await Household.create({ name: 'Account Holder HH' } as never);
  const account = await Account.create({
    householdId: base.id,
    name: 'Shared Card',
    accountType: 'credit_card',
    visibility: 'shared',
    defaultCurrency: 'CAD',
  } as never);
  accountId = account.id;
});

test('unsettled shared spend with zero settlement rows flags the bucket', async () => {
  const { householdId, contactId } = await createHousehold('FalseNegative');
  // Partner owes their -500 share of a 1000 purchase I paid; no settlements.
  await createSharedTxn({
    householdId,
    contactId,
    date: '2026-03-10',
    amount: -1000,
    partnerShare: -500,
  });
  const result = await detectMonthlyCloseCritical({ householdId }, '2026-03');
  assert.equal(result.counts.outstandingPartnerBuckets, 1);
  assert.ok(result.reasons.includes('outstanding_partner_balance'));
  assert.equal(result.hasCritical, true);
});

test('a one-directional settlement that squares the balance does not flag', async () => {
  const { householdId, contactId } = await createHousehold('FalsePositive');
  // Partner owed me 500 (their share of spend I paid), then paid me 500.
  await createSharedTxn({
    householdId,
    contactId,
    date: '2026-03-05',
    amount: -1000,
    partnerShare: -500,
  });
  await PartnerSettlement.create({
    householdId,
    contactId,
    direction: 'partner_paid_me',
    currency: 'CAD',
    amount: '500.0000',
    settledDate: '2026-03-20',
  } as never);
  const result = await detectMonthlyCloseCritical({ householdId }, '2026-03');
  assert.equal(result.counts.outstandingPartnerBuckets, 0);
  assert.ok(!result.reasons.includes('outstanding_partner_balance'));
});

test('a partially settled balance still flags', async () => {
  const { householdId, contactId } = await createHousehold('PartialSettle');
  await createSharedTxn({
    householdId,
    contactId,
    date: '2026-03-08',
    amount: -1000,
    partnerShare: -500,
  });
  await PartnerSettlement.create({
    householdId,
    contactId,
    direction: 'partner_paid_me',
    currency: 'CAD',
    amount: '200.0000',
    settledDate: '2026-03-25',
  } as never);
  const result = await detectMonthlyCloseCritical({ householdId }, '2026-03');
  assert.equal(result.counts.outstandingPartnerBuckets, 1);
});

test('spend and settlements after period_end are excluded from the running balance', async () => {
  const { householdId, contactId } = await createHousehold('AfterPeriod');
  await createSharedTxn({
    householdId,
    contactId,
    date: '2026-04-05',
    amount: -1000,
    partnerShare: -500,
  });
  const result = await detectMonthlyCloseCritical({ householdId }, '2026-03');
  assert.equal(result.counts.outstandingPartnerBuckets, 0);
  assert.equal(result.hasCritical, false);
});

test('an unstamped split squared by a settlement to the sole partner does not flag', async () => {
  // Import historically wrote partner splits with no contact; the settlement
  // carries the partner's contact. With one partner they must match.
  const { householdId, contactId } = await createHousehold('UnstampedSquared');
  await createSharedTxn({
    householdId,
    contactId: null,
    date: '2026-03-05',
    amount: -1000,
    partnerShare: -500,
  });
  await PartnerSettlement.create({
    householdId,
    contactId,
    direction: 'partner_paid_me',
    currency: 'CAD',
    amount: '500.0000',
    settledDate: '2026-03-20',
  } as never);
  const result = await detectMonthlyCloseCritical({ householdId }, '2026-03');
  assert.equal(result.counts.outstandingPartnerBuckets, 0);
});

test('clean household reports zero buckets', async () => {
  const { householdId } = await createHousehold('Clean');
  const result = await detectMonthlyCloseCritical({ householdId }, '2026-03');
  assert.equal(result.counts.outstandingPartnerBuckets, 0);
  assert.equal(result.counts.unreviewedTransactions, 0);
  assert.equal(result.hasCritical, false);
});

/** A bank transfer to (−) or from (+) a contact: nobody's split, so no partner share. */
async function createTransfer(opts: {
  householdId: number;
  contactId: number;
  date: string;
  amount: number;
  currency?: string;
  role?: string;
}): Promise<void> {
  const fp = crypto.randomBytes(16).toString('hex');
  await Transaction.create({
    accountId,
    householdId: opts.householdId,
    visibility: 'shared',
    importBatch: 'monthly-close-critical-test',
    date: opts.date,
    amount: opts.amount.toFixed(4),
    currency: opts.currency ?? 'CAD',
    merchantRaw: 'E-TRANSFER',
    merchantClean: 'E-TRANSFER',
    sourceRowFingerprint: fp,
    sourceIdentityFingerprint: fp,
    txnType: 'transfer',
    reviewFlag: false,
    ownershipType: 'me',
    finalSplitType: 'me',
    myShareAmount: opts.amount.toFixed(4),
    partnerShareAmount: '0.0000',
    counterpartyContactId: opts.contactId,
    counterpartyRole: opts.role ?? null,
  } as never);
}

async function outstanding(householdId: number, month: string): Promise<number> {
  const result = await detectMonthlyCloseCritical({ householdId }, month);
  return result.counts.outstandingPartnerBuckets;
}

test('a shared purchase squared by a bank transfer from the partner does not flag', async () => {
  const { householdId, contactId } = await createHousehold('TransferSquared');
  await createSharedTxn({ householdId, contactId, date: '2026-03-05', amount: -1000, partnerShare: -500 });
  await createTransfer({ householdId, contactId, date: '2026-03-20', amount: 500 });
  assert.equal(await outstanding(householdId, '2026-03'), 0);
});

test('the last day of the month counts, the first of the next does not', async () => {
  for (const [month, lastDay, nextDay] of [
    ['2026-03', '2026-03-31', '2026-04-01'],
    ['2028-02', '2028-02-29', '2028-03-01'],
    ['2026-12', '2026-12-31', '2027-01-01'],
  ]) {
    const early = await createHousehold(`PaidLastDay ${month}`);
    await createSharedTxn({ ...early, date: lastDay, amount: -1000, partnerShare: -500 });
    await createTransfer({ ...early, date: lastDay, amount: 500 });
    assert.equal(await outstanding(early.householdId, month), 0, `${lastDay} is in ${month}`);

    const late = await createHousehold(`PaidNextDay ${month}`);
    await createSharedTxn({ ...late, date: lastDay, amount: -1000, partnerShare: -500 });
    await createTransfer({ ...late, date: nextDay, amount: 500 });
    assert.equal(await outstanding(late.householdId, month), 1, `${nextDay} is after ${month}`);

    const settledLate = await createHousehold(`SettledNextDay ${month}`);
    await createSharedTxn({ ...settledLate, date: lastDay, amount: -1000, partnerShare: -500 });
    await PartnerSettlement.create({
      ...settledLate, direction: 'partner_paid_me', currency: 'CAD', amount: '500.0000', settledDate: nextDay,
    } as never);
    assert.equal(await outstanding(settledLate.householdId, month), 1, `settled ${nextDay}, after ${month}`);
  }
});

test('each currency is its own bucket: a transfer in one does not square the other', async () => {
  const { householdId, contactId } = await createHousehold('TwoCurrencies');
  await createSharedTxn({ householdId, contactId, date: '2026-03-05', amount: -1000, partnerShare: -500 });
  await createSharedTxn({ householdId, contactId, date: '2026-03-06', amount: -200, partnerShare: -100, currency: 'USD' });
  await createTransfer({ householdId, contactId, date: '2026-03-20', amount: 500 });
  assert.equal(await outstanding(householdId, '2026-03'), 1);
});

test("somebody else's unsettled split flags, a plain loan to them does not", async () => {
  const { householdId } = await createHousehold('OtherPeople');
  const friend = await Contact.create({ householdId, name: 'Sam' } as never);
  await createTransfer({ householdId, contactId: friend.id, date: '2026-03-02', amount: -900, role: 'loan' });
  assert.equal(await outstanding(householdId, '2026-03'), 0);

  const other = await Contact.create({ householdId, name: 'Lee' } as never);
  await createSharedTxn({ householdId, contactId: other.id, date: '2026-03-05', amount: -100, partnerShare: -50 });
  assert.equal(await outstanding(householdId, '2026-03'), 1);
});
