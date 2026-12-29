/**
 * POST /api/merchants/bulk-recategorize. The category picker offers display
 * paths ("Household / Rent"), so the route has to accept one, and still refuse a
 * category the household does not have rather than create it.
 */
import { before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Category, Transaction } from '../models';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let app: Express;
let hh: TwoMemberHousehold;
let txnId: number;
let rentId: number;

before(async () => {
  app = (await import('../app')).default;
});

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = await seedTwoMemberHousehold(app);
  const { householdId } = hh;
  const parent = await Category.create({ householdId, parentId: null, name: 'Household' } as never);
  rentId = (await Category.create({ householdId, parentId: parent.id, name: 'Rent' } as never)).id;
  const account = await seedMemberAccount(householdId, hh.alice.userId, { name: 'Visa', visibility: 'shared' });
  txnId = await seedMemberTxn({
    householdId,
    accountId: account.id,
    createdByUserId: hh.alice.userId,
    visibility: 'shared',
    date: '2026-11-10',
    amount: -1500,
    merchant: 'landlord',
  });
});

const recategorize = (category: string) =>
  hh.alice.agent.post('/api/merchants/bulk-recategorize').send({ merchantClean: 'landlord', category });

for (const category of ['Household / Rent', 'Rent']) {
  test(`"${category}" files the merchant under the Rent category`, async () => {
    const res = await recategorize(category);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const row = await Transaction.findByPk(txnId);
    assert.equal(row!.finalCategory, 'Rent');
    assert.equal(row!.finalCategoryId, rentId);
  });
}

test('a category the household does not have is refused, not created', async () => {
  for (const category of ['Mortgage', 'Household / Mortgage']) {
    const res = await recategorize(category);
    assert.equal(res.status, 400, category);
  }
  assert.equal(await Category.count({ where: { name: 'Mortgage' } }), 0);
});
