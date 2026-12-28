/**
 * PATCH /api/amazon/orders/:id/items/:itemId. The category picker offers display paths
 * ("Household / Rent"), so the route is handed one whenever the user picks a nested
 * category. The item must store the leaf: item-link copies `inferred_category` onto
 * the bank row, and budgets join on the exact name.
 */
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { hashPassword, hashToken } from '../auth/password';
import {
  sequelize, Category, ExternalOrder, ExternalOrderItem, Household, HouseholdMember, Session, User,
} from '../models';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let agent: ReturnType<typeof request.agent>;
let householdId: number;

before(async () => {
  await resetTestDb(sequelize);
  const password = await hashPassword('password123');
  const user = await User.create({
    email: 'items@example.com', displayName: 'Items', globalRole: 'user',
    passwordHash: password.hash, passwordSalt: password.salt, passwordParams: password.params,
  } as never);
  householdId = (await Household.create({ name: 'Items HH' } as never)).id;
  await HouseholdMember.create({ householdId, userId: user.id, role: 'owner' } as never);
  const token = crypto.randomBytes(32).toString('hex');
  await Session.create({ userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3_600_000) } as never);
  const { default: app } = await import('../app');
  agent = request.agent(app);
  agent.jar.setCookie(`cashflow_session=${token}; Path=/`);
});

after(async () => {
  await sequelize.close();
});

test('picking a nested category stores its leaf name and id on the item', async () => {
  const parent = await Category.create({ householdId, parentId: null, name: 'Household' } as never);
  const leaf = await Category.create({ householdId, parentId: parent.id, name: 'Rent' } as never);
  const order = await ExternalOrder.create({
    householdId, vendor: 'amazon', dedupeKey: 'amazon:order:1', total: '10.00', currency: 'CAD', source: 'amazon_report',
  } as never);
  const item = await ExternalOrderItem.create({ externalOrderId: order.id, title: 'Thing', quantity: 1 } as never);

  const res = await agent.patch(`/api/amazon/orders/${order.id}/items/${item.id}`).send({ inferredCategory: 'Household / Rent' });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  await item.reload();
  assert.equal(item.inferredCategory, 'Rent');
  assert.equal(item.inferredCategoryId, leaf.id);
});
