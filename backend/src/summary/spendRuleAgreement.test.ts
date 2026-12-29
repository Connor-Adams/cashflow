/**
 * Every figure called spend reads the same rows the same way: the dashboard,
 * budgets, Sankey, the monthly reports, the savings rate, a merchant's page and
 * the reporting API. Each of them loads its own rows and calls the classifier
 * itself, so one that forgets an input drifts from the rest without failing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateSpendByCategory } from '../budgets/budgetSpendMath';
import { summarizeReportingCashflow } from '../reporting/cashflowTotals';
import type { ItemAllocationContext } from './loadItemAllocations';
import { aggregateDashboard, type AccountRow, type SummaryTxnRow } from './aggregateDashboard';
import { aggregateMonthly } from './aggregateMonthly';
import { aggregateSankey } from './aggregateSankey';
import { explainMonth } from './explainMonth';
import { lifestyleInflation } from './lifestyleInflation';
import { aggregateMerchantTimeline } from './merchantTimeline';
import { savingsRate } from './savingsRate';

const accounts = new Map<number, AccountRow>([
  [1, { id: 1, name: 'Chequing', shortCode: null, accountType: 'checking' }],
  [2, { id: 2, name: 'Card', shortCode: null, accountType: 'credit_card' }],
]);
const typeById = new Map([...accounts.values()].map((a) => [a.id, a.accountType]));

type Seed = Partial<SummaryTxnRow> & Pick<SummaryTxnRow, 'accountId' | 'amount' | 'txnType'>;
const seeds: Seed[] = [
  { accountId: 2, amount: '-100.00', txnType: 'purchase' },
  { accountId: 2, amount: '20.00', txnType: 'refund' },
  { accountId: 1, amount: '3000.00', txnType: 'income' },
  { accountId: 1, amount: '-900.00', txnType: 'transfer' },
  { accountId: 1, amount: '-50.00', txnType: 'payment' },
  // The bank words both like an ordinary e-transfer; only the tag tells.
  { accountId: 1, amount: '-500.00', txnType: 'purchase', counterpartyRole: 'loan' },
  { accountId: 1, amount: '300.00', txnType: 'income', counterpartyRole: 'repayment' },
];
const rows = seeds.map((s, i) => ({
  id: i + 1, date: '2027-03-10', currency: 'CAD', finalCategory: 'Shopping', finalCategoryId: null, finalBusiness: false,
  finalSplitType: 'me', merchantRaw: 'Corner', merchantClean: 'Corner', merchantCanonical: null, reviewFlag: false,
  businessAmount: '0', transferPurpose: null, isRecurring: false, receiptCount: 1, counterpartyRole: null,
  ...s,
  accountType: typeById.get(s.accountId) ?? null,
}));
const months = ['2027-02', '2027-03'];

test('a loan to a person and its repayment are left out everywhere, and the figures agree', () => {
  const dash = aggregateDashboard(rows, accounts).metricsByCurrency.get('CAD');
  assert.deepEqual([dash?.totalSpend, dash?.netSpend, dash?.totalIncome], [100, 80, 3000], 'dashboard');

  const budget = [...aggregateSpendByCategory(rows).values()].reduce((s, c) => s + c.spent, 0);
  assert.equal(budget, 100, 'budgets');

  const api = summarizeReportingCashflow(rows);
  assert.deepEqual([api.totalSpend, api.totalIncome], [100, 3000], 'reporting API');

  assert.equal(aggregateMonthly(rows, typeById).points[0].sumAmount, -80, 'monthly');

  const sankey = aggregateSankey(rows, 'CAD', {});
  assert.deepEqual([sankey.totalSpend, sankey.totalIncome], [80, 3000], 'sankey');

  const [explained] = explainMonth({
    month: '2027-03', currency: null, currentTxns: rows, previousTxns: [], subscriptions: [],
  }).monthOverMonth;
  assert.deepEqual([explained.currentSpend, explained.currentIncome], [80, 3000], 'explain this month');

  const lifestyle = lifestyleInflation({ months, currency: null, transactions: rows }).byCurrency[0].series[1];
  assert.deepEqual([lifestyle.spend, lifestyle.income], [80, 3000], 'lifestyle');

  const savings = savingsRate({ months, currency: null, transactions: rows }).byCurrency[0].series[1];
  assert.deepEqual([savings.spending, savings.income], [100, 3000], 'savings rate');

  const merchant = aggregateMerchantTimeline(rows).totals;
  assert.deepEqual([merchant.totalSpend, merchant.netSpend, merchant.totalIncome], [100, 80, 3000], 'merchant page');
});

test('a discount line lowers a budget as it lowered the charge', () => {
  const item = {
    unitPrice: null, quantity: 1, categoryOverride: null, categoryOverrideId: null,
    businessUsePercent: null, businessUseOverride: null, inferredCategoryId: null,
  };
  const ctx: ItemAllocationContext = {
    linksByTxn: new Map([[1, [{ externalOrderId: 9, linkedAmount: null }]]]),
    ordersById: new Map([[9, { id: 9, subtotal: null, tax: null, shipping: null, total: '100.00', currency: 'CAD' }]]),
    itemsByOrder: new Map([[9, [
      { id: 1, totalPrice: '130.00', inferredCategory: 'Food', ...item },
      { id: 2, totalPrice: '-30.00', inferredCategory: 'Other', ...item },
    ]]]),
  };
  const spent = aggregateSpendByCategory([rows[0]], ctx);
  assert.equal([...spent.values()].reduce((s, c) => s + c.spent, 0), 100);
});
