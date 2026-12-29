/**
 * Critical-items detector for the monthly close workflow (issue #227).
 *
 * Counts unresolved items in a given (household, period_month) that would
 * make closing the period premature. The `close` endpoint surfaces these
 * counts as warnings; the user can still force-close, but the warning
 * keeps them from forgetting (e.g.) a partner balance.
 *
 * `period_month` is 'YYYY-MM'. The function computes [start, endExclusive)
 * date strings and uses them in the WHERE clauses. Date math is pure string
 * arithmetic, or UTC where a day has to be subtracted — no timezone surprises.
 */

import { Op } from 'sequelize';
import { Transaction } from '../models';
import { loadPartnerBalanceInScope } from '../summary/partnerBalance';

export type MonthlyCloseCriticalCounts = {
  /** Transactions still flagged for review in the period. */
  unreviewedTransactions: number;
  /**
   * Number of (contact, currency) buckets where the running partner
   * balance from the start of time through period_end is non-zero. A bucket
   * is "outstanding" when net-of-settlements is materially non-zero
   * (|value| ≥ 0.005).
   */
  outstandingPartnerBuckets: number;
};

export type MonthlyCloseCriticalReason =
  | 'unreviewed_transactions'
  | 'outstanding_partner_balance';

export type MonthlyCloseCriticalSummary = {
  counts: MonthlyCloseCriticalCounts;
  /** Non-empty when at least one critical condition is present. */
  reasons: MonthlyCloseCriticalReason[];
  hasCritical: boolean;
};

/**
 * Validates a YYYY-MM string and returns the date range covering it.
 * `start` is inclusive ('YYYY-MM-01'), `endExclusive` is the first of
 * the next month — callers feed it into a `< endExclusive` predicate.
 *
 * Exported for test access and reuse from the route layer.
 */
export function monthRange(
  periodMonth: string,
): { start: string; endExclusive: string } | null {
  if (!/^\d{4}-\d{2}$/.test(periodMonth)) return null;
  const [yearStr, monthStr] = periodMonth.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (!Number.isInteger(year) || year < 1900 || year > 9999) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;

  const start = `${periodMonth}-01`;
  // Next-month rollover with no Date object: increment month, carry on 12.
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  const endExclusive = `${nextYear.toString().padStart(4, '0')}-${nextMonth
    .toString()
    .padStart(2, '0')}-01`;
  return { start, endExclusive };
}

/** The last day before an exclusive end date: the balance loader's bounds are inclusive. */
function dayBefore(endExclusive: string): string {
  const day = new Date(`${endExclusive}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

/**
 * Count transactions in `period_month` flagged for review AND scoped to
 * the household (both shared and createdByUserId rows — same scope rules
 * as `householdWhere`).
 *
 * Uses the householdWhere clause supplied by the caller (a Record from
 * `auth/scope`); keeps this module pure / testable.
 */
export async function detectMonthlyCloseCritical(
  householdScope: Record<string, unknown>,
  periodMonth: string,
): Promise<MonthlyCloseCriticalSummary> {
  const range = monthRange(periodMonth);
  if (!range) {
    return {
      counts: { unreviewedTransactions: 0, outstandingPartnerBuckets: 0 },
      reasons: [],
      hasCritical: false,
    };
  }

  const unreviewedTransactions = await Transaction.count({
    where: {
      ...householdScope,
      reviewFlag: true,
      date: {
        [Op.gte]: range.start,
        [Op.lt]: range.endExclusive,
      },
    },
  });

  // Outstanding partner balance: the very figure Reports and Partner Fairness
  // show, from the start of time through the end of the period, so spend
  // squared by a recorded settlement or by a bank transfer does not warn.
  // Anybody Reports lists with an open balance counts, not only the partner; a
  // plain loan with no split behind it is not listed and never warns.
  const { byCurrency } = await loadPartnerBalanceInScope(
    { transactions: householdScope, household: householdScope },
    { dateTo: dayBefore(range.endExclusive) },
  );
  const outstandingPartnerBuckets = byCurrency.filter(
    (row) => Math.abs(row.net) >= 0.005,
  ).length;

  const reasons: MonthlyCloseCriticalReason[] = [];
  if (unreviewedTransactions > 0) reasons.push('unreviewed_transactions');
  if (outstandingPartnerBuckets > 0) reasons.push('outstanding_partner_balance');

  return {
    counts: { unreviewedTransactions, outstandingPartnerBuckets },
    reasons,
    hasCritical: reasons.length > 0,
  };
}
