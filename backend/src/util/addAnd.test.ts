import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Op } from 'sequelize';
import { addAnd } from './addAnd';

function andOf(where: object): unknown {
  return (where as Record<symbol, unknown>)[Op.and];
}

test('starts an Op.and list and leaves the other keys alone', () => {
  const where = { householdId: 1 };
  addAnd(where, { a: 1 }, { b: 2 });
  assert.equal(where.householdId, 1);
  assert.deepEqual(andOf(where), [{ a: 1 }, { b: 2 }]);
});

test('keeps what is already there, as a list or as a single condition', () => {
  const list = { [Op.and]: [{ a: 1 }] };
  addAnd(list, { b: 2 });
  assert.deepEqual(andOf(list), [{ a: 1 }, { b: 2 }]);

  const single = { [Op.and]: { a: 1 } };
  addAnd(single, { b: 2 });
  assert.deepEqual(andOf(single), [{ a: 1 }, { b: 2 }]);
});

test('does not touch the clause a spread copy came from', () => {
  const scope = { [Op.and]: [{ a: 1 }] };
  addAnd({ ...scope }, { b: 2 });
  assert.deepEqual(andOf(scope), [{ a: 1 }]);
});

test('adding nothing leaves the clause as it was', () => {
  const where = { householdId: 1 };
  addAnd(where);
  assert.equal(Object.getOwnPropertySymbols(where).length, 0);
});
