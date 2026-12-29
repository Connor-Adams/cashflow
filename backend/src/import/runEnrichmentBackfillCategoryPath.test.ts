/**
 * A category name must be stored as the leaf, never as a "Parent / Child" path.
 *
 * Every budget and spend rollup joins `auto_category` / `final_category` as an
 * exact string, so a path matches nothing. The cold-row AI write already resolves
 * to the leaf, but the signal it records keeps the model's own wording, and the
 * nightly backfill merged that signal back over the row verbatim — production had
 * 193 AI-categorised rows whose path came back every night. Every other source can
 * replay an old path too, because memory, recurring history and refund links all
 * read `final_category` from earlier rows.
 *
 * One test per source. Each runs the backfill twice: the second run must leave the
 * same leaf in place.
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  sequelize, Account, Category, ExternalOrder, ExternalOrderItem, Household, Rule, Transaction, TransactionSignal,
} from '../models';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import { runBackfill, type BackfillFlags } from './runEnrichmentBackfill';

process.env.OPENAI_API_KEY ??= 'test-key'; // the caller is stubbed; only the presence check reads it

const PATH = 'Household / Rent';
let hh: number;
let accountId: number;
let rent: number;
let fp = 0;

before(async () => {
  await resetTestDb(sequelize);
});

after(async () => {
  await sequelize.close();
});

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = (await Household.create({ name: 'Paths' } as never)).id;
  accountId = (await Account.create({ name: 'Card', householdId: hh } as never)).id;
  // Rent has since moved out from under Household, like 10 of the prod rows: the
  // stored path names the wrong parent, and the leaf must still be found.
  await Category.create({ householdId: hh, parentId: null, name: 'Household' } as never);
  const home = await Category.create({ householdId: hh, parentId: null, name: 'Home' } as never);
  rent = (await Category.create({ householdId: hh, parentId: home.id, name: 'Rent' } as never)).id;
});

async function mk(over: Record<string, unknown> = {}): Promise<Transaction> {
  fp += 1;
  return Transaction.create({
    accountId, householdId: hh, importBatch: 'paths', date: '2026-06-15',
    merchantRaw: 'ZZQ LANDLORD', merchantClean: 'ZZQ LANDLORD', amount: '-1500.00', currency: 'CAD',
    txnType: 'purchase', reviewFlag: true,
    sourceRowFingerprint: `fp-path-${fp}`, sourceIdentityFingerprint: `sif-path-${fp}`,
    ...over,
  } as never);
}

/** A row that already holds a path, as written before the leaf fix. */
async function storePath(txn: Transaction, over: Record<string, unknown> = {}): Promise<void> {
  await Transaction.update(
    // The save hook resolves the ids by leaf, so prod rows hold a path beside a good id.
    { autoCategory: PATH, finalCategory: PATH, autoCategoryId: rent, finalCategoryId: rent, ...over },
    { where: { id: txn.id } },
  );
}

function flags(over: Partial<BackfillFlags> = {}): BackfillFlags {
  return {
    dryRun: false, noReviewFlag: false, reviewOnly: true, verbose: false,
    accountId: null, householdId: hh, limit: null, batchSize: 100, dateFrom: null, dateTo: null, ...over,
  };
}

async function assertConvergesToLeaf(txn: Transaction, over: Partial<BackfillFlags> = {}): Promise<void> {
  const categoriesBefore = await Category.count();
  for (const run of ['first', 'second'] as const) {
    await runBackfill(flags({ transactionId: txn.id, ...over }));
    await txn.reload();
    assert.equal(txn.autoCategory, 'Rent', `auto_category after the ${run} run`);
    assert.equal(txn.finalCategory, 'Rent', `final_category after the ${run} run`);
    assert.equal(txn.autoCategoryId, rent, `auto_category_id after the ${run} run`);
    assert.equal(txn.finalCategoryId, rent, `final_category_id after the ${run} run`);
  }
  assert.equal(await Category.count(), categoriesBefore, 'the path created no category');
}

for (const source of ['ai', 'embedding'] as const) {
  test(`${source}: a stored signal holding a path is re-applied as the leaf`, async () => {
    const txn = await mk();
    await storePath(txn, { autoSource: source, autoConfidence: 'medium' });
    await TransactionSignal.create({
      transactionId: txn.id, source, confidence: 'medium',
      fields: { autoCategory: PATH, autoBusiness: false, autoSplitType: 'me' },
    });

    // The nightly run: review-flagged rows only.
    await assertConvergesToLeaf(txn);
    assert.equal(txn.autoSource, source);
    assert.equal(txn.reviewFlag, true, 'a fallback guess still waits for review');
  });
}

test('memory: reviewed rows holding a path teach the leaf', async () => {
  for (let i = 1; i <= 4; i += 1) {
    const prior = await mk({ date: `2026-06-0${i}`, reviewFlag: false, reviewedAt: new Date(), amount: `-${1000 + i * 200}.00` });
    await storePath(prior);
  }
  const txn = await mk();

  await assertConvergesToLeaf(txn, { reviewOnly: false });
  assert.equal(txn.autoSource, 'memory');
});

test('recurring: monthly history holding a path teaches the leaf', async () => {
  for (const date of ['2026-05-16', '2026-04-16', '2026-03-17']) {
    await storePath(await mk({ date, reviewFlag: false }));
  }
  const txn = await mk();

  await assertConvergesToLeaf(txn, { reviewOnly: false });
  assert.equal(txn.autoSource, 'recurring');
});

test('refund link: a refund copies the leaf of a purchase that holds a path', async () => {
  const purchase = await mk({ merchantRaw: 'ZZQ REFUND SHOP', merchantClean: 'ZZQ REFUND SHOP', reviewFlag: false });
  await storePath(purchase);
  const txn = await mk({ merchantRaw: 'ZZQ REFUND SHOP', merchantClean: 'ZZQ REFUND SHOP', amount: '40.00', date: '2026-06-20', txnType: 'refund' });

  // One run: a refund's own link makes the purchase "taken" on the next one.
  await runBackfill(flags({ transactionId: txn.id }));
  await txn.reload();
  assert.equal(txn.linkedTransactionId, purchase.id);
  assert.equal(txn.finalCategory, 'Rent');
  assert.equal(txn.autoCategoryId, rent);
});

test('rule: a rule whose category is a path applies the leaf', async () => {
  const rule = await Rule.create({
    householdId: hh, merchantPattern: 'ZZQ LANDLORD', matchKind: 'substring', priority: 10,
    category: 'Rent', isBusiness: false, splitType: 'me',
  } as never);
  await Rule.update({ category: PATH }, { where: { id: rule.id } });
  const txn = await mk();

  await assertConvergesToLeaf(txn, { reviewOnly: false });
  assert.equal(txn.appliedRuleId, rule.id);
});

async function amazonOrderWithPathItem(): Promise<void> {
  const order = await ExternalOrder.create({
    householdId: hh, vendor: 'amazon', vendorOrderId: '111-1', dedupeKey: 'amazon:order:111-1',
    orderDate: '2026-06-15', total: '1500.00', currency: 'CAD', source: 'amazon_report',
  } as never);
  const item = await ExternalOrderItem.create({ externalOrderId: order.id, title: 'Thing', quantity: 1, totalPrice: '1500.00' } as never);
  await ExternalOrderItem.update({ inferredCategory: PATH }, { where: { id: item.id } });
}

test('item-link: a receipt item holding a path passes on the leaf', async () => {
  await amazonOrderWithPathItem();
  const txn = await mk({ merchantRaw: 'AMAZON.CA ZZQ', merchantClean: 'AMAZON.CA ZZQ' });

  await assertConvergesToLeaf(txn, { reviewOnly: false });
  assert.equal(txn.autoSource, 'item-link');
});

test('composite: several sources agreeing on a path still store the leaf', async () => {
  for (const date of ['2026-05-16', '2026-04-16', '2026-03-17']) {
    await storePath(await mk({ date, reviewFlag: false, merchantRaw: 'AMAZON.CA ZZQ', merchantClean: 'AMAZON.CA ZZQ' }));
  }
  await amazonOrderWithPathItem();
  const txn = await mk({ merchantRaw: 'AMAZON.CA ZZQ', merchantClean: 'AMAZON.CA ZZQ' });

  await assertConvergesToLeaf(txn, { reviewOnly: false });
  assert.equal(txn.autoSource, 'composite');
});

test('the ai fallback itself, run by the backfill, stores the leaf and stays there', async () => {
  const txn = await mk();
  const key = 'ZZQ LANDLORD';
  await runBackfill(flags({ transactionId: txn.id, ai: true }), {}, {
    aiCaller: async () => ({
      results: { [key]: { category: PATH, business: false, splitType: 'me', confidence: 'medium', rationale: 'rent' } },
    }),
  });
  await txn.reload();
  assert.equal(txn.autoCategory, 'Rent');

  await assertConvergesToLeaf(txn);
});
