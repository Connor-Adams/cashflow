/**
 * Pure helpers for the subscription optimizer (Cashflow #205).
 *
 * The actual recurring-charge detection lives in routes/recurring.ts —
 * detectRecurring() groups transactions by merchant+currency, classifies
 * cadence, and returns one RecurringItem per group. This module takes that
 * raw detector output, annualizes the cost, and merges with already-persisted
 * subscription rows so user-edited fields (status, cancellationUrl, notes, a
 * corrected cadence) are preserved across refresh-on-read.
 *
 * The subscription price-increase signal now lives in an Insight
 * (type='subscription_price_increase'), emitted by
 * detectSubscriptionPriceChanges against a 90-day median — not in this merge
 * path. See src/subscriptions/detectSubscriptionPriceChanges.ts.
 *
 * Keeping these helpers pure (no DB, no Express) makes the merge logic
 * trivially unit-testable.
 */
import type { RecurringItem } from '../routes/recurring';
import type { SubscriptionCadence } from '../models/PlannedEvent';
import type { SubscriptionStatus } from '../expectations/subscriptionMapper';
import { cadenceToRecurrenceRule, expandRecurrence } from '../forecast/expandRecurrence';
import { periodsPerYear } from './cancelImpact';

/**
 * Annualize a cadence-aware recurring amount. Returns the absolute annual
 * total a user would spend at the current cadence and amount. Amounts come
 * in as negative numbers for charges per the codebase convention; we take
 * the absolute value so callers don't have to remember the sign.
 *
 * Multiplies the per-period charge by the cadence's occurrences-per-year
 * (52 weekly, 12 monthly, 4 quarterly, 2 semiannual, 1 annual).
 */
export function annualizeCost(
  amount: number,
  cadence: SubscriptionCadence,
): number {
  return Math.abs(amount) * periodsPerYear(cadence);
}

/** The first charge due after `lastChargeDate` at the given cadence. */
export function nextChargeDate(lastChargeDate: string, cadence: SubscriptionCadence): string | null {
  const yearAfterNext = `${Number(lastChargeDate.slice(0, 4)) + 2}-01-01`;
  const [, next] = expandRecurrence(
    {
      id: 0,
      expectedDate: lastChargeDate,
      recurrenceRule: cadenceToRecurrenceRule(cadence),
      status: 'planned',
    },
    lastChargeDate,
    yearAfterNext,
  );
  return next?.date ?? null;
}

/** Normalized lookup key used to match a detected item to a persisted row. */
export function normalizeMerchantName(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Existing subscription rows we read out of the DB, keyed by normalizedName+currency. */
export interface ExistingSubscriptionRow {
  id: number;
  normalizedName: string;
  currency: string;
  amount: string;
  /** The cadence the user picked, or null when it is the detector's own. */
  chosenCadence: SubscriptionCadence | null;
  status: SubscriptionStatus;
  cancellationUrl: string | null;
  notes: string | null;
}

/** Output of mergeDetectionWithExisting — either an upsert payload or a status-only update. */
export type SubscriptionMergeOp =
  | {
      kind: 'insert';
      merchantName: string;
      normalizedName: string;
      currency: string;
      amount: string;
      cadence: SubscriptionCadence;
      lastChargeDate: string;
      nextExpectedDate: string | null;
      status: SubscriptionStatus;
      category: string | null;
      annualizedCost: string;
    }
  | {
      kind: 'update';
      id: number;
      patch: {
        merchantName: string;
        amount: string;
        cadence: SubscriptionCadence;
        lastChargeDate: string;
        nextExpectedDate: string | null;
        category: string | null;
        annualizedCost: string;
      };
    };

/**
 * Reconcile freshly detected recurring items against the persisted
 * subscription rows for a household. Detection-derived fields (amount,
 * cadence, lastChargeDate, nextExpectedDate, category, annualizedCost) get
 * overwritten on every refresh; user-curated fields (status, cancellationUrl,
 * notes) are NEVER touched here — they live only in the DB and survive
 * untouched. A cadence the user picked is kept too, and the annual cost and next
 * charge date follow it.
 *
 * If no existing row matches a detected item, we propose an INSERT with
 * status='active'. If a detected item is missing from the existing set
 * (the subscription has stopped charging within the detection window),
 * the caller can decide what to do; this function does not propose
 * deletions because a user might keep a long-tail record of a cancelled
 * subscription on purpose.
 */
export function mergeDetectionWithExisting(
  detected: RecurringItem[],
  existing: ExistingSubscriptionRow[],
): SubscriptionMergeOp[] {
  const existingByKey = new Map<string, ExistingSubscriptionRow>();
  for (const row of existing) {
    existingByKey.set(`${row.normalizedName}\0${row.currency}`, row);
  }

  const ops: SubscriptionMergeOp[] = [];
  for (const item of detected) {
    const normalizedName = normalizeMerchantName(item.merchant);
    const currency = item.currency;
    const key = `${normalizedName}\0${currency}`;
    const match = existingByKey.get(key);
    const cadence = match?.chosenCadence ?? item.cadence;
    const annualized = annualizeCost(item.avgAmount, cadence);
    const amountAbs = Math.abs(item.avgAmount);
    if (match) {
      ops.push({
        kind: 'update',
        id: match.id,
        patch: {
          merchantName: item.merchant,
          amount: amountAbs.toFixed(4),
          cadence,
          lastChargeDate: item.lastSeen,
          nextExpectedDate:
            cadence === item.cadence
              ? (item.nextExpected ?? null)
              : nextChargeDate(item.lastSeen, cadence),
          category: item.category,
          annualizedCost: annualized.toFixed(4),
        },
      });
    } else {
      ops.push({
        kind: 'insert',
        merchantName: item.merchant,
        normalizedName,
        currency,
        amount: amountAbs.toFixed(4),
        cadence,
        lastChargeDate: item.lastSeen,
        nextExpectedDate: item.nextExpected ?? null,
        status: 'active',
        category: item.category,
        annualizedCost: annualized.toFixed(4),
      });
    }
  }
  return ops;
}
