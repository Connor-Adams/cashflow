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
import type { TaxYearFacts } from './types.js';

test('buildT1 includes SE CPP in totalPayable and grants credit for employee half', () => {
  const r = ratesFor(2025);
  const facts: TaxYearFacts = {
    year: 2025,
    jurisdiction: 'CA-ON',
    employmentIncome: [],
    selfEmploymentIncome: [{ source: 'freelance', amount: D('80000'), cadAmount: D('80000') }],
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
  };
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
  const line = (code: string) => ret.lines.find((l) => l.code === code)?.amount.toFixed(2);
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
