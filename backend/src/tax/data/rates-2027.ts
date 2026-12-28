// PUBLISHED — every indexed amount is the announced 2027 figure, read from the
// pages below on 2026-12-28. This replaced a projection (2026 × an assumed 2.0%).
//
//   Federal amounts — CRA indexation table, 2027 column (factor 2.6%):
//     https://www.canada.ca/en/revenue-agency/services/tax/individuals/frequently-asked-questions-individuals/adjustment-personal-income-tax-benefit-amounts.html
//   Ontario brackets and surtax, health premium, CPP, EI — CRA T4032-ON,
//   effective 2027-01-01 (Ontario factor 2.1%):
//     https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4032-payroll-deductions-tables/t4032on-jan/t4032on-january-general-information.html
//   Ontario credits — CRA Form TD1ON 2027:
//     https://www.canada.ca/content/dam/cra-arc/formspubs/pbg/td1on/td1on-27e.pdf
//   RRSP dollar limit, YMPE, YAMPE — CRA limits page:
//     https://www.canada.ca/en/revenue-agency/services/tax/registered-plans-administrators/pspa/mp-rrsp-dpsp-tfsa-limits-ympe.html
//
// What is NOT indexed, and so equals 2026:
//   - tax RATES (federal + ON brackets, corp T2, dividend gross-up/DTC, AMT
//     rate, clawback rates) — these only move by legislation. Three did: the ON
//     small business rate (2.2%) and the ON non-eligible dividend tax credit
//     (1.9863%), both enacted by S.O. 2026, c. 2, Sch. 15, and the base CPP rate
//     (4.95% → 4.75%). Budget 2026's tax measures list no change to any other:
//     https://budget.canada.ca/2026/report-rapport/tm-mf-en.html
//   - statutorily fixed dollar amounts: CPP basic exemption ($3,500), the
//     federal pension income amount ($2,000), FHSA limits ($8,000/$40,000),
//     the donation first-tier threshold ($200), the capital-gains inclusion
//     threshold ($250,000), and the corp SBD limit / AAII grind threshold.
//   - ON's top two bracket thresholds ($150,000 / $220,000), which Ontario
//     does not index.
//   - the ON health premium bands, which are fixed statutory amounts.
import { D } from '../util/decimal';
import type { RateTable } from '../engine/types';

/**
 * Published 2027 indexation factors: federal 2.6% (CRA indexation table), Ontario
 * 2.1% (CRA T4127, 124th edition, Table 8.1). Reference values — the amounts below
 * are the published ones, not `2026 × factor`, because governments index the
 * unrounded prior amount and the two can differ by a dollar.
 * https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4127-payroll-deductions-formulas/t4127-jan/t4127-jan-payroll-deductions-formulas-computer-programs.html
 */
export const INDEXATION_FACTOR_2027 = 1.026;
export const INDEXATION_FACTOR_ONTARIO_2027 = 1.021;

export const RATES_2027: RateTable = {
  provenance: 'published',
  year: 2027,
  // CRA indexation table (2027) and T4032-ON 2027, Chart 1. Rates unchanged — the
  // 14% lowest rate is Bill C-4, fully phased in as of 2026.
  federalBrackets: [
    { upTo: D('60044'), rate: D('0.14') },
    { upTo: D('120088'), rate: D('0.205') },
    { upTo: D('186157'), rate: D('0.26') },
    { upTo: D('265203'), rate: D('0.29') },
    { upTo: null, rate: D('0.33') },
  ],
  // T4032-ON 2027, Chart 2. $150,000 and $220,000 are not indexed by statute.
  provincialBrackets: [
    { upTo: D('55023'), rate: D('0.0505') },
    { upTo: D('110049'), rate: D('0.0915') },
    { upTo: D('150000'), rate: D('0.1116') },
    { upTo: D('220000'), rate: D('0.1216') },
    { upTo: null, rate: D('0.1316') },
  ],
  // Federal credit amounts here and below — CRA indexation table (2027).
  basicPersonalAmountFederal: D('16879'),
  // Phaseout runs between the bottom of the 4th and 5th federal brackets.
  bpaFederalPhaseoutStart: D('186157'),
  bpaFederalPhaseoutEnd: D('265203'),
  bpaFederalMin: D('15214'),
  // Ontario credit amounts here and below — Form TD1ON 2027.
  basicPersonalAmountOntario: D('13261'), // line 1
  spousalAmountFederal: D('16879'), // tracks the federal BPA
  spousalAmountOntario: D('11261'), // line 5
  ageAmountFederal: D('9448'),
  ageAmountOntario: D('6475'), // line 2
  ageAmountAge: 65,
  ageAmountFederalThreshold: D('47639'),
  ageAmountOntarioThreshold: D('48202'), // line 2
  ageAmountFederalClawbackRate: D('0.15'),
  ageAmountOntarioClawbackRate: D('0.15'),
  employmentAmountFederal: D('1540'),
  dividendGrossUpEligible: D('0.38'),
  dividendGrossUpNonEligible: D('0.15'),
  dtcFederalEligible: D('0.150198'),
  dtcFederalNonEligible: D('0.090301'),
  dtcOntarioEligible: D('0.10'),
  // S.O. 2026, c. 2 (Bill 97), Sch. 15, Taxation Act, 2007 s.19.1(a.4): 15.2283%
  // of the gross-up for years ending after 2026-12-31 = 1.9863% of the grossed-up
  // dividend (was 22.895% / 2.9863%). Verified 2026-10-23 against the Royal Assent text.
  dtcOntarioNonEligible: D('0.019863'),
  // CPP — T4032-ON 2027. The base rate is cut from 4.95% to 4.75% (combined 9.9% →
  // 9.5%) from 2027-01-01; the first additional 1% and CPP2 4% are unchanged, so
  // the total rate is 5.75%. Maximums: 3,477 base + 732 first additional + 428 CPP2.
  cpp: {
    ympe: D('76700'),
    yampe: D('87400'),
    basicExemption: D('3500'), // fixed by statute
    employeeRate: D('0.0575'),
    baseRate: D('0.0475'),
    cpp2Rate: D('0.04'),
  },
  // EI — T4032-ON 2027. Maximum employee premium 1,161.12.
  ei: {
    maxInsurable: D('70800'),
    employeeRate: D('0.0164'),
  },
  capitalGainsInclusion: D('0.5'),
  capitalGainsInclusionHigh: D('0.5'),
  capitalGainsInclusionThreshold: D('250000'), // fixed
  // T4032-ON 2027
  onSurtaxBands: [
    { threshold: D('5940'), rate: D('0.20') },
    { threshold: D('7603'), rate: D('0.36') },
  ],
  // Fixed statutory amounts, unchanged in T4032-ON 2027.
  ontarioHealthPremium: [
    { upTo: D('20000'), flat: D('0'), marginalRate: D('0') },
    { upTo: D('25000'), flat: D('0'), marginalRate: D('0.06') },
    { upTo: D('36000'), flat: D('300'), marginalRate: D('0') },
    { upTo: D('38500'), flat: D('300'), marginalRate: D('0.06') },
    { upTo: D('48000'), flat: D('450'), marginalRate: D('0') },
    { upTo: D('48600'), flat: D('450'), marginalRate: D('0.25') },
    { upTo: D('72000'), flat: D('600'), marginalRate: D('0') },
    { upTo: D('72600'), flat: D('600'), marginalRate: D('0.25') },
    { upTo: D('200000'), flat: D('750'), marginalRate: D('0') },
    { upTo: D('200600'), flat: D('750'), marginalRate: D('0.25') },
    { upTo: null, flat: D('900'), marginalRate: D('0') },
  ],
  donationLowRate: D('0.14'), // appropriate percentage = lowest federal rate
  donationHighRateThreshold: D('200'), // fixed
  donationHighRateFederal: D('0.29'),
  donationLowRateOntario: D('0.0505'),
  donationHighRateOntario: D('0.1116'),
  medicalThresholdPercent: D('0.03'),
  medicalThresholdCap: D('2966'),
  rrspAnnualLimit: D('35390'), // CRA MP/RRSP/DPSP/TFSA limits and YMPE page
  fhsaLifetimeLimit: D('40000'), // fixed
  dtcBaseFederal: D('10610'),
  dtcSupplementFederal: D('6189'),
  dtcSupplementThreshold: D('3625'),
  dtcBaseOntario: D('10714'), // line 4
  caregiverAmountFederalInfirmAdult: D('9001'),
  caregiverThresholdFederal: D('21136'),
  pensionIncomeAmountCap: D('2000'), // fixed by statute, never indexed
  pensionIncomeAmountCapOntario: D('1834'), // line 3
  oasClawbackThreshold: D('97801'),
  oasClawbackRate: D('0.15'),
  fhsaAnnualLimit: D('8000'), // fixed
  amtRate: D('0.205'),
  amtExemption: D('186157'), // bottom of the 4th federal bracket
  amtCapGainsInclusion: D('1'),
  amtNonRefCreditFraction: D('0.5'),
  amtDtcFraction: D('0'),
  sources: [
    { name: 'CRA indexation adjustment for personal income tax and benefit amounts (2027)', url: 'https://www.canada.ca/en/revenue-agency/services/tax/individuals/frequently-asked-questions-individuals/adjustment-personal-income-tax-benefit-amounts.html' },
    { name: 'CRA T4032-ON Payroll Deductions Tables, effective 2027-01-01 (Ontario brackets and surtax, CPP, EI)', url: 'https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4032-payroll-deductions-tables/t4032on-jan/t4032on-january-general-information.html' },
    { name: 'CRA Form TD1ON 2027 (Ontario personal tax credits)', url: 'https://www.canada.ca/content/dam/cra-arc/formspubs/pbg/td1on/td1on-27e.pdf' },
    { name: 'CRA MP, DB, RRSP, DPSP, ALDA and TFSA limits, YMPE and YAMPE (2027)', url: 'https://www.canada.ca/en/revenue-agency/services/tax/registered-plans-administrators/pspa/mp-rrsp-dpsp-tfsa-limits-ympe.html' },
    { name: 'S.O. 2026, c. 2 (Bill 97), Sch. 15 — ON small business rate 2.2%, ON non-eligible DTC 1.9863% from 2027', url: 'https://www.ola.org/en/legislative-business/bills/parliament-44/session-1/bill-97' },
  ],

  // Corp T2 — federal rates and the ON general rate unchanged.
  corpAbiSbdRateFederal: D('0.09'),
  // ON small business rate 2.2% for every day after 2026-06-30 (S.O. 2026, c. 2,
  // Sch. 15; see rates-2026.ts), so a year starting in 2027 has no proration.
  corpAbiSbdRateOntario: D('0.022'),
  corpGeneralRateFederal: D('0.15'),
  corpGeneralRateOntario: D('0.115'),
  // Personal services business income: 38% base − 10% abatement (s.124) + 5%
  // additional tax (s.123.5); no s.123.4 general rate reduction, no s.125 SBD.
  // Ontario has no PSB surtax — its SBD simply does not reach PSB income.
  corpPsbRateFederal: D('0.33'),
  corpPsbRateOntario: D('0.115'),
  corpInvestmentRateFederal: D('0.387'),
  corpInvestmentRateOntario: D('0.115'),
  corpRefundableTaxOnAII: D('0.1067'),
  corpSbdAnnualLimit: D('500000'), // fixed
  corpAaiiGrindThreshold: D('50000'), // fixed
  corpAaiiGrindRate: D('5'),
  corpDividendRefundRate: D('0.3833'),
};
