// backend/src/tax/scenarios/computeHouseholdPlan.test.ts
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../../db';
import { resetTestDb } from '../../../test/helpers/resetTestDb';
import {
  Account, Carryforward, Category, Entity, Household, HouseholdPlan, Scenario, ShareholderLoan, TaxSlip, Transaction,
} from '../../models';
import { D } from '../util/decimal';
import { computeHouseholdPlan } from './computeHouseholdPlan';
import { computeCorpScenario } from './computeCorpScenario';
import { computeScenario } from './computeScenario';
import { ensureCorpBaselineScenario, resolveCorpScenario } from './resolveCorpScenario';
import { ensureBaselineScenario } from './resolveScenario';

beforeEach(async () => {
  await resetTestDb(sequelize);
});

async function seedHouseholdWithCorpAndPersonal() {
  const household = await Household.create({ name: 'T' });
  const personal = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const corp = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'C',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const corpAccount = await Account.create({
    name: 'CorpChk', householdId: household.id, accountType: 'checking',
    entityId: corp.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  await Transaction.create({
    accountId: corpAccount.id, householdId: household.id, entityId: corp.id,
    date: '2025-03-15', amount: '300000', currency: 'CAD',
    finalCategory: 'business_revenue', finalBusiness: true,
    merchantRaw: 'C', merchantClean: 'C',
    importBatch: 'b', sourceRowFingerprint: 'fp1', sourceIdentityFingerprint: 'sif1',
  } as never);
  return { household, personal, corp };
}

test('computeHouseholdPlan with no linked scenarios returns empty bundle', async () => {
  const { household } = await seedHouseholdWithCorpAndPersonal();
  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'Empty', notes: null,
  });
  const out = await computeHouseholdPlan(plan.id);
  assert.equal(out.planId, plan.id);
  assert.equal(out.corp.length, 0);
  assert.equal(out.personal.length, 0);
  assert.deepEqual(out.integration.byShareholder, {});
  assert.equal(out.integration.warnings.length, 0);
});

test('computeHouseholdPlan routes salary from corp scenario to personal scenario', async () => {
  const { household, personal, corp } = await seedHouseholdWithCorpAndPersonal();
  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'Salary', notes: null,
  });
  const corpBaseline = await ensureCorpBaselineScenario(corp.id, 2025);
  await Scenario.create({
    parentId: corpBaseline.id, householdPlanId: plan.id,
    entityId: corp.id, year: 2025, name: 'Salary heavy', kind: 'fork',
    overrides: {
      [`ownerComp.${personal.id}.salary`]: 60000,
      'corp.salaryPaid': 60000,
    },
    assumptions: {}, nextYearId: null, notes: null,
  });
  const personalBaseline = await ensureBaselineScenario(personal.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);
  assert.equal(out.corp.length, 1);
  assert.equal(out.personal.length, 1);

  // Router should have routed the salary as employment income to the personal entity.
  const additions = out.integration.byShareholder[personal.id];
  assert.ok(additions, 'expected router output for the personal shareholder');
  assert.equal(additions.employmentIncome.toString(), '60000');
  assert.equal(additions.cppEnrolled, true);

  // Personal compute path skipped the cache (sentinel hash) and reflects the routed salary
  // as employment income on the T1 (L10100).
  assert.equal(out.personal[0].computed.factsHash, 'household-integrated');
  assert.equal(out.personal[0].computed.cached, false);
  const empLine = (out.personal[0].computed.lines as Array<{ code: string; amount: string }>)
    .find((l) => l.code === 'L10100');
  assert.ok(empLine, 'expected L10100 line on personal T1');
  // Lines are JSON-serialised, so amount is a string. Engine sums into 60000 since
  // there are no other employment txns.
  assert.equal(empLine.amount, '60000');
});

test('computeHouseholdPlan emits integration warnings for over-GRIP eligible dividends', async () => {
  const { household, personal, corp } = await seedHouseholdWithCorpAndPersonal();
  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'OverDraw', notes: null,
  });
  const corpBaseline = await ensureCorpBaselineScenario(corp.id, 2025);
  await Scenario.create({
    parentId: corpBaseline.id, householdPlanId: plan.id,
    entityId: corp.id, year: 2025, name: 'Bad', kind: 'fork',
    overrides: { [`ownerComp.${personal.id}.eligibleDividend`]: 200000 },
    assumptions: {}, nextYearId: null, notes: null,
  });
  const personalBaseline = await ensureBaselineScenario(personal.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);
  assert.ok(
    out.integration.warnings.some((w) => /GRIP/.test(w.message)),
    `expected a GRIP warning, got: ${JSON.stringify(out.integration.warnings)}`,
  );
});

test('computeHouseholdPlan routes intercorp non-eligible dividend from Opco to Holdco (P11a)', async () => {
  // Seed: 1 household, 1 personal, 2 corps (Opco + Holdco). All 3 scenarios
  // linked to a HouseholdPlan. Opco's scenario distributes 80k non-eligible
  // div to Holdco via the dynamic `intercorp.<HoldcoEntityId>.nonEligible` key
  // (P11a Task 1). Expected flow:
  //   1. intercorpRouter emits a CorpReceivedDivs entry for Holdco
  //   2. Holdco's compute path injects the received div into its
  //      investmentIncome.nonEligibleDividends array (cache-skipped path)
  //   3. P11b T5 v1: the injected item carries the source tag
  //      `intercorpRouter:from-corp-<opcoId>:nonEligible`, so computeIntegration
  //      treats it as a CONNECTED div and Part IV / NERDTOH addition = 0.
  //   4. Holdco's totals.nerdtohEnding stays at 0 (no Part IV in v1 on connected
  //      divs, no dividendRefund because Holdco pays no dividends out itself).
  const household = await Household.create({ name: 'Holdco' });
  const personalEntity = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const opco = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Opco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const holdco = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Holdco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });

  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'Holdco Flow', notes: null,
  });

  // Opco: override active income to 200k + distribute 80k non-elig div to Holdco
  const opcoBaseline = await ensureCorpBaselineScenario(opco.id, 2025);
  await Scenario.create({
    parentId: opcoBaseline.id, householdPlanId: plan.id,
    entityId: opco.id, year: 2025, name: 'Opco fork', kind: 'fork',
    overrides: {
      'corp.activeIncome': 200000,
      [`intercorp.${holdco.id}.nonEligible`]: 80000,
    },
    assumptions: {}, nextYearId: null, notes: null,
  });

  // Holdco: plain baseline linked to plan (no overrides)
  const holdcoBaseline = await ensureCorpBaselineScenario(holdco.id, 2025);
  await holdcoBaseline.update({ householdPlanId: plan.id });

  // Personal: plain baseline linked to plan (no overrides — keeps test focus on intercorp)
  const personalBaseline = await ensureBaselineScenario(personalEntity.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);

  // Plan structure: 2 corp results, 1 personal result
  assert.equal(out.corp.length, 2);
  assert.equal(out.personal.length, 1);

  // intercorpRouter output: no warnings (Holdco is in plan, no self-loop)
  assert.equal(
    out.intercorp.warnings.length,
    0,
    `expected zero intercorp warnings, got: ${JSON.stringify(out.intercorp.warnings)}`,
  );

  // Holdco receives a single non-elig dividend item, no eligible / capital
  const holdcoReceived = out.intercorp.byReceiverEntityId[holdco.id];
  assert.ok(holdcoReceived, 'expected Holdco to have a received-divs entry');
  assert.equal(holdcoReceived.nonEligibleDividends.length, 1);
  assert.equal(holdcoReceived.eligibleDividends.length, 0);
  assert.equal(holdcoReceived.capitalDividends.length, 0);
  assert.equal(
    holdcoReceived.nonEligibleDividends[0].cadAmount.toFixed(2),
    '80000.00',
  );

  // Holdco's compute path bypassed the cache (sentinel hash) since it's a receiver
  const holdcoResult = out.corp.find((c) => c.scenario.entityId === holdco.id);
  assert.ok(holdcoResult, 'expected a corp result for Holdco');
  assert.equal(holdcoResult.computed.factsHash, 'household-intercorp');
  assert.equal(holdcoResult.computed.cached, false);

  // P11b T5 v1: Holdco's NERDTOH ending = 0 because the received intercorp
  // non-eligible div is source-tagged `intercorpRouter:from-corp-<opcoId>:nonEligible`
  // and computeIntegration excludes connected divs from the Part IV base.
  // (Pre-P11b this asserted 24,536 = 80000 × 0.3067. The v1 simplification trades
  // exactness for tractability — real rule: Part IV = payer_div_refund × ownership%.)
  const holdcoNerdtohEnding = String(holdcoResult.computed.totals.nerdtohEnding ?? '0');
  assert.equal(holdcoNerdtohEnding, '0');

  // Opco's compute path used the cache (it doesn't receive divs — it pays them).
  // Sanity: Opco's tax computation isn't affected by the intercorp distribution
  // (intercorp dividends are NOT deductible at the payer — they're just routed).
  const opcoResult = out.corp.find((c) => c.scenario.entityId === opco.id);
  assert.ok(opcoResult, 'expected a corp result for Opco');
  assert.notEqual(
    opcoResult.computed.factsHash,
    'household-intercorp',
    'Opco should use the cache path (not a receiver)',
  );
});

test('computeHouseholdPlan P11b T6: intercorp eligible div boosts receiver GRIP via openingGripBoost (default ownership 100%)', async () => {
  // Seed: Opco pays 60k eligible div to Holdco. No ownershipPercent override →
  // default = 100% → gripBoost = 60000 × 100/100 = 60000.
  // Expected: Holdco's gripEnding includes the 60k boost (priorGrip = 0, no
  // own general-rate income, no eligible divs paid out by Holdco).
  const household = await Household.create({ name: 'GRIP Flow' });
  const personalEntity = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const opco = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Opco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const holdco = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Holdco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });

  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'GRIP Flow Plan', notes: null,
  });

  const opcoBaseline = await ensureCorpBaselineScenario(opco.id, 2025);
  await Scenario.create({
    parentId: opcoBaseline.id, householdPlanId: plan.id,
    entityId: opco.id, year: 2025, name: 'Opco fork', kind: 'fork',
    overrides: {
      'corp.activeIncome': 200000,
      [`intercorp.${holdco.id}.eligible`]: 60000,
      // ownershipPercent omitted → defaults to 100
    },
    assumptions: {}, nextYearId: null, notes: null,
  });

  const holdcoBaseline = await ensureCorpBaselineScenario(holdco.id, 2025);
  await holdcoBaseline.update({ householdPlanId: plan.id });

  const personalBaseline = await ensureBaselineScenario(personalEntity.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);

  // Router emits gripBoost = 60000 for Holdco
  const holdcoReceived = out.intercorp.byReceiverEntityId[holdco.id];
  assert.ok(holdcoReceived, 'expected Holdco to have a received-divs entry');
  assert.equal(holdcoReceived.gripBoost.toFixed(2), '60000.00');

  // Holdco's gripEnding includes the 60k boost
  const holdcoResult = out.corp.find((c) => c.scenario.entityId === holdco.id)!;
  assert.equal(holdcoResult.computed.factsHash, 'household-intercorp');
  const holdcoGripEnding = String(holdcoResult.computed.totals.gripEnding ?? '0');
  // priorGrip 0 + own gripAddition 0 + boost 60000 − 0 paid = 60000
  assert.equal(holdcoGripEnding, '60000');
});

test('computeHouseholdPlan P11b T6: ownershipPercent override scales gripBoost', async () => {
  // Opco pays 40k eligible div to Holdco with ownershipPercent = 75 →
  // gripBoost = 40000 × 75/100 = 30000.
  const household = await Household.create({ name: 'GRIP Flow Partial' });
  const personalEntity = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const opco = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Opco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const holdco = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Holdco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });

  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'GRIP Partial Plan', notes: null,
  });

  const opcoBaseline = await ensureCorpBaselineScenario(opco.id, 2025);
  await Scenario.create({
    parentId: opcoBaseline.id, householdPlanId: plan.id,
    entityId: opco.id, year: 2025, name: 'Opco fork', kind: 'fork',
    overrides: {
      'corp.activeIncome': 200000,
      [`intercorp.${holdco.id}.eligible`]: 40000,
      [`intercorp.${holdco.id}.ownershipPercent`]: 75,
    },
    assumptions: {}, nextYearId: null, notes: null,
  });

  const holdcoBaseline = await ensureCorpBaselineScenario(holdco.id, 2025);
  await holdcoBaseline.update({ householdPlanId: plan.id });

  const personalBaseline = await ensureBaselineScenario(personalEntity.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);

  const holdcoReceived = out.intercorp.byReceiverEntityId[holdco.id];
  assert.ok(holdcoReceived, 'expected Holdco to have a received-divs entry');
  assert.equal(holdcoReceived.gripBoost.toFixed(2), '30000.00');

  const holdcoResult = out.corp.find((c) => c.scenario.entityId === holdco.id)!;
  const holdcoGripEnding = String(holdcoResult.computed.totals.gripEnding ?? '0');
  assert.equal(holdcoGripEnding, '30000');
});

test('computeHouseholdPlan applies pension split between two linked spouses', async () => {
  // Seed a household with two personal entities A + B; link them as spouses.
  const household = await Household.create({ name: 'SpousePair' });
  const a = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'A',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const b = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'B',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  await a.update({ spouseEntityId: b.id });
  await b.update({ spouseEntityId: a.id });

  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'PensionSplit', notes: null,
  });

  // A scenario: $120k employment income + $30k pension split transferred out.
  // (Engine doesn't distinguish pension from employment in v1; we use
  // employment as the split source per plan's spec.)
  const aBaseline = await ensureBaselineScenario(a.id, 2025);
  await Scenario.create({
    parentId: aBaseline.id, householdPlanId: plan.id,
    entityId: a.id, year: 2025, name: 'A with split', kind: 'fork',
    overrides: {
      'income.employment': 120000,
      'pensionSplit.transferAmount': 30000,
    },
    assumptions: {}, nextYearId: null, notes: null,
  });

  // B scenario: plain baseline linked to plan (no overrides).
  const bBaseline = await ensureBaselineScenario(b.id, 2025);
  await bBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);

  // No missing-spouse warnings (spouse is linked + present in plan).
  assert.equal(
    out.spouse.warnings.length, 0,
    `expected no spouse warnings, got: ${JSON.stringify(out.spouse.warnings)}`,
  );

  // spouseRouter output records the shifts cleanly per entity.
  assert.equal(out.spouse.byEntityId[a.id]?.pensionSplitTransferOut.toFixed(2), '30000.00');
  assert.equal(out.spouse.byEntityId[a.id]?.pensionSplitTransferIn.toFixed(2), '0.00');
  assert.equal(out.spouse.byEntityId[b.id]?.pensionSplitTransferOut.toFixed(2), '0.00');
  assert.equal(out.spouse.byEntityId[b.id]?.pensionSplitTransferIn.toFixed(2), '30000.00');

  // Both personals compute via the integrated (non-cached) path because shifts apply.
  assert.equal(out.personal.length, 2);
  const aResult = out.personal.find((p) => p.scenario.entityId === a.id)!;
  const bResult = out.personal.find((p) => p.scenario.entityId === b.id)!;
  assert.equal(aResult.computed.factsHash, 'household-integrated');
  assert.equal(bResult.computed.factsHash, 'household-integrated');

  // Pension-split shifts are PENSION income, not employment (audit fix): A's
  // L10100 stays at the full 120k (no phantom CPP/EI reduction), the −30k nets
  // off A's totalIncome like the L21000 deduction would, and B's +30k lands on
  // the pension line (L11500), not L10100.
  const aEmp = (aResult.computed.lines as Array<{ code: string; amount: string }>)
    .find((l) => l.code === 'L10100');
  const bPension = (bResult.computed.lines as Array<{ code: string; amount: string }>)
    .find((l) => l.code === 'L11500');
  assert.ok(aEmp, 'expected L10100 on A');
  assert.ok(bPension, 'expected L11500 on B for the routed split');
  assert.equal(aEmp.amount, '120000', 'employment income is not reduced by a pension split');
  assert.equal(bPension.amount, '30000');
  assert.equal(
    D(aResult.computed.totals.totalIncome as string).toFixed(2), '90000.00',
    'A totalIncome reflects 120k − 30k transfer-out',
  );
  assert.equal(
    D(bResult.computed.totals.totalIncome as string).toFixed(2), '30000.00',
    'B totalIncome reflects +30k transfer-in',
  );
});

test('routed ownerComp salary reaches the T1 even when the shareholder has a T4 slip', async () => {
  // Regression (audit fix): buildT1 prefers T4 box 14 over computed employment
  // rows, so a routed salary injected as a plain employmentIncome row was
  // silently discarded for anyone with a T4 — an ownerComp.<id>.salary of $60k
  // changed that shareholder's T1 by $0.
  const { household, personal, corp } = await seedHouseholdWithCorpAndPersonal();
  await TaxSlip.create({
    entityId: personal.id, year: 2025, slipType: 'T4', issuer: 'DayJob Inc.',
    boxValues: { box14: 80000 },
  } as never);
  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'Salary with T4', notes: null,
  });
  const corpBaseline = await ensureCorpBaselineScenario(corp.id, 2025);
  await Scenario.create({
    parentId: corpBaseline.id, householdPlanId: plan.id,
    entityId: corp.id, year: 2025, name: 'Salary heavy', kind: 'fork',
    overrides: {
      [`ownerComp.${personal.id}.salary`]: 60000,
      'corp.salaryPaid': 60000,
    },
    assumptions: {}, nextYearId: null, notes: null,
  });
  const personalBaseline = await ensureBaselineScenario(personal.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const out = await computeHouseholdPlan(plan.id);
  assert.equal(out.personal.length, 1);
  const empLine = (out.personal[0].computed.lines as Array<{ code: string; amount: string }>)
    .find((l) => l.code === 'L10100');
  assert.ok(empLine, 'expected L10100 line on personal T1');
  assert.equal(empLine.amount, '140000', 'T4 box 14 (80k) + routed salary (60k)');
});

test('corp dividend ledger auto-flows to the owner T1 (non-eligible)', async () => {
  // Seed: household, personal entity P, corp entity C with C.ownerEntityId = P.id
  const household = await Household.create({ name: 'DivFlow' });
  const personalEntity = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const corpEntity = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'C',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  await corpEntity.update({ ownerEntityId: personalEntity.id });

  // Two dividend_credit ShareholderLoan rows totalling $23,000 in the corp FY 2025
  await ShareholderLoan.create({
    entityId: corpEntity.id,
    kind: 'dividend_credit',
    amount: '20000.0000',
    date: '2025-06-01',
    description: null,
  });
  await ShareholderLoan.create({
    entityId: corpEntity.id,
    kind: 'dividend_credit',
    amount: '3000.0000',
    date: '2025-09-01',
    description: null,
  });

  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'DivFlow Plan', notes: null,
  });

  // Corp scenario: plain baseline linked to plan — NO ownerComp.* override
  const corpBaseline = await ensureCorpBaselineScenario(corpEntity.id, 2025);
  await corpBaseline.update({ householdPlanId: plan.id });

  // Personal scenario: plain baseline linked to plan
  const personalBaseline = await ensureBaselineScenario(personalEntity.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const result = await computeHouseholdPlan(plan.id);

  const personal = result.personal.find((p) => p.scenario.entityId === personalEntity.id)!;
  assert.ok(personal, 'expected a personal result');

  // L12010 (taxable non-eligible dividends, grossed up 15%) should be > 0
  const l12010 = (personal.computed.lines as Array<{ code: string; amount: string }>)
    .find((l) => l.code === 'L12010');
  assert.ok(l12010 && Number(l12010.amount) > 0, 'non-eligible dividends present on owner T1');
});

test('manual ownerComp override wins over the dividend ledger', async () => {
  // Same setup as above but corp scenario has ownerComp.<P.id>.nonEligibleDividend = 5000
  const household = await Household.create({ name: 'DivOverride' });
  const personalEntity = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const corpEntity = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'C',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  await corpEntity.update({ ownerEntityId: personalEntity.id });

  // Two dividend_credit rows totalling $23,000 — should NOT flow through (override wins)
  await ShareholderLoan.create({
    entityId: corpEntity.id,
    kind: 'dividend_credit',
    amount: '20000.0000',
    date: '2025-06-01',
    description: null,
  });
  await ShareholderLoan.create({
    entityId: corpEntity.id,
    kind: 'dividend_credit',
    amount: '3000.0000',
    date: '2025-09-01',
    description: null,
  });

  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'DivOverride Plan', notes: null,
  });

  // Corp scenario: fork with ownerComp override of 5000 non-eligible dividend
  const corpBaseline = await ensureCorpBaselineScenario(corpEntity.id, 2025);
  await Scenario.create({
    parentId: corpBaseline.id, householdPlanId: plan.id,
    entityId: corpEntity.id, year: 2025, name: 'Corp override fork', kind: 'fork',
    overrides: { [`ownerComp.${personalEntity.id}.nonEligibleDividend`]: 5000 },
    assumptions: {}, nextYearId: null, notes: null,
  });

  // Personal scenario: plain baseline linked to plan
  const personalBaseline = await ensureBaselineScenario(personalEntity.id, 2025);
  await personalBaseline.update({ householdPlanId: plan.id });

  const result = await computeHouseholdPlan(plan.id);

  // The manual override of 5000 should win — not the 23000 from the ledger
  const nonEligDiv = result.integration.byShareholder[personalEntity.id]?.nonEligibleDividends;
  assert.ok(nonEligDiv, 'expected nonEligibleDividends routed to personal entity');
  assert.equal(nonEligDiv.toString(), '5000');
});

// ---------------------------------------------------------------------------
// A corp with a linked owner, both baselines in one plan. Shared by the
// dividend-routing and owner-compensation tests below.
// ---------------------------------------------------------------------------

async function seedOwnedCorp() {
  const household = await Household.create({ name: 'Owned' });
  const owner = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'Owner',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const corp = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Opco',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31', ownerEntityId: owner.id,
  });
  const corpAccount = await Account.create({
    name: 'Corp Chq', householdId: household.id, accountType: 'checking',
    entityId: corp.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  const ownerAccount = await Account.create({
    name: 'Owner Chq', householdId: household.id, accountType: 'checking',
    entityId: owner.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  const plan = await HouseholdPlan.create({
    householdId: household.id, name: 'Plan', notes: null,
  });
  const corpBaseline = await ensureCorpBaselineScenario(corp.id, 2025);
  const ownerBaseline = await ensureBaselineScenario(owner.id, 2025);
  await corpBaseline.update({ householdPlanId: plan.id });
  await ownerBaseline.update({ householdPlanId: plan.id });

  let n = 0;
  const addTxn = (side: 'corp' | 'owner', over: Record<string, unknown>) => {
    n += 1;
    return Transaction.create({
      accountId: side === 'corp' ? corpAccount.id : ownerAccount.id,
      entityId: side === 'corp' ? corp.id : owner.id,
      householdId: household.id, date: '2025-06-01', currency: 'CAD',
      merchantRaw: 'Transfer', merchantClean: 'Transfer', importBatch: 'seed',
      sourceRowFingerprint: `fp-${n}`, sourceIdentityFingerprint: `sif-${n}`,
      ...over,
    } as never);
  };
  /** A corp→owner transfer with both legs imported and linked. */
  const addTransfer = async (
    amount: number,
    corpOver: Record<string, unknown> = {},
    ownerOver: Record<string, unknown> = {},
  ) => {
    const out = await addTxn('corp', { amount: String(-amount), ...corpOver });
    const inn = await addTxn('owner', { amount: String(amount), linkedTransactionId: out.id, ...ownerOver });
    return { out, inn };
  };
  return { household, owner, corp, plan, corpBaseline, ownerBaseline, addTxn, addTransfer };
}

function lineOf(entry: { computed: { lines: unknown } } | undefined, code: string): string {
  const line = (entry?.computed.lines as Array<{ code: string; amount: string }>)
    ?.find((l) => l.code === code);
  return D(line?.amount ?? '0').toFixed(2);
}

test('a dividend classified on both transfer legs is taxed once in a plan, as it is alone', async () => {
  const s = await seedOwnedCorp();
  const div = { taxTreatmentOverride: 'non_eligible_dividend' };
  const { out, inn } = await s.addTransfer(50000, div, div);
  await out.update({ linkedTransactionId: inn.id });

  const alone = await computeScenario(s.ownerBaseline.id);
  assert.equal(lineOf({ computed: alone.result }, 'L12010'), '57500.00');

  const inPlan = await computeHouseholdPlan(s.plan.id);
  assert.equal(lineOf(inPlan.personal[0], 'L12010'), '57500.00');
  assert.equal(
    D(inPlan.personal[0].computed.totals.totalPayable as string).toFixed(2),
    D(alone.result.totals.totalPayable as string).toFixed(2),
  );
});

test('the owner leg counts as reported however it is linked, classified or dated', async () => {
  const s = await seedOwnedCorp();
  const div = { taxTreatmentOverride: 'eligible_dividend' };
  // Only the owner's row carries the link, and it settles in the next tax year.
  await s.addTransfer(10000, div, { ...div, date: '2026-01-02' });
  // The owner's row is classified through its category, not an override.
  const category = await Category.create({
    householdId: s.household.id, name: 'Dividends from Opco', taxTreatment: 'eligible_dividend',
  } as never);
  await s.addTransfer(20000, div, { finalCategoryId: category.id, finalCategory: category.name });

  const plan = await computeHouseholdPlan(s.plan.id);
  assert.deepEqual(Object.keys(plan.integration.byShareholder), [], 'nothing left to route');
});

test('a corp dividend whose owner leg is missing or unclassified still routes to the owner', async () => {
  const s = await seedOwnedCorp();
  await s.addTxn('corp', { amount: '-7000', taxTreatmentOverride: 'non_eligible_dividend' });
  await s.addTransfer(3000, { taxTreatmentOverride: 'non_eligible_dividend' });

  const plan = await computeHouseholdPlan(s.plan.id);
  assert.equal(plan.integration.byShareholder[s.owner.id].nonEligibleDividends.toFixed(2), '10000.00');
  assert.equal(lineOf(plan.personal[0], 'L12010'), '11500.00'); // 10,000 × 1.15, once
});

// ---------------------------------------------------------------------------
// Owner-compensation levers reach the corporation's return, not only the T1.
// ---------------------------------------------------------------------------

function totalOf(entry: { computed: { totals: Record<string, unknown> } } | undefined, key: string): string {
  return D(String(entry?.computed.totals[key] ?? '0')).toFixed(2);
}

/** `seedOwnedCorp` with 300,000 of revenue, and helpers to move its levers. */
async function seedLevers(corpOverrides: Record<string, unknown> = {}) {
  const s = await seedOwnedCorp();
  await s.addTxn('corp', {
    amount: '300000', txnType: 'income', merchantRaw: 'CLIENT', merchantClean: 'CLIENT',
  });
  const lever = (field: string, shareholderId = s.owner.id) => `ownerComp.${shareholderId}.${field}`;
  await s.corpBaseline.update({ overrides: corpOverrides });
  const setLevers = (levers: Record<string, unknown>) =>
    s.corpBaseline.update({ overrides: { ...corpOverrides, ...levers } });
  return { ...s, lever, setLevers };
}

test('salary and bonus levers are deducted on the T2 and taxed on the T1', async () => {
  const s = await seedLevers();
  const before = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(before.corp[0], 'taxableIncome'), '300000.00');

  await s.setLevers({ [s.lever('salary')]: 80000, [s.lever('bonus')]: 20000 });
  const after = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(after.corp[0], 'taxableIncome'), '200000.00');
  assert.equal(totalOf(after.corp[0], 'netTaxPayable'), '24400.00'); // 200,000 × 12.2%
  assert.equal(lineOf(after.personal[0], 'L10100'), '100000.00');

  // The corporation's own tab shows the same return as the plan.
  const alone = await computeCorpScenario(s.corpBaseline.id);
  assert.equal(alone.result.totals.netTaxPayable, after.corp[0].computed.totals.netTaxPayable);
});

test('a salary lever adds to salary already paid; corp.salaryPaid is the total and is not added to', async () => {
  const s = await seedLevers();
  // A classified salary transfer: already on the owner's T1, already deducted.
  await s.addTransfer(
    30000, { taxTreatmentOverride: 'salary' }, { taxTreatmentOverride: 'salary' },
  );
  await s.setLevers({ [s.lever('salary')]: 50000 });
  const added = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(added.corp[0], 'taxableIncome'), '220000.00');
  assert.equal(lineOf(added.personal[0], 'L10100'), '80000.00');

  await s.setLevers({ [s.lever('salary')]: 60000, 'corp.salaryPaid': 60000 });
  const total = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(total.corp[0], 'taxableIncome'), '240000.00');

  await s.setLevers({ [s.lever('salary')]: 90000, 'corp.salaryPaid': 60000 });
  const short = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(short.corp[0], 'taxableIncome'), '210000.00', 'the total cannot be below the levers');
});

test('a dividend lever triggers the refund and draws down the pools', async () => {
  const s = await seedLevers({ 'corp.openingGrip': 100000, 'corp.openingCda': 30000 });
  await Carryforward.create({
    entityId: s.corp.id, kind: 'nerdtoh', asOfYear: 2024, amount: '10000',
  } as never);
  await s.setLevers({
    [s.lever('eligibleDividend')]: 80000,
    [s.lever('nonEligibleDividend')]: 20000,
    [s.lever('capitalDividend')]: 25000,
  });
  const plan = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(plan.corp[0], 'dividendRefund'), '7666.00'); // 20,000 × 38.33%
  assert.equal(totalOf(plan.corp[0], 'nerdtohEnding'), '2334.00');
  assert.equal(totalOf(plan.corp[0], 'gripEnding'), '20000.00');
  assert.equal(totalOf(plan.corp[0], 'cdaEnding'), '5000.00');
  assert.deepEqual(plan.integration.warnings, [], 'both pools cover what was paid');
});

test('dividends within GRIP raise no warning, whether a lever or the ledger pays them', async () => {
  const s = await seedLevers({ 'corp.openingGrip': 50000 });
  await s.addTxn('corp', { amount: '-40000', taxTreatmentOverride: 'eligible_dividend' });
  const within = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(within.corp[0], 'gripEnding'), '10000.00');
  assert.deepEqual(within.integration.warnings, []);

  // One more, already on the owner's T1, takes the pool past its balance.
  const div = { taxTreatmentOverride: 'eligible_dividend' };
  await s.addTransfer(20000, div, div);
  const over = await computeHouseholdPlan(s.plan.id);
  assert.equal(over.integration.warnings.length, 1);
  assert.match(over.integration.warnings[0].message, /GRIP balance \(30000\.00\)/);
});

test('a lever replaces the ledger dividends it stands in for, on both returns', async () => {
  const s = await seedLevers();
  await ShareholderLoan.create({
    entityId: s.corp.id, kind: 'dividend_credit', amount: '23000', date: '2025-06-01', description: null,
  });
  const div = { taxTreatmentOverride: 'non_eligible_dividend' };
  await s.addTransfer(4000, div, div); // on the owner's T1 already, so it stays
  await s.setLevers({ [s.lever('nonEligibleDividend')]: 5000 });

  const facts = await resolveCorpScenario(s.corpBaseline.id);
  const paid = facts.dividendsPaid.map((d) => d.amount.toFixed(2)).sort();
  assert.deepEqual(paid, ['4000.00', '5000.00']);
  const plan = await computeHouseholdPlan(s.plan.id);
  assert.equal(lineOf(plan.personal[0], 'L12010'), '10350.00'); // 9,000 × 1.15
});

test("another shareholder's lever is paid by the corporation but not routed to the owner", async () => {
  const s = await seedLevers();
  const spouse = await Entity.create({
    householdId: s.household.id, kind: 'personal', legalName: 'Spouse',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  await s.addTxn('corp', { amount: '-7000', taxTreatmentOverride: 'non_eligible_dividend' });
  await s.setLevers({ [s.lever('nonEligibleDividend', spouse.id)]: 5000 });

  const plan = await computeHouseholdPlan(s.plan.id);
  const { byShareholder } = plan.integration;
  assert.equal(byShareholder[spouse.id].nonEligibleDividends.toFixed(2), '5000.00');
  assert.equal(byShareholder[s.owner.id].nonEligibleDividends.toFixed(2), '7000.00');
});

test('a fork inherits the levers of the scenario it was forked from', async () => {
  const s = await seedLevers();
  await s.setLevers({ [s.lever('salary')]: 80000 });
  await s.corpBaseline.update({ householdPlanId: null });
  await Scenario.create({
    parentId: s.corpBaseline.id, householdPlanId: s.plan.id, entityId: s.corp.id, year: 2025,
    name: 'Child', kind: 'fork', overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const plan = await computeHouseholdPlan(s.plan.id);
  assert.equal(totalOf(plan.corp[0], 'taxableIncome'), '220000.00');
  assert.equal(lineOf(plan.personal[0], 'L10100'), '80000.00');
});
