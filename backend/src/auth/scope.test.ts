import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request } from 'express';
import { Op } from 'sequelize';
import {
  isHouseholdOwner,
  isSuperadmin,
  sharedOrOwnedWhere,
  visibleAccountWhere,
  visibleStatementWhere,
  visibleTransactionWhere,
} from './scope';

// `currentAuth(req)` simply returns `req.auth`, so a plain object with the
// fields the helpers read is a sufficient fake — no Express/DB needed.
function fakeReq(globalRole: string, role: string): Request {
  return {
    auth: {
      user: { id: 42, globalRole },
      household: { id: 1 },
      role,
    },
  } as unknown as Request;
}

test('isHouseholdOwner is true for an owner-role member', () => {
  assert.equal(isHouseholdOwner(fakeReq('user', 'owner')), true);
});

test('isHouseholdOwner is false for a member-role member (#816 gate)', () => {
  assert.equal(isHouseholdOwner(fakeReq('user', 'member')), false);
});

test('isHouseholdOwner is true for a superadmin regardless of household role', () => {
  assert.equal(isHouseholdOwner(fakeReq('superadmin', 'member')), true);
});

test('isSuperadmin reflects the global role', () => {
  assert.equal(isSuperadmin(fakeReq('superadmin', 'member')), true);
  assert.equal(isSuperadmin(fakeReq('user', 'owner')), false);
});

const RULES = [
  ['transactions', visibleTransactionWhere, 'createdByUserId'],
  ['accounts', visibleAccountWhere, 'ownerUserId'],
  ['statements', visibleStatementWhere, 'createdByUserId'],
  ['vault documents', (req: Request) => sharedOrOwnedWhere(req, 'uploadedByUserId'), 'uploadedByUserId'],
] as const;

for (const [what, scope, ownerColumn] of RULES) {
  test(`${what}: a caller's own Op.or cannot replace the shared-or-mine rule`, () => {
    const where = { ...scope(fakeReq('user', 'member')), [Op.or]: [{ id: 1 }] } as Record<string | symbol, unknown>;
    assert.equal(where.householdId, 1);
    assert.deepEqual(where[Op.and], [{ [Op.or]: [{ visibility: 'shared' }, { [ownerColumn]: 42 }] }]);
  });

  test(`${what}: a superadmin is not narrowed`, () => {
    assert.deepEqual(Reflect.ownKeys(scope(fakeReq('superadmin', 'member'))), []);
  });
}
