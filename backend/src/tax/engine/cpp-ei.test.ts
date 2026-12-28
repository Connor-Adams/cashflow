import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D, type Decimal } from '../util/decimal';
import { ratesFor } from './brackets';
import {
  computeCppEmployeeParts,
  computeEiEmployee,
  computeCppSelfEmployedParts,
  enhancedCppDeduction,
} from './cpp-ei';
import type { RateTable } from './types';

function cppEmployeeTotal(income: Decimal, r: RateTable): Decimal {
  const { firstTier, cpp2 } = computeCppEmployeeParts(income, r);
  return firstTier.plus(cpp2);
}

test('CPP employee at $0 employment income = $0', () => {
  const r = ratesFor(2024);
  assert.equal(cppEmployeeTotal(D('0'), r).toFixed(2), '0.00');
});

test('CPP employee at $30k: (30000-3500) * 0.0595', () => {
  const r = ratesFor(2024);
  const exp = D('30000').minus('3500').times('0.0595');
  assert.equal(cppEmployeeTotal(D('30000'), r).toFixed(2), exp.toFixed(2));
});

test('CPP employee at YMPE+ caps base contribution + adds CPP2 up to YAMPE', () => {
  const r = ratesFor(2024); // YMPE 68500, YAMPE 73200
  const base = D('68500').minus('3500').times('0.0595');
  const cpp2 = D('73200').minus('68500').times('0.04');
  const expected = base.plus(cpp2);
  assert.equal(cppEmployeeTotal(D('80000'), r).toFixed(2), expected.toFixed(2));
});

// CRA T4032-ON, effective 2027-01-01: maximum employee contributions of 3,477.00
// base, 732.00 first additional and 428.00 CPP2. The base rate drops from 4.95% to
// 4.75% that day while the first additional rate stays at 1%, so the split has to
// come from the year's own table. 2026 is 4.95% and 1% of 71,100, plus 416.00 CPP2.
// https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4032-payroll-deductions-tables/t4032on-jan/t4032on-january-general-information.html
test('CPP at maximum earnings splits into the published base and enhanced maximums', () => {
  const maximums: Array<[number, string, string]> = [
    // year, base maximum, first additional maximum + CPP2 maximum
    [2026, '3519.45', '1127.00'], // 711.00 + 416.00
    [2027, '3477.00', '1160.00'], // 732.00 + 428.00
  ];
  for (const [year, base, enhanced] of maximums) {
    const r = ratesFor(year);
    const { firstTier, cpp2 } = computeCppEmployeeParts(D('90000'), r);
    const deducted = enhancedCppDeduction(firstTier, cpp2, r);
    assert.equal(deducted.toFixed(2), enhanced, `${year} enhanced (L22215)`);
    assert.equal(firstTier.plus(cpp2).minus(deducted).toFixed(2), base, `${year} base (L30800)`);
  }
});

test('EI employee at $30k: 30000 * 0.0166', () => {
  const r = ratesFor(2024);
  assert.equal(computeEiEmployee(D('30000'), r).toFixed(2), D('30000').times('0.0166').toFixed(2));
});

test('EI employee caps at maxInsurable', () => {
  const r = ratesFor(2024);
  assert.equal(computeEiEmployee(D('100000'), r).toFixed(2), D('63200').times('0.0166').toFixed(2));
});

test('computeCppSelfEmployedParts.total charges both halves (2× employee rate)', () => {
  const r = ratesFor(2025);
  // SE income $80,000 — above YMPE ($71,300), below YAMPE ($81,200)
  // Base CPP: (min(80000, 71300) - 3500) × 0.0595 = 67800 × 0.0595 = 4034.10
  // CPP2: (min(80000, 81200) - 71300) × 0.04 = 8700 × 0.04 = 348.00
  // Employee portion = 4034.10 + 348.00 = 4382.10
  // Self-employed = 2 × 4382.10 = 8764.20
  const result = computeCppSelfEmployedParts(D('80000'), r).total;
  assert.equal(result.toFixed(2), '8764.20');
});

test('computeCppSelfEmployedParts.total below basic exemption returns 0', () => {
  const r = ratesFor(2025);
  const result = computeCppSelfEmployedParts(D('3000'), r).total;
  assert.equal(result.toFixed(2), '0.00');
});

import { buildT1 } from './t1.js';
import type { SlipFact, TaxYearFacts } from './types.js';

/** A taxpayer with this much net self-employment income, plus any `over`. */
function selfEmployed(year: number, net: string, over: Partial<TaxYearFacts> = {}): TaxYearFacts {
  return {
    year,
    jurisdiction: 'CA-ON',
    employmentIncome: [],
    selfEmploymentIncome: [{ source: 'freelance', amount: D(net), cadAmount: D(net) }],
    selfEmploymentExpenses: [],
    interestIncome: [],
    eligibleDividends: [],
    nonEligibleDividends: [],
    capitalGainEvents: [],
    rrspContribs: [],
    fhsaContribs: [],
    donations: [],
    slips: [],
    rentalIncome: [],
    rentalExpenses: [],
    medicalExpenses: [],
    carryforwards: {
      netCapitalLoss: D('0'),
      rrspRoom: D('0'),
      nonCapLoss: D('0'),
      instalmentsPaid: D('0'),
      fhsaLifetimeContributions: D('0'), fhsaRoom: D('0'),
    },
    ageAtYearEnd: 35,
    ...over,
  };
}

const lineOf = (ret: ReturnType<typeof buildT1>, code: string) =>
  ret.lines.find((l) => l.code === code)?.amount.toFixed(2);

test('buildT1 includes SE CPP in totalPayable and grants credit for employee half', () => {
  const r = ratesFor(2025);
  const facts = selfEmployed(2025, '80000');
  const ret = buildT1(facts, r);

  // SE CPP should be 8764.20 (both halves)
  assert.equal(ret.totals.cppContrib.toFixed(2), '8764.20');

  // CRA Schedule 8 (5000-S8, 2025) Part 4 for $80,000 of SE earnings:
  //   line 10 base 9.9% × 67,800            = 6,712.20
  //   line 11 first additional 2% × 67,800  = 1,356.00
  //   line 12 second additional 8% × 8,700  =   696.00
  //   line 14 → L42100 payable (10 + 11 + 12)            = 8,764.20
  //   line 15 → L31000 base credit (50% of line 10)       = 3,356.10
  //   line 17 → L22200 deduction (line 15 + lines 11, 12) = 5,408.10
  const line = (code: string) => lineOf(ret, code);
  assert.equal(line('L42100'), '8764.20', 'payable on L42100');
  assert.equal(line('L31000'), '3356.10', 'credit only on the employee half of BASE CPP');
  assert.equal(line('L22200'), '5408.10', 'employer base half + every enhanced dollar');
  assert.equal(line('L22215'), undefined, 'L22215 is enhanced CPP on EMPLOYMENT income only');
  assert.equal(
    ret.totals.netIncome.toFixed(2),
    D('80000').minus('5408.10').toFixed(2),
    'the whole enhanced share comes off net income',
  );
});

test('computeCppSelfEmployedParts splits base from enhanced (first additional + CPP2, both shares)', () => {
  const r = ratesFor(2025);
  const parts = computeCppSelfEmployedParts(D('80000'), r);
  assert.equal(parts.total.toFixed(2), '8764.20');
  assert.equal(parts.base.toFixed(2), '6712.20');
  assert.equal(parts.enhanced.toFixed(2), '2052.00');
  assert.equal(computeCppSelfEmployedParts(D('3000'), r).total.toFixed(2), '0.00');
});

// ─── Employment and self-employment in the same year ────────────────────────
//
// CRA Schedule 8 (5000-S8, 2025), Part 5: the two kinds of income share one basic
// exemption, one YMPE and one CPP2 band, and what was already deducted from pay
// uses up the room first. Line numbers below are the form's.
// https://www.canada.ca/content/dam/cra-arc/formspubs/pbg/5000-s8/5000-s8-25e.txt

const t4 = (boxes: Record<string, string>, slipId = 1): SlipFact => ({
  slipId,
  slipType: 'T4',
  issuer: 'Employer',
  boxes: Object.fromEntries(Object.entries(boxes).map(([k, v]) => [k, D(v)])),
});

test('S8 Part 5: self-employment only fills the CPP room employment left', () => {
  const ret = buildT1(
    selfEmployed(2025, '40000', { slips: [t4({ box14: '60000', box16: '3361.75' })] }),
    ratesFor(2025),
  );
  // Line 20: 3,361.75 paid ÷ 5.95% = 56,500 of the 67,800 maximum already used.
  // Line 30: 67,800 − 56,500 = 11,300 at the first-tier rates.
  // Line 42: lesser of 9,900 (line 36) and 40,000 − 11,300 = 28,700 (line 41).
  //   line 43 base 9.9% × 11,300              = 1,118.70
  //   line 44 first additional 2% × 11,300    =   226.00
  //   line 45 second additional 8% × 9,900    =   792.00
  assert.equal(lineOf(ret, 'L42100'), '2136.70', 'line 49');
  assert.equal(lineOf(ret, 'L31000'), '559.35', 'line 70: half of line 43');
  assert.equal(lineOf(ret, 'L22200'), '1577.35', 'line 88: lines 70 + 44 + 45');
  // The contributions deducted from pay are untouched by the self-employment.
  assert.equal(lineOf(ret, 'L22215'), '565.00', 'line 69: 1% × 56,500');
});

test('S8 Part 5: $80,000 of employment leaves only part of the CPP2 band', () => {
  // 2026: YMPE 74,600, YAMPE 85,000. Employment uses the whole first tier and
  // 5,400 of the 10,400 CPP2 band, so 5,000 × 8% is due — not the $1,963.50
  // charged when the job was ignored.
  const employment = [{ source: 'pay', amount: D('80000'), cadAmount: D('80000') }];
  const ret = buildT1(selfEmployed(2026, '20000', { employmentIncome: employment }), ratesFor(2026));
  assert.equal(lineOf(ret, 'L42100'), '400.00');
  assert.equal(lineOf(ret, 'L31000'), undefined, 'no base CPP left to credit');
  assert.equal(lineOf(ret, 'L22200'), '400.00', 'CPP2 is wholly deductible');
});

test('S8 Part 5: employment above the YAMPE leaves no CPP due on self-employment', () => {
  const slips = [t4({ box14: '90000', box16: '4230.45', box16A: '416.00' })];
  const ret = buildT1(selfEmployed(2026, '20000', { slips }), ratesFor(2026));
  assert.equal(lineOf(ret, 'L42100'), undefined);
  assert.equal(ret.totals.cppContrib.toFixed(2), '4646.45', 'only what the T4 shows');
});

test('S8 Part 5: planned salary on top of a T4 uses up CPP room too', () => {
  const ret = buildT1(
    selfEmployed(2026, '20000', {
      slips: [t4({ box14: '60000', box16: '3361.75' })],
      employmentIncomeAdditions: [{ source: 'plan', amount: D('20000'), cadAmount: D('20000') }],
    }),
    ratesFor(2026),
  );
  assert.equal(lineOf(ret, 'L42100'), '400.00', 'same as 80,000 of ordinary employment');
});

test('S8 Part 5: the basic exemption is shared, not granted twice', () => {
  // 2,000 of pay is under the 3,500 exemption; the unused 1,500 (line 25) moves to
  // the self-employment income, which leaves 8,500 × 11.9%.
  const employment = [{ source: 'pay', amount: D('2000'), cadAmount: D('2000') }];
  const ret = buildT1(selfEmployed(2025, '10000', { employmentIncome: employment }), ratesFor(2025));
  assert.equal(lineOf(ret, 'L42100'), '1011.50');
});

test('S8 Part 5: pensionable earnings come from box 26 when the T4 carries it', () => {
  // CPP-exempt employment: box 26 is 0, so the job uses none of the exemption or
  // the room, and the self-employment income is charged as if it stood alone.
  const slips = [t4({ box14: '80000', box26: '0' })];
  const ret = buildT1(selfEmployed(2026, '20000', { slips }), ratesFor(2026));
  assert.equal(lineOf(ret, 'L42100'), '1963.50');
});

test('S8 Part 5: two jobs that together pass the YMPE offset CPP2 with the excess', () => {
  // 2025, two employers at 40,000: 4,343.50 deducted where 4,034.10 was required
  // (line 20 = 309.40) and no CPP2 where 348.00 was (line 23 = −348.00). The excess
  // counts toward CPP2 (line 15), leaving 9,900 − 309.40 ÷ 4% = 2,165 (line 36).
  const boxes = { box14: '40000', box16: '2171.75' };
  const ret = buildT1(
    selfEmployed(2025, '5000', { slips: [t4(boxes, 1), t4(boxes, 2)] }),
    ratesFor(2025),
  );
  assert.equal(lineOf(ret, 'L42100'), '173.20', '2,165 × 8%');
});
