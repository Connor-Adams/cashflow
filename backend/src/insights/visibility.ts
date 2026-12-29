/**
 * Read-time visibility scoping for `Insight` rows.
 *
 * Detectors run household-wide with no viewer — `runDetectorsForHousehold`
 * has no request and no user context — so an `Insight` is *household* state
 * the moment it is written. But an insight derived from a transaction one
 * partner marked private leaks that transaction's existence, merchant and
 * amount through the insight's own title/description. Scoping at detection
 * time is wrong (there is no viewer to scope to, and the row is shared state);
 * scoping at READ time, per requesting user, is the fix.
 *
 * Every path that reads `Insight` rows back out for a human must run them
 * through {@link filterInsightsVisibleTo} (or, with no request in hand,
 * {@link filterInsightsVisibleToUser}).
 */
import type { Request } from 'express';
import { Op } from 'sequelize';
import type { WhereOptions } from 'sequelize';
import { Transaction } from '../models';
import { isSuperadmin } from '../auth/scope';
import { currentAuth } from '../auth/middleware';

/** The subset of an `Insight` needed to decide who may see it. */
export type InsightVisibilityFields = {
  type: string;
  /** Who dismissed it, on a money leak; null on a detector's finding. */
  userId?: number | null;
  entityType: string | null;
  entityId: number | null;
  metadata: unknown;
};

/**
 * Findings whose text quotes totals over many transactions. These detectors
 * record every contributing id in `metadata.transactionIds`; rows written
 * before they did carry none, so there is no telling whose spend such a row
 * describes. It stays hidden until the next detector run rewrites it.
 */
const TRANSACTION_AGGREGATE_TYPES: ReadonlySet<string> = new Set([
  'merchant_spend_spike',
  'recurring_increase',
  'unusual_category_spend',
  'category_trend',
]);

/** `Insight.entityType` of a dismissed money leak (see routes/moneyLeaks.ts). */
export const LEAK_ENTITY_TYPE = 'money_leak';

/**
 * Leaks found in the transactions of whoever dismissed them. The row names the
 * merchant, or quotes the spend, and records no transaction ids. The other leak
 * types come from subscriptions, which the household shares.
 */
const TRANSACTION_LEAK_TYPES: ReadonlySet<string> = new Set(['recurring_fee', 'delivery_fee_high']);

function isLeakOfAnotherMember(row: InsightVisibilityFields, userId: number): boolean {
  return (
    row.entityType === LEAK_ENTITY_TYPE
    && TRANSACTION_LEAK_TYPES.has(row.type)
    && row.userId !== userId
  );
}

function hasUnknownBacking(row: InsightVisibilityFields): boolean {
  return (
    TRANSACTION_AGGREGATE_TYPES.has(row.type)
    && supportingIdsFromMetadata(row.metadata).length === 0
  );
}

/**
 * Detectors put the transactions behind a finding in
 * `metadata.transactionIds`. Anything else yields an empty list rather than a
 * partial one.
 */
export function supportingIdsFromMetadata(metadata: unknown): number[] {
  if (metadata == null || typeof metadata !== 'object') return [];
  const raw = (metadata as { transactionIds?: unknown }).transactionIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
}

/**
 * The transaction ids an insight is derived from — the union of the two places
 * detectors record them:
 *
 * - `entityType === 'transaction'` → `entityId` (e.g. detectMissingReceipt)
 * - `metadata.transactionIds` (duplicates, spikes, trends, and the private
 *   splits inside a settlement_imbalance), read with
 *   {@link supportingIdsFromMetadata}
 *
 * An empty list means the insight is a household-level fact (cash_runway_low)
 * with no single transaction behind it, unless {@link hasUnknownBacking}.
 */
export function backingTransactionIds(row: InsightVisibilityFields): number[] {
  const ids = new Set<number>(supportingIdsFromMetadata(row.metadata));
  if (row.entityType === 'transaction' && typeof row.entityId === 'number') {
    ids.add(row.entityId);
  }
  return [...ids];
}

/**
 * Core of the filter: keeps the rows whose every backing transaction matches
 * `transactionScope`, and drops the rows whose backing is unknown. Shared by the request-scoped and user-scoped entry
 * points below so the two can never drift apart.
 *
 * Visibility is resolved in a SINGLE batched query over the union of every
 * row's backing ids — never one query per insight.
 */
async function filterInsightsByTransactionScope<T extends InsightVisibilityFields>(
  transactionScope: WhereOptions,
  rows: readonly T[],
): Promise<T[]> {
  const known = rows.filter((row) => !hasUnknownBacking(row));
  const backing = known.map(backingTransactionIds);
  const allIds = [...new Set(backing.flat())];
  if (allIds.length === 0) return known;

  // One query for every backing id across every row. `attributes: ['id']`
  // selects no JSON column, so there is nothing for a dialect to mis-parse.
  const visibleRows = await Transaction.findAll({
    where: { ...transactionScope, id: { [Op.in]: allIds } },
    attributes: ['id'],
  });
  const visibleIds = new Set<number>(visibleRows.map((t) => t.id));

  return known.filter((_row, i) => backing[i].every((id) => visibleIds.has(id)));
}

/**
 * Drops the insights whose backing transactions the requesting user may not
 * see. Semantics:
 *
 * - No backing transaction ids → passes through as a household-level fact,
 *   except for a finding that must have some ({@link hasUnknownBacking}).
 * - A money leak dismissed from another member's own transactions is dropped
 *   ({@link isLeakOfAnotherMember}).
 * - Has backing ids → kept only if EVERY one of them is visible to `req`'s
 *   user under the same rule `visibleTransactionWhere` applies to reads.
 *   Deliberately conservative: a partially-visible insight would still leak
 *   the hidden transaction's existence and amount through its title and
 *   description, so the whole row goes. An id that resolves to nothing at all
 *   (a deleted transaction) is likewise "not visible" and drops the insight.
 * - Superadmins short-circuit and see everything, matching how
 *   `visibleTransactionWhere` already special-cases them.
 *
 * Visibility is resolved in a SINGLE batched query over the union of every
 * row's backing ids — never one query per insight.
 */
export async function filterInsightsVisibleTo<T extends InsightVisibilityFields>(
  req: Request,
  rows: readonly T[],
): Promise<T[]> {
  if (isSuperadmin(req)) return [...rows];
  const { household, user } = currentAuth(req);
  return filterInsightsVisibleToUser(user.id, rows, { householdIds: [household.id] });
}

/**
 * Request-free variant, for background jobs that have a viewer but no HTTP
 * request — the weekly digest (`backend/src/notifications/digest.ts`) reads
 * open `Insight` rows for a user's households and emails the top few, so the
 * same leak applies with the higher consequence that email leaves the app.
 *
 * Identical semantics to {@link filterInsightsVisibleTo}, with the viewer
 * given explicitly: a transaction is visible when
 * `visibility = 'shared' OR createdByUserId = userId`. Pass `householdIds` to
 * additionally confine backing transactions to those households (the request
 * path always does, mirroring `visibleTransactionWhere`).
 *
 * There is no superadmin bypass here: a background job runs on behalf of one
 * ordinary user, so there is no elevated role to honour.
 */
export async function filterInsightsVisibleToUser<T extends InsightVisibilityFields>(
  userId: number,
  rows: readonly T[],
  opts: { householdIds?: readonly number[] } = {},
): Promise<T[]> {
  const scope: WhereOptions = {
    ...(opts.householdIds ? { householdId: { [Op.in]: [...opts.householdIds] } } : {}),
    [Op.or]: [{ visibility: 'shared' }, { createdByUserId: userId }],
  } as WhereOptions;
  return filterInsightsByTransactionScope(
    scope,
    rows.filter((row) => !isLeakOfAnotherMember(row, userId)),
  );
}
