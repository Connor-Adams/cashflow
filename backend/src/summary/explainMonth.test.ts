/**
 * Unit tests for the pure "explain this month" aggregator (Cashflow #225).
 *
 * Integration coverage (HTTP route, household isolation, optional AI summary
 * degradation) lives in test/integration/explainMonth.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  explainMonth,
  previousMonth,
  monthBounds,
  type ExplainMonthSubRow,
  type ExplainMonthTxnRow,
} from './explainMonth';

function txn(overrides: Partial<ExplainMonthTxnRow> = {}): ExplainMonthTxnRow {
  return {
    id: 1,
    date: '2026-05-15',
    currency: 'CAD',
    amount: '-25.00',
    finalCategory: 'Groceries',
    finalBusiness: false,
    merchantClean: 'Loblaws',
    merchantRaw: 'LOBLAWS #1234',
    reviewFlag: false,
    receiptCount: 0,
    txnType: null,
    ...overrides,
  };
}

function sub(overrides: Partial<ExplainMonthSubRow> = {}): ExplainMonthSubRow {
  return {
    id: 1,
    merchantName: 'Netflix',
    currency: 'CAD',
    amount: 15.99,
    cadence: 'monthly',
    annualizedCost: 191.88,
    status: 'active',
    priceChangeDetected: false,
    category: 'Streaming',
    lastChargeDate: '2026-05-10',
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

test('previousMonth handles January rollover', () => {
  assert.equal(previousMonth('2026-01'), '2025-12');
  assert.equal(previousMonth('2026-05'), '2026-04');
  assert.equal(previousMonth('2026-12'), '2026-11');
});

test('previousMonth returns input unchanged for malformed inputs', () => {
  assert.equal(previousMonth('not-a-month'), 'not-a-month');
});

test('monthBounds returns first-and-last day, accounting for varying month lengths', () => {
  assert.deepEqual(monthBounds('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
  // 2024 was a leap year.
  assert.deepEqual(monthBounds('2024-02'), { from: '2024-02-01', to: '2024-02-29' });
  assert.deepEqual(monthBounds('2026-05'), { from: '2026-05-01', to: '2026-05-31' });
});

test('explainMonth returns empty result when no transactions present', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  assert.equal(result.month, '2026-05');
  assert.equal(result.previousMonth, '2026-04');
  assert.deepEqual(result.monthOverMonth, []);
  assert.deepEqual(result.findings, []);
  assert.equal(result.aiSummary, null);
});

test('monthOverMonth: a refund-text credit nets spend instead of counting as income', () => {
  // Untyped positive whose text says "refund" — the dashboard's
  // classifyPositiveAmount routes it to credits (netted against spend), never
  // to income. Net is unchanged: -100 spend + 50 credit = -50.
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-100', finalCategory: 'Groceries' }),
      txn({ id: 2, amount: '50', finalCategory: 'Refund' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  assert.equal(cad!.currentSpend, 50);
  assert.equal(cad!.currentIncome, 0);
  assert.equal(cad!.netCurrent, -50);
});

test('monthOverMonth: byCategory captures MoM deltas in sorted order', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-200', finalCategory: 'Groceries' }),
      txn({ id: 2, amount: '-50', finalCategory: 'Coffee' }),
    ],
    previousTxns: [
      txn({ id: 11, date: '2026-04-10', amount: '-100', finalCategory: 'Groceries' }),
      txn({ id: 12, date: '2026-04-12', amount: '-150', finalCategory: 'Coffee' }),
    ],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  // Categories are net spend, the same sign as the currentSpend headline:
  // Groceries 100 -> 200 is +100, Coffee 150 -> 50 is -100.
  const groc = cad!.byCategory.find((c) => c.category === 'Groceries');
  assert.ok(groc);
  assert.equal(groc!.current, 200);
  assert.equal(groc!.previous, 100);
  assert.equal(groc!.delta, 100);
  assert.equal(groc!.deltaPct, 100);
  const coffee = cad!.byCategory.find((c) => c.category === 'Coffee');
  assert.ok(coffee);
  assert.equal(coffee!.delta, -100);
  assert.equal(
    cad!.byCategory.reduce((sum, c) => sum + c.delta, 0),
    cad!.spendDelta,
    'the categories decompose the headline spend change',
  );
});

test('explainMonth emits spend_change findings for top movers', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-300', finalCategory: 'Groceries' }),
    ],
    previousTxns: [
      txn({ id: 11, date: '2026-04-10', amount: '-100', finalCategory: 'Groceries' }),
    ],
    subscriptions: [],
    currency: null,
  });
  const spendChanges = result.findings.filter((f) => f.kind === 'spend_change');
  assert.equal(spendChanges.length, 1);
  const f = spendChanges[0];
  assert.equal(f.currency, 'CAD');
  assert.equal(f.title, 'Groceries up 200.00 CAD');
  assert.equal(f.summary, 'Groceries moved from 100.00 to 300.00 CAD (200% up).');
  // Positive = spent more, agreeing with the title and the headline spendDelta.
  assert.equal(f.monthlyImpact, 200);
  assert.equal(result.monthOverMonth[0].spendDelta, 200);
  assert.equal(f.severity, 'high'); // spend tripled against last month's 100
  assert.equal(f.transactionFilter.category, 'Groceries');
  assert.equal(f.transactionFilter.dateFrom, '2026-05-01');
  assert.equal(f.transactionFilter.dateTo, '2026-05-31');
});

test('explainMonth reports a cut in category spend as down', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [txn({ id: 1, amount: '-100', finalCategory: 'Dining' })],
    previousTxns: [
      txn({ id: 11, date: '2026-04-10', amount: '-400', finalCategory: 'Dining' }),
    ],
    subscriptions: [],
    currency: null,
  });
  const f = result.findings.find((x) => x.kind === 'spend_change');
  assert.ok(f);
  assert.equal(f!.title, 'Dining down 300.00 CAD');
  assert.equal(f!.summary, 'Dining moved from 400.00 to 100.00 CAD (75% down).');
  assert.equal(f!.monthlyImpact, -300);
});

test('a change in uncategorized spend links to the uncategorized rows', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [txn({ id: 1, amount: '-400', finalCategory: null })],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const f = result.findings.find((x) => x.kind === 'spend_change');
  assert.equal(f!.transactionFilter.category, '(uncategorized)');
});

test('explainMonth respects spendChangeLimit', () => {
  const cats = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const currentTxns = cats.map((c, i) =>
    txn({ id: i + 1, amount: `-${(i + 1) * 10}`, finalCategory: c }),
  );
  const result = explainMonth({
    month: '2026-05',
    currentTxns,
    previousTxns: [],
    subscriptions: [],
    currency: null,
    spendChangeLimit: 3,
  });
  const spendChanges = result.findings.filter((f) => f.kind === 'spend_change');
  assert.equal(spendChanges.length, 3);
});

test('explainMonth emits missing_receipt finding for big-ticket spend with no receipt', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-200', merchantClean: 'Best Buy', receiptCount: 0 }),
      txn({ id: 2, amount: '-15', merchantClean: 'Starbucks', receiptCount: 0 }),
      txn({ id: 3, amount: '-500', merchantClean: 'Apple', receiptCount: 1 }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const missing = result.findings.filter((f) => f.kind === 'missing_receipt');
  assert.equal(missing.length, 1);
  assert.equal(missing[0].supportingTransactionIds[0], 1);
  assert.equal(missing[0].transactionFilter.merchant, 'Best Buy');
});

test('explainMonth missingReceiptThreshold override is respected', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-30', merchantClean: 'Best Buy', receiptCount: 0 }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
    missingReceiptThreshold: 25,
  });
  const missing = result.findings.filter((f) => f.kind === 'missing_receipt');
  assert.equal(missing.length, 1);
});

test('explainMonth emits subscription_change for new subscription this month', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [],
    previousTxns: [],
    subscriptions: [
      sub({
        id: 7,
        merchantName: 'Acme SaaS',
        amount: 10,
        annualizedCost: 120,
        createdAt: '2026-05-15T12:00:00Z',
        updatedAt: '2026-05-15T12:00:00Z',
      }),
    ],
    currency: null,
  });
  const subs = result.findings.filter((f) => f.kind === 'subscription_change');
  assert.equal(subs.length, 1);
  assert.match(subs[0].title, /Acme SaaS.*new this month/);
  // Positive = spent more: a new $10/mo subscription adds $10.
  assert.equal(subs[0].monthlyImpact, 10);
});

test('explainMonth emits subscription_change for cancellation this month', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [],
    previousTxns: [],
    subscriptions: [
      sub({
        id: 3,
        merchantName: 'Old SaaS',
        amount: 12,
        annualizedCost: 144,
        status: 'cancelled',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2026-05-10T00:00:00Z',
      }),
    ],
    currency: null,
  });
  const subs = result.findings.filter((f) => f.kind === 'subscription_change');
  assert.equal(subs.length, 1);
  assert.match(subs[0].title, /Old SaaS.*cancelled this month/);
  // Negative = spent less: cancelling a $12/mo subscription saves $12.
  assert.equal(subs[0].monthlyImpact, -12);
});

test('explainMonth emits subscription_change for price increase detected this month', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [],
    previousTxns: [],
    subscriptions: [
      sub({
        id: 9,
        merchantName: 'Netflix',
        amount: 18.99,
        annualizedCost: 227.88,
        priceChangeDetected: true,
        lastChargeDate: '2026-05-05',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2026-05-05T00:00:00Z',
      }),
    ],
    currency: null,
  });
  const subs = result.findings.filter((f) => f.kind === 'subscription_change');
  assert.equal(subs.length, 1);
  assert.match(subs[0].summary, /price changed/);
});

test('explainMonth skips subscription_change when nothing changed this month', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [],
    previousTxns: [],
    subscriptions: [
      sub({
        id: 1,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        lastChargeDate: '2026-05-10', // active charge, but not new/cancelled/price-up
      }),
    ],
    currency: null,
  });
  const subs = result.findings.filter((f) => f.kind === 'subscription_change');
  assert.equal(subs.length, 0);
});

test('explainMonth emits review_needed aggregate per currency', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-30', reviewFlag: true, currency: 'CAD' }),
      txn({ id: 2, amount: '-50', reviewFlag: true, currency: 'CAD' }),
      txn({ id: 3, amount: '-20', reviewFlag: true, currency: 'USD' }),
      txn({ id: 4, amount: '-10', reviewFlag: false, currency: 'CAD' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const reviews = result.findings.filter((f) => f.kind === 'review_needed');
  assert.equal(reviews.length, 2);
  const cad = reviews.find((r) => r.currency === 'CAD');
  assert.ok(cad);
  assert.equal(cad!.supportingTransactionIds.length, 2);
  assert.equal(cad!.meta.count, 2);
  assert.equal(cad!.transactionFilter.reviewFlag, true);
});

test('explainMonth currency filter applies to monthOverMonth and findings', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-100', currency: 'CAD' }),
      txn({ id: 2, amount: '-200', currency: 'USD' }),
    ],
    previousTxns: [
      txn({ id: 11, date: '2026-04-10', amount: '-50', currency: 'CAD' }),
      txn({ id: 12, date: '2026-04-10', amount: '-30', currency: 'USD' }),
    ],
    subscriptions: [],
    currency: 'CAD',
  });
  assert.equal(result.monthOverMonth.length, 1);
  assert.equal(result.monthOverMonth[0].currency, 'CAD');
  for (const f of result.findings) {
    assert.equal(f.currency, 'CAD');
  }
});

test('explainMonth emits business_summary with delta', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-300', finalBusiness: true, finalCategory: 'Office' }),
    ],
    previousTxns: [
      txn({ id: 11, date: '2026-04-10', amount: '-100', finalBusiness: true, finalCategory: 'Office' }),
    ],
    subscriptions: [],
    currency: null,
  });
  const biz = result.findings.find((f) => f.kind === 'business_summary');
  assert.ok(biz);
  // business spend went from 100 to 300 → delta +200 ⇒ medium severity
  assert.equal(biz!.monthlyImpact, 200);
  assert.equal(biz!.severity, 'medium');
  assert.equal(biz!.transactionFilter.businessOnly, true);
});

test('explainMonth: transfers and card payments are neither business spend nor missing receipts', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-300', finalBusiness: true, txnType: 'purchase', merchantClean: 'Staples' }),
      txn({ id: 2, amount: '-8000', finalBusiness: true, txnType: 'transfer', merchantClean: 'To savings' }),
      txn({ id: 3, amount: '-5000', finalBusiness: true, txnType: 'payment', merchantClean: 'Visa payment' }),
      txn({ id: 4, amount: '-900', finalBusiness: true, txnType: 'purchase', accountType: 'investment', merchantClean: 'Buy XEQT' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const missing = result.findings.filter((f) => f.kind === 'missing_receipt');
  assert.deepEqual(missing.map((f) => f.supportingTransactionIds), [[1]]);
  const biz = result.findings.find((f) => f.kind === 'business_summary');
  assert.ok(biz);
  assert.equal(biz!.meta.currentSpend, 300);
  assert.equal(biz!.meta.currentCount, 1);
  assert.equal(result.monthOverMonth[0].currentSpend, 300, 'agrees with the headline');
});

test('explainMonth: a business refund nets against business spend, a deposit does not', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-500', finalBusiness: true, txnType: 'purchase' }),
      txn({ id: 2, amount: '200', finalBusiness: true, txnType: 'refund' }),
      txn({ id: 3, amount: '4000', finalBusiness: true, txnType: 'income' }),
      txn({ id: 4, amount: '1000', finalBusiness: true, txnType: 'transfer' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const biz = result.findings.find((f) => f.kind === 'business_summary');
  assert.ok(biz);
  assert.equal(biz!.meta.currentSpend, 300);
  assert.equal(biz!.title, 'Business spend up: 300.00 CAD');
});

test('explainMonth aiSummary defaults to null (the route fills it in)', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [txn()],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  assert.equal(result.aiSummary, null);
});

test('tallyByCurrency excludes non-spend txnTypes (transfer, investment, payment)', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-50', finalCategory: 'Groceries', txnType: null }),
      txn({ id: 2, amount: '-685000', finalCategory: 'Transfer', txnType: 'transfer' }),
      txn({ id: 3, amount: '-97000', finalCategory: 'Investment', txnType: 'investment' }),
      txn({ id: 4, amount: '-131000', finalCategory: 'Payment', txnType: 'payment' }),
      txn({ id: 5, amount: '-200', finalCategory: 'Dining', txnType: 'refund' }),
      txn({ id: 6, amount: '-75', finalCategory: 'Coffee', txnType: 'reward' }),
      txn({ id: 7, amount: '-100', finalCategory: 'Shopping', txnType: 'purchase' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  // Only txnType=null ($50) and txnType='purchase' ($100) count as spend.
  // transfer, investment, payment, refund, reward are all non-spend.
  assert.equal(cad!.currentSpend, 150);
  assert.equal(cad!.currentIncome, 0);
});

test('tallyByCurrency counts typed income (txnType=income) toward income totals', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '10000', finalCategory: null, txnType: 'income' }),
      txn({ id: 2, amount: '-2500', finalCategory: 'Groceries', txnType: 'purchase' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  assert.equal(cad!.currentIncome, 10000, 'a paycheck typed income must count as income');
  assert.equal(cad!.currentSpend, 2500);
  assert.equal(cad!.netCurrent, 7500);
  // Income is not category data (matches /summary/monthly's income peel) —
  // it must not inflate the (uncategorized) bucket or spend_change findings.
  const uncat = cad!.byCategory.find((c) => c.category === '(uncategorized)');
  assert.equal(uncat, undefined);
});

test('tallyByCurrency nets positive refunds/rewards against spend, never as income', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-100', finalCategory: 'Dining', txnType: 'purchase' }),
      txn({ id: 2, amount: '40', finalCategory: 'Dining', txnType: 'refund' }),
      txn({ id: 3, amount: '10', finalCategory: 'Coffee', txnType: 'reward' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  // Dashboard parity: only txnType='income' is income; refunds/rewards are
  // credits that reduce net spend (100 - 40 - 10).
  assert.equal(cad!.currentIncome, 0);
  assert.equal(cad!.currentSpend, 50);
  assert.equal(cad!.netCurrent, -50);
  const dining = cad!.byCategory.find((c) => c.category === 'Dining');
  assert.ok(dining);
  assert.equal(dining!.current, 60, 'refund nets against the category spend');
});

test('tallyByCurrency excludes positive money-movement legs from income', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      // Card-side leg of a statement payment, transfer-in, brokerage flows —
      // none of these are income.
      txn({ id: 1, amount: '3000', finalCategory: null, txnType: 'payment' }),
      txn({ id: 2, amount: '685000', finalCategory: null, txnType: 'transfer' }),
      txn({ id: 3, amount: '300', finalCategory: null, txnType: 'dividend' }),
      txn({ id: 4, amount: '97000', finalCategory: null, txnType: 'investment' }),
      txn({ id: 5, amount: '-20', finalCategory: 'Coffee', txnType: 'purchase' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  assert.equal(cad!.currentIncome, 0);
  assert.equal(cad!.currentSpend, 20);
});

test('tallyByCurrency: an untyped deposit is neither income nor category data', () => {
  // The dashboard routes an unsignaled positive (txnType unknown/purchase/null,
  // no refund or payment text) to 'skip'.
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '4000', finalCategory: null, txnType: 'unknown', merchantRaw: 'MOBILE DEPOSIT', merchantClean: 'Mobile Deposit' }),
      txn({ id: 2, amount: '900', finalCategory: null, txnType: null, merchantRaw: 'DEPOSIT', merchantClean: 'Deposit' }),
      txn({ id: 3, amount: '2500', finalCategory: null, txnType: 'income', merchantRaw: 'PAYROLL', merchantClean: 'Payroll' }),
      txn({ id: 4, amount: '-30', finalCategory: 'Coffee', txnType: 'purchase' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  assert.equal(cad!.currentIncome, 2500);
  assert.equal(cad!.currentSpend, 30);
  assert.equal(cad!.byCategory.find((c) => c.category === '(uncategorized)'), undefined);
});

test('tallyByCurrency: a negative row on an investment account is not spend', () => {
  // isNonSpend treats any outflow on an investment account as money movement;
  // explainMonth used to pass accountType: null and miss it.
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-5000', finalCategory: 'Shopping', txnType: 'purchase', accountType: 'investment' }),
      txn({ id: 2, amount: '-40', finalCategory: 'Shopping', txnType: 'purchase', accountType: 'credit' }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const cad = result.monthOverMonth.find((m) => m.currency === 'CAD');
  assert.ok(cad);
  assert.equal(cad!.currentSpend, 40);
  assert.equal(cad!.byCategory.find((c) => c.category === 'Shopping')!.current, 40);
});

test('explainMonth: missing_receipt sorts by amount desc', () => {
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [
      txn({ id: 1, amount: '-75', merchantClean: 'A', receiptCount: 0 }),
      txn({ id: 2, amount: '-200', merchantClean: 'B', receiptCount: 0 }),
      txn({ id: 3, amount: '-100', merchantClean: 'C', receiptCount: 0 }),
    ],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
  const missing = result.findings.filter((f) => f.kind === 'missing_receipt');
  assert.equal(missing.length, 3);
  assert.equal(missing[0].supportingTransactionIds[0], 2); // 200 first
  assert.equal(missing[1].supportingTransactionIds[0], 3); // 100 next
  assert.equal(missing[2].supportingTransactionIds[0], 1); // 75 last
});
