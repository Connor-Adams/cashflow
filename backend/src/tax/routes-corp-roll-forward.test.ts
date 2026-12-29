import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import app from '../app';
import { hashPassword, hashToken } from '../auth/password';
import {
  Account, Carryforward, Entity, Household, HouseholdMember, Session, TaxReturn, Transaction, User,
  sequelize,
} from '../models';

// POST /api/tax/corp/:fiscalYear/roll-forward

let authed: ReturnType<typeof request.agent>;
let corpId: number;

before(async () => {
  await sequelize.sync({ force: true });
  const password = await hashPassword('password123');
  const user = await User.create({
    email: `corp-roll-${Date.now()}@example.com`, displayName: 'Roll', globalRole: 'user',
    passwordHash: password.hash, passwordSalt: password.salt, passwordParams: password.params,
  });
  const household = await Household.create({ name: 'Roll HH' });
  await HouseholdMember.create({ householdId: household.id, userId: user.id, role: 'owner' });
  const corp = await Entity.create({
    householdId: household.id, kind: 'corp', legalName: 'Corp', jurisdiction: 'CA-ON', fiscalYearEnd: '12-31',
  } as never);
  corpId = corp.id;
  const account = await Account.create({
    name: 'Corp Chq', householdId: household.id, accountType: 'checking',
    entityId: corp.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
  } as never);
  await Transaction.create({
    accountId: account.id, householdId: household.id, entityId: corp.id,
    date: '2025-09-15', amount: '40000', currency: 'CAD', txnType: 'income',
    merchantRaw: 'CLIENT', merchantClean: 'CLIENT',
    importBatch: 'seed', sourceRowFingerprint: 'fp1', sourceIdentityFingerprint: 'sif1',
  } as never);
  const token = crypto.randomBytes(32).toString('hex');
  await Session.create({
    userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86400000),
  });
  authed = request.agent(app);
  authed.jar.setCookie(`cashflow_session=${token}; Path=/`);
});

after(async () => { await sequelize.close(); });

beforeEach(async () => {
  await Carryforward.destroy({ where: {} });
  await TaxReturn.destroy({ where: {} });
  await Carryforward.create({
    entityId: corpId, kind: 'non_cap_loss', asOfYear: 2024, amount: '60000',
  } as never);
});

const stored = async (kind: string, asOfYear: number) =>
  Number((await Carryforward.findOne({ where: { entityId: corpId, kind, asOfYear } as never }))?.amount);

test('the roll stores the part of a loss the year did not use', async () => {
  const res = await authed.post('/api/tax/corp/2025/roll-forward');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stored('non_cap_loss', 2025), 20000); // 60,000 − 40,000 of income
  assert.equal(await stored('non_cap_loss', 2024), 60000, 'the opening balance stays');
});

test('the roll uses the current return, not a stale stored snapshot', async () => {
  await (TaxReturn.create as (v: unknown) => Promise<unknown>)({
    entityId: corpId, year: 2025, factsHash: 'old-engine', computedAt: new Date('2025-12-31'),
    lines: [], totals: { gripEnding: '99999.00' }, warnings: [],
  });
  const res = await authed.post('/api/tax/corp/2025/roll-forward');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stored('grip', 2025), 0);
  assert.equal(await stored('non_cap_loss', 2025), 20000);
});

test('an off-calendar year rolls to the year its successor reads', async () => {
  const res = await authed.post(
    `/api/tax/corp/${encodeURIComponent('2025-07-01/2026-06-30')}/roll-forward`,
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // The next fiscal year starts 2026-07-01 and opens on asOfYear 2025.
  assert.equal(await stored('non_cap_loss', 2025), 20000);
  assert.equal(await Carryforward.count({ where: { asOfYear: 2026 } }), 0);
});

test('a bad year is a 400, and a year with no rate table a 409', async () => {
  assert.equal((await authed.post('/api/tax/corp/abc/roll-forward')).status, 400);
  assert.equal((await authed.post('/api/tax/corp/2099/roll-forward')).status, 409);
});
