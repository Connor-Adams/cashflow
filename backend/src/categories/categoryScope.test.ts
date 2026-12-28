import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize } from '../db';
import { Category, Household } from '../models';
import { resolveCategoryScope } from './categoryScope';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let householdId: number;
let food: number;
let groceries: number;
let organic: number;

async function add(name: string, parentId: number | null): Promise<number> {
  return (await Category.create({ householdId, name, icon: null, parentId })).id;
}

beforeEach(async () => {
  await resetTestDb(sequelize);
  householdId = (await Household.create({ name: 'Scope' })).id;
  food = await add('Food', null);
  groceries = await add('Groceries', food);
  organic = await add('Organic', groceries);
  await add('Travel', null);
});

test('a parent covers every level below it', async () => {
  const scope = await resolveCategoryScope(householdId, 'Food');
  assert.deepEqual(scope, { ids: [food, groceries, organic], names: ['Food', 'Groceries', 'Organic'] });
});

test('a path resolves by its leaf, even when the parents are out of date', async () => {
  for (const input of ['Food / Groceries', 'Food/groceries', 'Travel / Groceries']) {
    assert.deepEqual((await resolveCategoryScope(householdId, input))?.ids, [groceries, organic], input);
  }
});

test('unknown and empty names resolve to null and create nothing', async () => {
  const before = await Category.count();
  for (const input of ['Nope', 'Food / Nope', ' / ', '']) {
    assert.equal(await resolveCategoryScope(householdId, input), null, input);
  }
  assert.equal(await Category.count(), before);
});

test('another household is never searched', async () => {
  const other = await Household.create({ name: 'Other' });
  assert.equal(await resolveCategoryScope(other.id, 'Food'), null);
});

test('a parent cycle left by bad data still terminates', async () => {
  await Category.update({ parentId: organic }, { where: { id: food } });
  assert.deepEqual((await resolveCategoryScope(householdId, 'Groceries'))?.ids.sort(), [food, groceries, organic].sort());
});
