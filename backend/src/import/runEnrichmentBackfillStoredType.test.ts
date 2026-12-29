/**
 * The nightly backfill must not trade a row's type for a guess.
 *
 * A Wealthsimple card statement prints the type of every row ("Refund",
 * "Interest"). The import stored it, but the backfill re-derived the type from the
 * narrative alone, and "AMAZON.CA +180" says nothing: the refund became `unknown`,
 * lost the link to its purchase, and stopped reducing spend. The same happens to
 * any row whose type the words cannot reproduce.
 *
 * Evidence still changes a type: a rule, a confident narrative, or the removal of
 * the rule or link that set it.
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sequelize, Account, Household, Rule, Transaction, TransactionSignal } from '../models';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import { commitStatementImport } from './commitStatementImport';
import { rowFingerprint } from './fingerprint';
import { normalizeMerchant } from './normalizeMerchant';
import type { StatementPreview } from './statementTypes';
import type { TxnType } from './enrichment/types';
import { runBackfill, type BackfillFlags } from './runEnrichmentBackfill';

let hh: number;
let card: number;
let savings: number;
let fp = 0;

before(async () => {
  await resetTestDb(sequelize);
});

after(async () => {
  await sequelize.close();
});

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = (await Household.create({ name: 'Types' } as never)).id;
  card = (await Account.create({ name: 'Card', householdId: hh, accountType: 'credit_card', defaultCurrency: 'CAD' } as never)).id;
  savings = (await Account.create({ name: 'Savings', householdId: hh, accountType: 'savings', defaultCurrency: 'CAD' } as never)).id;
});

const nightly = (over: Partial<BackfillFlags> = {}): BackfillFlags => ({
  dryRun: false, noReviewFlag: false, reviewOnly: true, verbose: false,
  accountId: null, householdId: hh, limit: null, batchSize: 100, dateFrom: null, dateTo: null, ...over,
});

type Stated = { date: string; merchantRaw: string; amount: number; overrideTxnType?: TxnType; txnTypeHint?: TxnType };

async function importStatement(accountId: number, rows: Stated[]): Promise<void> {
  const preview = {
    previewToken: crypto.randomUUID(),
    fileName: 'stmt.pdf',
    contentHash: crypto.randomUUID(),
    accountId,
    householdId: hh,
    importBatch: 'stmt',
    usedParser: 'pdf',
    usedProfileId: null,
    profileInferred: false,
    transactions: rows.map((r) => ({
      ...r,
      merchantClean: normalizeMerchant(r.merchantRaw),
      currency: 'CAD',
      sourceReference: null,
      sourceRowFingerprint: rowFingerprint({
        accountId, date: r.date, amount: r.amount, currency: 'CAD', merchantRaw: r.merchantRaw, sourceReference: null,
      }),
    })),
    investmentActivities: [],
    holdings: [],
    warnings: [],
    rowErrors: 0,
    parseErrors: [],
    duplicateCounts: { transactions: 0, investmentActivities: 0, holdings: 0 },
  } as unknown as StatementPreview;
  const result = await commitStatementImport(preview, null as never, hh);
  assert.equal(result.insertedTransactions, rows.length, JSON.stringify(result));
}

async function byAmount(amount: number): Promise<Transaction> {
  const hit = (await Transaction.findAll()).find((t) => Number(t.amount) === amount);
  assert.ok(hit, `row ${amount}`);
  return hit;
}

/** A row as an import before this fix left it: a stored type, no recorded source for it. */
async function legacyRow(txnType: TxnType, over: Record<string, unknown> = {}): Promise<Transaction> {
  fp += 1;
  return Transaction.create({
    accountId: card, householdId: hh, importBatch: 'old', date: '2026-06-01',
    merchantRaw: 'ZZQ NARRATIVE', merchantClean: 'ZZQ NARRATIVE', amount: '25.00', currency: 'CAD',
    txnType, reviewFlag: true,
    sourceRowFingerprint: `fp-type-${fp}`, sourceIdentityFingerprint: `sif-type-${fp}`,
    ...over,
  } as never);
}

test('a card refund keeps its type and its purchase link through nightly runs', async () => {
  await importStatement(card, [
    { date: '2026-06-01', merchantRaw: 'AMAZON.CA', amount: -312, overrideTxnType: 'purchase' },
    { date: '2026-06-10', merchantRaw: 'AMAZON.CA', amount: 180, overrideTxnType: 'refund' },
    { date: '2026-06-12', merchantRaw: 'PURCHASE INTEREST', amount: -12, overrideTxnType: 'interest' },
    { date: '2026-06-13', merchantRaw: 'ZZQ PROGRAM', amount: -9, overrideTxnType: 'fee' },
  ]);
  const purchase = await byAmount(-312);
  assert.equal((await byAmount(180)).linkedTransactionId, purchase.id, 'linked at import');

  for (const night of [1, 2, 3]) {
    await runBackfill(nightly());
    const refund = await byAmount(180);
    assert.equal(refund.txnType, 'refund', `night ${night}`);
    assert.equal(refund.linkedTransactionId, purchase.id, `link after night ${night}`);
    assert.equal((await byAmount(-12)).txnType, 'interest', `night ${night}`);
    assert.equal((await byAmount(-9)).txnType, 'fee', `night ${night}`);
    assert.equal((await byAmount(-312)).txnType, 'purchase', `night ${night}`);
  }
});

test('a movement the statement calls a transfer stays one with no link to vouch for it', async () => {
  await importStatement(savings, [
    { date: '2026-06-03', merchantRaw: 'Contribution', amount: 40, txnTypeHint: 'transfer' },
  ]);
  assert.equal((await byAmount(40)).txnType, 'transfer');

  await runBackfill(nightly());
  await runBackfill(nightly({ forceFallbackReask: true }));
  await runBackfill(nightly());

  assert.equal((await byAmount(40)).txnType, 'transfer', '"Contribution" alone reads as unknown');
});

test('a row imported before the source type was recorded keeps its specific type', async () => {
  for (const type of ['refund', 'interest', 'fee', 'payment', 'income', 'reward', 'dividend', 'investment'] as const) {
    for (const amount of ['25.00', '-25.00']) {
      const row = await legacyRow(type, { amount });
      await runBackfill(nightly({ transactionId: row.id }));
      assert.equal((await row.reload()).txnType, type, `${type} ${amount}`);
      await row.destroy();
    }
  }
});

test('a legacy refund keeps the link that nothing re-derives', async () => {
  // The merchant names differ, so the matcher cannot find this purchase again.
  const purchase = await legacyRow('purchase', { merchantRaw: 'OTHER SHOP', merchantClean: 'OTHER SHOP', amount: '-80.00' });
  const refund = await legacyRow('refund', { linkedTransactionId: purchase.id });

  await runBackfill(nightly());

  await refund.reload();
  assert.equal(refund.txnType, 'refund');
  assert.equal(refund.linkedTransactionId, purchase.id);
});

test('a confident narrative still replaces a stored type', async () => {
  const row = await legacyRow('refund', { merchantRaw: 'Wire transfer in', merchantClean: 'Wire transfer in' });
  await runBackfill(nightly());
  assert.equal((await row.reload()).txnType, 'transfer');
});

async function typeRule(txnType: string): Promise<Rule> {
  return Rule.create({
    householdId: hh, merchantPattern: 'ZZQ', matchKind: 'substring', priority: 10, category: null,
    isBusiness: false, splitType: 'me', actions: [{ type: 'set_txn_type', payload: { txnType } }],
  } as never);
}

test('a rule changes a stated type, and deleting the rule gives the stated type back', async () => {
  await importStatement(card, [{ date: '2026-06-13', merchantRaw: 'ZZQ PROGRAM', amount: -9, overrideTxnType: 'fee' }]);
  const rule = await typeRule('investment');

  await runBackfill(nightly());
  assert.equal((await byAmount(-9)).txnType, 'investment');

  await rule.destroy();
  await runBackfill(nightly());
  assert.equal((await byAmount(-9)).txnType, 'fee', 'not stuck on the deleted rule');
});

test('a type only a since-deleted rule gave goes back to the guess', async () => {
  const row = await legacyRow('unknown');
  const rule = await typeRule('income');
  await runBackfill(nightly());
  assert.equal((await row.reload()).txnType, 'income');

  await rule.destroy();
  await runBackfill(nightly());
  assert.equal((await row.reload()).txnType, 'unknown');
});

test('a refund the user unlinked stays a refund and is not linked again', async () => {
  await importStatement(card, [
    { date: '2026-06-01', merchantRaw: 'AMAZON.CA', amount: -312, overrideTxnType: 'purchase' },
    { date: '2026-06-10', merchantRaw: 'AMAZON.CA', amount: 180, overrideTxnType: 'refund' },
  ]);
  const refund = await byAmount(180);
  // What DELETE /api/transactions/:id/refund-link writes.
  await refund.update({ linkedTransactionId: null, autoSource: null, autoConfidence: null, reviewedAt: new Date() });

  await runBackfill(nightly({ reviewOnly: false }));

  await refund.reload();
  assert.equal(refund.txnType, 'refund');
  assert.equal(refund.linkedTransactionId, null);
});

test('the recorded statement type does not stop the ai fallback from seeing the row', async () => {
  await importStatement(card, [{ date: '2026-06-13', merchantRaw: 'ZZQ PROGRAM', amount: -9, overrideTxnType: 'fee' }]);
  const row = await byAmount(-9);
  const stated = await TransactionSignal.findAll({ where: { transactionId: row.id, source: 'statement' } });
  assert.deepEqual(stated.map((s) => s.fields), [{ txnType: 'fee' }]);

  await runBackfill(nightly());

  const kept = await TransactionSignal.findAll({ where: { transactionId: row.id, source: 'statement' } });
  assert.deepEqual(kept.map((s) => s.id), stated.map((s) => s.id), 'the observation is kept, not re-derived');
});

// The bank words money lent, money paid for goods and money moved the same way,
// so a tag on the row is the only thing that knows. It is a correction, and the
// nightly run used to undo it.
test('a person\'s tag on a row outlasts what the words say', async () => {
  const say = (merchantRaw: string, amount: string, counterpartyRole: string, txnType: TxnType) =>
    legacyRow(txnType, { accountId: savings, merchantRaw, merchantClean: merchantRaw, amount, counterpartyRole });
  const bought = await say('Sent money to Pat Sample', '-80.00', 'purchase', 'purchase');
  const lentRow = await say('E-TRANSFER SENT PAT', '-400.00', 'loan', 'transfer');
  const backRow = await say('Direct deposit from PAT SAMPLE', '150.00', 'repayment', 'transfer');
  for (const over of [{}, { reviewOnly: false }]) {
    await runBackfill(nightly(over));
    assert.equal((await bought.reload()).txnType, 'purchase');
    assert.equal((await lentRow.reload()).txnType, 'transfer');
    assert.equal((await backRow.reload()).txnType, 'transfer');
  }
});

test('untagging a row lets the words decide again', async () => {
  const row = await legacyRow('purchase', {
    merchantRaw: 'Sent money to Pat Sample', merchantClean: 'Sent money to Pat Sample', amount: '-80.00', counterpartyRole: 'purchase',
  });
  await row.update({ counterpartyRole: null });
  await runBackfill(nightly());
  assert.equal((await row.reload()).txnType, 'transfer');
});

test('a loan is not paired with the household\'s own movement of the same amount', async () => {
  const lentRow = await legacyRow('purchase', {
    accountId: savings, merchantRaw: 'E-TRANSFER SENT PAT', merchantClean: 'E-TRANSFER SENT PAT', amount: '-400.00', counterpartyRole: 'loan',
  });
  const own = await legacyRow('unknown', { merchantRaw: 'ZZQ CREDIT', merchantClean: 'ZZQ CREDIT', amount: '400.00' });
  await runBackfill(nightly());
  assert.equal((await lentRow.reload()).linkedTransactionId, null);
  assert.equal((await own.reload()).linkedTransactionId, null);
});
