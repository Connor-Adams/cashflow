import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../app';
import { hashToken } from '../auth/password';
import { Household, HouseholdInvite, HouseholdMember, Session, User, sequelize } from '../models';

const signUp = (email: string, inviteToken?: string) =>
  request(app).post('/api/auth/register')
    .send({ email, displayName: email, password: 'password123', inviteToken });

before(async () => {
  await sequelize.sync({ force: true });
});

beforeEach(async () => {
  for (const model of [Session, HouseholdInvite, HouseholdMember, Household, User]) {
    await model.destroy({ where: {} });
  }
});

after(async () => {
  await sequelize.close();
});

test('the first account needs no invite, and nobody after it gets in without one', async () => {
  const first = await signUp('first@example.com');
  assert.equal(first.status, 201);
  assert.equal(first.body.user.globalRole, 'superadmin');

  const stranger = await signUp('stranger@example.com');
  assert.equal(stranger.status, 403);
  assert.equal((await signUp('guesser@example.com', 'made-up')).status, 403);
  assert.equal(await User.count(), 1);
  assert.equal(await Household.count(), 1);
});

test('an invite joins the household it came from, once', async () => {
  await signUp('first@example.com');
  const household = await Household.findOne({ rejectOnEmpty: true });
  const owner = await User.findOne({ rejectOnEmpty: true });
  await HouseholdInvite.create({
    householdId: household.id,
    createdByUserId: owner.id,
    tokenHash: hashToken('good-invite'),
    expiresAt: new Date(Date.now() + 86_400_000),
    acceptedAt: null,
    acceptedByUserId: null,
  });

  const joined = await signUp('partner@example.com', 'good-invite');
  assert.equal(joined.status, 201);
  assert.equal(joined.body.user.household.id, household.id);
  assert.equal((await signUp('again@example.com', 'good-invite')).status, 403);
});
