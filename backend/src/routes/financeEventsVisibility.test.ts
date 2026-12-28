/** An event carries the changed fields of a transaction, private ones included. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Transaction } from '../models';
import { recordFinanceEvent } from '../events/financeEvents';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let hh: TwoMemberHousehold;
let hiddenId: number;

const categories = (body: { items: { payload: { after: { category: string } } }[] }) =>
  body.items.map((e) => e.payload.after.category).sort();

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, bob } = hh;
  const card = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });

  const event = async (category: string, visibility: 'private' | 'shared') => {
    const entityId = await seedMemberTxn({
      householdId, accountId: card.id, createdByUserId: bob.userId, visibility, date: '2026-11-01', amount: -90,
    });
    await recordFinanceEvent({
      householdId, actorUserId: bob.userId, type: 'transaction.updated', entityType: 'transaction', entityId,
      payload: { after: { category } },
    }, { rethrowOnError: true });
    return entityId;
  };
  hiddenId = await event('Therapy', 'private');
  await event('Dining', 'shared');
  const deleted = await event('Gone', 'private');
  await Transaction.destroy({ where: { id: deleted } });
  await recordFinanceEvent({
    householdId, actorUserId: bob.userId, type: 'rule.created', entityType: 'rule', entityId: 1,
    payload: { after: { category: 'Household rule' } },
  }, { rethrowOnError: true });
});

test("the event stream leaves out changes to the other member's private transactions", async () => {
  const alice = (await hh.alice.agent.get('/api/finance-events').expect(200)).body;
  assert.deepEqual(categories(alice), ['Dining', 'Household rule']);
  assert.equal(alice.total, 2);

  const history = await hh.alice.agent.get(`/api/finance-events/entity/transaction/${hiddenId}`).expect(200);
  assert.deepEqual(history.body.items, []);
});

test('whoever made the change, and a superadmin, still read all of it', async () => {
  for (const who of ['bob', 'root'] as const) {
    const { body } = await hh[who].agent.get('/api/finance-events').expect(200);
    assert.deepEqual(categories(body), ['Dining', 'Gone', 'Household rule', 'Therapy']);
  }
});
