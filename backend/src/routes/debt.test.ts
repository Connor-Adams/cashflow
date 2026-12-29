/**
 * Saving a payoff scenario that feeds the forecast replaces the payment it put
 * there before. A payment already marked paid or skipped is history: it must
 * outlive the next save.
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, LiabilityAccount, PlannedEvent } from '../models';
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
  const card = await seedMemberAccount(hh.householdId, hh.alice.userId, { name: 'Visa', visibility: 'shared' });
  await LiabilityAccount.create({
    accountId: card.id, householdId: hh.householdId, interestRate: '19.99', minimumPayment: '50',
  } as never);
  await seedMemberTxn({
    householdId: hh.householdId,
    accountId: card.id,
    createdByUserId: hh.alice.userId,
    visibility: 'shared',
    date: '2026-01-10',
    amount: -1000,
  });
});

async function save(name: string): Promise<void> {
  const res = await hh.alice.agent
    .post('/api/debt/scenarios')
    .send({ name, strategy: 'avalanche', extraMonthlyPayment: 100, feedForecast: true });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

const debtEvents = async () =>
  (await PlannedEvent.findAll({ where: { source: 'debt' }, order: [['id', 'ASC']] })).map((e) => [e.name, e.status]);

test('saving again replaces the planned payment', async () => {
  await save('First');
  await save('Second');
  assert.deepEqual(await debtEvents(), [['Debt payoff: Second', 'planned']]);
});

for (const status of ['posted', 'skipped'] as const) {
  test(`a payment already ${status} survives the next save`, async () => {
    await save('First');
    await PlannedEvent.update({ status }, { where: { source: 'debt' } });
    await save('Second');
    assert.deepEqual(await debtEvents(), [
      ['Debt payoff: First', status],
      ['Debt payoff: Second', 'planned'],
    ]);
  });
}
