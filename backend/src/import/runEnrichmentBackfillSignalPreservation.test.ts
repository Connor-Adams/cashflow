/**
 * The nightly backfill re-derives enrichment from scratch for every row, then
 * used to `TransactionSignal.destroy({ where: { transactionId } })` before
 * writing the freshly-derived deterministic signals back.
 *
 * `enrichTransaction` can only ever produce deterministic-stage signals — the
 * `ai` and `embedding` stages run AFTER the row loop, over accumulated cold
 * rows. So the blanket destroy deleted every persisted `ai` / `embedding`
 * signal and, because those signals are what supplied `auto_category` through
 * `mergeSignals` precedence, nulled the category they had set. A row enhanced
 * on an earlier run and not re-selected by this run's 80-merchant AI budget
 * lost its category outright: a user's category silently disappeared.
 *
 * These tests pin the invariant: deterministic signals are still replaced (that
 * is the point of a backfill), but `ai` / `embedding` signals are prior
 * observations a deterministic sweep cannot re-derive, so they survive and
 * still win the merge.
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize, Account, Transaction, TransactionSignal, Household } from '../models';
import { runBackfill, type BackfillFlags } from './runEnrichmentBackfill';

const HH = 1;
let accountId: number;
let fp = 0;

before(async () => {
  await sequelize.sync({ force: true });
  await Household.create({ name: 'H' } as never);
  const account = await Account.create({ name: 'Test', householdId: HH } as never);
  accountId = account.id;
});

after(async () => {
  await sequelize.close();
});

beforeEach(async () => {
  await TransactionSignal.destroy({ where: {} });
  await Transaction.destroy({ where: {} });
});

/** A review-flagged row whose merchant no rule or memory can classify. */
async function mkFlaggedTxn(merchant: string): Promise<Transaction> {
  fp += 1;
  return Transaction.create({
    accountId,
    householdId: HH,
    importBatch: 'test',
    date: '2026-06-01',
    merchantRaw: merchant,
    merchantClean: merchant,
    amount: '-15.49',
    currency: 'CAD',
    sourceRowFingerprint: `fp-${fp}`,
    sourceIdentityFingerprint: `sif-${fp}`,
    reviewFlag: true,
    reviewedAt: null,
  } as never);
}

function flags(overrides: Partial<BackfillFlags> = {}): BackfillFlags {
  return {
    dryRun: false,
    noReviewFlag: false,
    reviewOnly: false,
    verbose: false,
    accountId: null,
    householdId: HH,
    limit: null,
    batchSize: 100,
    dateFrom: null,
    dateTo: null,
    ...overrides,
  };
}

test('an existing ai signal survives the backfill and keeps its category', async () => {
  const txn = await mkFlaggedTxn('ZZQ UNCLASSIFIABLE CO');
  await Transaction.update(
    { autoCategory: 'Dining', autoSource: 'ai', autoConfidence: 'medium' },
    { where: { id: txn.id } },
  );
  const aiSignal = await TransactionSignal.create({
    transactionId: txn.id,
    source: 'ai',
    confidence: 'medium',
    fields: { autoCategory: 'Dining', autoBusiness: false, autoSplitType: 'me' },
    rationale: 'looks like a restaurant',
  });

  await runBackfill(flags());

  const surviving = await TransactionSignal.findAll({
    where: { transactionId: txn.id, source: 'ai' },
  });
  assert.equal(surviving.length, 1, 'the ai signal row is preserved, not deleted and re-created');
  assert.equal(surviving[0].id, aiSignal.id, 'the SAME row survives (same primary key)');

  await txn.reload();
  assert.equal(txn.autoCategory, 'Dining', 'the AI-set category is not nulled');
  assert.equal(txn.autoSource, 'ai');
  assert.equal(txn.autoConfidence, 'medium');
});

test('an existing embedding signal survives the backfill and keeps its category', async () => {
  const txn = await mkFlaggedTxn('ZZQ OTHER UNCLASSIFIABLE CO');
  const embSignal = await TransactionSignal.create({
    transactionId: txn.id,
    source: 'embedding',
    confidence: 'high',
    fields: { autoCategory: 'Groceries', autoBusiness: false, autoSplitType: 'me' },
    rationale: 'similar merchant',
  });

  await runBackfill(flags());

  const surviving = await TransactionSignal.findAll({
    where: { transactionId: txn.id, source: 'embedding' },
  });
  assert.equal(surviving.length, 1, 'the embedding signal row is preserved');
  assert.equal(surviving[0].id, embSignal.id);

  await txn.reload();
  assert.equal(txn.autoCategory, 'Groceries');
  assert.equal(txn.autoSource, 'embedding');
});

test('deterministic signals are still replaced — a stale rule signal is dropped', async () => {
  const txn = await mkFlaggedTxn('ZZQ THIRD UNCLASSIFIABLE CO');
  await TransactionSignal.create({
    transactionId: txn.id,
    source: 'rule',
    confidence: 'high',
    fields: { autoCategory: 'Stale Category' },
    rationale: 'a rule that no longer exists',
  });

  await runBackfill(flags());

  const rules = await TransactionSignal.findAll({
    where: { transactionId: txn.id, source: 'rule' },
  });
  assert.equal(rules.length, 0, 'the stale deterministic signal is gone');

  await txn.reload();
  assert.equal(txn.autoCategory, null, 'and its category claim no longer applies');
});

// RBC "TO FIND & SAVE": the AI fallback filed every row under Groceries while
// the narrative detector could only guess `purchase`. Once the detector knows
// the narrative is a transfer with category Transfer (a deterministic,
// high-confidence answer), the stale AI guess must not win the merge back. It
// was only ever consulted because nothing deterministic answered.
test('a deterministic high-confidence category supersedes a stale ai guess', async () => {
  const txn = await mkFlaggedTxn('TO FIND & SAVE');
  await Transaction.update(
    { autoCategory: 'Groceries', autoSource: 'ai', autoConfidence: 'medium' },
    { where: { id: txn.id } },
  );
  await TransactionSignal.create({
    transactionId: txn.id,
    source: 'ai',
    confidence: 'medium',
    fields: { autoCategory: 'Groceries', autoBusiness: false, autoSplitType: 'me' },
    rationale: 'looks like a grocery store',
  });

  await runBackfill(flags());

  await txn.reload();
  assert.equal(txn.txnType, 'transfer');
  assert.equal(txn.autoCategory, 'Transfer');
  assert.equal(txn.finalCategory, 'Transfer');
  assert.equal(txn.autoSource, 'type-detect');
  assert.equal(txn.reviewFlag, false);
  const ai = await TransactionSignal.findAll({ where: { transactionId: txn.id, source: 'ai' } });
  assert.equal(ai.length, 1, 'the ai observation is kept as history, just no longer merged');
});

// The AI answered a batch of rows "me, 100/0". Its percentages used to be put
// under a "shared" that came from somewhere else, so the row still read shared
// while the partner was charged nothing, and every nightly run wrote it back.
const AI_SAYS_ME = {
  autoCategory: 'Groceries',
  autoBusiness: false,
  autoSplitType: 'me',
  autoPctMe: '1',
  autoPctPartner: '0',
};

test('a stored ai "me, 100/0" does not empty a split the user set to shared', async () => {
  const txn = await mkFlaggedTxn('ZZQ SHARED BY HAND CO');
  await Transaction.update(
    { splitOverride: 'shared', autoSplitType: 'me', autoPctMe: '1', autoPctPartner: '0' },
    { where: { id: txn.id } },
  );
  await TransactionSignal.create({
    transactionId: txn.id, source: 'ai', confidence: 'medium', fields: AI_SAYS_ME, rationale: null,
  });

  await runBackfill(flags({ reviewOnly: true }));

  await txn.reload();
  assert.equal(txn.finalSplitType, 'shared');
  assert.equal(Number(txn.partnerShareAmount), -7.745);
  assert.equal(Number(txn.myShareAmount), -7.745);
});

test('a stored ai "me, 100/0" does not empty a split merchant memory calls shared', async () => {
  const merchant = 'ZZQ SHARED BY MEMORY CO';
  // One reviewed prior, split 50/50 the usual way: shared with no percentages.
  const prior = await mkFlaggedTxn(merchant);
  await Transaction.update(
    {
      reviewFlag: false, reviewedAt: new Date('2026-05-01T00:00:00Z'),
      categoryOverride: 'Groceries', finalCategory: 'Groceries',
      splitOverride: 'shared', finalSplitType: 'shared',
    },
    { where: { id: prior.id } },
  );
  const txn = await mkFlaggedTxn(merchant);
  await TransactionSignal.create({
    transactionId: txn.id, source: 'ai', confidence: 'low', fields: AI_SAYS_ME, rationale: null,
  });

  await runBackfill(flags({ reviewOnly: true }));

  await txn.reload();
  assert.equal(txn.finalSplitType, 'shared');
  assert.equal(txn.autoPctMe, null);
  assert.equal(Number(txn.partnerShareAmount), -7.745);
});
