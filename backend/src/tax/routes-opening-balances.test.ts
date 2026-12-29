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
let asGuest: ReturnType<typeof request.agent>;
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
  // Owns no accounts, so none of the household's returns is theirs.
  const guest = await mkUser('guest');
  await HouseholdMember.create({ householdId: household.id, userId: guest.id, role: 'member' });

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

  const signIn = async (user: User) => {
    const token = crypto.randomBytes(32).toString('hex');
    await Session.create({
      userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000),
    });
    const agent = request.agent(app);
    agent.jar.setCookie(`cashflow_session=${token}; Path=/`);
    return agent;
  };
  authed = await signIn(me);
  asGuest = await signIn(guest);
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
  assert.equal((await stored('fhsa_room', 2024))?.[1], 'rolled', 'a balance left blank is worked out');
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

test('entering one balance still carries the others into the year it covers', async () => {
  for (const [kind, amount] of [['cap_loss', '9000'], ['fhsa_lifetime_contribs', '40000']] as const) {
    await Carryforward.create({ entityId: mineId, kind, asOfYear: 2024, amount } as never);
  }
  await enter(2025, { rrsp_room: '20000' });
  // Left out, the next return would read a loss of zero and reopen FHSA room.
  assert.deepEqual(await stored('cap_loss', 2025), [9000, 'rolled']);
  assert.deepEqual(await stored('fhsa_lifetime_contribs', 2025), [40000, 'rolled']);
});

test('removing a year leaves entered balances this form does not take', async () => {
  await Carryforward.create({
    entityId: mineId, kind: 'cap_loss', asOfYear: 2024, amount: '5000', source: 'entered',
  } as never);
  await enter(2024, { rrsp_room: '20000' });
  assert.equal((await authed.delete('/api/tax/carryforwards/2024')).status, 204);
  assert.deepEqual(await stored('cap_loss', 2024), [5000, 'entered']);
});

test('removing the year before the first tax rates corrects the years after it', async () => {
  await enter(2023, { rrsp_room: '200000' });
  assert.deepEqual(await stored('rrsp_room', 2025), [200000, 'rolled']);
  assert.equal((await authed.delete('/api/tax/carryforwards/2023')).status, 204);
  assert.equal(await stored('rrsp_room', 2023), null);
  assert.deepEqual(await stored('rrsp_room', 2024), [0, 'rolled']);
  assert.deepEqual(await stored('rrsp_room', 2025), [0, 'rolled']);
});

test('a member with no return of their own cannot change someone else\'s', async () => {
  await enter(2024, { rrsp_room: '20000' });
  const res = await asGuest.post('/api/tax/carryforwards')
    .send({ asOfYear: 2024, balances: { rrsp_room: '1' } });
  assert.equal(res.status, 404);
  assert.equal((await asGuest.delete('/api/tax/carryforwards/2024')).status, 404);
  assert.deepEqual(await stored('rrsp_room', 2024), [20000, 'entered']);
  assert.equal(await Carryforward.count({ where: { source: 'entered' } }), 1);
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
