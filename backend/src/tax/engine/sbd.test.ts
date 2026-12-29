import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D } from '../util/decimal';
import { sbdEligibleIncome, ontarioSbdRate } from './sbd';
import { buildT2 } from './t2';
import type { CorpTaxYearFacts } from './types';
import { ratesFor } from './brackets';

const r = ratesFor(2024);

test('SBD: ABI $300k, no AAII — all income eligible for SBD', () => {
  const result = sbdEligibleIncome(D('300000'), D('0'), r);
  assert.equal(result.limit.toFixed(2), '500000.00');
  assert.equal(result.eligible.toFixed(2), '300000.00');
  assert.equal(result.generalRate.toFixed(2), '0.00');
});

test('SBD: ABI $600k, no AAII — $500k SBD + $100k general', () => {
  const result = sbdEligibleIncome(D('600000'), D('0'), r);
  assert.equal(result.limit.toFixed(2), '500000.00');
  assert.equal(result.eligible.toFixed(2), '500000.00');
  assert.equal(result.generalRate.toFixed(2), '100000.00');
});

test('SBD: AAII $50k — exactly at threshold, no grind', () => {
  const result = sbdEligibleIncome(D('500000'), D('50000'), r);
  // grind = max(0, 50000 - 50000) × 5 = 0; limit = 500000
  assert.equal(result.limit.toFixed(2), '500000.00');
  assert.equal(result.eligible.toFixed(2), '500000.00');
  assert.equal(result.generalRate.toFixed(2), '0.00');
});

test('SBD: AAII $100k — $250k grind', () => {
  const result = sbdEligibleIncome(D('500000'), D('100000'), r);
  // grind = (100000 - 50000) × 5 = 250000; limit = 500000 - 250000 = 250000
  assert.equal(result.limit.toFixed(2), '250000.00');
  assert.equal(result.eligible.toFixed(2), '250000.00');
  assert.equal(result.generalRate.toFixed(2), '250000.00');
});

test('SBD: AAII $150k — full grind (limit $0)', () => {
  const result = sbdEligibleIncome(D('400000'), D('150000'), r);
  // grind = (150000 - 50000) × 5 = 500000; limit = max(0, 500000 - 500000) = 0
  assert.equal(result.limit.toFixed(2), '0.00');
  assert.equal(result.eligible.toFixed(2), '0.00');
  assert.equal(result.generalRate.toFixed(2), '400000.00');
});

test('SBD: AAII > $150k — limit clamped at 0, not negative', () => {
  const result = sbdEligibleIncome(D('200000'), D('200000'), r);
  // grind = (200000 - 50000) × 5 = 750000 > 500000; limit = 0
  assert.equal(result.limit.toFixed(2), '0.00');
  assert.equal(result.eligible.toFixed(2), '0.00');
  assert.equal(result.generalRate.toFixed(2), '200000.00');
});

test('SBD: ABI $400k, AAII $80k — scenario C from spec', () => {
  const result = sbdEligibleIncome(D('400000'), D('80000'), r);
  // grind = (80000 - 50000) × 5 = 150000; limit = 500000 - 150000 = 350000
  // eligible = min(400000, 350000) = 350000; general = 50000
  assert.equal(result.limit.toFixed(2), '350000.00');
  assert.equal(result.eligible.toFixed(2), '350000.00');
  assert.equal(result.generalRate.toFixed(2), '50000.00');
});

test('SBD: zero ABI', () => {
  const result = sbdEligibleIncome(D('0'), D('0'), r);
  assert.equal(result.eligible.toFixed(2), '0.00');
  assert.equal(result.generalRate.toFixed(2), '0.00');
});

// Taxation Act, 2007 (Ontario) s.31(4)(e)-(f), as amended by S.O. 2026, c. 2,
// Sch. 15: the Ontario small business rate is 3.2% for days before 2026-07-01
// and 2.2% for days after 2026-06-30, weighted by days in the taxation year.
test('ON SBD rate: fiscal year ending before 2026-07-01 pays 3.2%', () => {
  const rate = ontarioSbdRate({ startDate: '2025-07-01', endDate: '2026-06-30' }, ratesFor(2025));
  assert.equal(rate.toString(), '0.032');
});

test('ON SBD rate: Dec-31 2026 year end blends 181 days at 3.2% and 184 at 2.2%', () => {
  const rate = ontarioSbdRate({ startDate: '2026-01-01', endDate: '2026-12-31' }, ratesFor(2026));
  // (181 × 3.2% + 184 × 2.2%) / 365
  assert.equal(rate.toFixed(6), '0.026959');
});

test('ON SBD rate: fiscal year starting 2026-07-01 pays 2.2% throughout', () => {
  const rate = ontarioSbdRate({ startDate: '2026-07-01', endDate: '2027-06-30' }, ratesFor(2026));
  assert.equal(rate.toString(), '0.022');
});

test('ON SBD rate: a year starting in 2025 that ends after 2026-06-30 is prorated too', () => {
  // 2025-08-01..2026-07-31: 365 days, 31 of them after 2026-06-30.
  const rate = ontarioSbdRate({ startDate: '2025-08-01', endDate: '2026-07-31' }, ratesFor(2025));
  assert.equal(rate.toFixed(6), D('0.032').times(334).plus(D('0.022').times(31)).dividedBy(365).toFixed(6));
});

test('ON SBD rate: 2027 years pay 2.2% with no change pending', () => {
  const t = ratesFor(2027);
  assert.equal(t.corpAbiSbdRateOntarioChange, undefined);
  assert.equal(ontarioSbdRate({ startDate: '2027-01-01', endDate: '2027-12-31' }, t).toString(), '0.022');
});

test('ON SBD rate: 2024 years pay 3.2% with no change', () => {
  assert.equal(ontarioSbdRate({ startDate: '2024-01-01', endDate: '2024-12-31' }, ratesFor(2024)).toString(), '0.032');
});

// ─── Loss years ─────────────────────────────────────────────────────────────

function lossYear(year: number, abi: string, interest = '0'): CorpTaxYearFacts {
  return {
    fiscalYear: { startDate: `${year}-01-01`, endDate: `${year}-12-31` },
    jurisdiction: 'CA-ON',
    activeBusinessIncome: [{ source: 'ops', amount: D(abi), cadAmount: D(abi) }],
    investmentIncome: {
      interest: [{ source: 'gic', amount: D(interest), cadAmount: D(interest) }],
      eligibleDividends: [],
      nonEligibleDividends: [],
      rentNet: [],
    },
    capitalGainEvents: [],
    dividendsPaid: [],
    salaryPaid: D('0'),
    carryforwards: {
      grip: D('0'), cda: D('0'), erdtoh: D('0'), nerdtoh: D('0'),
      nonCapLoss: D('0'), netCapitalLoss: D('0'),
    },
  };
}

test('SBD: a loss has nothing eligible, and the whole loss stays in the split', () => {
  const result = sbdEligibleIncome(D('-20000'), D('0'), ratesFor(2026));
  assert.equal(result.eligible.toFixed(2), '0.00');
  // eligible + generalRate must still equal ABI: buildT2 sums the two into taxable
  // income, and dropping the loss would stop it offsetting investment income.
  assert.equal(result.eligible.plus(result.generalRate).toFixed(2), '-20000.00');
});

test('T2: a loss year pays no corporate tax and adds nothing to GRIP', () => {
  for (const [year, abi] of [[2026, '-20000'], [2027, '-3000']] as const) {
    const { totals } = buildT2(lossYear(year, abi), ratesFor(year));
    assert.equal(totals.taxableIncome.toFixed(2), '0.00', `${year} taxable income`);
    assert.equal(totals.sbdEligibleIncome.toFixed(2), '0.00', `${year} SBD income`);
    assert.equal(totals.federalTax.toFixed(2), '0.00', `${year} federal tax`);
    assert.equal(totals.provincialTax.toFixed(2), '0.00', `${year} Ontario tax`);
    assert.equal(totals.netTaxPayable.toFixed(2), '0.00', `${year} net tax`);
    assert.equal(totals.gripEnding.toFixed(2), '0.00', `${year} GRIP`);
  }
});

test('T2: a business loss offsets investment income, which alone is taxed', () => {
  const r = ratesFor(2026);
  const { totals } = buildT2(lossYear(2026, '-20000', '50000'), r);
  assert.equal(totals.taxableIncome.toFixed(2), '30000.00');
  // 30,000 left at the investment rates (38.7% + 11.5%), exactly as if the
  // corporation had earned 30,000 of interest and nothing else.
  assert.equal(totals.netTaxPayable.toFixed(2), '15060.00');
  const interestOnly = buildT2(lossYear(2026, '0', '30000'), r).totals;
  assert.equal(totals.netTaxPayable.toFixed(2), interestOnly.netTaxPayable.toFixed(2));
  assert.equal(totals.gripEnding.toFixed(2), '0.00');
});
