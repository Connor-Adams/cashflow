import type { Request } from 'express';
import { Op } from 'sequelize';
import type { WhereOptions } from 'sequelize';
import { currentAuth } from './middleware';

export function isSuperadmin(req: Request): boolean {
  return currentAuth(req).user.globalRole === 'superadmin';
}

/**
 * True iff the caller may perform owner-only household mutations — removing a
 * member, minting a household invite (#816), or backing up / restoring the
 * household (sync, #836). The owning role is server-derived by `attachAuth`
 * from `HouseholdMember.role` (never client-supplied), so a `role === 'owner'`
 * check is a sufficient privilege gate. Superadmins bypass the gate, mirroring
 * every other scope helper in this file.
 */
export function isHouseholdOwner(req: Request): boolean {
  if (isSuperadmin(req)) return true;
  return currentAuth(req).role === 'owner';
}

export function householdWhere(req: Request): WhereOptions {
  if (isSuperadmin(req)) return {};
  const { household } = currentAuth(req);
  return { householdId: household.id };
}

/**
 * The household privacy rule: a row is visible to a member when it is shared,
 * or when it is theirs. `ownerColumn` names the column that says whose it is.
 *
 * The rule sits inside `Op.and`, not in a top-level `Op.or`. Callers spread
 * this into a larger where clause, and an `Op.or` of their own (a text match, a
 * keyset cursor, an open-account check) would replace a top-level one and hand
 * back every row in the household. A caller that needs its own `Op.and` must
 * append with `addAnd` (util/addAnd.ts); assigning the key would drop the rule
 * the same way.
 */
export function sharedOrOwnedWhere(
  req: Request,
  ownerColumn: 'createdByUserId' | 'ownerUserId' | 'uploadedByUserId',
): WhereOptions {
  if (isSuperadmin(req)) return {};
  const { household, user } = currentAuth(req);
  return {
    householdId: household.id,
    [Op.and]: [{ [Op.or]: [{ visibility: 'shared' }, { [ownerColumn]: user.id }] }],
  } as WhereOptions;
}

export function visibleTransactionWhere(req: Request): WhereOptions {
  return sharedOrOwnedWhere(req, 'createdByUserId');
}

export function visibleAccountWhere(req: Request): WhereOptions {
  return sharedOrOwnedWhere(req, 'ownerUserId');
}

/**
 * Scope for rows that carry `createdByUserId` + `visibility` but NOT
 * `ownerUserId` (e.g. AccountStatement). Mirrors {@link visibleTransactionWhere}
 * but kept as a separate name so future divergence is non-invasive.
 */
export function visibleStatementWhere(req: Request): WhereOptions {
  return sharedOrOwnedWhere(req, 'createdByUserId');
}
