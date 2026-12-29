/**
 * Integration tests for GET /api/tax/classification-queue (Task 6).
 *
 * Mirrors the auth-setup pattern from routes-tax-treatment.test.ts:
 * - sequelize.sync({ force: true }) instead of running migrations.
 * - Models imported BEFORE sync so all model tables are registered/created.
 * - Direct User + Household + HouseholdMember + Session creation, then
 *   request.agent(app) with cookie injection.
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
let personalAccountId: number;
let corpAccountId: number;

before(async () => {
  process.env.NODE_ENV = 'test';

  const { sequelize } = await import('../db.js');
  // Import models BEFORE sync so all model tables are registered and created.
  const models = await import('../models/index.js');
  await sequelize.sync({ force: true });

  const mod = await import('../app.js');
  app = mod.default;

  const { hashPassword, hashToken } = await import('../auth/password.js');

  const password = await hashPassword('password123');
  const user = await models.User.create({
    email: `classification-queue-${Date.now()}@example.com`,
    displayName: 'Classification Queue Test',
    globalRole: 'user',
    passwordHash: password.hash,
    passwordSalt: password.salt,
    passwordParams: password.params,
  });

  const household = await models.Household.create({ name: 'Classification Queue HH' });
  householdId = household.id;

  await models.HouseholdMember.create({
    householdId: household.id,
    userId: user.id,
    role: 'owner',
  });

  // Create personal entity
  const personalEntity = await models.Entity.create({
    householdId: household.id,
    kind: 'personal',
    legalName: 'Test Person',
    jurisdiction: 'CA-ON',
    fiscalYearEnd: null,
  } as never);
  personalEntityId = personalEntity.id;

  // Create corp entity in the same household
  const corpEntity = await models.Entity.create({
    householdId: household.id,
    kind: 'corp',
    legalName: 'Test Corp Inc',
    jurisdiction: 'CA-ON',
    fiscalYearEnd: '12-31',
  } as never);
  corpEntityId = corpEntity.id;

  // Create accounts for each entity
  const personalAccount = await models.Account.create({
    name: 'Personal Chk',
    householdId: household.id,
    accountType: 'checking',
    taxStatus: 'non_registered',
    defaultCurrency: 'CAD',
  } as never);
  personalAccountId = personalAccount.id;

  const corpAccount = await models.Account.create({
    name: 'Corp Chk',
    householdId: household.id,
    accountType: 'checking',
    taxStatus: 'non_registered',
    defaultCurrency: 'CAD',
  } as never);
  corpAccountId = corpAccount.id;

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

test('GET /api/tax/classification-queue returns corpDistributions and payroll', async () => {
  const models = await import('../models/index.js');
  const ts = Date.now();

  // Seed a corp→personal transfer PAIR:
  // personal leg: entityId=personal, amount 5000, txnType=transfer, taxTreatmentOverride=null
  const personalLeg = await models.Transaction.create({
    accountId: personalAccountId,
    householdId,
    entityId: personalEntityId,
    date: '2025-06-15',
    amount: '5000',
    currency: 'CAD',
    txnType: 'transfer',
    visibility: 'shared',
    merchantRaw: 'CORP DISTRIBUTION IN',
    merchantClean: 'CORP DISTRIBUTION IN',
    importBatch: 'b',
    sourceRowFingerprint: `fp-personal-${ts}`,
    sourceIdentityFingerprint: `sif-personal-${ts}`,
  } as never);

  // corp leg: entityId=corp, amount -5000, txnType=transfer, taxTreatmentOverride=null
  const corpLeg = await models.Transaction.create({
    accountId: corpAccountId,
    householdId,
    entityId: corpEntityId,
    date: '2025-06-15',
    amount: '-5000',
    currency: 'CAD',
    txnType: 'transfer',
    visibility: 'shared',
    merchantRaw: 'CORP DISTRIBUTION OUT',
    merchantClean: 'CORP DISTRIBUTION OUT',
    importBatch: 'b',
    sourceRowFingerprint: `fp-corp-${ts}`,
    sourceIdentityFingerprint: `sif-corp-${ts}`,
  } as never);

  // Link both legs to each other
  await personalLeg.update({ linkedTransactionId: corpLeg.id });
  await corpLeg.update({ linkedTransactionId: personalLeg.id });

  // Seed a payroll deposit on the personal account:
  // txnType='income', amount 3000, taxTreatmentOverride=null
  const payrollTxn = await models.Transaction.create({
    accountId: personalAccountId,
    householdId,
    entityId: personalEntityId,
    date: '2025-07-01',
    amount: '3000',
    currency: 'CAD',
    txnType: 'income',
    visibility: 'shared',
    merchantRaw: 'PAYROLL DEPOSIT',
    merchantClean: 'PAYROLL DEPOSIT',
    importBatch: 'b',
    sourceRowFingerprint: `fp-payroll-${ts}`,
    sourceIdentityFingerprint: `sif-payroll-${ts}`,
  } as never);

  const res = await authed.get(
    `/api/tax/classification-queue?entityId=${personalEntityId}&year=2025`,
  );

  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);

  assert.ok(
    Array.isArray(res.body.corpDistributions),
    `expected corpDistributions to be an array, got: ${JSON.stringify(res.body.corpDistributions)}`,
  );
  assert.equal(
    res.body.corpDistributions.length,
    1,
    `expected 1 corpDistribution, got ${res.body.corpDistributions.length}`,
  );
  assert.equal(
    res.body.corpDistributions[0].personal.id,
    personalLeg.id,
    `expected personal leg id ${personalLeg.id}, got ${res.body.corpDistributions[0].personal.id}`,
  );
  assert.equal(
    res.body.corpDistributions[0].corp.id,
    corpLeg.id,
    `expected corp leg id ${corpLeg.id}, got ${res.body.corpDistributions[0].corp.id}`,
  );
  assert.equal(res.body.corpDistributions[0].personal.accountName, 'Personal Chk');
  assert.equal(res.body.corpDistributions[0].corp.accountName, 'Corp Chk');
  assert.equal(res.body.payroll[0].accountName, 'Personal Chk');

  assert.ok(
    Array.isArray(res.body.payroll),
    `expected payroll to be an array, got: ${JSON.stringify(res.body.payroll)}`,
  );
  assert.equal(
    res.body.payroll.length,
    1,
    `expected 1 payroll item, got ${res.body.payroll.length}`,
  );
  assert.equal(
    res.body.payroll[0].id,
    payrollTxn.id,
    `expected payroll txn id ${payrollTxn.id}, got ${res.body.payroll[0].id}`,
  );
});

test('GET /api/tax/classification-queue returns 400 if entityId or year missing', async () => {
  const res = await authed.get('/api/tax/classification-queue?year=2025');
  assert.equal(res.status, 400, `expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
});

test('GET /api/tax/classification-queue returns 404 for unknown entity', async () => {
  const res = await authed.get('/api/tax/classification-queue?entityId=999999&year=2025');
  assert.equal(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
});

test('queue excludes another member private corp→personal pair', async () => {
  const models = await import('../models/index.js');
  const ts = Date.now();
  const otherUser = await models.User.create({
    email: `cq-other-${ts}@example.com`, displayName: 'Other', globalRole: 'user',
    passwordHash: 'x', passwordSalt: 'x', passwordParams: '{}',
  } as never);
  const pPriv = await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2025-09-01', amount: '4000', currency: 'CAD', txnType: 'transfer',
    visibility: 'private', createdByUserId: otherUser.id,
    merchantRaw: 'PRIV', merchantClean: 'PRIV', importBatch: 'b',
    sourceRowFingerprint: `fp-priv-${ts}`, sourceIdentityFingerprint: `sif-priv-${ts}`,
  } as never);
  const cPriv = await models.Transaction.create({
    accountId: corpAccountId, householdId, entityId: corpEntityId,
    date: '2025-09-01', amount: '-4000', currency: 'CAD', txnType: 'transfer',
    visibility: 'private', createdByUserId: otherUser.id, linkedTransactionId: pPriv.id,
    merchantRaw: 'PRIV', merchantClean: 'PRIV', importBatch: 'b',
    sourceRowFingerprint: `fp-privc-${ts}`, sourceIdentityFingerprint: `sif-privc-${ts}`,
  } as never);
  await pPriv.update({ linkedTransactionId: cPriv.id });
  const res = await authed.get(`/api/tax/classification-queue?entityId=${personalEntityId}&year=2025`);
  assert.equal(res.status, 200);
  const ids = res.body.corpDistributions.map((d: { personal: { id: number } }) => d.personal.id);
  assert.ok(!ids.includes(pPriv.id), 'another member private pair must be excluded');
});

test("queue keeps a draw whose corp leg is the other member's, without its merchant or account", async () => {
  const models = await import('../models/index.js');
  const ts = Date.now();
  const owner = await models.User.create({
    email: `cq-corp-${ts}@example.com`, displayName: 'Corp owner', globalRole: 'user',
    passwordHash: 'x', passwordSalt: 'x', passwordParams: '{}',
  } as never);
  const mine = await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2021-09-01', amount: '4000', currency: 'CAD', txnType: 'transfer', visibility: 'shared',
    merchantRaw: 'DRAW IN', merchantClean: 'DRAW IN', importBatch: 'b',
    sourceRowFingerprint: `fp-mine-${ts}`, sourceIdentityFingerprint: `sif-mine-${ts}`,
  } as never);
  const theirs = await models.Transaction.create({
    accountId: corpAccountId, householdId, entityId: corpEntityId,
    date: '2021-09-01', amount: '-4000', currency: 'CAD', txnType: 'transfer',
    visibility: 'private', createdByUserId: owner.id, linkedTransactionId: mine.id,
    merchantRaw: 'SECRET DRAW', merchantClean: 'SECRET DRAW', importBatch: 'b',
    sourceRowFingerprint: `fp-theirs-${ts}`, sourceIdentityFingerprint: `sif-theirs-${ts}`,
  } as never);
  await mine.update({ linkedTransactionId: theirs.id });

  const res = await authed.get(`/api/tax/classification-queue?entityId=${personalEntityId}&year=2021`);
  assert.equal(res.status, 200);
  assert.equal(res.body.corpDistributions.length, 1);
  const [{ personal, corp }] = res.body.corpDistributions;
  assert.equal(personal.accountName, 'Personal Chk');
  assert.deepEqual(
    [corp.id, Number(corp.amount), corp.merchantClean, corp.accountName],
    [theirs.id, -4000, null, null],
  );
});

test('GET /api/tax/classification-queue returns 404 when querying another household entity', async () => {
  const models = await import('../models/index.js');
  const { hashPassword } = await import('../auth/password.js');
  const ts = Date.now();

  // Seed a second household with its own personal entity
  const password2 = await hashPassword('password456');
  const user2 = await models.User.create({
    email: `cq-hh2-${ts}@example.com`,
    displayName: 'CQ HH2 User',
    globalRole: 'user',
    passwordHash: password2.hash,
    passwordSalt: password2.salt,
    passwordParams: password2.params,
  });
  const household2 = await models.Household.create({ name: 'CQ HH2' });
  await models.HouseholdMember.create({
    householdId: household2.id,
    userId: user2.id,
    role: 'owner',
  });
  const personalEntity2 = await models.Entity.create({
    householdId: household2.id,
    kind: 'personal',
    legalName: 'Other Person',
    jurisdiction: 'CA-ON',
    fiscalYearEnd: null,
  } as never);

  // Use the FIRST household's session to query the second household's entity
  const res = await authed.get(
    `/api/tax/classification-queue?entityId=${personalEntity2.id}&year=2025`,
  );
  assert.equal(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
});

test('GET /api/tax/classification-queue?status=classified returns only classified items with treatment populated', async () => {
  const models = await import('../models/index.js');
  const ts = Date.now();

  // Classified corp→personal PAIR: both legs override = non_eligible_dividend.
  const pLeg = await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2025-03-10', amount: '8000', currency: 'CAD', txnType: 'transfer',
    visibility: 'shared', taxTreatmentOverride: 'non_eligible_dividend',
    merchantRaw: 'DIV', merchantClean: 'DIV', importBatch: 'b',
    sourceRowFingerprint: `fp-cp-${ts}`, sourceIdentityFingerprint: `sif-cp-${ts}`,
  } as never);
  const cLeg = await models.Transaction.create({
    accountId: corpAccountId, householdId, entityId: corpEntityId,
    date: '2025-03-10', amount: '-8000', currency: 'CAD', txnType: 'transfer',
    visibility: 'shared', taxTreatmentOverride: 'non_eligible_dividend',
    merchantRaw: 'DIV', merchantClean: 'DIV', importBatch: 'b',
    sourceRowFingerprint: `fp-cc-${ts}`, sourceIdentityFingerprint: `sif-cc-${ts}`,
  } as never);
  await pLeg.update({ linkedTransactionId: cLeg.id });
  await cLeg.update({ linkedTransactionId: pLeg.id });

  // Classified payroll deposit.
  const payClassified = await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2025-08-01', amount: '3500', currency: 'CAD', txnType: 'income',
    visibility: 'shared', taxTreatmentOverride: 'employment_income',
    merchantRaw: 'PAY2', merchantClean: 'PAY2', importBatch: 'b',
    sourceRowFingerprint: `fp-pay2-${ts}`, sourceIdentityFingerprint: `sif-pay2-${ts}`,
  } as never);

  const res = await authed.get(
    `/api/tax/classification-queue?entityId=${personalEntityId}&year=2025&status=classified`,
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const cpIds = res.body.corpDistributions.map((d: { personal: { id: number } }) => d.personal.id);
  assert.ok(cpIds.includes(pLeg.id), 'classified pair must appear in classified mode');
  const cp = res.body.corpDistributions.find(
    (d: { personal: { id: number } }) => d.personal.id === pLeg.id,
  );
  assert.equal(cp.personal.taxTreatmentOverride, 'non_eligible_dividend');
  assert.equal(cp.corp.taxTreatmentOverride, 'non_eligible_dividend');

  const payIds = res.body.payroll.map((p: { id: number }) => p.id);
  assert.ok(payIds.includes(payClassified.id), 'classified payroll must appear');

  // No null-override (unclassified) item may leak into classified mode.
  for (const d of res.body.corpDistributions) {
    assert.ok(d.personal.taxTreatmentOverride != null, 'classified mode: personal leg must have a treatment');
    assert.ok(d.corp.taxTreatmentOverride != null, 'classified mode: corp leg must have a treatment');
  }
  for (const p of res.body.payroll) {
    assert.ok(p.taxTreatmentOverride != null, 'classified payroll must have a treatment');
  }
});

test('default/unclassified mode returns only null-override items', async () => {
  const res = await authed.get(
    `/api/tax/classification-queue?entityId=${personalEntityId}&year=2025`,
  );
  assert.equal(res.status, 200);
  for (const d of res.body.corpDistributions) {
    assert.equal(d.personal.taxTreatmentOverride, null, 'unclassified mode: only null-override legs');
  }
  for (const p of res.body.payroll) {
    assert.equal(p.taxTreatmentOverride, null, 'unclassified mode: only null-override payroll');
  }
});

test('GET /api/tax/classification-queue rejects an unknown status with 400', async () => {
  const res = await authed.get(
    `/api/tax/classification-queue?entityId=${personalEntityId}&year=2025&status=bogus`,
  );
  assert.equal(res.status, 400, JSON.stringify(res.body));
});

test('classified mode excludes another member private classified pair', async () => {
  const models = await import('../models/index.js');
  const ts = Date.now();
  const otherUser = await models.User.create({
    email: `cq-cls-other-${ts}@example.com`, displayName: 'Other Cls', globalRole: 'user',
    passwordHash: 'x', passwordSalt: 'x', passwordParams: '{}',
  } as never);
  const pPriv = await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2025-10-01', amount: '6000', currency: 'CAD', txnType: 'transfer',
    visibility: 'private', createdByUserId: otherUser.id, taxTreatmentOverride: 'eligible_dividend',
    merchantRaw: 'PRIVCLS', merchantClean: 'PRIVCLS', importBatch: 'b',
    sourceRowFingerprint: `fp-privcls-${ts}`, sourceIdentityFingerprint: `sif-privcls-${ts}`,
  } as never);
  const cPriv = await models.Transaction.create({
    accountId: corpAccountId, householdId, entityId: corpEntityId,
    date: '2025-10-01', amount: '-6000', currency: 'CAD', txnType: 'transfer',
    visibility: 'private', createdByUserId: otherUser.id, taxTreatmentOverride: 'eligible_dividend',
    linkedTransactionId: pPriv.id,
    merchantRaw: 'PRIVCLS', merchantClean: 'PRIVCLS', importBatch: 'b',
    sourceRowFingerprint: `fp-privclsc-${ts}`, sourceIdentityFingerprint: `sif-privclsc-${ts}`,
  } as never);
  await pPriv.update({ linkedTransactionId: cPriv.id });
  const res = await authed.get(
    `/api/tax/classification-queue?entityId=${personalEntityId}&year=2025&status=classified`,
  );
  assert.equal(res.status, 200);
  const ids = res.body.corpDistributions.map((d: { personal: { id: number } }) => d.personal.id);
  assert.ok(!ids.includes(pPriv.id), 'another member private classified pair must be excluded');
});

test('a capital injection INTO the corp is not offered for classification as a draw', async () => {
  // Money leaving Connor for the corp is a loan or capital, never a dividend.
  // detectUnclassifiedCorpDraws already filters on cadAmount > 0; the queue
  // listed both directions, so an injection could be classified as a dividend.
  const models = await import('../models/index.js');
  const ts = `${Date.now()}-inj`;
  const personalOut = await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2024-03-01', amount: '-10000', currency: 'CAD', txnType: 'transfer',
    visibility: 'shared', merchantRaw: 'TO CORP', merchantClean: 'TO CORP', importBatch: 'b',
    sourceRowFingerprint: `fp-inj-p-${ts}`, sourceIdentityFingerprint: `sif-inj-p-${ts}`,
  } as never);
  const corpIn = await models.Transaction.create({
    accountId: corpAccountId, householdId, entityId: corpEntityId,
    date: '2024-03-01', amount: '10000', currency: 'CAD', txnType: 'transfer',
    visibility: 'shared', merchantRaw: 'FROM OWNER', merchantClean: 'FROM OWNER', importBatch: 'b',
    sourceRowFingerprint: `fp-inj-c-${ts}`, sourceIdentityFingerprint: `sif-inj-c-${ts}`,
  } as never);
  await personalOut.update({ linkedTransactionId: corpIn.id });
  await corpIn.update({ linkedTransactionId: personalOut.id });
  // An outflow mis-typed as income is not payroll either.
  await models.Transaction.create({
    accountId: personalAccountId, householdId, entityId: personalEntityId,
    date: '2024-03-02', amount: '-250', currency: 'CAD', txnType: 'income',
    visibility: 'shared', merchantRaw: 'REVERSAL', merchantClean: 'REVERSAL', importBatch: 'b',
    sourceRowFingerprint: `fp-inj-r-${ts}`, sourceIdentityFingerprint: `sif-inj-r-${ts}`,
  } as never);

  const res = await authed.get(`/api/tax/classification-queue?entityId=${personalEntityId}&year=2024`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.corpDistributions.length, 0, 'injection must not appear as a distribution');
  assert.equal(res.body.payroll.length, 0, 'an outflow is not payroll');
});
