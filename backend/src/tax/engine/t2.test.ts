import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D } from '../util/decimal';
import { buildT2 } from './t2';
import { ratesFor } from './brackets';
import type { BusinessIncomeItem, CorpTaxYearFacts } from './types';

// "Flagged" is a personal services business (ITA s.125(7)): an incorporated
// employee's income, taxed at the full rate with no SBD, the s.123.5 5%
// additional tax and every expense but the employee's remuneration denied
// (s.18(1)(p)). "Unflagged" is an ordinary active business.

const r = ratesFor(2026);

const revenue = (amount: string, source = 'client'): BusinessIncomeItem =>
  ({ source, amount: D(amount), cadAmount: D(amount), side: 'revenue' });
const expense = (amount: string, source = 'vendor'): BusinessIncomeItem =>
  ({ source, amount: D(amount), cadAmount: D(amount), side: 'expense' });

function facts(over: Partial<CorpTaxYearFacts> = {}): CorpTaxYearFacts {
  return {
    fiscalYear: { startDate: '2026-01-01', endDate: '2026-12-31' },
    jurisdiction: 'CA-ON',
    // 150,000 of fees, 20,000 of ordinary business expenses.
    activeBusinessIncome: [revenue('150000'), expense('-20000')],
    investmentIncome: { interest: [], eligibleDividends: [], nonEligibleDividends: [], rentNet: [] },
    capitalGainEvents: [],
    dividendsPaid: [],
    salaryPaid: D('60000'),
    carryforwards: {
      grip: D('0'), cda: D('0'), erdtoh: D('0'), nerdtoh: D('0'),
      nonCapLoss: D('0'), netCapitalLoss: D('0'),
    },
    ...over,
  };
}

const lineAmount = (ret: ReturnType<typeof buildT2>, code: string) =>
  ret.lines.find((l) => l.code === code)?.amount.toFixed(2);

test('PSB rates: 33% federal (38 − 10 abatement + 5 s.123.5) and 11.5% Ontario, 2024-2027', () => {
  for (const year of [2024, 2025, 2026, 2027]) {
    const t = ratesFor(year);
    assert.equal(t.corpPsbRateFederal.toFixed(4), '0.3300', `${year} federal`);
    assert.equal(t.corpPsbRateOntario.toFixed(4), '0.1150', `${year} Ontario`);
  }
});

test('unflagged: salary is deducted once, and what is left keeps the small business deduction', () => {
  const ret = buildT2(facts(), r);

  // 150,000 revenue − 20,000 expenses − 60,000 salary.
  assert.equal(lineAmount(ret, 'L300'), '130000.00');
  assert.equal(lineAmount(ret, 'L300S'), '60000.00');
  assert.equal(ret.totals.activeBusinessIncome.toFixed(2), '70000.00');
  assert.equal(ret.totals.sbdEligibleIncome.toFixed(2), '70000.00');
  assert.equal(ret.totals.taxableIncome.toFixed(2), '70000.00');
  assert.equal(ret.totals.personalServicesBusinessIncome.toFixed(2), '0.00');
  assert.equal(ret.totals.federalTax.toFixed(2), '6300.00');   // 70,000 × 9%
  // 70,000 × (181 × 3.2% + 184 × 2.2%) / 365 — Ontario's 2026-07-01 cut, day-weighted
  assert.equal(ret.totals.provincialTax.toFixed(2), '1887.12');
  assert.equal(lineAmount(ret, 'L432'), undefined, 'no PSB line');
  assert.ok(!ret.warnings.some((w) => /personal services business/i.test(w)));
});

test('unflagged: salary comes off before the small business limit is applied', () => {
  const ret = buildT2(facts({ activeBusinessIncome: [revenue('600000')], salaryPaid: D('150000') }), r);
  assert.equal(ret.totals.sbdEligibleIncome.toFixed(2), '450000.00');
  assert.equal(ret.totals.generalRateIncome.toFixed(2), '0.00');
  assert.equal(ret.totals.gripEnding.toFixed(2), '0.00');
});

test('unflagged: salary above net revenue is a loss that offsets investment income, never negative tax', () => {
  const ret = buildT2(facts({
    activeBusinessIncome: [revenue('50000')],
    salaryPaid: D('60000'),
    investmentIncome: {
      interest: [{ source: 'bank', amount: D('30000'), cadAmount: D('30000') }],
      eligibleDividends: [], nonEligibleDividends: [], rentNet: [],
    },
  }), r);
  assert.equal(ret.totals.activeBusinessIncome.toFixed(2), '-10000.00');
  assert.equal(ret.totals.taxableIncome.toFixed(2), '20000.00');
  assert.equal(ret.totals.federalTax.toFixed(2), '7740.00');    // 20,000 × 38.7% (all investment)
  assert.equal(ret.totals.provincialTax.toFixed(2), '2300.00'); // 20,000 × 11.5%
});

test('unflagged: with no salary there is no salary line', () => {
  const ret = buildT2(facts({ salaryPaid: D('0') }), r);
  assert.equal(lineAmount(ret, 'L300S'), undefined);
  assert.equal(ret.totals.activeBusinessIncome.toFixed(2), '130000.00');
});

test('flagged: no SBD, expenses denied, salary deducted, taxed at 33% + 11.5%', () => {
  const ret = buildT2(facts({ personalServicesBusiness: true }), r);

  // 150,000 revenue − 60,000 salary; the 20,000 of expenses is denied.
  assert.equal(lineAmount(ret, 'L18P'), '20000.00');
  assert.equal(lineAmount(ret, 'L18PS'), '60000.00');
  assert.equal(lineAmount(ret, 'L432'), '90000.00');
  assert.equal(ret.totals.personalServicesBusinessIncome.toFixed(2), '90000.00');
  assert.equal(ret.totals.sbdEligibleIncome.toFixed(2), '0.00');
  assert.equal(ret.totals.generalRateIncome.toFixed(2), '0.00');
  assert.equal(ret.totals.taxableIncome.toFixed(2), '90000.00');
  assert.equal(ret.totals.federalTax.toFixed(2), '29700.00');    // 90,000 × 33%
  assert.equal(ret.totals.provincialTax.toFixed(2), '10350.00'); // 90,000 × 11.5%
  assert.equal(ret.totals.netTaxPayable.toFixed(2), '40050.00'); // 44.5%
  assert.ok(ret.warnings.some((w) => /personal services business/i.test(w) && /18\(1\)\(p\)/.test(w)));
});

test('flagged: PSB income is full-rate income, so it feeds GRIP at 0.72', () => {
  const ret = buildT2(facts({ personalServicesBusiness: true }), r);
  assert.equal(lineAmount(ret, 'L500'), '64800.00'); // 90,000 × 0.72
  assert.equal(ret.totals.gripEnding.toFixed(2), '64800.00');

  const unflagged = buildT2(facts(), r);
  assert.equal(unflagged.totals.gripEnding.toFixed(2), '0.00', 'SBD income adds nothing to GRIP');
});

test('flagged: a refund on the expense side nets the denied amount, not revenue', () => {
  const ret = buildT2(facts({
    personalServicesBusiness: true,
    activeBusinessIncome: [revenue('150000'), expense('-20000'), expense('5000', 'vendor refund')],
  }), r);
  assert.equal(lineAmount(ret, 'L18P'), '15000.00');
  assert.equal(lineAmount(ret, 'L432'), '90000.00', '150,000 − 60,000 either way');
});

test('flagged: untagged rows fall back to their sign', () => {
  const ret = buildT2(facts({
    personalServicesBusiness: true,
    activeBusinessIncome: [
      { source: 'override', amount: D('150000'), cadAmount: D('150000') },
      { source: 'override cost', amount: D('-20000'), cadAmount: D('-20000') },
    ],
  }), r);
  assert.equal(lineAmount(ret, 'L18P'), '20000.00');
  assert.equal(lineAmount(ret, 'L432'), '90000.00');
});

test('flagged: loss carryforwards reduce PSB income; investment income keeps its own rate', () => {
  const ret = buildT2(facts({
    personalServicesBusiness: true,
    investmentIncome: {
      interest: [{ source: 'bank', amount: D('10000'), cadAmount: D('10000') }],
      eligibleDividends: [], nonEligibleDividends: [], rentNet: [],
    },
    carryforwards: {
      grip: D('0'), cda: D('0'), erdtoh: D('0'), nerdtoh: D('0'),
      nonCapLoss: D('30000'), netCapitalLoss: D('0'),
    },
  }), r);
  // Taxable income 90,000 + 10,000 − 30,000 = 70,000: 10,000 investment, 60,000 PSB.
  assert.equal(ret.totals.taxableIncome.toFixed(2), '70000.00');
  assert.equal(ret.totals.federalTax.toFixed(2), '23670.00');   // 60,000 × 33% + 10,000 × 38.7%
  assert.equal(ret.totals.provincialTax.toFixed(2), '8050.00'); // 70,000 × 11.5%
  assert.equal(lineAmount(ret, 'L500'), '43200.00');            // 60,000 × 0.72
});

test('flagged: salary above net revenue leaves no PSB tax', () => {
  const ret = buildT2(facts({ personalServicesBusiness: true, salaryPaid: D('200000') }), r);
  assert.equal(lineAmount(ret, 'L432'), '-50000.00'); // 150,000 − 200,000
  assert.equal(ret.totals.taxableIncome.toFixed(2), '0.00');
  assert.equal(ret.totals.netTaxPayable.toFixed(2), '0.00');
});

// ---------------------------------------------------------------------------
// Loss balances carried to the next year: opening − used + new.
// ---------------------------------------------------------------------------

const opening = (over: Partial<CorpTaxYearFacts['carryforwards']>) => ({
  grip: D('0'), cda: D('0'), erdtoh: D('0'), nerdtoh: D('0'),
  nonCapLoss: D('0'), netCapitalLoss: D('0'), ...over,
});

test('a non-capital loss is carried forward only as far as this year did not use it', () => {
  const year = (revenueAmount: string) => buildT2(facts({
    activeBusinessIncome: [revenue(revenueAmount)], salaryPaid: D('0'),
    carryforwards: opening({ nonCapLoss: D('60000') }),
  }), r);
  const partly = year('45000');
  assert.equal(partly.totals.taxableIncome.toFixed(2), '0.00');
  assert.equal(partly.totals.nonCapLossEnding.toFixed(2), '15000.00');
  const fully = year('100000');
  assert.equal(fully.totals.taxableIncome.toFixed(2), '40000.00');
  assert.equal(fully.totals.nonCapLossEnding.toFixed(2), '0.00');
});

test('a loss year adds what investment income did not absorb', () => {
  const ret = buildT2(facts({
    activeBusinessIncome: [revenue('50000')], salaryPaid: D('90000'),
    investmentIncome: {
      interest: [{ source: 'bank', amount: D('10000'), cadAmount: D('10000') }],
      eligibleDividends: [], nonEligibleDividends: [], rentNet: [],
    },
    carryforwards: opening({ nonCapLoss: D('5000') }),
  }), r);
  assert.equal(ret.totals.taxableIncome.toFixed(2), '0.00');
  assert.equal(ret.totals.nonCapLossEnding.toFixed(2), '35000.00'); // 5,000 + (90,000 − 50,000 − 10,000)
});

test('net capital losses are used against gains only, and a losing year adds to them', () => {
  const event = (proceeds: string, acb: string) => ({
    source: 'sell', securityId: 1, proceeds: D(proceeds), acb: D(acb), outlays: D('0'), date: '2026-06-01',
  });
  const gain = buildT2(facts({
    capitalGainEvents: [event('10000', '6000')], carryforwards: opening({ netCapitalLoss: D('5000') }),
  }), r);
  assert.equal(gain.totals.netCapitalLossEnding.toFixed(2), '3000.00'); // 5,000 − 4,000 × 50%
  const loss = buildT2(facts({
    capitalGainEvents: [event('6000', '10000')], carryforwards: opening({ netCapitalLoss: D('5000') }),
  }), r);
  assert.equal(loss.totals.netCapitalLossEnding.toFixed(2), '7000.00');
  assert.equal(loss.totals.taxableIncome.toFixed(2), '70000.00', 'a capital loss never reduces business income');
});
