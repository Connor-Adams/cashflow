/**
 * A budget is the household's; the private spending counted against it is only
 * the viewer's own ("Counts your own private, non-business spend only", says
 * the scope picker).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, BudgetTarget, HouseholdMember, Notification } from '../models';
import { processBudget } from './budgetBreachCheck';
import { formatLocalDate } from './budgetPeriods';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let hh: TwoMemberHousehold;
let bobsPurchase: number;
const budgets: Record<string, InstanceType<typeof BudgetTarget>> = {};

async function spent(who: 'alice' | 'bob' | 'root'): Promise<Record<string, number>> {
  const { body } = await hh[who].agent.get('/api/budgets/status').expect(200);
  return Object.fromEntries((body.items as { scope: string; spent: number }[]).map((b) => [b.scope, b.spent]));
}

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, alice, bob } = hh;

  const spend = async (owner: number, visibility: 'private' | 'shared', amount: number, overrides = {}) => {
    const card = await seedMemberAccount(householdId, owner, { name: `Card ${amount}`, visibility });
    return seedMemberTxn({
      householdId, accountId: card.id, createdByUserId: owner, visibility,
      date: formatLocalDate(new Date()), amount, category: 'Dining', overrides,
    });
  };
  await spend(alice.userId, 'private', -10);
  await spend(alice.userId, 'private', -1, { ownershipType: 'partner' });
  await spend(alice.userId, 'private', -2, { finalBusiness: true });
  bobsPurchase = await spend(bob.userId, 'private', -500);
  await spend(bob.userId, 'private', -600, { ownershipType: 'partner' });
  await spend(bob.userId, 'private', -700, { finalBusiness: true });
  await spend(bob.userId, 'shared', -40);

  for (const scope of ['personal', 'partner', 'business', 'household'] as const) {
    budgets[scope] = await BudgetTarget.create({
      householdId, category: 'Dining', currency: 'CAD', amount: '100.0000', period: 'monthly', scope,
      alertThresholds: [100],
    } as never);
  }
});

test("budgets leave out the other member's private spending", async () => {
  assert.deepEqual(await spent('alice'), { personal: 11, partner: 1, business: 2, household: 40 });
  assert.deepEqual(await spent('bob'), { personal: 1100, partner: 600, business: 700, household: 40 });
  assert.deepEqual(await spent('root'), { personal: 1111, partner: 601, business: 702, household: 40 });
});

test('a breach alert counts what its recipient sees on the budgets page', async () => {
  const { householdId, alice, bob } = hh;
  const ownedBy = (userId: number) => HouseholdMember.update({ role: 'owner' }, { where: { householdId, userId } });

  await ownedBy(alice.userId);
  assert.deepEqual((await processBudget(budgets.personal)).thresholdsFired, []);
  assert.equal(await Notification.count(), 0);

  await HouseholdMember.update({ role: 'member' }, { where: { householdId, userId: alice.userId } });
  await ownedBy(bob.userId);
  assert.deepEqual((await processBudget(budgets.personal)).thresholdsFired, [100]);
});

test("the other member's private transaction cannot be excluded from a budget", async () => {
  const url = `/api/budgets/${budgets.personal.id}/exclusions`;
  await hh.alice.agent.post(url).send({ transactionId: bobsPurchase }).expect(404);
  await hh.bob.agent.post(url).send({ transactionId: bobsPurchase }).expect(201);
});
