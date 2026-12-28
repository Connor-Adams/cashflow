import { Op, type WhereOptions } from 'sequelize';

/**
 * AND extra conditions onto a where clause that is still being built, keeping
 * whatever it already holds under `Op.and`.
 *
 * Use this instead of assigning `where[Op.and]` or `where[Op.or]`. Those are
 * ordinary object keys: an assignment replaces the one a spread scope brought
 * with it, and `visibleTransactionWhere` keeps the household privacy rule
 * there. The array is replaced, never pushed to, because a spread copy shares
 * it with the clause it was copied from.
 */
export function addAnd(where: object, ...conditions: WhereOptions[]): void {
  if (conditions.length === 0) return;
  const target = where as Record<symbol, unknown>;
  const existing = target[Op.and];
  const kept = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing];
  target[Op.and] = [...kept, ...conditions];
}
