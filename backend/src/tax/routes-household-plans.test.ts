/**
 * Integration tests for /api/tax/household-plans CRUD + compute routes
 * (P8b Task 6).
 *
 * Mirrors the auth-setup pattern from routes-corp-scenarios.test.ts:
 * - sequelize.sync({ force: true }) instead of running migrations.
 * - Models imported BEFORE sync so all model tables are registered/created.
 * - Direct User + Household + HouseholdMember + Session creation, then
 *   request.agent(app) with cookie injection.
 *
 * The compute route requires a corp scenario with active business income and
 * a personal scenario linked to the same plan. The seed creates one of each
 * plus a business-revenue txn so the baselines have non-trivial facts.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import crypto from 'crypto';

let app: import('express').Express;
let authed: ReturnType<typeof request.agent>;
let householdId: number;
let personalEntityId: number;
let corpEntityId: number;

function assertStatus(res: request.Response, expected: number): void {
  assert.equal(
    res.status,
    expected,
    `expected ${expected}, got ${res.status}: ${JSON.stringify(res.body)}`,
  );
}

async function createPlan(
  name: string,
  notes?: string | null,
): Promise<{ id: number; name: string; notes: string | null }> {
  const res = await authed
    .post('/api/tax/household-plans')
    .send(notes === undefined ? { name } : { name, notes });
  assertStatus(res, 201);
  return res.body.plan;
}

async function createPersonalScenario(name: string): Promise<number> {
  const res = await authed.post('/api/tax/scenarios/personal').send({
    entityId: personalEntityId,
    year: 2025,
    name,
    overrides: {},
  });
  assertStatus(res, 201);
  return res.body.scenario.id;
}

async function createOtherHouseholdPlan(label: string): Promise<{ id: number }> {
  const models = await import('../models/index.js');
  const otherHousehold = await models.Household.create({ name: label });
  return models.HouseholdPlan.create({
    householdId: otherHousehold.id,
    name: 'Theirs',
    notes: null,
  });
}

before(async () => {
  process.env.NODE_ENV = 'test';
  const { sequelize } = await import('../db.js');
  // Import models BEFORE sync so all model tables are registered/created.
  const models = await import('../models/index.js');
  await sequelize.sync({ force: true });

  const mod = await import('../app.js');
  app = mod.default;

  const { hashPassword, hashToken } = await import('../auth/password.js');

  const password = await hashPassword('password123');
  const user = await models.User.create({
    email: `household-plans-${Date.now()}@example.com`,
    displayName: 'Household Plans Test',
    globalRole: 'user',
    passwordHash: password.hash,
    passwordSalt: password.salt,
    passwordParams: password.params,
  });
  const household = await models.Household.create({ name: 'Household Plans HH' });
  householdId = household.id;
  await models.HouseholdMember.create({
    householdId: household.id,
    userId: user.id,
    role: 'owner',
  });

  const personal = await models.Entity.create({
    householdId: household.id,
    kind: 'personal',
    legalName: 'P',
    jurisdiction: 'CA-ON',
    fiscalYearEnd: null,
  });
  personalEntityId = personal.id;
  const corp = await models.Entity.create({
    householdId: household.id,
    kind: 'corp',
    legalName: 'C',
    jurisdiction: 'CA-ON',
    fiscalYearEnd: '12-31',
  });
  corpEntityId = corp.id;

  // Seed one business-revenue txn so the corp baseline has active business
  // income (so compute returns a non-zero T2).
  const corpAccount = await models.Account.create({
    name: 'CorpChk',
    householdId: household.id,
    accountType: 'checking',
    entityId: corp.id,
    taxStatus: 'non_registered',
    defaultCurrency: 'CAD',
  } as never);
  await models.Transaction.create({
    accountId: corpAccount.id,
    householdId: household.id,
    entityId: corp.id,
    date: '2025-03-15',
    amount: '300000',
    currency: 'CAD',
    finalCategory: 'business_revenue',
    finalBusiness: true,
    merchantRaw: 'C',
    merchantClean: 'C',
    importBatch: 'b',
    sourceRowFingerprint: 'fp1',
    sourceIdentityFingerprint: 'sif1',
  } as never);

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24);
  await models.Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt,
  });
  authed = request.agent(app);
  authed.jar.setCookie(`cashflow_session=${token}; Path=/`);
});

after(async () => {
  const { sequelize } = await import('../db.js');
  await sequelize.close();
});

// -- Unauthenticated --------------------------------------------------------

test('GET /api/tax/household-plans without auth returns 401', async () => {
  const res = await request(app).get('/api/tax/household-plans');
  assertStatus(res, 401);
});

test('POST /api/tax/household-plans without auth returns 401', async () => {
  const res = await request(app).post('/api/tax/household-plans').send({ name: 'X' });
  assertStatus(res, 401);
});

// -- CRUD happy paths -------------------------------------------------------

test('POST /api/tax/household-plans creates a plan', async () => {
  const plan = await createPlan('Salary heavy 2025', 'maximise CPP room');
  assert.equal(plan.name, 'Salary heavy 2025');
  assert.equal(plan.notes, 'maximise CPP room');
  assert.equal((plan as unknown as { householdId: number }).householdId, householdId);
});

test('POST without name returns 400', async () => {
  const res = await authed.post('/api/tax/household-plans').send({ notes: 'no name' });
  assertStatus(res, 400);
  assert.match(res.body.message, /name/i);
});

test('POST with empty-string name returns 400', async () => {
  const res = await authed
    .post('/api/tax/household-plans')
    .send({ name: '   ' });
  assertStatus(res, 400);
});

test('GET /api/tax/household-plans lists plans for the household', async () => {
  const res = await authed.get('/api/tax/household-plans');
  assertStatus(res, 200);
  assert.ok(Array.isArray(res.body.plans));
  // At least the plan from the create test above.
  assert.ok(res.body.plans.length >= 1);
  assert.ok(res.body.plans.every((p: { householdId: number }) => p.householdId === householdId));
});

test('GET /:id returns the plan + linked scenarios', async () => {
  const { id } = await createPlan('Detail-fetch');
  const res = await authed.get(`/api/tax/household-plans/${id}`);
  assertStatus(res, 200);
  assert.equal(res.body.plan.id, id);
  assert.ok(Array.isArray(res.body.scenarios));
  assert.equal(res.body.scenarios.length, 0);
});

test('GET /:id with non-existent ID returns 404', async () => {
  const res = await authed.get('/api/tax/household-plans/999999');
  assertStatus(res, 404);
});

test('PATCH /:id updates name + notes', async () => {
  const { id } = await createPlan('Patch-me');
  const res = await authed
    .patch(`/api/tax/household-plans/${id}`)
    .send({ name: 'Patched', notes: 'new notes' });
  assertStatus(res, 200);
  assert.equal(res.body.plan.name, 'Patched');
  assert.equal(res.body.plan.notes, 'new notes');
});

test('PATCH /:id can null out notes', async () => {
  const { id } = await createPlan('Null-notes', 'temporary');
  const res = await authed
    .patch(`/api/tax/household-plans/${id}`)
    .send({ notes: null });
  assertStatus(res, 200);
  assert.equal(res.body.plan.notes, null);
});

// -- Scenario link / unlink via PATCH --------------------------------------

test('PATCH /:id links scenarios via addScenarioIds', async () => {
  const { id: planId } = await createPlan('Link-test');
  const scenarioId = await createPersonalScenario('Link target');

  const res = await authed
    .patch(`/api/tax/household-plans/${planId}`)
    .send({ addScenarioIds: [scenarioId] });
  assertStatus(res, 200);

  // Verify via GET that the scenario is now linked.
  const detail = await authed.get(`/api/tax/household-plans/${planId}`);
  assertStatus(detail, 200);
  assert.ok(
    detail.body.scenarios.some((s: { id: number }) => s.id === scenarioId),
    `expected scenario ${scenarioId} linked to plan ${planId}`,
  );
});

test('PATCH /:id unlinks scenarios via removeScenarioIds', async () => {
  const { id: planId } = await createPlan('Unlink-test');
  const scenarioId = await createPersonalScenario('Unlink target');

  // Link first.
  await authed
    .patch(`/api/tax/household-plans/${planId}`)
    .send({ addScenarioIds: [scenarioId] });

  // Now unlink.
  const res = await authed
    .patch(`/api/tax/household-plans/${planId}`)
    .send({ removeScenarioIds: [scenarioId] });
  assertStatus(res, 200);

  const detail = await authed.get(`/api/tax/household-plans/${planId}`);
  assertStatus(detail, 200);
  assert.ok(
    !detail.body.scenarios.some((s: { id: number }) => s.id === scenarioId),
    `expected scenario ${scenarioId} unlinked from plan ${planId}`,
  );
});

// -- One tax year, one scenario per entity ----------------------------------

async function planScenarioIds(planId: number): Promise<number[]> {
  const detail = await authed.get(`/api/tax/household-plans/${planId}`);
  assertStatus(detail, 200);
  return detail.body.scenarios.map((s: { id: number }) => s.id).sort();
}

test('PATCH /:id refuses a scenario from another tax year and changes nothing', async () => {
  const { id: planId } = await createPlan('One-year');
  const personalId = await createPersonalScenario('This year');
  const nextYear = await authed.post('/api/tax/scenarios/corp').send({
    entityId: corpEntityId, year: 2026, name: 'Next year', overrides: {},
  });
  assertStatus(nextYear, 201);
  const url = `/api/tax/household-plans/${planId}`;

  const together = await authed.patch(url)
    .send({ name: 'Renamed', addScenarioIds: [personalId, nextYear.body.scenario.id] });
  assertStatus(together, 409);
  assert.match(together.body.error, /tax year.*2025.*2026/);
  assert.deepEqual(await planScenarioIds(planId), []);
  assert.equal((await authed.get(url)).body.plan.name, 'One-year');

  assertStatus(await authed.patch(url).send({ addScenarioIds: [personalId] }), 200);
  assertStatus(await authed.patch(url).send({ addScenarioIds: [nextYear.body.scenario.id] }), 409);
  assert.deepEqual(await planScenarioIds(planId), [personalId]);

  // Moving the whole plan to the other year in one request is fine.
  assertStatus(await authed.patch(url).send({
    addScenarioIds: [nextYear.body.scenario.id], removeScenarioIds: [personalId],
  }), 200);
  assert.deepEqual(await planScenarioIds(planId), [nextYear.body.scenario.id]);
});

test('PATCH /:id refuses a second scenario for the same entity', async () => {
  const { id: planId } = await createPlan('One-each');
  const first = await createPersonalScenario('First');
  const second = await createPersonalScenario('Second');
  const url = `/api/tax/household-plans/${planId}`;
  const res = await authed.patch(url).send({ addScenarioIds: [first, second] });
  assertStatus(res, 409);
  assert.match(res.body.error, /First.*Second/);
  assert.deepEqual(await planScenarioIds(planId), []);
});

test('projecting or forking a plan scenario leaves the plan as it was', async () => {
  const { id: planId } = await createPlan('Stays-put');
  const corp = await authed.post('/api/tax/scenarios/corp').send({
    entityId: corpEntityId, year: 2025, name: 'Dividend heavy',
    overrides: { [`ownerComp.${personalEntityId}.nonEligibleDividend`]: 50000 },
  });
  assertStatus(corp, 201);
  const corpId = corp.body.scenario.id;
  const personalId = await createPersonalScenario('Owner');
  await authed.patch(`/api/tax/household-plans/${planId}`).send({ addScenarioIds: [corpId, personalId] });

  const projection = await authed.post(`/api/tax/scenarios/corp/${corpId}/project-next-year`).send({});
  assertStatus(projection, 201);
  const fork = await authed.post(`/api/tax/scenarios/corp/${corpId}/fork`).send({});
  assertStatus(fork, 201);
  assert.deepEqual(await planScenarioIds(planId), [corpId, personalId].sort());

  // A lever on the projection is not this plan's year, so it cannot reach it.
  await authed.patch(`/api/tax/scenarios/corp/${projection.body.scenario.id}`)
    .send({ overrides: { [`ownerComp.${personalEntityId}.nonEligibleDividend`]: 60000 } });
  const res = await authed.get(`/api/tax/household-plans/${planId}/compute`);
  assertStatus(res, 200);
  assert.equal(res.body.corp.length, 1);
  assert.equal(res.body.integration.byShareholder[personalEntityId].nonEligibleDividends, '50000');
});

test('GET /:id/compute explains a plan that already mixes years instead of adding them up', async () => {
  const models = await import('../models/index.js');
  const { id: planId } = await createPlan('Old mixed plan');
  const personalId = await createPersonalScenario('Owner 2025');
  const nextYear = await authed.post('/api/tax/scenarios/corp').send({
    entityId: corpEntityId, year: 2026, name: 'Corp 2026', overrides: {},
  });
  await models.Scenario.update(
    { householdPlanId: planId }, { where: { id: [personalId, nextYear.body.scenario.id] } },
  );
  const url = `/api/tax/household-plans/${planId}`;
  const res = await authed.get(`${url}/compute`);
  assertStatus(res, 409);
  assert.match(res.body.error, /Owner 2025.*Corp 2026/);

  // It can still be renamed, and removing the odd one out repairs it.
  assertStatus(await authed.patch(url).send({ name: 'Being repaired' }), 200);
  assertStatus(
    await authed.patch(url).send({ removeScenarioIds: [nextYear.body.scenario.id] }), 200,
  );
  assertStatus(await authed.get(`${url}/compute`), 200);
});

// -- Compute happy path -----------------------------------------------------

test('GET /:id/compute returns integrated bundle with corp + personal', async () => {
  const { id: planId } = await createPlan('Compute-test');

  // Create a corp scenario with a salary override (routes employment income
  // into the personal entity via the integration router).
  const corpScen = await authed.post('/api/tax/scenarios/corp').send({
    entityId: corpEntityId,
    year: 2025,
    name: 'Salary heavy',
    overrides: {
      [`ownerComp.${personalEntityId}.salary`]: 60000,
      'corp.salaryPaid': 60000,
    },
  });
  assertStatus(corpScen, 201);
  const corpScenarioId = corpScen.body.scenario.id;

  const personalScenarioId = await createPersonalScenario('Personal target');

  // Link both into the plan.
  await authed.patch(`/api/tax/household-plans/${planId}`).send({
    addScenarioIds: [corpScenarioId, personalScenarioId],
  });

  const res = await authed.get(`/api/tax/household-plans/${planId}/compute`);
  assertStatus(res, 200);
  assert.equal(res.body.planId, planId);
  assert.equal(res.body.corp.length, 1);
  assert.equal(res.body.personal.length, 1);
  // Router routed the salary as employment income.
  const additions = res.body.integration.byShareholder[personalEntityId];
  assert.ok(additions, 'expected router output for personal entity');
});

// -- Cross-household 403s ---------------------------------------------------
//
// Each route that takes `:id` must reject when the caller's household doesn't
// own the plan. Table-driven so adding a new `:id` route is a one-line change.

const FORBIDDEN_CASES: Array<{
  name: string;
  label: string;
  call: (id: number) => Promise<request.Response>;
}> = [
  {
    name: 'GET /:id',
    label: 'Other GET HH',
    call: (id) => authed.get(`/api/tax/household-plans/${id}`),
  },
  {
    name: 'PATCH /:id',
    label: 'Other PATCH HH',
    call: (id) =>
      authed.patch(`/api/tax/household-plans/${id}`).send({ name: 'hijack' }),
  },
  {
    name: 'DELETE /:id',
    label: 'Other DELETE HH',
    call: (id) => authed.delete(`/api/tax/household-plans/${id}`),
  },
  {
    name: 'GET /:id/compute',
    label: 'Other COMPUTE HH',
    call: (id) => authed.get(`/api/tax/household-plans/${id}/compute`),
  },
];

for (const tc of FORBIDDEN_CASES) {
  test(`${tc.name} for another household returns 403`, async () => {
    const otherPlan = await createOtherHouseholdPlan(tc.label);
    const res = await tc.call(otherPlan.id);
    assertStatus(res, 403);
  });
}

// -- Listing isolation ------------------------------------------------------

test('GET / does not leak plans from other households', async () => {
  await createOtherHouseholdPlan('Isolation HH');
  const res = await authed.get('/api/tax/household-plans');
  assertStatus(res, 200);
  assert.ok(
    res.body.plans.every((p: { householdId: number }) => p.householdId === householdId),
    `leaked plans from other households: ${JSON.stringify(res.body.plans)}`,
  );
});

// -- DELETE happy path ------------------------------------------------------

test('DELETE /:id removes the plan and unlinks scenarios', async () => {
  const { id: planId } = await createPlan('Delete-me');

  // Link a scenario, then delete; scenario should survive with householdPlanId=null.
  const scenarioId = await createPersonalScenario('Survivor');
  await authed
    .patch(`/api/tax/household-plans/${planId}`)
    .send({ addScenarioIds: [scenarioId] });

  const res = await authed.delete(`/api/tax/household-plans/${planId}`);
  assertStatus(res, 204);

  // Plan is gone.
  const get = await authed.get(`/api/tax/household-plans/${planId}`);
  assertStatus(get, 404);

  // Scenario survives.
  const scenGet = await authed.get(`/api/tax/scenarios/personal/${scenarioId}`);
  assertStatus(scenGet, 200);
});
