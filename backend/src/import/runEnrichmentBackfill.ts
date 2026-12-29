/**
 * runEnrichmentBackfill — core re-enrichment routine reusable from CLI and HTTP.
 *
 * Safety:
 *  - Never touches *_override columns.
 *  - Never touches reviewed_at.
 *  - Never replaces a type the row has evidence for with a guess, nor drops the
 *    link that goes with it (enrichment/storedTxnType.ts).
 *  - review_flag is only flipped to false on previously-unreviewed rows where the
 *    pipeline produces a non-AI high-confidence category. Already-reviewed rows
 *    keep their current review_flag.
 *  - Idempotent: re-running on the same DB yields the same result.
 *
 * Caller-supplied flags control filtering and write behaviour.
 */
import { logger } from '../observability/logger';
import { Op } from 'sequelize';
import { sequelize, Transaction, TransactionSignal } from '../models';
import { loadAllRules } from './applyRules';
import { findMerchantMemory } from '../ai/merchantMemory';
import { caseInsensitiveLikeOp } from '../ai/chat/_common';
import { enrichTransaction } from './enrich';
import { applyRuleSideEffects, findRuleActionsSignal } from '../rules/applyRuleSideEffects';
import {
  loadAmazonOrdersCache,
  loadHouseholdAccountIds,
  loadAccountEntityContext,
  loadHouseholdOwnerNames,
  loadRecurringHistory,
  loadRelationshipCandidates,
} from './enrichment/loaders';
import {
  enrichmentRecurringMinSupport,
  enrichmentAmazonLinkThreshold,
  enrichmentRefundWindowDays,
  enrichmentTransferWindowDays,
  enrichmentEmbeddingEnabled,
} from '../config/env';
import { recomputeTransactionAmounts } from './calculateShares';
import { resolveCategoryMirror, type CategoryMirror } from '../util/ensureCategory';
import { isEstablishedLink } from '../transfers/linkProtection';
import { businessForAccount } from './enrichment/corpBusinessDefault';
import { linkTransferSibling, resolveImportedTxnType, transferSiblingId } from './importedTransaction';
import { GUESSED_TXN_TYPES, storedTxnTypeEvidence, taggedTxnType } from './enrichment/storedTxnType';
import { runBackfillBatchTrace } from './backfillTrace';
import {
  maybeRunAiBatchOverColdRows,
  type ColdRow,
} from './enrichment/aiBatchOverColdRows';
import { maybeRunEmbeddingMatchOverColdRows } from './enrichment/embeddingMatchOverColdRows';
import {
  persistTransactionSignals,
  persistSuggestedOrderLink,
} from './enrichment/persistSignals';
import type { ChatMessage } from './enrichment/aiBatchStage';
import { mergeSignals } from './enrichment/computeReviewFlag';
import type { Confidence, EnrichmentResult, Signal, SignalFields, SignalSource } from './enrichment/types';

/**
 * Signal sources the deterministic re-derivation CANNOT reproduce.
 *
 * `enrichTransaction` runs stages 1-7+9 only; the `embedding` (5.5) and `ai` (8)
 * stages run AFTER the row loop, over accumulated cold rows, and persist their
 * own TransactionSignal rows there. So a blanket
 * `TransactionSignal.destroy({ where: { transactionId } })` before writing the
 * fresh deterministic signals deleted real prior observations — and with them
 * the `auto_category` those signals supplied through mergeSignals precedence.
 * Within one run the post-loop AI batch partly healed it, but only for rows that
 * survived `enrichmentAiMaxMerchants` and merchant-dedupe; a row enhanced on an
 * earlier run and not re-selected lost its category outright.
 *
 * These rows are therefore loaded, merged alongside the fresh deterministic
 * signals, and left in place. Deterministic signals are still replaced — that is
 * the point of a backfill.
 */
const FALLBACK_SIGNAL_SOURCES: readonly SignalSource[] = ['ai', 'embedding'];

/**
 * The type the statement gave the row, recorded at import. A backfill has no
 * statement to read it from again, so nothing here may delete it, not even a
 * forced re-ask: that only supersedes the fallbacks' answers.
 */
const STATEMENT_SOURCE: SignalSource = 'statement';

/** Rehydrate a persisted signal row into the in-memory Signal the merge wants. */
function persistedSignalToSignal(row: TransactionSignal): Signal {
  return {
    source: row.source as SignalSource,
    confidence: row.confidence as Confidence,
    fields: (row.fields ?? {}) as SignalFields,
    ...(row.rationale ? { rationale: row.rationale } : {}),
  };
}

/**
 * Re-merge the preserved fallback signals so precedence in computeReviewFlag.ts
 * hands the AI/embedding-set category back to `autoCategory`; otherwise the
 * write nulls it.
 *
 * Unless the deterministic stages now answer on their own (`reviewFlag ===
 * false` on the fresh result means a non-AI high-confidence category exists).
 * The fallback was only asked because nothing deterministic answered; once
 * something does, a stale fallback guess must not outrank it, and `ai` medium
 * does outrank `type-detect` high in PRECEDENCE. Prod: 495 RBC "TO FIND & SAVE"
 * rows kept the AI's Groceries after the detector learned they are a Transfer.
 * The fallback signal rows themselves are still kept.
 */
function withPriorFallback(enriched: EnrichmentResult, priorFallbackSignals: Signal[]): EnrichmentResult {
  if (priorFallbackSignals.length === 0 || !enriched.fields.reviewFlag) return enriched;
  return mergeSignals([...enriched.signals, ...priorFallbackSignals]);
}

export interface BackfillFlags {
  dryRun: boolean;
  noReviewFlag: boolean;
  reviewOnly: boolean;
  verbose: boolean;
  accountId: number | null;
  householdId: number | null;
  limit: number | null;
  batchSize: number;
  /** Optional: enrich only this single transaction id (used by the single-row re-enrich route). */
  transactionId?: number | null;
  /** Inclusive lower bound on Transaction.date (YYYY-MM-DD). */
  dateFrom: string | null;
  /** Inclusive upper bound on Transaction.date (YYYY-MM-DD). */
  dateTo: string | null;
  /**
   * Optional case-insensitive substring filter on merchantClean OR merchantRaw.
   * Cheap pre-filter for rule/memory-triggered backfills so we don't sweep the
   * whole household when only one merchant changed. Pipeline still re-evaluates
   * every loaded row, so over-selection is safe — under-selection is not.
   */
  merchantPattern?: string | null;
  /**
   * Run Stage 8 (ai-batch) over rows the deterministic pipeline leaves cold
   * (reviewFlag still true). Off by default so the nightly cron / CLI stay
   * deterministic with no recurring OpenAI cost; the manual backfill route sets
   * it true. Ignored on dry-run (AI never runs without persistence).
   */
  ai?: boolean;
  /**
   * Re-ask the `ai` / `embedding` fallbacks on rows that already carry one of
   * their signals — dropping the prior answer so the new one wins.
   *
   * Off by default, and the nightly scheduler must never set it: a row the model
   * already answered keeps `reviewFlag = true` on purpose (an AI guess still
   * wants human review), so without this gate every previously-AI-categorised
   * row was cold again every night — a permanent 80-merchant/run spend floor
   * that bought nothing. A MANUAL backfill sets it when the answer itself is
   * stale: a better model, or a corrected category vocabulary.
   */
  forceFallbackReask?: boolean;
}

export interface BackfillResult {
  processed: number;
  updated: number;
  reviewFlagCleared: number;
  signalsWritten: number;
  skipped: number;
  /**
   * Count of cold rows the ai-batch stage successfully enhanced. 0 when the
   * `ai` flag is off or on a dry-run.
   */
  aiEnhanced: number;
}

export interface BackfillProgressEvent {
  txnId: number;
  merchantRaw: string;
  merchantClean: string;
  merchantCanonical: string | null;
  txnType: string;
  autoSource: string | null;
  autoConfidence: string | null;
  reviewFlagCleared: boolean;
  signalsCount: number;
}

export interface BackfillCallbacks {
  /** Called after each row is processed (or attempted). */
  onProgress?: (e: BackfillProgressEvent) => void;
  /** Called when a row fails. Backfill continues to the next row. */
  onError?: (e: { txnId: number; message: string }) => void;
}

export async function runBackfill(
  flags: BackfillFlags,
  callbacks: BackfillCallbacks = {},
  deps: {
    aiCaller?: (msgs: ChatMessage[]) => Promise<Record<string, unknown>>;
    /** Injectable embedder for the embedding-match stage (#792); tests pass a
     *  seeded stub so no model download / network is needed. */
    embedder?: import('../ai/merchantEmbeddings').Embedder;
  } = {},
): Promise<BackfillResult> {
  const rulesByHousehold = new Map<string, Awaited<ReturnType<typeof loadAllRules>>>();
  const amazonByHousehold = new Map<string, Awaited<ReturnType<typeof loadAmazonOrdersCache>>>();
  const householdAccountIdsByAccount = new Map<number, number[]>();

  const householdKey = (hh: number | null) => (hh == null ? 'null' : String(hh));
  async function getRules(hh: number | null) {
    const k = householdKey(hh);
    if (!rulesByHousehold.has(k)) rulesByHousehold.set(k, await loadAllRules(hh ?? undefined));
    return rulesByHousehold.get(k)!;
  }
  async function getAmazonOrders(hh: number | null) {
    const k = householdKey(hh);
    if (!amazonByHousehold.has(k)) amazonByHousehold.set(k, await loadAmazonOrdersCache(hh));
    return amazonByHousehold.get(k)!;
  }
  async function getHouseholdAccountIds(accountId: number, hh: number | null) {
    if (!householdAccountIdsByAccount.has(accountId)) {
      householdAccountIdsByAccount.set(accountId, await loadHouseholdAccountIds(accountId, hh));
    }
    return householdAccountIdsByAccount.get(accountId)!;
  }

  const accountEntityByAccount = new Map<number, Awaited<ReturnType<typeof loadAccountEntityContext>>>();
  async function getAccountEntity(accountId: number, hh: number | null) {
    if (!accountEntityByAccount.has(accountId)) {
      accountEntityByAccount.set(accountId, await loadAccountEntityContext(accountId, hh));
    }
    return accountEntityByAccount.get(accountId)!;
  }

  const ownerNamesByHousehold = new Map<string, string[]>();
  async function getOwnerNames(hh: number | null) {
    const k = householdKey(hh);
    if (!ownerNamesByHousehold.has(k)) {
      ownerNamesByHousehold.set(k, await loadHouseholdOwnerNames(hh));
    }
    return ownerNamesByHousehold.get(k)!;
  }

  /**
   * The leaf category a merged `autoCategory` names. The merge can hand back a
   * display path ("Household / Rent"): an `ai` signal keeps the model's wording,
   * and memory, recurring history, refund links, rules and receipt items copy
   * whatever string an older row held. Budgets join on the exact name, so a path
   * written here drops the row out of every budget, and this job used to write
   * it back every night.
   */
  const categoryByName = new Map<string, CategoryMirror>();
  async function getCategory(hh: number | null, name: string | null): Promise<CategoryMirror> {
    if (name == null) return { name: null, id: null };
    const k = `${householdKey(hh)}:${name}`;
    if (!categoryByName.has(k)) categoryByName.set(k, await resolveCategoryMirror(hh, name));
    return categoryByName.get(k)!;
  }

  const where: Record<string, unknown> = {};
  if (flags.transactionId != null) where.id = flags.transactionId;
  if (flags.accountId != null) where.accountId = flags.accountId;
  if (flags.householdId != null) where.householdId = flags.householdId;
  if (flags.reviewOnly) where.reviewFlag = true;

  if (flags.dateFrom && flags.dateTo) {
    where.date = { [Op.between]: [flags.dateFrom, flags.dateTo] };
  } else if (flags.dateFrom) {
    where.date = { [Op.gte]: flags.dateFrom };
  } else if (flags.dateTo) {
    where.date = { [Op.lte]: flags.dateTo };
  }

  if (flags.merchantPattern && flags.merchantPattern.trim().length > 0) {
    const likeOp = caseInsensitiveLikeOp();
    const needle = `%${flags.merchantPattern.trim()}%`;
    where[Op.or as unknown as string] = [
      { merchantClean: { [likeOp]: needle } },
      { merchantRaw: { [likeOp]: needle } },
    ];
  }

  const total = await Transaction.count({ where });
  logger.info({ total, module: 'enrichment_backfill' }, 'backfill_started');

  let processed = 0;
  let updated = 0;
  let reviewFlagCleared = 0;
  let signalsWritten = 0;
  let skipped = 0;
  let aiEnhanced = 0;
  // Rows fetched so far — kept for the trace attribute only. Pagination is
  // keyset-based (cursor below): the loop itself shrinks offset-based pages
  // when flags.reviewOnly (clearing review_flag drops rows from the predicate)
  // or flags.merchantPattern (rewriting merchant_clean does the same), which
  // silently skipped rows that shifted left across batches.
  let offset = 0;
  let cursor: { date: string; id: number } | null = null;
  let batchIndex = 0;

  // Stage 8 runs AFTER all per-row DB transactions (exactly like import), so
  // OpenAI latency never holds row locks. Accumulate cold rows grouped by
  // household — an admin/CLI sweep with no householdId filter can span
  // households, and the ai-batch stage (category hints, ensureCategory) is
  // per-household. The manual route is single-household so this is usually one
  // group.
  const runAi = flags.ai === true && !flags.dryRun;
  // Embedding-match (#792) is local + offline, so it runs over cold rows
  // independent of the AI flag — only the OpenAI batch is AI-gated. Cold rows
  // are accumulated whenever EITHER cold-row stage could fire (and never on a
  // dry run, which never persists).
  const runEmbedding = enrichmentEmbeddingEnabled && !flags.dryRun;
  const accumulateColdRows = runAi || runEmbedding;
  const coldRowsByHousehold = new Map<number | null, ColdRow[]>();
  const pushColdRow = (householdId: number | null, row: ColdRow) => {
    const existing = coldRowsByHousehold.get(householdId);
    if (existing) existing.push(row);
    else coldRowsByHousehold.set(householdId, [row]);
  };

  while (true) {
    if (flags.limit != null && processed >= flags.limit) break;

    const remainingBudget = flags.limit != null ? flags.limit - processed : Infinity;
    const take = Math.min(flags.batchSize, remainingBudget);

    // Keyset condition wrapped in Op.and so it never collides with the
    // merchantPattern Op.or already present on the base `where`.
    const pageWhere: Record<string, unknown> = cursor == null
      ? where
      : {
          [Op.and as unknown as string]: [
            where,
            {
              [Op.or as unknown as string]: [
                { date: { [Op.gt]: cursor.date } },
                { date: cursor.date, id: { [Op.gt]: cursor.id } },
              ],
            },
          ],
        };
    const txns = await Transaction.findAll({
      where: pageWhere,
      order: [
        ['date', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: take,
    });
    if (txns.length === 0) break;
    const lastRow = txns[txns.length - 1];
    cursor = { date: lastRow.date, id: lastRow.id };

    batchIndex++;
    const batchProcessedStart = processed;
    const batchUpdatedStart = updated;
    const batchReviewFlagClearedStart = reviewFlagCleared;
    const batchSignalsWrittenStart = signalsWritten;
    const batchSkippedStart = skipped;

    await runBackfillBatchTrace(
      {
        householdId: flags.householdId,
        batchIndex,
        batchSize: txns.length,
        offset,
        total,
        dryRun: flags.dryRun,
      },
      async (span) => {
        for (const txn of txns) {
          processed++;

          try {
            const rules = await getRules(txn.householdId);
            const amazonOrders = await getAmazonOrders(txn.householdId);
            const householdAccountIds = await getHouseholdAccountIds(
              txn.accountId,
              txn.householdId,
            );
            const ownerNames = await getOwnerNames(txn.householdId);
            const accountEntity = await getAccountEntity(txn.accountId, txn.householdId);
            const memory = await findMerchantMemory(
              txn.householdId,
              txn.merchantClean,
              Number(txn.amount),
            );
            const recurringHistory = await loadRecurringHistory(
              txn.householdId,
              txn.merchantClean,
              txn.date,
            );
            const relationshipCandidatesRaw = await loadRelationshipCandidates(
              txn.householdId,
              householdAccountIds,
              txn.merchantClean,
              txn.date,
              enrichmentRefundWindowDays,
            );
            // Exclude self — otherwise a transfer or refund row could "link to itself".
            const relationshipCandidates = relationshipCandidatesRaw.filter(
              (c) => c.id !== txn.id,
            );

            // Loaded BEFORE re-deriving: they say what the row's type rests on,
            // and the prior fallback answers are merged in below.
            const priorSignals = (
              await TransactionSignal.findAll({ where: { transactionId: txn.id } })
            ).map(persistedSignalToSignal);
            // The write below keeps these rows. A forced re-ask deliberately
            // ignores (and below, deletes) them.
            const priorFallbackSignals = flags.forceFallbackReask
              ? []
              : priorSignals.filter((s) => FALLBACK_SIGNAL_SOURCES.includes(s.source));

            const enriched = await enrichTransaction({
              raw: {
                merchantRaw: txn.merchantRaw,
                date: txn.date,
                amount: Number(txn.amount),
                sourceReference: txn.sourceReference ?? null,
                notes: null,
              },
              accountId: txn.accountId,
              householdId: txn.householdId,
              householdAccountIds,
              ownerNames,
              accountEntity,
              rules,
              amazonOrders,
              memory,
              recurringHistory,
              relationshipCandidates,
              selfId: txn.id,
              // A reviewed row with no link was accepted, or unlinked, as it
              // stands; a type the words do not state is no reason to link it.
              // Nor is a person's tag: a loan has no other leg in the household.
              storedTxnType:
                txn.linkedTransactionId == null && (txn.reviewedAt != null || taggedTxnType(txn) != null)
                  ? null
                  : storedTxnTypeEvidence(txn, priorSignals),
              refundWindowDays: enrichmentRefundWindowDays,
              transferWindowDays: enrichmentTransferWindowDays,
              recurringMinSupport: enrichmentRecurringMinSupport,
              amazonLinkThreshold: enrichmentAmazonLinkThreshold,
            });

            const merged = withPriorFallback(enriched, priorFallbackSignals);
            const f = merged.fields;
            // The import's own ladder: a person's tag on this row decides, then a
            // rule or a confident narrative, and short of those the row keeps the
            // type it has evidence for. Read from the row at call time, because it
            // is reloaded before the write.
            const resolveTxnType = () =>
              resolveImportedTxnType(
                {
                  overrideTxnType: taggedTxnType(txn),
                  txnTypeHint: storedTxnTypeEvidence(txn, priorSignals),
                },
                merged,
              );

            let willClearReview = false;
            if (
              !flags.noReviewFlag &&
              txn.reviewedAt == null &&
              f.reviewFlag === false &&
              txn.reviewFlag === true
            ) {
              willClearReview = true;
            }

            if (flags.verbose) {
              logger.debug(
                {
                  txnId: txn.id,
                  date: txn.date,
                  merchantRaw: txn.merchantRaw,
                  merchantClean: f.merchantClean,
                  merchantCanonical: f.merchantCanonical ?? null,
                  txnType: resolveTxnType(),
                  autoSource: f.autoSource ?? null,
                  autoConfidence: f.autoConfidence ?? null,
                  signalsCount: enriched.signals.length,
                  willClearReview,
                  module: 'enrichment_backfill',
                },
                'backfill_txn_enriched',
              );
            }

            if (flags.dryRun) {
              updated++;
              if (willClearReview) reviewFlagCleared++;
              signalsWritten += enriched.signals.length;
              callbacks.onProgress?.({
                txnId: txn.id,
                merchantRaw: txn.merchantRaw,
                merchantClean: f.merchantClean,
                merchantCanonical: f.merchantCanonical,
                txnType: resolveTxnType(),
                autoSource: f.autoSource,
                autoConfidence: f.autoConfidence,
                reviewFlagCleared: willClearReview,
                signalsCount: enriched.signals.length,
              });
              continue;
            }

            // Resolved before the row's transaction: a name nobody has used yet
            // creates its category, which is no reason to hold the row lock.
            const category = await getCategory(txn.householdId, f.autoCategory);

            // The page was read before earlier rows in it were written, and an
            // earlier row's new transfer link may have written this row's reverse
            // pointer. Decide from the row as it is now, or that link reads as
            // missing and its type as a guess.
            await txn.reload();
            const txnType = resolveTxnType();

            // An established link is the user's (or a whole pair); the matcher's
            // fresh guess never replaces or clears it.
            const keepLink = txn.linkedTransactionId != null && isEstablishedLink(
              txn,
              (await Transaction.findByPk(txn.linkedTransactionId, {
                attributes: ['id', 'linkedTransactionId'],
              }))?.linkedTransactionId === txn.id,
            );
            // A kept type keeps the link that goes with it when this run finds none:
            // the purchase a refund points at, or the leg a half-linked transfer
            // rests on. A type the evidence changed takes its old link with it.
            const keptType =
              txnType === txn.txnType &&
              !GUESSED_TXN_TYPES.includes(txnType) &&
              (txnType === 'refund' || txnType !== f.txnType);
            let nextLinkedTransactionId = keepLink
              ? txn.linkedTransactionId
              : f.linkedTransactionId ?? (keptType ? txn.linkedTransactionId : null);
            // Only a link this run is about to CREATE gets the reverse pointer. A
            // half-link the matcher merely re-derives is left as it is: some of
            // those had their reverse pointer cleared on purpose by an older
            // version of this job, and closing them is a decision for an explicit
            // repair, not a side effect of a nightly sweep.
            const siblingId = transferSiblingId(merged);
            const createsTransferLink =
              !keepLink && siblingId != null && siblingId !== txn.linkedTransactionId;

            await sequelize.transaction(async (t) => {
              let linkedAt: Date | null = null;
              if (createsTransferLink) {
                const now = new Date();
                if (await linkTransferSibling(txn.id, siblingId, now, t)) linkedAt = now;
                // The sibling was taken in the meantime. This job holds only
                // two-way links, so it does not write a one-sided one.
                else nextLinkedTransactionId = txn.linkedTransactionId;
              }
              txn.set({
                merchantClean: f.merchantClean,
                // Merchant Cleanup stores the user's own name in this column, so
                // finding no known brand is no reason to clear it.
                merchantCanonical: f.merchantCanonical ?? txn.merchantCanonical,
                txnType,
                autoSource: f.autoSource,
                autoConfidence: f.autoConfidence,
                autoCategory: category.name,
                autoCategoryId: category.id,
                autoBusiness: businessForAccount(f.autoBusiness, accountEntity?.kind === 'corp'),
                autoSplitType: f.autoSplitType,
                autoPctMe: f.autoPctMe,
                autoPctPartner: f.autoPctPartner,
                appliedRuleId: f.appliedRuleId,
                linkedTransactionId: nextLinkedTransactionId,
                isRecurring: f.isRecurring,
              });
              if (linkedAt != null) txn.set({ transferLinkedAt: linkedAt });
              // Only fill notes if the row had none — don't overwrite user-authored notes.
              if (!txn.notes && f.notes) {
                txn.set({ notes: f.notes });
              }
              if (willClearReview) {
                txn.set({ reviewFlag: false });
              }

              recomputeTransactionAmounts(txn);
              await txn.save({ transaction: t });

              // Replace only what the re-derivation can reproduce. On a forced
              // re-ask the prior fallback answer IS the thing being superseded,
              // so it goes too and the post-loop stages write a fresh one.
              await TransactionSignal.destroy({
                where: {
                  transactionId: txn.id,
                  source: {
                    [Op.notIn]: flags.forceFallbackReask
                      ? [STATEMENT_SOURCE]
                      : [STATEMENT_SOURCE, ...FALLBACK_SIGNAL_SOURCES],
                  },
                },
                transaction: t,
              });
              await persistTransactionSignals(txn.id, enriched.signals, t);

              // Surfaces the item-link match as a suggested TransactionOrderLink.
              await persistSuggestedOrderLink(txn.id, enriched.signals, t);

              // Rule actions side-effects (issue #795): re-apply labels
              // (idempotent), but do NOT re-fire alerts on a backfill — that
              // would re-notify the user for already-seen transactions.
              const ruleActions = findRuleActionsSignal(enriched.signals);
              if (ruleActions) {
                await applyRuleSideEffects({
                  ruleActions,
                  transactionId: txn.id,
                  householdId: txn.householdId,
                  transaction: t,
                  applyAlerts: false,
                });
              }
            });

            updated++;
            if (willClearReview) reviewFlagCleared++;
            signalsWritten += enriched.signals.length;

            // Accumulate cold rows for the post-loop ai-batch stage. Built the
            // same way the import path builds them (runImport.ts), so the shared
            // module sees an identical ColdRow shape.
            // `reviewFlag` alone is the wrong gate: it stays true on an
            // AI-categorised row by design (hasNonAiHighConfidence requires a
            // NON-ai high-confidence signal — correct, an AI guess should still
            // get human review), so gating on it alone re-sent the same rows to
            // the model every night. A row already carrying a fallback signal has
            // been answered; re-running embedding on it would also duplicate its
            // signal row. `forceFallbackReask` empties priorFallbackSignals, so a
            // manual forced run falls through here as intended.
            if (
              accumulateColdRows &&
              f.reviewFlag === true &&
              priorFallbackSignals.length === 0
            ) {
              const key = (f.merchantCanonical ?? '').trim() || f.merchantClean.trim();
              if (key.length > 0) {
                pushColdRow(txn.householdId, {
                  txnId: txn.id,
                  signals: enriched.signals,
                  merchantKey: key,
                  merchantRaw: txn.merchantRaw,
                  merchantClean: f.merchantClean,
                  merchantCanonical: f.merchantCanonical,
                  amount: Number(txn.amount),
                  date: txn.date,
                  currency: txn.currency,
                  memory,
                  accountVisibility: txn.visibility === 'shared' ? 'shared' : 'private',
                  accountIsCorp: accountEntity?.kind === 'corp',
                  txnType,
                  // EXISTING row — it may carry a category a human chose, and
                  // the post-loop fallbacks must not overwrite it. The
                  // recompute at the top of this loop cannot cover them: it
                  // runs before those stages produce anything.
                  categoryOverride: txn.categoryOverride,
                });
              }
            }

            callbacks.onProgress?.({
              txnId: txn.id,
              merchantRaw: txn.merchantRaw,
              merchantClean: f.merchantClean,
              merchantCanonical: f.merchantCanonical,
              txnType,
              autoSource: f.autoSource,
              autoConfidence: f.autoConfidence,
              reviewFlagCleared: willClearReview,
              signalsCount: enriched.signals.length,
            });
          } catch (err) {
            skipped++;
            const message = err instanceof Error ? err.message : String(err);
            logger.error(
              { err, txnId: txn.id, module: 'enrichment_backfill' },
              'backfill_txn_failed',
            );
            callbacks.onError?.({ txnId: txn.id, message });
          }
        }

        span.setAttributes({
          'cashflow.backfill.batch_processed': processed - batchProcessedStart,
          'cashflow.backfill.batch_updated': updated - batchUpdatedStart,
          'cashflow.backfill.batch_review_flag_cleared':
            reviewFlagCleared - batchReviewFlagClearedStart,
          'cashflow.backfill.batch_signals_written': signalsWritten - batchSignalsWrittenStart,
          'cashflow.backfill.batch_skipped': skipped - batchSkippedStart,
        });
      },
    );

    offset += txns.length;

    if (processed % 100 === 0 || processed === total) {
      logger.info(
        {
          processed,
          total,
          updated,
          reviewFlagCleared,
          skipped,
          dryRun: flags.dryRun,
          module: 'enrichment_backfill',
        },
        'backfill_progress',
      );
    }
  }

  // === Stage 5.5 embedding-match, then Stage 8 ai-batch, over cold rows ===
  // Run outside every per-row DB transaction (same as the import path) so AI
  // latency never holds locks. Embedding-match runs first and is local/offline
  // (self-gates on enrichmentEmbeddingEnabled + presence of priors), so it runs
  // independent of the AI flag (#792, AC #12); rows it matches are removed from
  // the set the OpenAI batch then sees. The AI batch only runs when `runAi` and
  // self-gates on enrichmentAiEnabled + OpenAI config. Same shared modules the
  // import path uses, so behavior cannot fork.
  if (accumulateColdRows) {
    for (const [householdId, rows] of coldRowsByHousehold) {
      const embeddingMatch = await maybeRunEmbeddingMatchOverColdRows(rows, householdId, {
        embedder: deps.embedder,
      });
      aiEnhanced += embeddingMatch.summary.matched;
      if (runAi) {
        const summary = await maybeRunAiBatchOverColdRows(embeddingMatch.remainingColdRows, householdId, {
          openaiCaller: deps.aiCaller,
        });
        aiEnhanced += summary.enhanced;
      }
    }
  }

  return { processed, updated, reviewFlagCleared, signalsWritten, skipped, aiEnhanced };
}
