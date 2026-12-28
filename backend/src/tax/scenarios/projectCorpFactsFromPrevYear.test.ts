import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../../db';
import { resetTestDb } from '../../../test/helpers/resetTestDb';
import {
  Account, Carryforward, Entity, Household, Scenario, Transaction,
} from '../../models';
import { projectCorpFactsFromPrevYear } from './projectCorpFactsFromPrevYear';
import { computeCorpScenario } from './computeCorpScenario';
import { ensureCorpBaselineScenario } from './resolveCorpScenario';

beforeEach(async () => { await resetTestDb(sequelize); });

async function seedCorpWithRevenue() {
  const household = await Household.create({ name: 'T' });
  const entity = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'C',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const account = await Account.create({
    name: 'CorpChk', householdId: household.id, accountType: 'checking',
    entityId: entity.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  await Transaction.create({
    accountId: account.id, householdId: household.id, entityId: entity.id,
    date: '2025-03-15', amount: '250000', currency: 'CAD',
    finalCategory: 'business_revenue', finalBusiness: true,
    merchantRaw: 'CUSTOMER', merchantClean: 'CUSTOMER',
    importBatch: 'b', sourceRowFingerprint: 'fp1', sourceIdentityFingerprint: 'sif1',
  } as never);
  return { entity };
}

test('projects year+1 corp facts from year N actuals with zero inflation', async () => {
  const { entity } = await seedCorpWithRevenue();
  const yearN = await ensureCorpBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const facts = await projectCorpFactsFromPrevYear(yearN1.id);
  assert.equal(facts.fiscalYear.startDate, '2026-01-01');
  assert.equal(facts.fiscalYear.endDate, '2026-12-31');
  // Prior year had 250k ABI; with inflation=0 (default) projection carries 250k.
  assert.equal(facts.activeBusinessIncome.length, 1);
  assert.equal(facts.activeBusinessIncome[0].cadAmount.toFixed(2), '250000.00');
});

test('projected year reads its own personal services business flag and keeps row sides', async () => {
  const { entity } = await seedCorpWithRevenue();
  // PSB in the projected year only — the 2025 parent is ordinary ABI.
  await entity.update({ personalServicesBusinessYears: [2026] });
  const yearN = await ensureCorpBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const facts = await projectCorpFactsFromPrevYear(yearN1.id);
  assert.equal(facts.personalServicesBusiness, true);
  assert.equal(facts.activeBusinessIncome[0].side, 'revenue');

  await entity.update({ personalServicesBusinessYears: [2025] });
  const unflagged = await projectCorpFactsFromPrevYear(yearN1.id);
  assert.equal(unflagged.personalServicesBusiness, undefined, 'the parent year\'s flag is not inherited');
});

test('applies inflation multiplier from assumptions', async () => {
  const { entity } = await seedCorpWithRevenue();
  const yearN = await ensureCorpBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: { inflation: 0.025 }, nextYearId: null, notes: null,
  });
  const facts = await projectCorpFactsFromPrevYear(yearN1.id);
  // 250000 × 1.025 = 256250
  assert.equal(facts.activeBusinessIncome[0].cadAmount.toFixed(2), '256250.00');
});

test('seeds carryforwards from prior year roll-forward (grip/cda/erdtoh/nerdtoh)', async () => {
  const { entity } = await seedCorpWithRevenue();
  const yearN = await ensureCorpBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const facts = await projectCorpFactsFromPrevYear(yearN1.id);
  // The projection opens on the 2025 return's closing balances. Verify the
  // carryforwards object has all 4 fields and the empty/initial corp starts with
  // zero balances after one year of pure ABI.
  assert.ok(facts.carryforwards.grip.greaterThanOrEqualTo(0), 'grip should be present');
  assert.ok(facts.carryforwards.cda.greaterThanOrEqualTo(0), 'cda should be present');
  assert.ok(facts.carryforwards.erdtoh.greaterThanOrEqualTo(0), 'erdtoh should be present');
  assert.ok(facts.carryforwards.nerdtoh.greaterThanOrEqualTo(0), 'nerdtoh should be present');
  // GRIP should grow when corp earns general-rate income (above SBD limit).
  // Pure $250k ABI is below $500k SBD limit so GRIP addition is 0; just assert
  // the field is wired through from the parent return.
  assert.equal(facts.carryforwards.grip.toFixed(2), '0.00');
});

test('projecting a what-if fork never touches the stored carryforwards', async () => {
  const { entity } = await seedCorpWithRevenue();
  await Carryforward.create({
    entityId: entity.id, kind: 'grip', asOfYear: 2025, amount: '70000', notes: 'from the T2',
  } as never);
  const snapshot = () => Carryforward.findAll({ order: [['id', 'ASC']], raw: true });
  const before = await snapshot();

  const baseline = await ensureCorpBaselineScenario(entity.id, 2025);
  const fork = await Scenario.create({
    parentId: baseline.id, householdPlanId: null, entityId: entity.id, year: 2025,
    name: 'What if', kind: 'fork', assumptions: {}, nextYearId: null, notes: null,
    overrides: { 'corp.openingGrip': 50000, 'corp.dividendsPaidEligible': 20000 },
  });
  const projection = await Scenario.create({
    parentId: fork.id, householdPlanId: null, entityId: entity.id, year: 2026,
    name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  await computeCorpScenario(projection.id);
  assert.deepEqual(await snapshot(), before);

  // The what-if still carries into its own projection.
  const facts = await projectCorpFactsFromPrevYear(projection.id);
  assert.equal(facts.carryforwards.grip.toFixed(2), '30000.00');
});

test('a loss the parent year used is not deducted again in the projection', async () => {
  const { entity } = await seedCorpWithRevenue(); // 250,000 of revenue in 2025
  const carry = (kind: string, amount: string) => Carryforward.create({
    entityId: entity.id, kind, asOfYear: 2024, amount,
  } as never);
  await carry('non_cap_loss', '60000');
  await carry('cap_loss', '4000');
  const baseline = await ensureCorpBaselineScenario(entity.id, 2025);
  const projection = await Scenario.create({
    parentId: baseline.id, householdPlanId: null, entityId: entity.id, year: 2026,
    name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const used = await computeCorpScenario(baseline.id);
  assert.equal(used.result.totals.taxableIncome, '190000');
  const next = await computeCorpScenario(projection.id);
  assert.equal(next.result.totals.taxableIncome, '250000');
  assert.equal(next.facts.carryforwards.nonCapLoss.toFixed(2), '0.00');
  assert.equal(next.facts.carryforwards.netCapitalLoss.toFixed(2), '4000.00', 'no gains, so unused');
});

test('rejects when parent is not a year-N scenario for the same entity', async () => {
  const household = await Household.create({ name: 'T' });
  const entityA = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'A',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const entityB = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'B',
    jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  });
  const yearN = await ensureCorpBaselineScenario(entityA.id, 2025);
  const orphan = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entityB.id, year: 2026, name: 'X', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  await assert.rejects(() => projectCorpFactsFromPrevYear(orphan.id), /belongs to a different entity/i);
});

test('rejects when scenario kind is not projection_root', async () => {
  const { entity } = await seedCorpWithRevenue();
  const yearN = await ensureCorpBaselineScenario(entity.id, 2025);
  await assert.rejects(() => projectCorpFactsFromPrevYear(yearN.id), /projection_root/i);
});
