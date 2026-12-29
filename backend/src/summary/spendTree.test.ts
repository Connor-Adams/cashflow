import { test } from 'node:test';
import assert from 'node:assert/strict';
import { categoryIdResolver, spendTreeRows, UNCATEGORIZED_ID } from './spendTree';
import type { CategoryTree } from '../categories/rollup';

// Food (1) > Groceries (2); Travel (3).
const tree: CategoryTree = {
  parentById: new Map([[1, null], [2, 1], [3, null]]),
  nameById: new Map([[1, 'Food'], [2, 'Groceries'], [3, 'Travel']]),
  depthById: new Map([[1, 0], [2, 1], [3, 0]]),
  pathById: new Map([[1, 'Food'], [2, 'Food / Groceries'], [3, 'Travel']]),
};
const point = (category: string | null, categoryId: number | null, sumAmount: number, currency = 'CAD') =>
  ({ currency, category, categoryId, sumAmount });
const roots = (rows: ReturnType<typeof spendTreeRows>, currency = 'CAD') =>
  rows.filter((r) => r.currency === currency && r.parentId == null).reduce((s, r) => s + r.rolledTotal, 0);

test('a row that carries a category name but no id lands on that category', () => {
  const rows = spendTreeRows([point('Groceries', 2, -40), point('Groceries', null, -60), point(' travel ', null, -5)], tree);
  assert.equal(rows.find((r) => r.categoryId === 2)?.directTotal, 100);
  assert.equal(rows.find((r) => r.categoryId === 1)?.rolledTotal, 100);
  assert.equal(rows.find((r) => r.categoryId === 3)?.directTotal, 5);
});

test('spend with no category, or one the household does not have, shows as Uncategorized', () => {
  const rows = spendTreeRows([point(null, null, -10), point('Gone', 99, -7), point('', null, -3)], tree);
  assert.deepEqual(
    rows.map((r) => [r.categoryId, r.name, r.parentId, r.rolledTotal]),
    [[UNCATEGORIZED_ID, 'Uncategorized', null, 20]],
  );
});

test('a real Uncategorized category takes those rows instead of a second one', () => {
  const own: CategoryTree = {
    parentById: new Map([...tree.parentById, [8, null]]),
    nameById: new Map([...tree.nameById, [8, 'Uncategorized']]),
    depthById: new Map([...tree.depthById, [8, 0]]),
    pathById: new Map([...tree.pathById, [8, 'Uncategorized']]),
  };
  const rows = spendTreeRows([point('Uncategorized', 8, -10), point(null, null, -5)], own);
  assert.deepEqual(rows.map((r) => [r.categoryId, r.rolledTotal]), [[8, 15]]);
});

test('the top level adds up to every point, per currency, refunds included', () => {
  const points = [
    point('Groceries', 2, -80), point('Food', 1, -20), point('Travel', null, 15), point(null, null, -4),
    point('Travel', 3, -9, 'USD'), point('Nowhere', null, -1, 'USD'),
  ];
  const rows = spendTreeRows(points, tree);
  assert.equal(roots(rows), 89);
  assert.equal(roots(rows, 'USD'), 10);
});

test('the id wins over the name, and the name fills in for a stale id', () => {
  const resolve = categoryIdResolver(tree);
  assert.equal(resolve(3, 'Groceries'), 3);
  assert.equal(resolve(99, 'Groceries'), 2);
  assert.equal(resolve(null, null), null);
});
