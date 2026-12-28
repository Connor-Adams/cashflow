import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  seedTwoMembers,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let hh: TwoMemberHousehold;

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, bob } = hh;
  const stranger = await seedTwoMembers();
  const theirs = await seedMemberAccount(stranger.householdId, stranger.bob.userId, { name: 'Far', visibility: 'shared' });
  await seedMemberTxn({
    householdId: stranger.householdId, accountId: theirs.id, createdByUserId: stranger.bob.userId, visibility: 'shared',
    date: '2026-11-01', amount: -10, overrides: { reviewFlag: true },
  });
  const card = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });
  for (const visibility of ['private', 'private', 'shared'] as const) {
    await seedMemberTxn({
      householdId, accountId: card.id, createdByUserId: bob.userId, visibility,
      date: '2026-11-01', amount: -10, overrides: { reviewFlag: true },
    });
  }
});

test('the setup cards count only accounts and transactions the member can open', async () => {
  const state = async (who: 'alice' | 'bob' | 'root') => {
    const { body } = await hh[who].agent.get('/api/activation-state').expect(200);
    return [body.hasAccounts, body.unreviewedCount];
  };
  assert.deepEqual(await state('bob'), [true, 3]);
  assert.deepEqual(await state('alice'), [false, 1]);
  assert.deepEqual(await state('root'), [true, 3], 'a superadmin counts their own household only');
});
