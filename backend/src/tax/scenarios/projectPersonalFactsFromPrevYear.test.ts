import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../../db';
import { resetTestDb } from '../../../test/helpers/resetTestDb';
import {
  Account, Entity, Household, Scenario, TaxSlip, Transaction,
  Carryforward,
} from '../../models';
import { projectPersonalFactsFromPrevYear } from './projectPersonalFactsFromPrevYear';
import { computeScenario } from './computeScenario';
import { ensureBaselineScenario } from './resolveScenario';

beforeEach(async () => { await resetTestDb(sequelize); });

async function seedPersonalWithEmployment() {
  const household = await Household.create({ name: 'T' });
  const entity = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'P',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const account = await Account.create({
    name: 'Chk', householdId: household.id, accountType: 'checking',
    entityId: entity.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  await Transaction.create({
    accountId: account.id, householdId: household.id, entityId: entity.id,
    date: '2025-03-15', amount: '80000', currency: 'CAD',
    finalCategory: 'employment_income',
    merchantRaw: 'E', merchantClean: 'E',
    importBatch: 'b', sourceRowFingerprint: 'fp1', sourceIdentityFingerprint: 'sif1',
  } as never);
  return { entity };
}

test('projects year+1 facts from year N actuals with zero inflation', async () => {
  const { entity } = await seedPersonalWithEmployment();
  const yearN = await ensureBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const facts = await projectPersonalFactsFromPrevYear(yearN1.id);
  assert.equal(facts.year, 2026);
  // Prior year had 80k employment; with inflation=0 (default) projection carries 80k.
  assert.equal(facts.employmentIncome.length, 1);
  assert.equal(facts.employmentIncome[0].cadAmount.toFixed(2), '80000.00');
});

test('applies inflation multiplier from assumptions', async () => {
  const { entity } = await seedPersonalWithEmployment();
  const yearN = await ensureBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: { inflation: 0.025 }, nextYearId: null, notes: null,
  });
  const facts = await projectPersonalFactsFromPrevYear(yearN1.id);
  // 80000 × 1.025 = 82000
  assert.equal(facts.employmentIncome[0].cadAmount.toFixed(2), '82000.00');
});

test('seeds carryforwards from prior year roll-forward', async () => {
  const { entity } = await seedPersonalWithEmployment();
  const yearN = await ensureBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const facts = await projectPersonalFactsFromPrevYear(yearN1.id);
  // RRSP room earned in 2025 (18% × $80k = $14,400 capped at annual limit) should appear in 2026 carryforwards.
  // The exact figure depends on rate table; assert non-zero.
  assert.ok(facts.carryforwards.rrspRoom.greaterThan(0), 'RRSP room should be projected from prior earned income');
});

test('with a T4, the projection grows gross pay and its RRSP room, not net deposits', async () => {
  const { entity } = await seedPersonalWithEmployment(); // 80,000 of deposits
  await TaxSlip.create({
    entityId: entity.id, year: 2025, slipType: 'T4', issuer: 'E', boxValues: { box14: '110000.00' },
  } as never);
  const yearN = await ensureBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: { inflation: 0.02 }, nextYearId: null, notes: null,
  });
  const facts = await projectPersonalFactsFromPrevYear(yearN1.id);
  assert.deepEqual(facts.employmentIncome.map((i) => i.cadAmount.toFixed(2)), ['112200.00']);
  assert.equal(facts.carryforwards.rrspRoom.toFixed(2), '19800.00'); // 18% × 110,000
});

test('rejects when parent is not a year-N scenario for the same entity', async () => {
  const household = await Household.create({ name: 'T' });
  const entityA = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'A',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const entityB = await Entity.create({
    householdId: household.id, kind: 'personal', legalName: 'B',
    jurisdiction: 'CA-ON', fiscalYearEnd: null,
  });
  const yearN = await ensureBaselineScenario(entityA.id, 2025);
  const orphan = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entityB.id, year: 2026, name: 'X', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  await assert.rejects(() => projectPersonalFactsFromPrevYear(orphan.id), /belongs to a different entity/i);
});

test('rejects when scenario kind is not projection_root', async () => {
  const { entity } = await seedPersonalWithEmployment();
  const yearN = await ensureBaselineScenario(entity.id, 2025);
  await assert.rejects(() => projectPersonalFactsFromPrevYear(yearN.id), /projection_root/i);
});

test('fhsaRoom comes from the roll, like every other carryforward', async () => {
  // Found in review. Every sibling field reads `cfRows` — the rows the roll at the top
  // of this function just wrote for the parent year — but `fhsaRoom` alone read
  // `parentFacts.carryforwards.fhsaRoom`, which is the parent's INPUT room, a year too
  // early. So a projection discarded the new year's annual limit plus any carried-
  // forward unused room, and if the lifetime cap had been reached in the parent year
  // it kept deducting FHSA anyway.
  const { entity } = await seedPersonalWithEmployment();
  const yearN = await ensureBaselineScenario(entity.id, 2025);
  const yearN1 = await Scenario.create({
    parentId: yearN.id, householdPlanId: null,
    entityId: entity.id, year: 2026, name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  const facts = await projectPersonalFactsFromPrevYear(yearN1.id);

  // Nothing contributed in 2025: its unused 8,000 carries on top of 2026's own.
  assert.equal(
    facts.carryforwards.fhsaRoom.toFixed(2), '16000.00',
    'the projection must use the rolled room, not the parent year\'s own input room',
  );
});

test('projecting a what-if fork never touches the stored carryforwards', async () => {
  const { entity } = await seedPersonalWithEmployment();
  for (const [kind, amount] of [['rrsp_room', '58000'], ['cap_loss', '1200'], ['instalments_paid', '900']]) {
    await Carryforward.create({ entityId: entity.id, kind, asOfYear: 2025, amount, notes: 'from the NOA' } as never);
  }
  const snapshot = async () => (await Carryforward.findAll({ order: [['id', 'ASC']], raw: true }));
  const before = await snapshot();

  const baseline = await ensureBaselineScenario(entity.id, 2025);
  const fork = await Scenario.create({
    parentId: baseline.id, householdPlanId: null, entityId: entity.id, year: 2025,
    name: 'What if', kind: 'fork', assumptions: {}, nextYearId: null, notes: null,
    overrides: { 'income.employment': 0, 'deductions.rrspContrib': 40000, 'deductions.fhsaContrib': 8000 },
  });
  const projection = await Scenario.create({
    parentId: fork.id, householdPlanId: null, entityId: entity.id, year: 2026,
    name: 'Projection 2026', kind: 'projection_root',
    overrides: {}, assumptions: {}, nextYearId: null, notes: null,
  });
  await computeScenario(projection.id);
  assert.deepEqual(await snapshot(), before);

  // The what-if still carries into its own projection.
  const facts = await projectPersonalFactsFromPrevYear(projection.id);
  assert.equal(facts.carryforwards.fhsaLifetimeContributions.toFixed(2), '8000.00');
  assert.equal(facts.carryforwards.rrspRoom.toFixed(2), '0.00');
  assert.equal(facts.carryforwards.instalmentsPaid.toFixed(2), '900.00');
});
