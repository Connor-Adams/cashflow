/**
 * Import rollback service (#233).
 *
 * Removes the transactions (and dependent records) created by a single
 * import when the wrong file / account / profile was used. The operation is
 * conservative: a rollback is BLOCKED whenever the import's data has
 * accumulated downstream state we cannot safely undo (cross-import transfer
 * links, order links, receipts tied to orders). Healthy imports roll back
 * cleanly inside a single SQL transaction.
 *
 * Which rows: the ones stamped with this import's id (`import_history_id`), not
 * the ones sharing its `batch_label`. The label is for display. Its default is
 * "<YYYY-MM> <account>" from the month of the upload, so two statements uploaded
 * together share it, and going by it deleted both. Rows imported before the id
 * existed have only the label; they roll back by it when exactly one live import
 * could have made them, and are otherwise blocked (see `resolveImportRows`).
 *
 * Layout:
 *  - `previewRollback`  read-only — gathers counts + blockers + a small
 *                       sample of affected transactions so the UI can show
 *                       a clear impact preview before the user confirms.
 *  - `executeRollback`  destructive — re-runs the preview's safety check
 *                       inside the same SQL transaction, holding the locks
 *                       an import takes, then deletes the dependent rows +
 *                       transactions + flips the ImportHistory row to
 *                       status='rolled_back'.
 *
 * Both functions take a `householdId` scope so a regular user cannot
 * rollback another household's batch. The route layer additionally enforces
 * the per-transaction visibility scope (`visibleTransactionWhere`) so a
 * household member who can only see shared transactions cannot rollback a
 * batch with private transactions they don't own.
 *
 * Blocker checks (each one is a reason the rollback cannot proceed):
 *  - `already_rolled_back`     ImportHistory.status === 'rolled_back'
 *  - `not_found`               no ImportHistory row with this id in the
 *                              household scope, or it has no rows left
 *  - `ambiguous_label`         the rows predate import ids and more than one
 *                              live import carries their label, so nothing
 *                              says which of them made which row
 *  - `confirmed_by_statement`  this is a SimpleFIN sync, and a statement has
 *                              since taken over some of the rows it brought in
 *                              (provisionalPromotion.ts); deleting them would
 *                              leave a hole in that statement
 *  - `cross_batch_link`        a transaction of this import is linked, in
 *                              either direction, to one outside it (would
 *                              break a transfer link or refund tie)
 *  - `external_order_link`     any transaction has a TransactionOrderLink
 *                              (e.g. linked to an Amazon order import) —
 *                              deleting the transaction would orphan the
 *                              order link
 *  - `linked_receipt`          any transaction has a Receipt linked to an
 *                              external order — receipts to manual external
 *                              orders survive their transaction, deleting the
 *                              transaction would orphan them
 *  - `outside_scope`           any transaction in the batch is not visible
 *                              under the caller's transactionScope (only
 *                              hits when a household member tries to roll
 *                              back a batch with another member's private
 *                              rows)
 *
 * Dependent records cleaned up on a successful rollback (in order):
 *   - TransactionSignal
 *   - TransactionTaxMetadata
 *   - AiSuggestion
 *   - BudgetExclusion
 *   - Receipt        (the `linked_receipt` blocker rules out receipts with
 *                    external order links — remaining receipts are deleted)
 *   - PlannedEvent.linked_transaction_id is nulled (PlannedEvents survive)
 *   - InvestmentActivity + HoldingSnapshot rows of the import (statement
 *     bundle imports write these alongside the cash transactions; an import
 *     may contain ONLY investment rows and must still roll back)
 *   - Transactions themselves
 *   - SimpleFIN rows the import took over are NOT deleted: they go back to what
 *     the feed said, keeping the user's edits
 *   - ImportHistory row flipped to status='rolled_back' (preserves audit
 *     trail; row is NOT deleted)
 *
 * Audit trail: the ImportHistory row carries `status='rolled_back'`,
 * `rolled_back_at`, and `rolled_back_by_user_id` post-rollback. The existing
 * /api/import/history endpoint already exposes these so the UI renders
 * "Rolled back at <ts>" historically.
 */
import { Op } from 'sequelize';
import type { Transaction as SequelizeTransaction, WhereOptions } from 'sequelize';
import {
  Account,
  AiSuggestion,
  BudgetExclusion,
  HoldingSnapshot,
  ImportHistory,
  InvestmentActivity,
  PlannedEvent,
  Receipt,
  Transaction,
  TransactionOrderLink,
  TransactionSignal,
  TransactionTaxMetadata,
  sequelize,
} from '../models';
import { logger } from '../observability/logger';
import { giveBackFeedRows } from './provisionalPromotion';

export type RollbackBlockerCode =
  | 'already_rolled_back'
  | 'not_found'
  | 'ambiguous_label'
  | 'confirmed_by_statement'
  | 'cross_batch_link'
  | 'external_order_link'
  | 'linked_receipt'
  | 'outside_scope';

export interface RollbackBlocker {
  code: RollbackBlockerCode;
  message: string;
  /** When the blocker counts something (e.g. # of edited transactions),
   *  the count is included so the UI can render "12 edits will be lost"
   *  style messaging. */
  count?: number;
}

export interface RollbackImpact {
  /** ImportHistory row id. Identity key for the operation. */
  importHistoryId: number;
  /** ImportHistory.batch_label, for display. NULL when the row was not found. */
  batchLabel: string | null;
  /** Whether the batch is eligible for rollback right now. */
  canRollback: boolean;
  /** Reasons rollback is blocked. Empty when canRollback === true. */
  blockers: RollbackBlocker[];
  /** Total transactions that would be deleted. */
  transactionCount: number;
  /** Total dependent record counts the rollback would clean up. */
  dependentCounts: {
    receipts: number;
    aiSuggestions: number;
    transactionSignals: number;
    transactionTaxMetadata: number;
    budgetExclusions: number;
    plannedEventsUnlinked: number;
    investmentActivities: number;
    holdingSnapshots: number;
    /** SimpleFIN rows this import took over. They are handed back, not deleted. */
    feedRowsRestored: number;
  };
  /** Small sample of the affected transactions (≤5) for the preview UI. */
  sample: Array<{
    id: number;
    date: string;
    merchantClean: string;
    amount: string;
    currency: string;
  }>;
}

export interface PreviewRollbackArgs {
  importHistoryId: number;
  /** Household scope `{ householdId: <n> }` or `{}` for superadmin. */
  householdScope: WhereOptions;
  /** Per-transaction visibility scope `{ householdId, [Op.or]: [...] }` for
   *  regular users; `{}` for superadmin. */
  transactionScope: WhereOptions;
}

/** Imports whose rows are in the ledger. */
const LIVE_STATUSES = ['success', 'partial'];

/** True when any row, of any kind, matches. */
async function anyImportRows(
  where: WhereOptions,
  transaction: SequelizeTransaction | undefined,
): Promise<boolean> {
  return (
    (await Transaction.count({ where, transaction })) > 0 ||
    (await InvestmentActivity.count({ where, transaction })) > 0 ||
    (await HoldingSnapshot.count({ where, transaction })) > 0
  );
}

/**
 * True when some of this import's rows can only be found by its label: it
 * created rows, and none of them carries its id. An import that inserted nothing
 * has no rows to look for, and must not claim another's.
 */
async function isKnownByLabelOnly(
  history: ImportHistory,
  transaction: SequelizeTransaction | undefined,
): Promise<boolean> {
  if ((history.insertedCount ?? history.rowCount) === 0) return false;
  return !(await anyImportRows({ importHistoryId: history.id }, transaction));
}

/**
 * The where-clause that selects this import's rows in each of the three tables.
 *
 * For an import from before rows carried an id, that is its label on its own
 * account, and only when no other live import could have written the same label
 * there. An import with no account (a holdings report, or a very old row) could
 * have written to any of them, so it counts against every account.
 */
async function resolveImportRows(
  history: ImportHistory,
  transaction: SequelizeTransaction | undefined,
): Promise<{ where: WhereOptions; blocker: RollbackBlocker | null }> {
  const byId = { importHistoryId: history.id };
  if (history.status === 'rolled_back' || !(await isKnownByLabelOnly(history, transaction))) {
    return { where: byId, blocker: null };
  }
  const sameLabel = await ImportHistory.findAll({
    where: {
      id: { [Op.ne]: history.id },
      householdId: history.householdId,
      batchLabel: history.batchLabel,
      status: { [Op.in]: LIVE_STATUSES },
      ...(history.accountId != null
        ? { accountId: { [Op.or]: [{ [Op.is]: null }, history.accountId] } }
        : {}),
    } as WhereOptions,
    transaction,
  });
  let rivals = 0;
  for (const other of sameLabel) {
    if (await isKnownByLabelOnly(other, transaction)) rivals += 1;
  }
  if (rivals > 0) {
    return {
      where: byId,
      blocker: {
        code: 'ambiguous_label',
        message:
          `${rivals + 1} imports share the label "${history.batchLabel}", and their ` +
          'transactions were stored before the app recorded which import each one came from. ' +
          'Rolling back this one would delete rows from the others too. Delete the unwanted ' +
          'transactions individually instead.',
        count: rivals + 1,
      },
    };
  }
  return {
    where: {
      importHistoryId: null,
      householdId: history.householdId,
      importBatch: history.batchLabel,
      ...(history.accountId != null ? { accountId: history.accountId } : {}),
    } as WhereOptions,
    blocker: null,
  };
}

/** Links between the given transactions and ones outside the set, either way. */
async function countOutsideLinks(
  txns: Transaction[],
  transaction: SequelizeTransaction | undefined,
): Promise<number> {
  if (txns.length === 0) return 0;
  const ids = new Set(txns.map((t) => t.id));
  const outgoing = txns.filter(
    (t) => t.linkedTransactionId != null && !ids.has(t.linkedTransactionId),
  );
  const incoming = await Transaction.findAll({
    where: { linkedTransactionId: { [Op.in]: [...ids] }, id: { [Op.notIn]: [...ids] } },
    attributes: ['linkedTransactionId'],
    transaction,
  });
  return new Set([
    ...outgoing.map((t) => t.id),
    ...incoming.map((t) => t.linkedTransactionId),
  ]).size;
}

export async function previewRollback(args: PreviewRollbackArgs): Promise<RollbackImpact> {
  return (await assessRollback(args)).impact;
}

/**
 * Work out what a rollback would remove and what stands in its way. Inside
 * `executeRollback` every read goes through its transaction, after taking the
 * locks: a check made on another connection says nothing about what this one is
 * about to delete.
 */
async function assessRollback(
  args: PreviewRollbackArgs,
  transaction?: SequelizeTransaction,
): Promise<{ impact: RollbackImpact; rows: WhereOptions; txnIds: number[] }> {
  const { importHistoryId, householdScope, transactionScope } = args;
  const history = await ImportHistory.findOne({
    where: { ...householdScope, id: importHistoryId },
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });

  const blockers: RollbackBlocker[] = [];
  if (!history) {
    return {
      impact: {
        importHistoryId,
        batchLabel: null,
        canRollback: false,
        blockers: [{ code: 'not_found', message: `No import found with id ${importHistoryId}.` }],
        transactionCount: 0,
        dependentCounts: emptyDependentCounts(),
        sample: [],
      },
      rows: { importHistoryId },
      txnIds: [],
    };
  }
  const { batchLabel } = history;
  if (transaction && history.accountId != null) {
    // The same lock an import takes (importRun.ts), so one cannot match its
    // incoming rows against rows this is about to delete.
    await Account.findByPk(history.accountId, {
      attributes: ['id'],
      transaction,
      lock: transaction.LOCK.NO_KEY_UPDATE,
    });
  }
  if (history.status === 'rolled_back') {
    blockers.push({
      code: 'already_rolled_back',
      message: `Batch "${batchLabel}" was already rolled back${
        history.rolledBackAt
          ? ' at ' + history.rolledBackAt.toISOString()
          : ''
      }.`,
    });
  }

  const { where: rows, blocker: labelBlocker } = await resolveImportRows(history, transaction);
  if (labelBlocker) blockers.push(labelBlocker);

  // Inside-scope transactions = what we are allowed to see + would delete.
  // We intentionally filter through `transactionScope` so a regular user
  // cannot rollback a batch with private transactions they don't own.
  const visibleTxns = await Transaction.findAll({
    where: { [Op.and]: [transactionScope, rows] },
    order: [['date', 'ASC'], ['id', 'ASC']],
    transaction,
  });

  // Total in-batch transactions ignoring per-row visibility. When this differs
  // from the visible count, we have an `outside_scope` blocker.
  const totalInBatch = await Transaction.count({ where: rows, transaction });
  if (visibleTxns.length < totalInBatch) {
    blockers.push({
      code: 'outside_scope',
      message:
        `Batch "${batchLabel}" contains transactions outside your visibility ` +
        `scope. Ask the owner to roll back instead.`,
      count: totalInBatch - visibleTxns.length,
    });
  }

  // Investment-side rows of the import. A batch may consist of ONLY these (e.g.
  // a brokerage statement with no cash movements), so they both feed the
  // not_found check and get cleaned up by executeRollback.
  const investmentActivityCount = await InvestmentActivity.count({ where: rows, transaction });
  const holdingSnapshotCount = await HoldingSnapshot.count({ where: rows, transaction });
  const feedRowCount = await Transaction.count({
    where: { promotedByImportHistoryId: history.id },
    transaction,
  });
  if (
    blockers.length === 0 &&
    totalInBatch === 0 &&
    investmentActivityCount === 0 &&
    holdingSnapshotCount === 0 &&
    feedRowCount === 0
  ) {
    blockers.push({
      code: 'not_found',
      message:
        `Import "${batchLabel}" has nothing to roll back: every row in it was already in the ` +
        'app, or its rows have since been deleted.',
    });
  }

  const txnIds = visibleTxns.map((t) => t.id);

  const confirmed = visibleTxns.filter((t) => t.provisionalSnapshot != null).length;
  if (confirmed > 0) {
    blockers.push({
      code: 'confirmed_by_statement',
      message:
        `${confirmed} of the transactions this sync brought in ${confirmed === 1 ? 'has' : 'have'} ` +
        'since been confirmed by an imported statement. Roll back that statement first.',
      count: confirmed,
    });
  }

  const crossBatchLinkCount = await countOutsideLinks(visibleTxns, transaction);
  if (crossBatchLinkCount > 0) {
    blockers.push({
      code: 'cross_batch_link',
      message:
        `${crossBatchLinkCount} transaction${crossBatchLinkCount === 1 ? '' : 's'} ` +
        `in this batch ${crossBatchLinkCount === 1 ? 'is' : 'are'} linked to ` +
        `transfers/refunds in other batches. Unlink them first.`,
      count: crossBatchLinkCount,
    });
  }

  // External order links (Amazon receipts etc.) — destructive deletion would
  // orphan the order link.
  const orderLinkCount =
    txnIds.length === 0
      ? 0
      : await TransactionOrderLink.count({
          where: { transactionId: { [Op.in]: txnIds } },
          transaction,
        });
  if (orderLinkCount > 0) {
    blockers.push({
      code: 'external_order_link',
      message:
        `${orderLinkCount} transaction${orderLinkCount === 1 ? '' : 's'} in this ` +
        `batch ${orderLinkCount === 1 ? 'is' : 'are'} linked to an external order ` +
        `(Amazon, etc.). Unlink before rollback.`,
      count: orderLinkCount,
    });
  }

  // Receipts linked to external orders — these survive the transaction
  // independently. Deletion would orphan the receipt.
  const linkedReceiptCount =
    txnIds.length === 0
      ? 0
      : await Receipt.count({
          where: {
            transactionId: { [Op.in]: txnIds },
            externalOrderId: { [Op.ne]: null },
          },
          transaction,
        });
  if (linkedReceiptCount > 0) {
    blockers.push({
      code: 'linked_receipt',
      message:
        `${linkedReceiptCount} receipt${linkedReceiptCount === 1 ? '' : 's'} in this ` +
        `batch ${linkedReceiptCount === 1 ? 'is' : 'are'} linked to an external ` +
        `order. Unlink the receipt${linkedReceiptCount === 1 ? '' : 's'} first.`,
      count: linkedReceiptCount,
    });
  }

  const dependentCounts = {
    ...(txnIds.length === 0
      ? emptyDependentCounts()
      : await countDependentRows(txnIds, transaction)),
    investmentActivities: investmentActivityCount,
    holdingSnapshots: holdingSnapshotCount,
    feedRowsRestored: feedRowCount,
  };

  return {
    impact: {
      importHistoryId: history.id,
      batchLabel,
      canRollback: blockers.length === 0,
      blockers,
      transactionCount: visibleTxns.length,
      dependentCounts,
      sample: visibleTxns.slice(0, 5).map((t) => ({
        id: t.id,
        date: t.date,
        merchantClean: t.merchantClean,
        amount: t.amount,
        currency: t.currency,
      })),
    },
    rows,
    txnIds,
  };
}

export interface ExecuteRollbackArgs extends PreviewRollbackArgs {
  /** Actor performing the rollback (recorded on the ImportHistory row). */
  userId: number;
}

export interface ExecuteRollbackResult {
  importHistoryId: number;
  batchLabel: string;
  deletedTransactions: number;
  deletedReceipts: number;
  deletedAiSuggestions: number;
  deletedTransactionSignals: number;
  deletedTransactionTaxMetadata: number;
  deletedBudgetExclusions: number;
  unlinkedPlannedEvents: number;
  deletedInvestmentActivities: number;
  deletedHoldingSnapshots: number;
  /** SimpleFIN rows handed back to the feed, with the user's edits on them. */
  restoredFeedTransactions: number;
}

/**
 * Execute the rollback. Re-runs the safety check inside the deleting SQL
 * transaction, so a dependency that appeared between preview and execute stops
 * it, and deletes exactly the transactions that check looked at.
 *
 * Throws when blocked — the caller (route) translates to 409 Conflict +
 * blocker list. The check + delete are inside a single SQL transaction so
 * a partial failure cannot leave orphaned dependent rows.
 */
export async function executeRollback(
  args: ExecuteRollbackArgs,
): Promise<ExecuteRollbackResult> {
  const { userId, ...target } = args;

  return sequelize.transaction(async (sqlTx) => {
    const { impact, rows, txnIds } = await assessRollback(target, sqlTx);
    const { importHistoryId, batchLabel } = impact;
    if (!impact.canRollback || batchLabel == null) {
      throw new RollbackBlockedError(importHistoryId, batchLabel, impact.blockers);
    }

    // Investment-side rows are cleaned up regardless of the transaction count —
    // a brokerage-statement batch may contain ONLY investment rows, and leaving
    // them behind would keep feeding portfolio valuation and household net worth
    // after a "successful" rollback.
    const deletedInvestmentActivities = await InvestmentActivity.destroy({
      where: rows,
      transaction: sqlTx,
    });
    const deletedHoldingSnapshots = await HoldingSnapshot.destroy({
      where: rows,
      transaction: sqlTx,
    });

    const txnIdFilter = { transactionId: { [Op.in]: txnIds } };

    // 1) Receipts. The preview blocker ensures no receipt is linked to an
    //    external order, so all receipts on these transactions are safe to
    //    delete here.
    const deletedReceipts = await Receipt.destroy({
      where: txnIdFilter,
      transaction: sqlTx,
    });

    // 2) AI suggestions (cleanup of in-flight suggestions for these txns).
    const deletedAiSuggestions = await AiSuggestion.destroy({
      where: txnIdFilter,
      transaction: sqlTx,
    });

    // 3) Enrichment signals.
    const deletedTransactionSignals = await TransactionSignal.destroy({
      where: txnIdFilter,
      transaction: sqlTx,
    });

    // 4) Tax metadata (1:1 with transaction).
    const deletedTransactionTaxMetadata = await TransactionTaxMetadata.destroy({
      where: txnIdFilter,
      transaction: sqlTx,
    });

    // 5) Budget exclusions.
    const deletedBudgetExclusions = await BudgetExclusion.destroy({
      where: txnIdFilter,
      transaction: sqlTx,
    });

    // 6) Unlink PlannedEvent.linked_transaction_id so PlannedEvents survive
    //    (they outlive transactions by design — a planned event represents
    //    the user's intent, not the booking).
    const unlinkedPlannedEvents = await PlannedEvent.update(
      { linkedTransactionId: null },
      {
        where: { kind: 'planned', linkedTransactionId: { [Op.in]: txnIds } },
        transaction: sqlTx,
      },
    ).then(([count]) => count);

    // 7) The transactions themselves. We use `Transaction.destroy` (not
    //    bulkDelete) so model hooks fire. Foreign-key constraints from
    //    TransactionOrderLink were already cleared by the
    //    `external_order_link` preview blocker.
    const deletedTransactions = await Transaction.destroy({
      where: { id: { [Op.in]: txnIds } },
      transaction: sqlTx,
    });

    const restoredFeedTransactions = await giveBackFeedRows(importHistoryId, sqlTx);

    // 8) Flip this ImportHistory row, and only this one, to rolled_back.
    await ImportHistory.update(
      {
        status: 'rolled_back',
        rolledBackAt: new Date(),
        rolledBackByUserId: userId,
      },
      {
        where: { id: importHistoryId },
        transaction: sqlTx,
      },
    );

    logger.info(
      {
        importHistoryId,
        batchLabel,
        userId,
        deletedTransactions,
        deletedReceipts,
        deletedAiSuggestions,
        deletedTransactionSignals,
        deletedTransactionTaxMetadata,
        deletedBudgetExclusions,
        unlinkedPlannedEvents,
        deletedInvestmentActivities,
        deletedHoldingSnapshots,
        restoredFeedTransactions,
      },
      'import_rollback_executed',
    );

    return {
      importHistoryId,
      batchLabel,
      deletedTransactions,
      deletedReceipts,
      deletedAiSuggestions,
      deletedTransactionSignals,
      deletedTransactionTaxMetadata,
      deletedBudgetExclusions,
      unlinkedPlannedEvents,
      deletedInvestmentActivities,
      deletedHoldingSnapshots,
      restoredFeedTransactions,
    };
  });
}

/**
 * Sentinel error thrown by `executeRollback` when re-validation inside the
 * SQL transaction surfaces blockers. The route layer catches it and emits a
 * 409 with the blocker payload.
 */
export class RollbackBlockedError extends Error {
  readonly importHistoryId: number;
  readonly batchLabel: string | null;
  readonly blockers: RollbackBlocker[];
  constructor(importHistoryId: number, batchLabel: string | null, blockers: RollbackBlocker[]) {
    super(`Rollback blocked for import ${importHistoryId} ("${batchLabel ?? 'not found'}")`);
    this.name = 'RollbackBlockedError';
    this.importHistoryId = importHistoryId;
    this.batchLabel = batchLabel;
    this.blockers = blockers;
  }
}

function emptyDependentCounts(): RollbackImpact['dependentCounts'] {
  return {
    receipts: 0,
    aiSuggestions: 0,
    transactionSignals: 0,
    transactionTaxMetadata: 0,
    budgetExclusions: 0,
    plannedEventsUnlinked: 0,
    investmentActivities: 0,
    holdingSnapshots: 0,
    feedRowsRestored: 0,
  };
}

/**
 * Transaction-scoped dependent counts. Investment-side counts (batch-scoped,
 * not txn-scoped) are filled in by the caller.
 */
async function countDependentRows(
  txnIds: number[],
  transaction: SequelizeTransaction | undefined,
): Promise<
  Omit<
    RollbackImpact['dependentCounts'],
    'investmentActivities' | 'holdingSnapshots' | 'feedRowsRestored'
  >
> {
  const opts = { where: { transactionId: { [Op.in]: txnIds } }, transaction };
  // One at a time: inside a transaction these share a single pg connection.
  return {
    receipts: await Receipt.count(opts),
    aiSuggestions: await AiSuggestion.count(opts),
    transactionSignals: await TransactionSignal.count(opts),
    transactionTaxMetadata: await TransactionTaxMetadata.count(opts),
    budgetExclusions: await BudgetExclusion.count(opts),
    plannedEventsUnlinked: await PlannedEvent.count({
      where: { kind: 'planned', linkedTransactionId: { [Op.in]: txnIds } },
      transaction,
    }),
  };
}
