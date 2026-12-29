/**
 * Run every deterministic detector against a household and upsert the
 * resulting `Insight` rows.
 *
 * Idempotency: detectors return a stable `fingerprint` (e.g. sorted txn ids).
 * We upsert by `(household_id, type, fingerprint)`. A re-run of the same
 * detector refreshes `metadata`/`detected_at` and preserves an `open` or
 * `dismissed` status — a "dismissed" duplicate stays dismissed even if the
 * detector still surfaces it. To re-surface a dismissal, drop the row.
 * `resolved` is the one exception: it means "this run's sweep retired the
 * row because the finding stopped recurring," not a standing user decision,
 * so a fingerprint match on a `resolved` row reopens it — the condition has
 * demonstrably recurred. See `upsertInsight`.
 *
 * Retirement: upserting alone only ever grows the open set — an insight whose
 * cause stopped being true (receipt attached, duplicate deleted, month rolled
 * over, or a detector that stopped emitting the finding at all) stayed `open`
 * forever until a human dismissed it by hand. So after the upserts we sweep:
 * any `open` row of a type THIS run produces whose fingerprint the run didn't
 * emit becomes `resolved`. See `resolveStaleInsights` for why the sweep is
 * scoped to `DETECTOR_RUNS`' types and never touches `dismissed`.
 *
 * Scope: this is the deterministic layer. Issue #210 (future) layers an AI
 * review pass on top — it reads the same `insights` table.
 */
import { Op } from 'sequelize';
import { Insight, Transaction, Receipt, PlannedEvent, Account, sequelize } from '../models';
import type { InsightType } from '../models/Insight';
import { isNonSpend } from '../summary/classifyTransactionFlow';
import { loadPartnerBalanceInScope } from '../summary/partnerBalance';
import { assembleForecast } from '../forecast/assembleForecast';
import { buildForecast } from '../forecast/buildForecast';
import {
  detectDuplicateTransactions,
  detectMerchantSpendSpike,
  detectRecurringIncrease,
  detectMissingReceipt,
  detectUnusualCategorySpend,
  detectSettlementImbalance,
  detectCashRunwayLow,
  detectCategoryTrend,
} from './detectors';
import type {
  DetectorTransaction,
  DetectorPartnerBalance,
  DetectorRunwayPoint,
  DetectedInsight,
} from './detectors';

const TRANSACTION_LOOKBACK_DAYS = 180;
// Runway detector horizon — how far ahead we project the daily balance series.
// Matches RUNWAY_HORIZON_DAYS in detectors/index.ts (kept here so the
// projection window covers the detector's scan window).
const RUNWAY_HORIZON_DAYS = 30;

// Cash-bearing account types excluded from the forecast (investment value isn't
// spendable cash); mirrors assembleForecast's own exclusion list.
const FORECAST_EXCLUDED_TYPES = new Set(['investment']);

export type RunDetectorsResult = {
  created: number;
  refreshed: number;
  /** Resolved rows reopened because this run re-emitted their fingerprint. */
  reopened: number;
  /** Open rows retired by the stale sweep because this run no longer emits them. */
  resolved: number;
  total: number;
  detectorCounts: Record<string, number>;
};

async function loadTransactions(
  householdId: number,
  now: Date,
): Promise<DetectorTransaction[]> {
  const cutoff = new Date(now.getTime() - TRANSACTION_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const cutoffIso = cutoff.toISOString().slice(0, 10);
  const allRows = await Transaction.findAll({
    where: { householdId, date: { [Op.gte]: cutoffIso } },
    attributes: ['id', 'date', 'merchantClean', 'amount', 'currency', 'finalCategory', 'txnType'],
    include: [{ association: 'account', attributes: ['accountType'] }],
    raw: true,
  });
  // Money-movement rows (transfers, brokerage buys, statement payments,
  // refunds/rewards, plus anything on an investment account) are not spend.
  // Without this peel, recurring same-amount transfers emit duplicate
  // "charges" and a growing card bill payment emits a spend spike — the
  // insight descriptions would present money movement as spending.
  const rows = allRows.filter((r) => {
    const raw = r as unknown as Record<string, unknown>;
    return !isNonSpend(
      (raw.txnType ?? null) as string | null,
      (raw['account.accountType'] ?? null) as string | null,
    );
  });
  const ids = rows.map((r) => r.id);
  // Receipt counts per transaction — single query, single pass aggregate
  const receipts = ids.length === 0 ? [] : await Receipt.findAll({
    where: { transactionId: { [Op.in]: ids } },
    attributes: ['transactionId'],
    raw: true,
  });
  const countByTxn = new Map<number, number>();
  for (const r of receipts) {
    countByTxn.set(r.transactionId, (countByTxn.get(r.transactionId) ?? 0) + 1);
  }
  return rows.map((r) => ({
    id: r.id,
    date: String(r.date),
    merchantClean: String(r.merchantClean ?? ''),
    amount: Number(r.amount),
    currency: String(r.currency),
    finalCategory: r.finalCategory ?? null,
    receiptCount: countByTxn.get(r.id) ?? 0,
  }));
}

/**
 * The household's partner balances, as the partner page computes them.
 *
 * Household-wide on purpose, private splits included: the run has no viewer.
 * Each balance carries the ids of the private splits inside it, so
 * `insights/visibility.ts` shows the insight only to members who see the same
 * balance on their own partner page.
 */
async function loadPartnerBalances(householdId: number): Promise<DetectorPartnerBalance[]> {
  const [{ byCurrency }, privateSplits] = await Promise.all([
    loadPartnerBalanceInScope({ transactions: { householdId }, household: { householdId } }),
    Transaction.findAll({
      where: {
        householdId,
        visibility: { [Op.ne]: 'shared' },
        partnerShareAmount: { [Op.ne]: 0 },
      },
      attributes: ['id', 'currency', 'ownershipContactId'],
      raw: true,
    }),
  ]);
  return byCurrency.flatMap((balance) => {
    const contactId = balance.ownershipContactId;
    // Splits that belong to nobody in particular are not a debt to anyone.
    if (contactId == null) return [];
    return [{
      contactId,
      contactName: balance.contactName || `Contact #${contactId}`,
      currency: balance.currency,
      net: balance.net,
      privateTransactionIds: privateSplits
        .filter(
          (t) =>
            t.currency === balance.currency
            // An unstamped split may be this contact's (see attributeSplitContact).
            && (t.ownershipContactId == null || t.ownershipContactId === contactId),
        )
        .map((t) => t.id),
    }];
  });
}

function isoFromDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Build the per-currency projected daily-balance series the cash-runway
 * detector consumes. Enumerates the household's cash currencies (non-investment
 * accounts), then runs the SAME forecast assembly + daily-series math the
 * `/api/forecast` route uses, once per currency, over the runway horizon. The
 * detector stays DB-free; this loader is the DB→rows shaping step, mirroring
 * `loadTransactions`/`loadPartnerBalances`.
 */
async function loadRunwayPoints(
  householdId: number,
  now: Date,
): Promise<DetectorRunwayPoint[]> {
  const dateFrom = isoFromDate(now);
  const dateTo = isoFromDate(new Date(now.getTime() + RUNWAY_HORIZON_DAYS * 24 * 60 * 60 * 1000));

  // Distinct cash currencies across eligible (non-investment, open) accounts.
  const accounts = await Account.findAll({ where: { householdId } });
  const currencies = new Set<string>();
  for (const acc of accounts) {
    if (FORECAST_EXCLUDED_TYPES.has(acc.accountType)) continue;
    if (acc.closedAt && acc.closedAt <= dateFrom) continue;
    if (acc.defaultCurrency) currencies.add(acc.defaultCurrency);
  }

  const points: DetectorRunwayPoint[] = [];
  for (const currency of currencies) {
    const assembled = await assembleForecast({
      householdId,
      dateFrom,
      dateTo,
      currency,
    });
    const result = buildForecast({
      openingBalance: assembled.openingBalance,
      occurrences: assembled.occurrences,
      dateFrom,
      dateTo,
      currency: assembled.currency,
    });
    for (const p of result.dailyPoints) {
      points.push({ date: p.date, balance: p.balance, currency: assembled.currency });
    }
  }
  return points;
}

/**
 * Upsert one detected insight, keyed by (householdId, type, fingerprint).
 * Refreshes content fields and preserves a user's `open`/`dismissed` status
 * across re-runs — a dismissal is a standing decision, not ours to rewrite.
 *
 * `resolved` is different: nothing but the stale sweep ever writes it, and
 * the sweep only means "this fingerprint didn't recur last run." If the same
 * fingerprint is emitted again, the condition has demonstrably come back, so
 * a `resolved` row is reopened (status set back to `open`) rather than left
 * silently retired forever. Without this, `resolved` + a re-emitted
 * fingerprint would refresh the row's content but leave it invisible in every
 * `open` view — permanent silent data loss for exactly the findings (e.g.
 * `settlement_imbalance`, `missing_receipt`) whose condition can recur.
 *
 * Caller supplies the transaction. Returns 'created' | 'refreshed' | 'reopened'.
 */
export async function upsertInsight(
  householdId: number,
  f: DetectedInsight,
  opts: { now: Date; userId: number | null },
  t: import('sequelize').Transaction,
): Promise<'created' | 'refreshed' | 'reopened'> {
  const existing = await Insight.findOne({
    where: { householdId, type: f.type, fingerprint: f.fingerprint },
    transaction: t,
  });
  if (existing) {
    const wasResolved = existing.status === 'resolved';
    existing.set('severity', f.severity);
    existing.set('title', f.title);
    existing.set('description', f.description);
    existing.set('entityType', f.entityType);
    existing.set('entityId', f.entityId);
    existing.set('metadata', f.metadata);
    existing.set('detectedAt', opts.now);
    if (wasResolved) {
      // Only 'resolved' is reopened here — 'dismissed' is a user decision
      // and must never be overridden by a recurring detector run.
      existing.set('status', 'open');
    }
    await existing.save({ transaction: t });
    return wasResolved ? 'reopened' : 'refreshed';
  }
  await Insight.create(
    {
      householdId,
      userId: opts.userId,
      type: f.type,
      severity: f.severity,
      title: f.title,
      description: f.description,
      entityType: f.entityType,
      entityId: f.entityId,
      status: 'open',
      fingerprint: f.fingerprint,
      metadata: f.metadata,
      detectedAt: opts.now,
    },
    { transaction: t },
  );
  return 'created';
}

/** An insight's identity: rows are keyed by (household, type, fingerprint). */
function identityKey(type: string, fingerprint: string): string {
  return `${type} ${fingerprint}`;
}

/**
 * Retire the open insights this run no longer produces.
 *
 * Two hard scoping rules, both load-bearing:
 *
 * 1. **Only types this run covers.** `coveredTypes` is derived from the
 *    detector roster the run itself executes, so it can never widen to types
 *    written by OTHER producers — `subscription_price_increase`
 *    (`subscriptions/detectSubscriptionPriceChanges.ts`, its own scheduled
 *    job) and `small_subscription` / `recurring_fee` / `duplicate_service` /
 *    `delivery_fee_high` (`routes/moneyLeaks.ts`). This run knows nothing
 *    about their findings; sweeping them would silently wipe another
 *    feature's data.
 * 2. **Only `status = 'open'`.** A dismissal is a user decision and a
 *    `resolved` row is already retired — neither is ours to rewrite.
 *
 * Caller supplies the transaction so the sweep commits with the upserts: a
 * partial run must never resolve rows whose replacements were never written.
 */
async function resolveStaleInsights(
  householdId: number,
  coveredTypes: Set<InsightType>,
  findings: DetectedInsight[],
  t: import('sequelize').Transaction,
): Promise<number> {
  if (coveredTypes.size === 0) return 0;
  const emitted = new Set(findings.map((f) => identityKey(f.type, f.fingerprint)));
  // Narrow `attributes` deliberately: it keeps the JSON `metadata` column out
  // of the SELECT (Sequelize's `raw` JSON handling differs across sqlite and
  // Postgres) and the sweep only needs identity.
  const openRows = await Insight.findAll({
    where: {
      householdId,
      status: 'open',
      type: { [Op.in]: Array.from(coveredTypes) },
    },
    attributes: ['id', 'type', 'fingerprint'],
    transaction: t,
  });
  const staleIds = openRows
    .filter((r) => !emitted.has(identityKey(r.type, r.fingerprint)))
    .map((r) => r.id);
  if (staleIds.length === 0) return 0;
  await Insight.update(
    { status: 'resolved' },
    { where: { id: { [Op.in]: staleIds } }, transaction: t },
  );
  return staleIds.length;
}

export async function runDetectorsForHousehold(
  householdId: number,
  options?: { now?: Date; userId?: number | null },
): Promise<RunDetectorsResult> {
  const now = options?.now ?? new Date();
  const userId = options?.userId ?? null;

  const transactions = await loadTransactions(householdId, now);
  const partnerBalances = await loadPartnerBalances(householdId);
  const runwayPoints = await loadRunwayPoints(householdId, now);

  // Merchants we already track as subscriptions — `recurring_increase` skips
  // these so `subscription_price_increase` (the dedicated subscription-price
  // detector) owns their price hikes instead of double-surfacing them. We seed
  // the guard set with BOTH `normalizedName` and the display `name`, each
  // lowercased: `recurring_increase` buckets by `merchantClean.trim().toLowerCase()`,
  // and while a detection-sourced sub's `normalizedName` equals exactly that, a
  // manually-created or renamed sub may store a `normalizedName` that no longer
  // matches the live `merchantClean` — including the display `name` lowercased
  // catches that case.
  const subRows = await PlannedEvent.findAll({
    where: { householdId, kind: 'subscription' },
    attributes: ['name', 'normalizedName'],
    raw: true,
  });
  const subscriptionMerchants = new Set<string>();
  for (const r of subRows) {
    const normalized = String(r.normalizedName ?? '').trim().toLowerCase();
    if (normalized) subscriptionMerchants.add(normalized);
    const display = String(r.name ?? '').trim().toLowerCase();
    if (display) subscriptionMerchants.add(display);
  }

  // The detector roster. One entry per detector, pairing the insight type it
  // emits with its invocation — this single list is BOTH what the run executes
  // and what the stale sweep is scoped to, so adding or removing a detector
  // moves both at once and there is no second list to drift out of sync.
  const detectorRuns: Array<{ emits: InsightType; run: () => DetectedInsight[] }> = [
    { emits: 'duplicate_transactions', run: () => detectDuplicateTransactions(transactions, { now }) },
    { emits: 'merchant_spend_spike', run: () => detectMerchantSpendSpike(transactions, { now }) },
    { emits: 'recurring_increase', run: () => detectRecurringIncrease(transactions, { now, subscriptionMerchants }) },
    { emits: 'missing_receipt', run: () => detectMissingReceipt(transactions, { now }) },
    { emits: 'unusual_category_spend', run: () => detectUnusualCategorySpend(transactions, { now }) },
    { emits: 'category_trend', run: () => detectCategoryTrend(transactions, { now }) },
    { emits: 'cash_runway_low', run: () => detectCashRunwayLow(runwayPoints, { now }) },
    { emits: 'settlement_imbalance', run: () => detectSettlementImbalance(partnerBalances) },
  ];

  const findings: DetectedInsight[] = detectorRuns.flatMap((d) => d.run());

  // Declared types cover the detectors that found nothing this run (that is
  // precisely the case a sweep must retire). Union in the types actually
  // emitted so a detector whose `emits` annotation drifts still sweeps only
  // what this run itself produced — it can never reach another producer's rows.
  const coveredTypes = new Set<InsightType>(detectorRuns.map((d) => d.emits));
  for (const f of findings) coveredTypes.add(f.type);

  const detectorCounts: Record<string, number> = {};
  for (const f of findings) {
    detectorCounts[f.type] = (detectorCounts[f.type] ?? 0) + 1;
  }

  let created = 0;
  let refreshed = 0;
  let reopened = 0;
  let resolved = 0;

  // Persist inside a transaction so a partial run doesn't leave inconsistent
  // state. Upsert by (household_id, type, fingerprint), then retire the open
  // rows this run no longer emits — same transaction, so the sweep can never
  // resolve rows whose replacements failed to write.
  await sequelize.transaction(async (t) => {
    for (const f of findings) {
      const r = await upsertInsight(householdId, f, { now, userId }, t);
      if (r === 'created') created++;
      else if (r === 'reopened') reopened++;
      else refreshed++;
    }
    resolved = await resolveStaleInsights(householdId, coveredTypes, findings, t);
  });

  return { created, refreshed, reopened, resolved, total: findings.length, detectorCounts };
}
