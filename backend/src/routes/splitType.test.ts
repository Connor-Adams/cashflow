/**
 * A split type outside me / partner / shared falls through to an even split in
 * `splitAmount`, so a typo silently charged the partner half. Every route that
 * stores one has to refuse it.
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Rule, Transaction } from '../models';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let app: Express;
let hh: TwoMemberHousehold;

before(async () => {
  app = (await import('../app')).default;
});

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = await seedTwoMemberHousehold(app);
});

test('a transaction refuses an unknown split and accepts the known ones and none', async () => {
  const account = await seedMemberAccount(hh.householdId, hh.alice.userId, {
    name: 'Visa',
    visibility: 'shared',
  });
  const id = await seedMemberTxn({
    householdId: hh.householdId,
    accountId: account.id,
    createdByUserId: hh.alice.userId,
    visibility: 'shared',
    date: '2026-11-10',
    amount: -10,
  });
  const patch = (splitOverride: unknown) =>
    hh.alice.agent.patch(`/api/transactions/${id}`).send({ splitOverride });

  for (const bad of ['parnter', 'Shared', 5, {}]) {
    const res = await patch(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match(res.body.error, /splitOverride/);
  }
  for (const [sent, stored] of [['partner', 'partner'], ['shared', 'shared'], ['me', 'me'], [null, null], ['', null]]) {
    const res = await patch(sent);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await Transaction.findByPk(id))!.splitOverride, stored);
  }
});

test('a rule refuses an unknown split sent without an actions list', async () => {
  const body = { merchantPattern: 'NETFLIX', category: 'Streaming' };
  const created = await hh.alice.agent.post('/api/rules').send({ ...body, splitType: 'parnter' });
  assert.equal(created.status, 400, JSON.stringify(created.body));
  assert.equal(created.body.error, 'INVALID_SPLIT');
  assert.equal(await Rule.count(), 0);

  const good = await hh.alice.agent.post('/api/rules').send({ ...body, splitType: 'shared' });
  assert.equal(good.status, 201, JSON.stringify(good.body));
  const edited = await hh.alice.agent.patch(`/api/rules/${good.body.id}`).send({ splitType: 'parnter' });
  assert.equal(edited.status, 400, JSON.stringify(edited.body));
  assert.equal(edited.body.error, 'INVALID_SPLIT');
  assert.equal((await Rule.findByPk(good.body.id))!.splitType, 'shared');
});

test('importing rules skips one with an unknown split and says why', async () => {
  const res = await hh.alice.agent.post('/api/rules/import').send({
    mode: 'append',
    json: {
      schemaVersion: 1,
      rules: [
        { merchantPattern: 'NETFLIX', category: 'Streaming', splitType: 'parnter' },
        { merchantPattern: 'SPOTIFY', category: 'Music', splitType: 'shared' },
      ],
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.imported, 1);
  assert.deepEqual(res.body.errors, [{ name: 'NETFLIX', reason: 'unknown splitType "parnter"' }]);
  assert.deepEqual((await Rule.findAll()).map((r) => r.merchantPattern), ['SPOTIFY']);
});
