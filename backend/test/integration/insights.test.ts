/**
 * Integration tests for /api/insights and the underlying detector runner.
 *
 * Runs in isolation (`yarn test:integration`) so DATABASE_URL is set before
 * any Sequelize import. Bootstraps a superadmin then seeds two non-superadmin
 * households to exercise scope isolation.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import request from 'supertest';
import { testAgent } from './_setup/testServer.js';
import { seedHousehold } from '../helpers/seedHousehold.js';
import { setupPgTestDb, teardownPgTestDb, type PgTestDb } from './_setup/pgTestDb.js';

let app: import('express').Express;
let primaryAgent: ReturnType<typeof request.agent>;
let primaryHouseholdId: number;
let primaryUserId: number;
let primaryContactId: number;
let primaryAccountId: number;
let otherAgent: ReturnType<typeof request.agent>;
let otherHouseholdId: number;
let testDb: PgTestDb;

async function makeAccount(emailPrefix: string, householdId: number, userId: number): Promise<number> {
  const models = await import('../../src/models');
  const account = await models.Account.create({
    householdId,
    ownerUserId: userId,
    owner: 'me',
    visibility: 'shared',
    name: `${emailPrefix} card`,
    accountType: 'credit',
    defaultCurrency: 'CAD',
    shortCode: emailPrefix.slice(0, 3).toUpperCase(),
  });
  return account.id;
}

async function createTransaction(
  householdId: number,
  accountId: number,
  date: string,
  merchant: string,
  amount: number,
  category: string | null = null,
  currency = 'CAD',
): Promise<number> {
  const models = await import('../../src/models');
  const t = await models.Transaction.create({
    accountId,
    householdId,
    visibility: 'shared',
    ownershipType: 'me',
    ownershipContactId: null,
    importBatch: 'insights-test',
    date,
    merchantRaw: merchant,
    merchantClean: merchant,
    amount: amount.toFixed(4),
    currency,
    notes: null,
    sourceReference: null,
    sourceRowFingerprint: crypto.randomBytes(16).toString('hex'),
    sourceIdentityFingerprint: crypto.randomBytes(16).toString('hex'),
    appliedRuleId: null,
    autoCategory: null,
    categoryOverride: null,
    finalCategory: category,
    autoBusiness: null,
    businessOverride: null,
    autoSplitType: null,
    splitOverride: null,
    autoPctMe: null,
    pctMeOverride: null,
    finalPctMe: null,
    autoPctPartner: null,
    pctPartnerOverride: null,
    finalPctPartner: null,
    reviewFlag: false,
    reviewedAt: null,
    createdByUserId: null,
  });
  return t.id;
}

before(async () => {
  process.env.NODE_ENV = 'test';
  testDb = await setupPgTestDb('insights');

  const mod = await import('../../src/app.js');
  app = mod.default;

  const bootstrap = testAgent(app);
  const register = await bootstrap.post('/api/auth/register').send({
    email: 'superadmin@example.com',
    displayName: 'Super Admin',
    password: 'password123',
  });
  assert.equal(register.status, 201);

  const primary = await seedHousehold('Primary', 'Sam Partner');
  primaryHouseholdId = primary.householdId;
  primaryUserId = primary.userId;
  primaryContactId = primary.contactId;
  primaryAccountId = await makeAccount('Primary', primary.householdId, primary.userId);
  primaryAgent = testAgent(app);
  primaryAgent.jar.setCookie(`cashflow_session=${primary.token}; Path=/`);

  const other = await seedHousehold('Other', 'Their Friend');
  otherHouseholdId = other.householdId;
  await makeAccount('Other', other.householdId, other.userId);
  otherAgent = testAgent(app);
  otherAgent.jar.setCookie(`cashflow_session=${other.token}; Path=/`);
});

after(async () => {
  await teardownPgTestDb(testDb);
});

// ---- POST /api/insights/run ---------------------------------------------

test('POST /api/insights/run creates rows from seeded duplicate txns', async () => {
  // Seed two charges from the same merchant within 3 days
  const now = new Date();
  const isoDay = (offset: number) => {
    const d = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
  };
  await createTransaction(primaryHouseholdId, primaryAccountId, isoDay(2), 'Costco', -123.45);
  await createTransaction(primaryHouseholdId, primaryAccountId, isoDay(1), 'Costco', -123.45);

  const runRes = await primaryAgent.post('/api/insights/run');
  assert.equal(runRes.status, 200);
  assert.ok(runRes.body.total >= 1);
  assert.ok((runRes.body.detectorCounts.duplicate_transactions ?? 0) >= 1);

  const listRes = await primaryAgent.get('/api/insights');
  assert.equal(listRes.status, 200);
  const items = listRes.body.data as Array<{ type: string; status: string }>;
  const dup = items.find((i) => i.type === 'duplicate_transactions');
  assert.ok(dup, 'expected a duplicate_transactions insight');
  assert.equal(dup!.status, 'open');
});

test('POST /api/insights/run is idempotent — same fingerprint refreshes instead of duplicating', async () => {
  const firstRun = await primaryAgent.post('/api/insights/run');
  assert.equal(firstRun.status, 200);
  const firstList = await primaryAgent.get('/api/insights');
  const firstCount = (firstList.body.data as unknown[]).length;

  const secondRun = await primaryAgent.post('/api/insights/run');
  assert.equal(secondRun.status, 200);
  const secondList = await primaryAgent.get('/api/insights');
  assert.equal((secondList.body.data as unknown[]).length, firstCount);
  // Second run should refresh, not create
  assert.equal(secondRun.body.created, 0);
  assert.ok(secondRun.body.refreshed >= 1);
});

// ---- PATCH /api/insights/:id -------------------------------------------

test('PATCH /api/insights/:id updates status to dismissed', async () => {
  const list = await primaryAgent.get('/api/insights');
  const insightId = (list.body.data as Array<{ id: number }>)[0].id;
  const res = await primaryAgent.patch(`/api/insights/${insightId}`).send({ status: 'dismissed' });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'dismissed');
});

test('PATCH /api/insights/:id rejects unknown status', async () => {
  const list = await primaryAgent.get('/api/insights');
  const insightId = (list.body.data as Array<{ id: number }>)[0].id;
  const res = await primaryAgent.patch(`/api/insights/${insightId}`).send({ status: 'lol' });
  assert.equal(res.status, 400);
});

test('PATCH /api/insights/:id 404s for a missing id', async () => {
  const res = await primaryAgent.patch('/api/insights/99999').send({ status: 'resolved' });
  assert.equal(res.status, 404);
});

// ---- GET /api/insights ?status= ----------------------------------------

test('GET /api/insights?status= filters by status', async () => {
  const dismissed = await primaryAgent.get('/api/insights?status=dismissed');
  assert.equal(dismissed.status, 200);
  const items = dismissed.body.data as Array<{ status: string }>;
  for (const i of items) assert.equal(i.status, 'dismissed');

  const open = await primaryAgent.get('/api/insights?status=open');
  assert.equal(open.status, 200);
  const openItems = open.body.data as Array<{ status: string }>;
  for (const i of openItems) assert.equal(i.status, 'open');
});

test('GET /api/insights?status=garbage rejects unknown status', async () => {
  const res = await primaryAgent.get('/api/insights?status=garbage');
  assert.equal(res.status, 400);
});

// ---- GET /api/insights ?type= ------------------------------------------

test('GET /api/insights?type= filters by insight type', async () => {
  // The primary household has a duplicate_transactions insight from the earlier
  // run tests. The seeded fixtures only produce that one type, so seed a second,
  // distinct type directly — otherwise the filter has nothing to isolate against.
  const models = await import('../../src/models');
  const spikeTxnId = await createTransaction(
    primaryHouseholdId,
    primaryAccountId,
    new Date().toISOString().slice(0, 10),
    'SpikeShop',
    -10,
  );
  await models.Insight.create({
    householdId: primaryHouseholdId,
    userId: primaryUserId,
    type: 'merchant_spend_spike',
    severity: 'info',
    title: 'seed spike for type-filter test',
    description: null,
    entityType: null,
    entityId: null,
    status: 'open',
    fingerprint: 'seed:type-filter:merchant_spend_spike',
    // Without its contributing ids a spike is hidden from every member.
    metadata: { transactionIds: [spikeTxnId] },
    detectedAt: new Date(),
  });

  const all = await primaryAgent.get('/api/insights');
  const allTypes = new Set(
    (all.body.data as Array<{ type: string }>).map((i) => i.type),
  );
  assert.ok(allTypes.has('duplicate_transactions'));
  assert.ok(allTypes.size > 1, 'precondition: more than one insight type present');

  const filtered = await primaryAgent.get(
    '/api/insights?type=duplicate_transactions',
  );
  assert.equal(filtered.status, 200);
  const items = filtered.body.data as Array<{ type: string }>;
  assert.ok(items.length >= 1);
  for (const i of items) assert.equal(i.type, 'duplicate_transactions');
});

test('GET /api/insights?type= combines with the status filter', async () => {
  const res = await primaryAgent.get(
    '/api/insights?type=duplicate_transactions&status=open',
  );
  assert.equal(res.status, 200);
  const items = res.body.data as Array<{ type: string; status: string }>;
  for (const i of items) {
    assert.equal(i.type, 'duplicate_transactions');
    assert.equal(i.status, 'open');
  }
});

test('GET /api/insights with an unknown type returns an empty list (type is open STRING)', async () => {
  const res = await primaryAgent.get('/api/insights?type=not_a_real_type');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, []);
});

test('POST /api/insights/run surfaces a category_trend, retrievable via ?type=category_trend (issue #797)', async () => {
  // Seed a sustained 3-month rise on a fresh category so detectCategoryTrend
  // fires: Mar 200 → Apr 250 → May 300 relative to a June "now".
  const now = new Date();
  const monthIso = (offset: number, day = 10): string => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, day));
    return d.toISOString().slice(0, 10);
  };
  await createTransaction(primaryHouseholdId, primaryAccountId, monthIso(3), 'TrendShop', -200, 'TrendCat-797');
  await createTransaction(primaryHouseholdId, primaryAccountId, monthIso(2), 'TrendShop', -250, 'TrendCat-797');
  await createTransaction(primaryHouseholdId, primaryAccountId, monthIso(1), 'TrendShop', -300, 'TrendCat-797');

  const run = await primaryAgent.post('/api/insights/run');
  assert.equal(run.status, 200);

  const filtered = await primaryAgent.get('/api/insights?type=category_trend');
  assert.equal(filtered.status, 200);
  const items = filtered.body.data as Array<{ type: string; title: string }>;
  assert.ok(items.length >= 1, 'expected at least one category_trend row');
  for (const i of items) assert.equal(i.type, 'category_trend');
  assert.ok(items.some((i) => i.title.includes('TrendCat-797')));
});

// ---- Household scope isolation -----------------------------------------

test('GET /api/insights does not leak rows from other households', async () => {
  // Seed an insight-worthy state in the OTHER household
  const otherList0 = await otherAgent.get('/api/insights');
  assert.equal(otherList0.status, 200);
  assert.equal((otherList0.body.data as unknown[]).length, 0);

  const primaryList = await primaryAgent.get('/api/insights');
  const otherList = await otherAgent.get('/api/insights');
  assert.ok((primaryList.body.data as unknown[]).length > 0);
  assert.equal((otherList.body.data as unknown[]).length, 0);
});

test('PATCH /api/insights/:id 404s when targeting another household', async () => {
  const list = await primaryAgent.get('/api/insights');
  const insightId = (list.body.data as Array<{ id: number }>)[0].id;
  const res = await otherAgent.patch(`/api/insights/${insightId}`).send({ status: 'dismissed' });
  assert.equal(res.status, 404);
});

// ---- Settlement imbalance end-to-end ------------------------------------

test('POST /api/insights/run reports the partner balance, not the settlement rows', async () => {
  const models = await import('../../src/models');
  const settlementInsight = async () => {
    const run = await primaryAgent.post('/api/insights/run');
    assert.equal(run.status, 200);
    const list = await primaryAgent.get('/api/insights?status=open&type=settlement_imbalance');
    return (list.body.data as Array<{ metadata: { netAmount: number; direction: string } }>)[0];
  };

  // The contact's half of a purchase the user paid for.
  const splitTxnId = await createTransaction(
    primaryHouseholdId,
    primaryAccountId,
    '2026-05-01',
    'Hotel',
    -1400,
  );
  await models.Transaction.update(
    {
      ownershipType: 'contact',
      ownershipContactId: primaryContactId,
      myShareAmount: '-700.0000',
      partnerShareAmount: '-700.0000',
    },
    { where: { id: splitTxnId } },
  );
  const owed = await settlementInsight();
  assert.ok(owed, 'expected settlement_imbalance insight');
  assert.equal(owed.metadata.netAmount, 700);
  assert.equal(owed.metadata.direction, 'partner_owes_you');

  // Paying it off clears the insight instead of raising the opposite one.
  await models.PartnerSettlement.create({
    householdId: primaryHouseholdId,
    contactId: primaryContactId,
    direction: 'partner_paid_me',
    currency: 'CAD',
    amount: '700.0000',
    settledDate: '2026-05-02',
    notes: null,
  });
  assert.equal(await settlementInsight(), undefined);
});

// Make unused variables visible to satisfy lint
void primaryUserId;
void otherHouseholdId;
