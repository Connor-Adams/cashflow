import type { Request } from 'express';
import { literal, Op } from 'sequelize';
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

/** The column that says whose row it is. */
type OwnerColumn = 'createdByUserId' | 'ownerUserId' | 'uploadedByUserId';

/**
 * The member a response is for, to hand to code that takes no request.
 * `undefined` for a superadmin, who sees everybody's rows.
 */
export function viewerOf(req: Request): number | undefined {
  return isSuperadmin(req) ? undefined : currentAuth(req).user.id;
}

/**
 * The household privacy rule: a row is visible to a member when it is shared,
 * or when it is theirs. This is the form for code that holds a viewer id rather
 * than a request; it does NOT limit rows to a household. An `undefined` viewer
 * sees every row, so pass one only for a superadmin or for a figure that is
 * meant to cover the whole household.
 *
 * The rule sits inside `Op.and`, not in a top-level `Op.or`. Callers spread
 * this into a larger where clause, and an `Op.or` of their own (a text match, a
 * keyset cursor, an open-account check) would replace a top-level one and hand
 * back every row in the household. A caller that needs its own `Op.and` must
 * append with `addAnd` (util/addAnd.ts); assigning the key would drop the rule
 * the same way.
 */
export function visibleToViewer(
  viewerUserId: number | undefined,
  ownerColumn: OwnerColumn,
): WhereOptions {
  if (viewerUserId === undefined) return {};
  return {
    [Op.and]: [{ [Op.or]: [{ visibility: 'shared' }, { [ownerColumn]: viewerUserId }] }],
  } as WhereOptions;
}

/**
 * {@link visibleToViewer} for raw SQL over `transactions`, as a condition to
 * AND in. `table` is the name or alias the query gives the table. The viewer id
 * is written into the SQL, so the condition fits a query with named, positional
 * or no replacements.
 */
export function visibleTransactionSql(
  viewerUserId: number | undefined,
  table = 'transactions',
): string {
  if (viewerUserId === undefined) return '1 = 1';
  return `(${table}.visibility = 'shared' OR ${table}.created_by_user_id = ${Number(viewerUserId)})`;
}

/** {@link visibleToViewer} for the member making the request, in their household. */
export function sharedOrOwnedWhere(req: Request, ownerColumn: OwnerColumn): WhereOptions {
  return { ...householdWhere(req), ...visibleToViewer(viewerOf(req), ownerColumn) } as WhereOptions;
}

export function visibleTransactionWhere(req: Request): WhereOptions {
  return sharedOrOwnedWhere(req, 'createdByUserId');
}

export function visibleAccountWhere(req: Request): WhereOptions {
  return sharedOrOwnedWhere(req, 'ownerUserId');
}

/**
 * Import history has no `visibility` of its own. A member sees the imports they
 * ran and those into an account they may see, as in the personal data export.
 */
export function visibleImportWhere(req: Request): WhereOptions {
  if (isSuperadmin(req)) return {};
  const { household, user } = currentAuth(req);
  const visibleAccounts = literal(
    `(SELECT id FROM accounts WHERE household_id = ${Number(household.id)} ` +
      `AND (visibility = 'shared' OR owner_user_id = ${Number(user.id)}))`,
  );
  return {
    householdId: household.id,
    [Op.and]: [
      { [Op.or]: [{ createdByUserId: user.id }, { accountId: { [Op.in]: visibleAccounts } }] },
    ],
  } as WhereOptions;
}

/**
 * Scope for rows that carry `createdByUserId` + `visibility` but NOT
 * `ownerUserId` (e.g. AccountStatement). Mirrors {@link visibleTransactionWhere}
 * but kept as a separate name so future divergence is non-invasive.
 */
export function visibleStatementWhere(req: Request): WhereOptions {
  return sharedOrOwnedWhere(req, 'createdByUserId');
}
