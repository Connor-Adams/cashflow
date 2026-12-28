/**
 * Pure deterministic insight detectors.
 *
 * Each detector takes an array of plain rows + a `{ now }` clock and returns
 * `DetectedInsight[]`. They never read the DB. The route loads rows from the
 * DB (`POST /api/insights/run`) and persists the returned findings.
 *
 * Severity policy:
 * - `info` — informational, no action needed (rare in this PR)
 * - `warning` — likely worth investigating (most spikes / duplicates land here)
 * - `critical` — high-confidence problem (settlement >$1000 imbalance)
 *
 * Each detector returns a stable `fingerprint` so re-runs are idempotent: the
 * route writes to a unique index `(household_id, type, fingerprint)`.
 *
 * Thresholds are intentionally conservative — false positives are costlier
 * than false negatives in an inbox UI. Where a number is non-obvious it has
 * a TODO with the rationale.
 */
import type { InsightSeverity, InsightType } from '../../models/Insight';

export type DetectorTransaction = {
  id: number;
  /** ISO YYYY-MM-DD date (DATEONLY). */
  date: string;
  /** Canonical merchant string (Transaction.merchantClean). */
  merchantClean: string;
  /** Negative = spend, positive = credit (codebase convention). */
  amount: number;
  currency: string;
  /** Resolved category (Transaction.finalCategory) — null = uncategorized. */
  finalCategory: string | null;
  /** Number of attached receipts. 0 = missing-receipt eligible. */
  receiptCount: number;
};

/** What one contact owes in one currency, after split spend AND settlements. */
export type DetectorPartnerBalance = {
  contactId: number;
  contactName: string;
  currency: string;
  /** Positive = the contact owes me, negative = I owe them (`partnerMath`). */
  net: number;
  /** The non-shared split transactions the balance includes. */
  privateTransactionIds: number[];
};

export type DetectedInsight = {
  type: InsightType;
  severity: InsightSeverity;
  title: string;
  description: string;
  entityType: string | null;
  entityId: number | null;
  fingerprint: string;
  metadata: unknown;
};

export type DetectorOptions = {
  now: Date;
  /**
   * Lowercased merchant names that are tracked subscriptions; `recurring_increase`
   * skips these so `subscription_price_increase` owns them (no double-surfacing of
   * the same price hike). The orchestrator builds this from both the subscription's
   * `normalizedName` and its display `name`, each lowercased — see the note in
   * `detectRecurringIncrease` and `runDetectorsForHousehold`.
   */
  subscriptionMerchants?: Set<string>;
};

// ---- helpers -----------------------------------------------------------

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseDate(iso: string): Date {
  // DATEONLY strings ("YYYY-MM-DD") parse to UTC midnight which is fine for
  // our day-granularity comparisons.
  return new Date(`${iso}T00:00:00Z`);
}

function daysBetween(a: Date, b: Date): number {
  return Math.abs((a.getTime() - b.getTime()) / MS_PER_DAY);
}

/** Inclusive YYYY-MM key for bucketing by calendar month. */
function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

function priorMonthKeys(now: Date, count: number): string[] {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

function currentMonthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

function formatCurrency(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency}`;
}

/** Cap on the contributing-transaction-id lists the UI renders as links.
 *  Callers also emit a `*Total` count alongside the capped list so the UI can
 *  render "and N more" instead of silently truncating.
 *
 *  Never cap `metadata.transactionIds`: that list decides who may read the
 *  insight (`insights/visibility.ts`), so it must name EVERY transaction the
 *  finding was computed from, comparison months included. */
const MAX_METADATA_IDS = 20;

function capIds(ids: number[]): { ids: number[]; total: number } {
  return { ids: ids.slice(0, MAX_METADATA_IDS), total: ids.length };
}

/** A month->amount bucket as an ordered array (ascending by month), for
 *  metadata — exposes how thin or thick the prior-average baseline is. */
function priorMonthsArray(byMonth: Map<string, number>): Array<{ month: string; amount: number }> {
  return Array.from(byMonth.entries())
    .map(([month, amount]) => ({ month, amount }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

// ---- detectDuplicateTransactions ---------------------------------------

const DUPLICATE_LOOKBACK_DAYS = 30;
export const DUPLICATE_WINDOW_DAYS = 3;

export function detectDuplicateTransactions(
  rows: DetectorTransaction[],
  opts: DetectorOptions,
): DetectedInsight[] {
  const cutoff = new Date(opts.now.getTime() - DUPLICATE_LOOKBACK_DAYS * MS_PER_DAY);
  const eligible = rows.filter(
    (r) => r.amount < 0 && parseDate(r.date) >= cutoff,
  );

  // Group by (currency, merchant, abs amount) and look for pairs within 3 days
  const groups = new Map<string, DetectorTransaction[]>();
  for (const row of eligible) {
    const key = `${row.currency}|${row.merchantClean.toLowerCase()}|${Math.abs(row.amount).toFixed(2)}`;
    const arr = groups.get(key) ?? [];
    arr.push(row);
    groups.set(key, arr);
  }

  const out: DetectedInsight[] = [];
  const seenFingerprints = new Set<string>();

  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 0; i < list.length; i++) {
      const cluster: DetectorTransaction[] = [list[i]];
      for (let j = i + 1; j < list.length; j++) {
        if (daysBetween(parseDate(list[i].date), parseDate(list[j].date)) <= DUPLICATE_WINDOW_DAYS) {
          cluster.push(list[j]);
        }
      }
      if (cluster.length < 2) continue;
      const ids = cluster.map((r) => r.id).sort((a, b) => a - b);
      const fingerprint = `dup:${cluster[0].currency}:${cluster[0].merchantClean.toLowerCase()}:${ids.join(',')}`;
      if (seenFingerprints.has(fingerprint)) continue;
      seenFingerprints.add(fingerprint);

      const total = cluster.reduce((s, r) => s + Math.abs(r.amount), 0);
      out.push({
        type: 'duplicate_transactions',
        severity: 'warning',
        title: `Possible duplicate charge from ${cluster[0].merchantClean}`,
        description: `${cluster.length} charges of ${formatCurrency(Math.abs(cluster[0].amount), cluster[0].currency)} at ${cluster[0].merchantClean} within ${DUPLICATE_WINDOW_DAYS} days (total ${formatCurrency(total, cluster[0].currency)}).`,
        entityType: 'transaction',
        entityId: ids[0],
        fingerprint,
        metadata: {
          transactionIds: ids,
          merchant: cluster[0].merchantClean,
          amount: Math.abs(cluster[0].amount),
          currency: cluster[0].currency,
          transactions: cluster
            .slice()
            .sort((a, b) => a.id - b.id)
            .map((r) => ({ id: r.id, date: r.date, amount: Math.abs(r.amount) })),
          threshold: { windowDays: DUPLICATE_WINDOW_DAYS },
        },
      });
      // Skip past the cluster to avoid re-emitting subsets
      i += cluster.length - 1;
    }
  }
  return out;
}

// ---- detectMerchantSpendSpike ------------------------------------------

const SPIKE_HISTORY_MONTHS = 3;
export const SPIKE_MULT = 2; // current > 2× prior avg
export const SPIKE_MIN_CURRENT = 100;

export function detectMerchantSpendSpike(
  rows: DetectorTransaction[],
  opts: DetectorOptions,
): DetectedInsight[] {
  const currentKey = currentMonthKey(opts.now);
  const priorKeys = new Set(priorMonthKeys(opts.now, SPIKE_HISTORY_MONTHS));

  type Bucket = {
    merchant: string;
    currency: string;
    current: number;
    currentIds: number[];
    priorIds: number[];
    priorByMonth: Map<string, number>;
  };
  const buckets = new Map<string, Bucket>();

  for (const row of rows) {
    if (row.amount >= 0) continue;
    const merch = row.merchantClean.trim();
    if (!merch) continue;
    const month = monthKey(row.date);
    const isCurrent = month === currentKey;
    const isPrior = priorKeys.has(month);
    if (!isCurrent && !isPrior) continue;
    const key = `${row.currency}|${merch.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { merchant: merch, currency: row.currency, current: 0, currentIds: [], priorIds: [], priorByMonth: new Map() };
      buckets.set(key, bucket);
    }
    const absAmt = Math.abs(row.amount);
    if (isCurrent) {
      bucket.current += absAmt;
      bucket.currentIds.push(row.id);
    } else {
      bucket.priorIds.push(row.id);
      bucket.priorByMonth.set(month, (bucket.priorByMonth.get(month) ?? 0) + absAmt);
    }
  }

  const out: DetectedInsight[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.current < SPIKE_MIN_CURRENT) continue;
    if (bucket.priorByMonth.size === 0) continue;
    let priorSum = 0;
    for (const v of bucket.priorByMonth.values()) priorSum += v;
    const priorAvg = priorSum / bucket.priorByMonth.size;
    if (priorAvg <= 0) continue;
    if (bucket.current <= SPIKE_MULT * priorAvg) continue;
    const multiplier = bucket.current / priorAvg;
    const severity: InsightSeverity = multiplier >= 4 ? 'critical' : 'warning';
    const cappedCurrentIds = capIds(bucket.currentIds);
    out.push({
      type: 'merchant_spend_spike',
      severity,
      title: `Spending up at ${bucket.merchant}`,
      description: `Spent ${formatCurrency(bucket.current, bucket.currency)} at ${bucket.merchant} this month vs ${formatCurrency(priorAvg, bucket.currency)}/mo average over the prior ${bucket.priorByMonth.size} month(s).`,
      entityType: null,
      entityId: null,
      fingerprint: `spike:${bucket.currency}:${bucket.merchant.toLowerCase()}:${currentKey}`,
      metadata: {
        merchant: bucket.merchant,
        currency: bucket.currency,
        currentMonth: currentKey,
        currentAmount: bucket.current,
        priorAvg,
        multiplier,
        priorMonths: priorMonthsArray(bucket.priorByMonth),
        transactionIds: [...bucket.currentIds, ...bucket.priorIds],
        currentIds: cappedCurrentIds.ids,
        currentIdsTotal: cappedCurrentIds.total,
        threshold: { multiplier: SPIKE_MULT, minCurrent: SPIKE_MIN_CURRENT },
      },
    });
  }
  return out;
}

// ---- detectRecurringIncrease -------------------------------------------

// We treat any merchant that charged in each of the prior 3 months at roughly
// stable amounts as "recurring" enough to call a price increase. Real recurring
// detection (cadence-aware) lives in routes/recurring.ts; this detector is a
// deliberately simpler month-bucket comparison so it covers the common
// subscription-price-hike case without overlapping that route's contract.
const RECURRING_HISTORY_MONTHS = 3;
export const RECURRING_INCREASE_RATIO = 1.2; // >20%
// TODO(threshold): 1.2 captures subscription bumps without churning on micro-
// inflation. Revisit if Connor sees false positives.

export function detectRecurringIncrease(
  rows: DetectorTransaction[],
  opts: DetectorOptions,
): DetectedInsight[] {
  const currentKey = currentMonthKey(opts.now);
  const priorKeys = priorMonthKeys(opts.now, RECURRING_HISTORY_MONTHS);

  type Bucket = {
    merchant: string;
    currency: string;
    byMonth: Map<string, { sum: number; ids: number[] }>;
  };
  const buckets = new Map<string, Bucket>();

  for (const row of rows) {
    if (row.amount >= 0) continue;
    const merch = row.merchantClean.trim();
    if (!merch) continue;
    const month = monthKey(row.date);
    if (month !== currentKey && !priorKeys.includes(month)) continue;
    const key = `${row.currency}|${merch.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { merchant: merch, currency: row.currency, byMonth: new Map() };
      buckets.set(key, bucket);
    }
    const existing = bucket.byMonth.get(month) ?? { sum: 0, ids: [] };
    existing.sum += Math.abs(row.amount);
    existing.ids.push(row.id);
    bucket.byMonth.set(month, existing);
  }

  const out: DetectedInsight[] = [];
  for (const bucket of buckets.values()) {
    // Skip merchants that are tracked subscriptions — `subscription_price_increase`
    // owns price hikes for those, so emitting a `recurring_increase` too would
    // double-surface the same event. `bucket.merchant` is `merchantClean.trim()`,
    // so we compare its lowercase against the (already-lowercased) guard set. The
    // orchestrator seeds that set with BOTH the subscription's `normalizedName`
    // (which for detection-sourced subs is `merchantClean.trim().toLowerCase()` —
    // identical to this key) AND its display `name` lowercased, so manually-created
    // or renamed subs whose `normalizedName` diverges from the live `merchantClean`
    // are still caught. See `runDetectorsForHousehold`.
    if (opts.subscriptionMerchants?.has(bucket.merchant.toLowerCase())) continue;

    const currentBucket = bucket.byMonth.get(currentKey);
    if (!currentBucket) continue;

    // Require ALL prior months to have a charge — otherwise this isn't recurring
    const priorSeries: number[] = [];
    for (const key of priorKeys) {
      const m = bucket.byMonth.get(key);
      if (!m) {
        // missing month — bail
        priorSeries.length = 0;
        break;
      }
      priorSeries.push(m.sum);
    }
    if (priorSeries.length < RECURRING_HISTORY_MONTHS) continue;

    const priorAvg = priorSeries.reduce((a, b) => a + b, 0) / priorSeries.length;
    if (priorAvg <= 0) continue;
    if (currentBucket.sum < priorAvg * RECURRING_INCREASE_RATIO) continue;

    const pct = ((currentBucket.sum - priorAvg) / priorAvg) * 100;
    const priorMonths = priorKeys
      .map((month) => ({ month, amount: bucket.byMonth.get(month)!.sum }))
      .sort((a, b) => a.month.localeCompare(b.month));
    const cappedCurrentIds = capIds(currentBucket.ids);
    out.push({
      type: 'recurring_increase',
      severity: 'warning',
      title: `Recurring charge at ${bucket.merchant} increased`,
      description: `Recurring charge at ${bucket.merchant} is ${formatCurrency(currentBucket.sum, bucket.currency)} this month vs ${formatCurrency(priorAvg, bucket.currency)}/mo over the prior ${RECURRING_HISTORY_MONTHS} months (+${pct.toFixed(0)}%).`,
      entityType: 'transaction',
      entityId: currentBucket.ids[0] ?? null,
      fingerprint: `recurring:${bucket.currency}:${bucket.merchant.toLowerCase()}:${currentKey}`,
      metadata: {
        merchant: bucket.merchant,
        currency: bucket.currency,
        priorAmount: priorAvg,
        currentAmount: currentBucket.sum,
        currentMonth: currentKey,
        transactionIds: [...bucket.byMonth.values()].flatMap((m) => m.ids),
        supportingTransactionIds: cappedCurrentIds.ids,
        supportingTransactionIdsTotal: cappedCurrentIds.total,
        priorMonths,
        threshold: { ratio: RECURRING_INCREASE_RATIO },
      },
    });
  }
  return out;
}

// ---- detectMissingReceipt ----------------------------------------------

export const MISSING_RECEIPT_DAYS = 7;
/** $50, not $100: the briefing's old inline missing-receipt scan used a $50
 *  floor, and folding that scan onto this detector silently halved its
 *  coverage. Restored deliberately — it produces more `missing_receipt`
 *  insights, which is the intent. */
export const MISSING_RECEIPT_MIN = 50;

export function detectMissingReceipt(
  rows: DetectorTransaction[],
  opts: DetectorOptions,
): DetectedInsight[] {
  const cutoff = new Date(opts.now.getTime() - MISSING_RECEIPT_DAYS * MS_PER_DAY);
  const out: DetectedInsight[] = [];
  for (const row of rows) {
    if (row.amount >= 0) continue;
    if (Math.abs(row.amount) < MISSING_RECEIPT_MIN) continue;
    if (row.receiptCount > 0) continue;
    if (parseDate(row.date) > cutoff) continue;
    out.push({
      type: 'missing_receipt',
      severity: 'info',
      title: `Receipt missing for ${formatCurrency(Math.abs(row.amount), row.currency)} at ${row.merchantClean}`,
      description: `Large charge from ${row.date} has no attached receipt. Add one for cleaner records.`,
      entityType: 'transaction',
      entityId: row.id,
      fingerprint: `missing-receipt:${row.id}`,
      metadata: {
        transactionId: row.id,
        amount: Math.abs(row.amount),
        currency: row.currency,
        merchant: row.merchantClean,
        date: row.date,
        threshold: { minAmount: MISSING_RECEIPT_MIN, minAgeDays: MISSING_RECEIPT_DAYS },
      },
    });
  }
  return out;
}

// ---- detectUnusualCategorySpend ----------------------------------------

const CATEGORY_HISTORY_MONTHS = 3;
export const CATEGORY_MULT = 2;
export const CATEGORY_MIN_CURRENT = 100;

export function detectUnusualCategorySpend(
  rows: DetectorTransaction[],
  opts: DetectorOptions,
): DetectedInsight[] {
  const currentKey = currentMonthKey(opts.now);
  const priorKeys = new Set(priorMonthKeys(opts.now, CATEGORY_HISTORY_MONTHS));

  type Bucket = {
    category: string;
    currency: string;
    current: number;
    currentIds: number[];
    priorIds: number[];
    priorByMonth: Map<string, number>;
  };
  const buckets = new Map<string, Bucket>();

  for (const row of rows) {
    if (row.amount >= 0) continue;
    if (!row.finalCategory) continue;
    const month = monthKey(row.date);
    const isCurrent = month === currentKey;
    const isPrior = priorKeys.has(month);
    if (!isCurrent && !isPrior) continue;
    const key = `${row.currency}|${row.finalCategory.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        category: row.finalCategory,
        currency: row.currency,
        current: 0,
        currentIds: [],
        priorIds: [],
        priorByMonth: new Map(),
      };
      buckets.set(key, bucket);
    }
    const absAmt = Math.abs(row.amount);
    if (isCurrent) {
      bucket.current += absAmt;
      bucket.currentIds.push(row.id);
    } else {
      bucket.priorIds.push(row.id);
      bucket.priorByMonth.set(month, (bucket.priorByMonth.get(month) ?? 0) + absAmt);
    }
  }

  const out: DetectedInsight[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.current < CATEGORY_MIN_CURRENT) continue;
    if (bucket.priorByMonth.size === 0) continue;
    let priorSum = 0;
    for (const v of bucket.priorByMonth.values()) priorSum += v;
    const priorAvg = priorSum / bucket.priorByMonth.size;
    if (priorAvg <= 0) continue;
    if (bucket.current <= CATEGORY_MULT * priorAvg) continue;
    const multiplier = bucket.current / priorAvg;
    const cappedCurrentIds = capIds(bucket.currentIds);
    out.push({
      type: 'unusual_category_spend',
      severity: multiplier >= 4 ? 'critical' : 'warning',
      title: `Unusual ${bucket.category} spend this month`,
      description: `Spent ${formatCurrency(bucket.current, bucket.currency)} on ${bucket.category} this month vs ${formatCurrency(priorAvg, bucket.currency)}/mo average over the prior ${bucket.priorByMonth.size} month(s).`,
      entityType: null,
      entityId: null,
      fingerprint: `category-spike:${bucket.currency}:${bucket.category.toLowerCase()}:${currentKey}`,
      metadata: {
        category: bucket.category,
        currency: bucket.currency,
        currentMonth: currentKey,
        currentAmount: bucket.current,
        priorAvg,
        multiplier,
        priorMonths: priorMonthsArray(bucket.priorByMonth),
        transactionIds: [...bucket.currentIds, ...bucket.priorIds],
        currentIds: cappedCurrentIds.ids,
        currentIdsTotal: cappedCurrentIds.total,
        threshold: { multiplier: CATEGORY_MULT, minCurrent: CATEGORY_MIN_CURRENT },
      },
    });
  }
  return out;
}

// ---- detectCashRunwayLow -----------------------------------------------

/**
 * One day of the projected cash-balance series the forecast engine produces
 * (`buildForecast().dailyPoints`). The orchestrator computes this per currency
 * and passes it in as plain rows so the detector stays DB-free — mirroring how
 * `loadTransactions`/`loadPartnerBalances` shape DB data into detector inputs.
 */
export type DetectorRunwayPoint = {
  /** ISO YYYY-MM-DD. */
  date: string;
  /** Projected end-of-day cash balance for the currency. */
  balance: number;
  currency: string;
};

// How far ahead we look for a low-balance crossing.
export const RUNWAY_HORIZON_DAYS = 30;
// Buffer the projected balance must stay above. 0 = crossing into negative.
export const RUNWAY_LOW_BUFFER = 0;
// A crossing this many days out (or a negative balance) is critical, not advisory.
export const RUNWAY_CRITICAL_DAYS = 7;
// TODO(threshold): horizon=30, buffer=0 are sane defaults; make per-household
// configurable in a follow-up (see issue out-of-scope note).

/**
 * Fires when the projected daily balance crosses below `RUNWAY_LOW_BUFFER`
 * within the next `RUNWAY_HORIZON_DAYS`. Emits at most one finding per currency
 * series, keyed on the FIRST crossing day inside the horizon. Keying the
 * fingerprint on the crossing date (not `now`) keeps a stable forecast on the
 * same row across re-runs; a shifted crossing is conceptually a new finding.
 */
export function detectCashRunwayLow(
  points: DetectorRunwayPoint[],
  opts: DetectorOptions,
): DetectedInsight[] {
  const horizonEnd = new Date(opts.now.getTime() + RUNWAY_HORIZON_DAYS * MS_PER_DAY);

  // Group the series by currency — each currency is evaluated independently.
  const byCurrency = new Map<string, DetectorRunwayPoint[]>();
  for (const p of points) {
    const arr = byCurrency.get(p.currency) ?? [];
    arr.push(p);
    byCurrency.set(p.currency, arr);
  }

  const out: DetectedInsight[] = [];
  for (const [currency, series] of byCurrency) {
    const sorted = [...series].sort((a, b) => a.date.localeCompare(b.date));
    // First day inside the horizon where balance dips below the buffer.
    let crossing: DetectorRunwayPoint | null = null;
    for (const p of sorted) {
      const d = parseDate(p.date);
      if (d > horizonEnd) break; // beyond horizon — stop scanning
      if (p.balance < RUNWAY_LOW_BUFFER) {
        crossing = p;
        break;
      }
    }
    if (!crossing) continue;

    const daysOut = Math.max(0, Math.round(daysBetween(parseDate(crossing.date), opts.now)));
    const isNegative = crossing.balance < 0;
    const severity: InsightSeverity =
      daysOut <= RUNWAY_CRITICAL_DAYS || isNegative ? 'critical' : 'warning';

    const bufferStr = formatCurrency(RUNWAY_LOW_BUFFER, currency);
    const description =
      severity === 'critical'
        ? `You'll go negative around ${crossing.date} — your projected balance drops below ${bufferStr} in ${daysOut} day(s).`
        : `You'll dip below ${bufferStr} around ${crossing.date} based on your upcoming bills and expected income. Move money or hold off on big spends.`;

    out.push({
      type: 'cash_runway_low',
      severity,
      title: 'Projected balance is running low',
      description,
      entityType: 'forecast',
      entityId: null,
      fingerprint: `runway:${currency}:${crossing.date}`,
      metadata: {
        currency,
        crossingDate: crossing.date,
        projectedBalance: crossing.balance,
        buffer: RUNWAY_LOW_BUFFER,
        daysOut,
        horizonDays: RUNWAY_HORIZON_DAYS,
        threshold: {
          horizonDays: RUNWAY_HORIZON_DAYS,
          buffer: RUNWAY_LOW_BUFFER,
          criticalDays: RUNWAY_CRITICAL_DAYS,
        },
      },
    });
  }
  return out;
}

// ---- detectCategoryTrend -----------------------------------------------

const CATEGORY_TREND_MONTHS = 3;
// Required total rise from first to last month of the window.
export const CATEGORY_TREND_RATIO = 0.25; // +25%
// Latest-month spend floor — avoids noise on tiny categories.
export const CATEGORY_TREND_MIN = 100;
// A rise at/above this escalates info → warning.
export const CATEGORY_TREND_WARNING_RATIO = 0.4; // +40%
// TODO(threshold): 25%/40%/$100 are conservative starting points; make
// per-household configurable in a follow-up (see issue out-of-scope note).

/**
 * Fires when a category's monthly spend shows a sustained upward trend across
 * a rolling window of `CATEGORY_TREND_MONTHS` FULL prior months. The current
 * (partial) month is excluded so a mid-month total doesn't bias the slope.
 *
 * Distinct from `unusual_category_spend` (which needs a 2x jump vs a prior
 * average): this looks for a steady monotonic-ish rise that no single month
 * trips. Requires every month present (a gap means it isn't sustained), a
 * positive slope, a total rise ≥ `CATEGORY_TREND_RATIO`, and a latest-month
 * floor of `CATEGORY_TREND_MIN`.
 */
export function detectCategoryTrend(
  rows: DetectorTransaction[],
  opts: DetectorOptions,
): DetectedInsight[] {
  // Prior N full months, oldest → newest (priorMonthKeys returns newest first).
  const windowKeys = priorMonthKeys(opts.now, CATEGORY_TREND_MONTHS).reverse();
  const windowSet = new Set(windowKeys);
  const windowEndKey = windowKeys[windowKeys.length - 1];

  type Bucket = { category: string; currency: string; ids: number[]; byMonth: Map<string, number> };
  const buckets = new Map<string, Bucket>();

  for (const row of rows) {
    if (row.amount >= 0) continue;
    if (!row.finalCategory) continue;
    const month = monthKey(row.date);
    if (!windowSet.has(month)) continue;
    const key = `${row.currency}|${row.finalCategory.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { category: row.finalCategory, currency: row.currency, ids: [], byMonth: new Map() };
      buckets.set(key, bucket);
    }
    bucket.ids.push(row.id);
    bucket.byMonth.set(month, (bucket.byMonth.get(month) ?? 0) + Math.abs(row.amount));
  }

  const out: DetectedInsight[] = [];
  for (const bucket of buckets.values()) {
    // Every month must have spend — a gap means it isn't a sustained trend.
    const series: number[] = [];
    let hasGap = false;
    for (const key of windowKeys) {
      const v = bucket.byMonth.get(key);
      if (v == null || v <= 0) {
        hasGap = true;
        break;
      }
      series.push(v);
    }
    if (hasGap || series.length < CATEGORY_TREND_MONTHS) continue;

    const first = series[0];
    const last = series[series.length - 1];
    if (last < CATEGORY_TREND_MIN) continue; // tiny-category noise guard
    if (first <= 0) continue;

    // Linear regression slope over the monthly totals — require a genuine
    // upward line, not just first<last with a dip in the middle.
    const n = series.length;
    let sumX = 0;
    let sumY = 0;
    let sumXY = 0;
    let sumXX = 0;
    for (let i = 0; i < n; i++) {
      sumX += i;
      sumY += series[i];
      sumXY += i * series[i];
      sumXX += i * i;
    }
    const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);
    if (slope <= 0) continue;

    const rise = (last - first) / first;
    if (rise < CATEGORY_TREND_RATIO) continue;

    const pct = Math.round(rise * 100);
    const severity: InsightSeverity = rise >= CATEGORY_TREND_WARNING_RATIO ? 'warning' : 'info';
    const trail = series.map((v) => formatCurrency(v, bucket.currency)).join(' → ');

    out.push({
      type: 'category_trend',
      severity,
      title: `${bucket.category} spending keeps climbing`,
      description: `Your ${bucket.category} spend has risen ${pct}% over the last ${CATEGORY_TREND_MONTHS} months (${trail}). It's a steady trend, not a one-off.`,
      entityType: null,
      entityId: null,
      fingerprint: `category-trend:${bucket.currency}:${bucket.category.toLowerCase()}:${windowEndKey}`,
      metadata: {
        category: bucket.category,
        currency: bucket.currency,
        windowEndMonth: windowEndKey,
        transactionIds: bucket.ids,
        monthlyTotals: series,
        risePct: pct,
        slope,
        threshold: {
          ratio: CATEGORY_TREND_RATIO,
          warningRatio: CATEGORY_TREND_WARNING_RATIO,
          minAmount: CATEGORY_TREND_MIN,
        },
      },
    });
  }
  return out;
}

// ---- detectSettlementImbalance -----------------------------------------

export const SETTLEMENT_MIN_NET = 100;
export const SETTLEMENT_CRITICAL_NET = 1000;

/**
 * Flags a partner balance that is large enough to be worth settling.
 *
 * Takes the real balance (split spend net of settlements), never settlement
 * rows on their own: a payment that squares a debt is not itself a debt.
 */
export function detectSettlementImbalance(
  balances: DetectorPartnerBalance[],
): DetectedInsight[] {
  const out: DetectedInsight[] = [];
  for (const balance of balances) {
    const absNet = Math.abs(balance.net);
    if (absNet < SETTLEMENT_MIN_NET) continue;
    const direction = balance.net > 0 ? 'partner_owes_you' : 'you_owe_partner';
    const severity: InsightSeverity = absNet >= SETTLEMENT_CRITICAL_NET ? 'critical' : 'warning';
    const phrase = direction === 'partner_owes_you'
      ? `${balance.contactName} owes you ${formatCurrency(absNet, balance.currency)} net`
      : `You owe ${balance.contactName} ${formatCurrency(absNet, balance.currency)} net`;
    out.push({
      type: 'settlement_imbalance',
      severity,
      title: `Settlement imbalance with ${balance.contactName}`,
      description: `${phrase}. Review your partner settlements to record the offsetting payment.`,
      entityType: 'contact',
      entityId: balance.contactId,
      fingerprint: `settlement:${balance.contactId}:${balance.currency}`,
      metadata: {
        contactId: balance.contactId,
        contactName: balance.contactName,
        currency: balance.currency,
        netAmount: absNet,
        direction,
        // Only the private splits, not every split ever made: they alone
        // decide who may read this, and the balance covers all history.
        transactionIds: balance.privateTransactionIds,
        threshold: { minNet: SETTLEMENT_MIN_NET, criticalNet: SETTLEMENT_CRITICAL_NET },
      },
    });
  }
  return out;
}
