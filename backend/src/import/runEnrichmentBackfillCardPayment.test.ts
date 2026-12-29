/**
 * Paying a card from chequing leaves two rows: money out of chequing ("Credit
 * Payment") and the same money in on the card. The feed gives the card row only
 * its blank template, so nothing but the other row says what it is. Neither may
 * count as spend, and the card row may not read as a refund, whichever comes
 * first: the nightly run, or the card statement taking the feed row over.
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize, Account, Transaction, TransactionSignal, Household } from '../models';
import { classifyFlow, countsTowardNetSpend } from '../summary/classifyTransactionFlow';
import { runBackfill } from './runEnrichmentBackfill';
import { takeOverFeedRow } from './provisionalPromotion';

const HH = 1;
const BLANK = '(Enter transaction description here.)';
let chequing: number;
let card: number;
let fp = 0;

before(async () => {
  await sequelize.sync({ force: true });
  await Household.create({ name: 'H' } as never);
  chequing = (await Account.create({ name: 'Chequing', householdId: HH, accountType: 'checking' } as never)).id;
  card = (await Account.create({ name: 'Card', householdId: HH, accountType: 'credit_card' } as never)).id;
});

after(async () => {
  await sequelize.close();
});

beforeEach(async () => {
  await TransactionSignal.destroy({ where: {} });
  await Transaction.destroy({ where: {} });
});

async function feedRow(accountId: number, date: string, merchantRaw: string, amount: string, txnType: string) {
  fp += 1;
  return Transaction.create({
    accountId, householdId: HH, importBatch: 'feed', date, merchantRaw, merchantClean: merchantRaw, amount,
    currency: 'CAD', txnType, sourceTier: 'provisional', reviewFlag: true, reviewedAt: null,
    sourceRowFingerprint: `fp-${fp}`, sourceIdentityFingerprint: `sif-${fp}`,
  } as never);
}

const nightly = () => runBackfill({
  dryRun: false, noReviewFlag: false, reviewOnly: true, verbose: false, accountId: null,
  householdId: HH, limit: null, batchSize: 100, dateFrom: null, dateTo: null,
});

/** What uploading the card statement does to the feed's row. */
const uploadStatement = (row: Transaction) => sequelize.transaction((t) => takeOverFeedRow(
  row,
  {
    date: row.date, merchantRaw: 'From chequing account', merchantClean: 'From chequing account',
    amount: Number(row.amount), currency: 'CAD', sourceReference: null, sourceIdentityFingerprint: `st-${row.id}`,
  },
  1,
  t,
));

async function flowOf(row: Transaction) {
  await row.reload();
  return classifyFlow({
    amount: Number(row.amount), txnType: row.txnType, merchantRaw: row.merchantRaw, merchantClean: row.merchantClean,
    accountType: row.accountId === card ? 'credit_card' : 'checking', category: row.finalCategory,
  });
}

const pair = async () => ({
  out: await feedRow(chequing, '2026-03-04', 'Credit Payment', '-640.25', 'purchase'),
  into: await feedRow(card, '2026-03-05', BLANK, '640.25', 'unknown'),
});

async function assertCardPayment(out: Transaction, into: Transaction, when: string) {
  assert.equal(countsTowardNetSpend(await flowOf(out)), false, `chequing side ${when}: ${out.txnType}`);
  assert.equal(countsTowardNetSpend(await flowOf(into)), false, `card side ${when}: ${into.txnType}`);
  assert.equal(out.txnType, 'payment', when);
  assert.equal(out.linkedTransactionId, into.id, when);
  assert.equal(into.linkedTransactionId, out.id, when);
}

test('nightly run, then the statement, then another nightly run', async () => {
  const { out, into } = await pair();
  assert.equal(await flowOf(into), 'skip', 'before anything ran');

  await nightly();
  await assertCardPayment(out, into, 'after the nightly run');
  await uploadStatement(into);
  await assertCardPayment(out, into, 'after the upload');
  await nightly();
  await assertCardPayment(out, into, 'after the next nightly run');
});

test('the statement first, then the nightly run', async () => {
  const { out, into } = await pair();
  await uploadStatement(into);
  assert.equal(await flowOf(into), 'skip', 'the statement alone does not make it a refund');
  await nightly();
  await assertCardPayment(out, into, 'after the nightly run');
});

test('a merchant refund on the card stays money back through a nightly run', async () => {
  const refund = await feedRow(card, '2026-03-05', 'CORNER STORE 12', '31.40', 'unknown');
  assert.equal(await flowOf(refund), 'credit');
  await nightly();
  assert.equal(await flowOf(refund), 'credit');
  assert.equal(refund.linkedTransactionId, null);
});
