/**
 * Entering the contribution room a notice of assessment shows: it is stored on
 * the requesting user's own entity, carried into the later years, and kept when
 * the yearly roll runs.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import app from '../app';
import { hashPassword, hashToken } from '../auth/password';
import {
  Account, Carryforward, Entity, Household, HouseholdMember, Session, User, sequelize,
} from '../models';
import { parseOpeningBalances } from './services/openingBalances';

let authed: ReturnType<typeof request.agent>;
let mineId: number;

before(async () => {
  await sequelize.sync({ force: true });
  const password = await hashPassword('password123');
  const mkUser = (tag: string) => User.create({
    email: `opening-${tag}-${Date.now()}@example.com`, displayName: tag, globalRole: 'user',
    passwordHash: password.hash, passwordSalt: password.salt, passwordParams: password.params,
  });
  const partner = await mkUser('partner');
  const me = await mkUser('me');
  const household = await Household.create({ name: 'Two Filers' });
  await HouseholdMember.create({ householdId: household.id, userId: partner.id, role: 'owner' });
  await HouseholdMember.create({ householdId: household.id, userId: me.id, role: 'member' });

  // The partner's entity comes first, so an unordered lookup would find it.
  const entityFor = async (user: User): Promise<number> => {
    const entity = await Entity.create({
      householdId: household.id, kind: 'personal', legalName: user.displayName,
      jurisdiction: 'CA-ON', fiscalYearEnd: null,
    } as never);
    await Account.create({
      name: `${user.displayName} chequing`, householdId: household.id, accountType: 'checking',
      entityId: entity.id, ownerUserId: user.id, taxStatus: 'non_registered', defaultCurrency: 'CAD',
    } as never);
    return entity.id;
  };
  await entityFor(partner);
  mineId = await entityFor(me);

  const token = crypto.randomBytes(32).toString('hex');
  await Session.create({
    userId: me.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000),
  });
  authed = request.agent(app);
  authed.jar.setCookie(`cashflow_session=${token}; Path=/`);
});

after(async () => { await sequelize.close(); });
beforeEach(async () => { await Carryforward.destroy({ where: {} }); });

const enter = (asOfYear: number, balances: Record<string, unknown>) =>
  authed.post('/api/tax/carryforwards').send({ asOfYear, balances });

/** [amount, source] of a balance stored on my entity. */
async function stored(kind: string, asOfYear: number): Promise<[number, string] | null> {
  const row = await Carryforward.findOne({ where: { entityId: mineId, kind, asOfYear } as never });
  return row ? [Number(row.amount), row.source] : null;
}

test('entered room is stored on my own return and carried into the next year', async () => {
  const res = await enter(2024, { rrsp_room: '$20,000.00', fhsa_lifetime_contribs: '3000' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.ok(res.body.carriedThrough >= 2025);
  assert.deepEqual(await stored('rrsp_room', 2024), [20000, 'entered']);
  // No income and no contributions in 2025, so the room is unchanged.
  assert.deepEqual(await stored('rrsp_room', 2025), [20000, 'rolled']);
  assert.deepEqual(await stored('fhsa_lifetime_contribs', 2025), [3000, 'rolled']);
  assert.equal(await stored('fhsa_room', 2024), null, 'a balance left blank is not stored');
  assert.equal(await Carryforward.count({ where: { entityId: mineId } }), await Carryforward.count());
});

test('correcting an entered balance corrects the years worked out from it', async () => {
  await enter(2024, { rrsp_room: '20000' });
  await enter(2024, { rrsp_room: '25000' });
  assert.deepEqual(await stored('rrsp_room', 2024), [25000, 'entered']);
  assert.deepEqual(await stored('rrsp_room', 2025), [25000, 'rolled']);
});

test('the yearly roll keeps an entered balance and writes the others', async () => {
  await enter(2025, { rrsp_room: '30000' });
  const res = await authed.post('/api/tax/personal/2025/roll-forward');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await stored('rrsp_room', 2025), [30000, 'entered']);
  assert.equal((await stored('fhsa_room', 2025))?.[1], 'rolled');
  const written = res.body.written.map((w: { kind: string }) => w.kind);
  assert.ok(!written.includes('rrsp_room'), 'does not claim to have written what it kept');
});

test('removing a year entered by mistake works it out from the year before', async () => {
  await enter(2024, { rrsp_room: '20000' });
  await enter(2025, { rrsp_room: '99999' });
  const res = await authed.delete('/api/tax/carryforwards/2025');
  assert.equal(res.status, 204);
  assert.deepEqual(await stored('rrsp_room', 2025), [20000, 'rolled']);
  assert.equal((await authed.delete('/api/tax/carryforwards/2025')).status, 404, 'calculated balances stay');
});

test('a bad entry is refused and nothing is stored', async () => {
  for (const [year, balances] of [
    [2024, { rrsp_room: '12a' }],
    [2024, { rrsp_room: '-1' }],
    [2024, { rrsp_room: '100', fhsa_room: 'lots' }],
    [2024, { cap_loss: '100' }],
    [2024, {}],
    [1999, { rrsp_room: '100' }],
  ] as const) {
    const res = await enter(year, balances);
    assert.equal(res.status, 400, JSON.stringify([year, balances, res.body]));
  }
  assert.equal(await Carryforward.count(), 0);
});

test('a year that has not finished has no notice of assessment yet', () => {
  const now = new Date('2026-06-15T12:00:00Z');
  const parse = (asOfYear: number) => parseOpeningBalances({ asOfYear, balances: { rrsp_room: 0 } }, now);
  assert.ok('error' in parse(2026));
  assert.deepEqual(parse(2025), { value: { asOfYear: 2025, balances: { rrsp_room: '0.0000' } } });
});
