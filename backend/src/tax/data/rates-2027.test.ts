import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RATES_2026 } from './rates-2026';
import { RATES_2027, INDEXATION_FACTOR_2027, INDEXATION_FACTOR_ONTARIO_2027 } from './rates-2027';
import { ratesFor, supportedYears } from '../engine/brackets';
import { D } from '../util/decimal';

// Published 2027 figures, read 2026-12-28. Each group names the page it was
// taken from; rates-2027.ts carries the URLs. One entry per value so a
// regression names the value.

type Pick = (r: typeof RATES_2027) => { toString(): string } | null | undefined;

// CRA "Indexation adjustment for personal income tax and benefit amounts", 2027
// column (federal factor 2.6%); brackets and BPA repeated in T4032-ON 2027.
const FEDERAL: Array<[string, Pick, string]> = [
  ['bracket 1 upTo', (r) => r.federalBrackets[0].upTo, '60044'],
  ['bracket 2 upTo', (r) => r.federalBrackets[1].upTo, '120088'],
  ['bracket 3 upTo', (r) => r.federalBrackets[2].upTo, '186157'],
  ['bracket 4 upTo', (r) => r.federalBrackets[3].upTo, '265203'],
  ['basic personal amount', (r) => r.basicPersonalAmountFederal, '16879'],
  ['basic personal amount floor', (r) => r.bpaFederalMin, '15214'],
  ['spousal amount', (r) => r.spousalAmountFederal, '16879'],
  ['age amount', (r) => r.ageAmountFederal, '9448'],
  ['age amount threshold', (r) => r.ageAmountFederalThreshold, '47639'],
  ['Canada employment amount', (r) => r.employmentAmountFederal, '1540'],
  ['medical 3% ceiling', (r) => r.medicalThresholdCap, '2966'],
  ['disability amount', (r) => r.dtcBaseFederal, '10610'],
  ['disability supplement', (r) => r.dtcSupplementFederal, '6189'],
  ['disability supplement care threshold', (r) => r.dtcSupplementThreshold, '3625'],
  ['caregiver amount (infirm 18+)', (r) => r.caregiverAmountFederalInfirmAdult, '9001'],
  ['caregiver reduction threshold', (r) => r.caregiverThresholdFederal, '21136'],
  ['OAS recovery threshold', (r) => r.oasClawbackThreshold, '97801'],
];

// Form TD1ON 2027 (credits) and T4032-ON 2027 (brackets, surtax); factor 2.1%.
const ONTARIO: Array<[string, Pick, string]> = [
  ['bracket 1 upTo', (r) => r.provincialBrackets[0].upTo, '55023'],
  ['bracket 2 upTo', (r) => r.provincialBrackets[1].upTo, '110049'],
  ['surtax band 1', (r) => r.onSurtaxBands?.[0].threshold, '5940'],
  ['surtax band 2', (r) => r.onSurtaxBands?.[1].threshold, '7603'],
  ['basic personal amount', (r) => r.basicPersonalAmountOntario, '13261'],
  ['spousal amount', (r) => r.spousalAmountOntario, '11261'],
  ['age amount', (r) => r.ageAmountOntario, '6475'],
  ['age amount threshold', (r) => r.ageAmountOntarioThreshold, '48202'],
  ['pension income amount', (r) => r.pensionIncomeAmountCapOntario, '1834'],
  ['disability amount', (r) => r.dtcBaseOntario, '10714'],
];

// T4032-ON 2027 (CPP/EI) and CRA's MP/RRSP/YMPE limits page (RRSP). These follow
// average wages or an annual decision, not either CPI factor.
const WAGE_INDEXED: Array<[string, Pick, string]> = [
  ['YMPE', (r) => r.cpp.ympe, '76700'],
  ['YAMPE', (r) => r.cpp.yampe, '87400'],
  ['CPP rate', (r) => r.cpp.employeeRate, '0.0575'],
  ['CPP base rate', (r) => r.cpp.baseRate, '0.0475'],
  ['CPP2 rate', (r) => r.cpp.cpp2Rate, '0.04'],
  ['EI maximum insurable earnings', (r) => r.ei.maxInsurable, '70800'],
  ['EI rate', (r) => r.ei.employeeRate, '0.0164'],
  ['RRSP dollar limit', (r) => r.rrspAnnualLimit, '35390'],
];

test('2027 is a supported rate year', () => {
  assert.deepEqual(ratesFor(2027), RATES_2027);
  assert.ok(supportedYears().includes(2027));
});

test('every 2027 amount is the published one', () => {
  for (const [group, rows] of [['federal', FEDERAL], ['Ontario', ONTARIO], ['wage-indexed', WAGE_INDEXED]] as const) {
    for (const [name, pick, expected] of rows) {
      assert.equal(pick(RATES_2027)?.toString(), expected, `${group}: ${name}`);
    }
  }
});

// A second check on the transcription: each published amount must sit within a
// dollar of its 2026 value × the published factor. Not equality, because the
// governments index the unrounded prior amount (58,523 × 1.026 rounds to 60,045;
// the published threshold is 60,044).
test('indexed 2027 amounts agree with the published factors to the dollar', () => {
  for (const [factor, rows] of [
    [INDEXATION_FACTOR_2027, FEDERAL],
    [INDEXATION_FACTOR_ONTARIO_2027, ONTARIO],
  ] as const) {
    for (const [name, pick] of rows) {
      const base = D(String(pick(RATES_2026)));
      const drift = D(String(pick(RATES_2027))).minus(base.times(String(factor))).abs();
      assert.ok(drift.lessThanOrEqualTo(1), `${name}: ${base} × ${factor} is off by ${drift}`);
    }
  }
});

test('2027 federal and Ontario bracket rates are unchanged from 2026', () => {
  for (const key of ['federalBrackets', 'provincialBrackets'] as const) {
    assert.deepEqual(
      RATES_2027[key].map((b) => b.rate.toString()),
      RATES_2026[key].map((b) => b.rate.toString()),
      key,
    );
  }
});

test('2027 Ontario top two bracket thresholds stay unindexed at 150k/220k', () => {
  assert.equal(RATES_2027.provincialBrackets[2].upTo?.toString(), '150000');
  assert.equal(RATES_2027.provincialBrackets[3].upTo?.toString(), '220000');
});

test('2027 BPA phaseout and AMT exemption track the top two federal brackets', () => {
  assert.equal(RATES_2027.bpaFederalPhaseoutStart.toString(), RATES_2027.federalBrackets[2].upTo?.toString());
  assert.equal(RATES_2027.bpaFederalPhaseoutEnd.toString(), RATES_2027.federalBrackets[3].upTo?.toString());
  assert.equal(RATES_2027.amtExemption.toString(), RATES_2027.federalBrackets[2].upTo?.toString());
});

test('2027 leaves statutorily fixed amounts unindexed', () => {
  const fixed: Array<[string, Pick]> = [
    ['cpp.basicExemption', (r) => r.cpp.basicExemption],
    ['pensionIncomeAmountCap', (r) => r.pensionIncomeAmountCap],
    ['fhsaAnnualLimit', (r) => r.fhsaAnnualLimit],
    ['fhsaLifetimeLimit', (r) => r.fhsaLifetimeLimit],
    ['donationHighRateThreshold', (r) => r.donationHighRateThreshold],
    ['capitalGainsInclusionThreshold', (r) => r.capitalGainsInclusionThreshold],
    ['corpSbdAnnualLimit', (r) => r.corpSbdAnnualLimit],
    ['corpAaiiGrindThreshold', (r) => r.corpAaiiGrindThreshold],
  ];
  for (const [name, pick] of fixed) {
    assert.equal(pick(RATES_2027)?.toString(), pick(RATES_2026)?.toString(), name);
  }
});

test('2027 federal corp T2 rates and Ontario general rate are unchanged from 2026', () => {
  assert.equal(RATES_2027.corpAbiSbdRateFederal.toString(), RATES_2026.corpAbiSbdRateFederal.toString());
  assert.equal(RATES_2027.corpGeneralRateOntario.toString(), RATES_2026.corpGeneralRateOntario.toString());
  assert.equal(RATES_2027.corpInvestmentRateFederal.toString(), RATES_2026.corpInvestmentRateFederal.toString());
  assert.equal(RATES_2027.corpDividendRefundRate.toString(), RATES_2026.corpDividendRefundRate.toString());
});

// S.O. 2026, c. 2 (Bill 97), Sch. 15: Ontario's small business rate is 2.2% for
// every day after 2026-06-30, so a year starting in 2027 has nothing to prorate.
test('2027 Ontario small business rate is 2.2% with no mid-year change', () => {
  assert.equal(RATES_2027.corpAbiSbdRateOntario.toString(), '0.022');
  assert.equal(RATES_2027.corpAbiSbdRateOntarioChange, undefined);
});

// Same schedule: Taxation Act, 2007 s.19.1(a.4) sets the non-eligible credit at
// 15.2283% of the gross-up for years ending after 2026-12-31, which is 1.9863%
// of the 115% grossed-up dividend (down from 22.895% / 2.9863%).
test('2027 Ontario non-eligible dividend tax credit is 1.9863% of the grossed-up dividend', () => {
  assert.equal(RATES_2027.dtcOntarioNonEligible.toString(), '0.019863');
  const ofGrossUp = RATES_2027.dtcOntarioNonEligible.times(D('1.15')).dividedBy(RATES_2027.dividendGrossUpNonEligible);
  assert.equal(ofGrossUp.toFixed(4), '0.1523');
});

test('the 2027 table declares itself published', () => {
  assert.equal(RATES_2027.provenance, 'published');
});
