/** Two helpers on the People page read the household's accounts and transfers by name. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Contact } from '../models';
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
  for (const name of ['Tangerine Smith', 'Maplebank Jones', 'Jordan One', 'Jordan Two']) {
    await Contact.create({ householdId, name, normalizedName: name.toLowerCase(), aliases: name.startsWith('Jordan') ? 'jordan' : null } as never);
  }
  await Contact.create({ householdId, name: 'Faraway Lee', normalizedName: 'faraway lee' } as never);
  const stranger = await seedTwoMembers();
  await seedMemberAccount(stranger.householdId, stranger.bob.userId, { name: 'Faraway bank', visibility: 'shared' });
  const chequing = await seedMemberAccount(householdId, bob.userId, {
    name: 'Tangerine savings', visibility: 'private', accountType: 'checking',
  });
  await seedMemberAccount(householdId, bob.userId, { name: 'Maplebank joint', visibility: 'shared', accountType: 'checking' });
  for (const [merchant, visibility] of [['Transfer Jordan secret', 'private'], ['Transfer Jordan joint', 'shared']] as const) {
    await seedMemberTxn({
      householdId, accountId: chequing.id, createdByUserId: bob.userId, visibility, date: '2026-11-01', amount: -20,
      merchant, overrides: { txnType: 'transfer' },
    });
  }
});

test("self suggestions do not quote the name of the other member's private account", async () => {
  const names = async (who: 'alice' | 'bob' | 'root') =>
    ((await hh[who].agent.get('/api/contacts/self-suggestions').expect(200)).body.suggestions as { name: string }[])
      .map((s) => s.name).sort();
  assert.deepEqual(await names('alice'), ['Maplebank Jones']);
  assert.deepEqual(await names('bob'), ['Maplebank Jones', 'Tangerine Smith']);
  assert.deepEqual(await names('root'), ['Maplebank Jones', 'Tangerine Smith'], 'not from another household');
});

test('the transfer matcher lists only transfers the viewer can see for a manual pick', async () => {
  const preview = async (who: 'alice' | 'bob' | 'root') => {
    const { body } = await hh[who].agent.post('/api/transfer-link/preview').expect(200);
    return [body.processed, (body.ambiguous as { merchantText: string }[]).map((a) => /secret|joint/.exec(a.merchantText)?.[0]).sort()];
  };
  assert.deepEqual(await preview('alice'), [2, ['joint']]);
  assert.deepEqual(await preview('bob'), [2, ['joint', 'secret']]);
  assert.deepEqual(await preview('root'), [2, ['joint', 'secret']]);
});
