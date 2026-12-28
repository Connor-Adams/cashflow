/**
 * What happens when a SimpleFIN row and a statement row are the same charge.
 *
 * The statement is the bank's closed record, so it wins, but by taking the feed
 * row over in place: the user may already have categorised, split or annotated
 * it, attached a receipt or linked a transfer, and all of that hangs off the
 * row's id. The row keeps the import that created it, remembers what the feed
 * said, and records the import that took it over, so rolling the statement back
 * can hand it back.
 *
 * In the other direction a sync never changes a statement row. It only learns
 * not to insert the charge again.
 *
 * Which rows go together is decided in feedStatementPairing.ts.
 */
import { Op, type Transaction as SequelizeTransaction } from 'sequelize';
import { Transaction } from '../models';
import { logger } from '../observability/logger';
import {
  PAIRING_WINDOW_DAYS,
  pairFeedWithStatement,
  type FeedStatementPairing,
  type PairableRow,
} from './feedStatementPairing';

/** An incoming row, as either importer has it. */
export interface PairableIncomingRow {
  date: string;
  merchantRaw: string;
  merchantClean: string;
  amount: number;
  currency: string;
}

/** An incoming row in a pairing: its position in the list that was passed in. */
type IncomingCandidate = PairableRow & { index: number };
type StoredCandidate = PairableRow & { stored: Transaction };

function incomingCandidates(rows: ReadonlyMap<number, PairableIncomingRow>): IncomingCandidate[] {
  return [...rows].map(([index, r]) => ({
    index,
    date: r.date,
    amount: r.amount,
    currency: r.currency,
    merchantTexts: [r.merchantRaw, r.merchantClean],
  }));
}

function storedCandidates(rows: Transaction[], taken: ReadonlySet<number>): StoredCandidate[] {
  return rows
    .filter((stored) => !taken.has(stored.id))
    .map((stored) => ({
      stored,
      date: stored.date,
      amount: Number(stored.amount),
      currency: stored.currency,
      merchantTexts: [stored.merchantRaw, stored.merchantClean],
    }));
}

function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Stored dates that could pair with any of these rows. */
function pairingWindow(rows: Iterable<PairableIncomingRow>) {
  const dates = [...rows].map((r) => r.date).sort();
  return {
    [Op.between]: [
      addDays(dates[0], -PAIRING_WINDOW_DAYS),
      addDays(dates[dates.length - 1], PAIRING_WINDOW_DAYS),
    ],
  };
}

/** Match incoming statement rows with the account's stored feed rows. */
export async function pairWithFeedRows(
  accountId: number,
  incoming: ReadonlyMap<number, PairableIncomingRow>,
  t?: SequelizeTransaction,
): Promise<FeedStatementPairing<StoredCandidate, IncomingCandidate>> {
  if (incoming.size === 0) return { pairs: [], ambiguous: [] };
  const stored = await Transaction.findAll({
    where: { accountId, sourceTier: 'provisional', date: pairingWindow(incoming.values()) },
    order: [['date', 'ASC'], ['id', 'ASC']],
    // Locked when about to be taken over: if the user deleted the row meanwhile,
    // the update would touch nothing and the charge would be in neither place.
    ...(t ? { transaction: t, lock: t.LOCK.UPDATE } : {}),
  });
  return pairFeedWithStatement(storedCandidates(stored, new Set()), incomingCandidates(incoming));
}

/**
 * Match incoming feed rows with the account's stored statement rows. Rows in
 * `taken` are spoken for, as is any row a statement took over from the feed:
 * it already has its feed counterpart (see `takenOverFeedIds`). Hand-entered
 * rows are left out, because nothing says a statement ever confirmed them.
 */
export async function pairWithStatementRows(
  accountId: number,
  incoming: ReadonlyMap<number, PairableIncomingRow>,
  taken: ReadonlySet<number>,
  t: SequelizeTransaction,
): Promise<FeedStatementPairing<IncomingCandidate, StoredCandidate>> {
  if (incoming.size === 0) return { pairs: [], ambiguous: [] };
  const stored = await Transaction.findAll({
    where: {
      accountId,
      sourceTier: 'authoritative',
      status: { [Op.ne]: 'pending' },
      provisionalSnapshot: null,
      importBatch: { [Op.notLike]: 'manual%' },
      date: pairingWindow(incoming.values()),
    },
    order: [['date', 'ASC'], ['id', 'ASC']],
    transaction: t,
  });
  return pairFeedWithStatement(incomingCandidates(incoming), storedCandidates(stored, taken));
}

/** The feed's own facts about a row, kept while a statement's stand in for them. */
type FeedFacts = Pick<
  Transaction,
  'sourceReference' | 'date' | 'merchantRaw' | 'merchantClean' | 'sourceIdentityFingerprint'
>;

function feedFacts(row: Transaction): FeedFacts {
  return {
    sourceReference: row.sourceReference,
    date: row.date,
    merchantRaw: row.merchantRaw,
    merchantClean: row.merchantClean,
    sourceIdentityFingerprint: row.sourceIdentityFingerprint,
  };
}

/** Everything a takeover writes. Saving only these cannot undo a user's edit. */
const TAKEOVER_FIELDS = [
  'sourceReference',
  'date',
  'merchantRaw',
  'merchantClean',
  'sourceIdentityFingerprint',
  'sourceTier',
  'promotedByImportHistoryId',
  'provisionalSnapshot',
] as const;

/**
 * Make a stored feed row the statement's row.
 *
 * It takes the statement's date, wording and bank reference, so that importing
 * the period again, in this format or another, finds it. The feed's id goes into
 * the snapshot, not the reference: kept there, it would read as a different
 * charge to a later file that has the bank's own. `sourceRowFingerprint` stays,
 * because it records the line the row was first created from and is unique.
 */
export async function takeOverFeedRow(
  feedRow: Transaction,
  statementRow: PairableIncomingRow & {
    sourceReference: string | null;
    sourceIdentityFingerprint: string;
  },
  importHistoryId: number,
  t: SequelizeTransaction,
): Promise<void> {
  const snapshot = JSON.stringify(feedFacts(feedRow));
  await feedRow.update(
    {
      sourceReference: statementRow.sourceReference,
      date: statementRow.date,
      merchantRaw: statementRow.merchantRaw,
      merchantClean: statementRow.merchantClean,
      sourceIdentityFingerprint: statementRow.sourceIdentityFingerprint,
      sourceTier: 'authoritative',
      promotedByImportHistoryId: importHistoryId,
      provisionalSnapshot: snapshot,
    },
    { transaction: t, fields: [...TAKEOVER_FIELDS] },
  );
  logger.info(
    { transactionId: feedRow.id, accountId: feedRow.accountId, importHistoryId },
    'import_feed_row_taken_over_by_statement',
  );
}

/**
 * Hand the feed rows an import took over back to the feed. Called when that
 * import is rolled back; the user's edits stay on them.
 */
export async function giveBackFeedRows(
  importHistoryId: number,
  t: SequelizeTransaction,
): Promise<number> {
  const rows = await Transaction.findAll({
    where: { promotedByImportHistoryId: importHistoryId, provisionalSnapshot: { [Op.ne]: null } },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const row of rows) {
    await row.update(
      {
        ...(JSON.parse(row.provisionalSnapshot ?? '{}') as Partial<FeedFacts>),
        sourceTier: 'provisional',
        promotedByImportHistoryId: null,
        provisionalSnapshot: null,
      },
      { transaction: t, fields: [...TAKEOVER_FIELDS] },
    );
  }
  return rows.length;
}

/**
 * Feed ids of the rows statements have taken over, with the row each became. A
 * sync re-reads two weeks, so it meets these ids again and again.
 */
export async function takenOverFeedIds(
  accountId: number,
  incoming: Iterable<PairableIncomingRow>,
  t: SequelizeTransaction,
): Promise<Map<string, number>> {
  const rows = [...incoming];
  if (rows.length === 0) return new Map();
  const stored = await Transaction.findAll({
    // The feed's date and the statement's are at most the window apart.
    where: { accountId, provisionalSnapshot: { [Op.ne]: null }, date: pairingWindow(rows) },
    attributes: ['id', 'provisionalSnapshot'],
    transaction: t,
  });
  const byFeedId = new Map<string, number>();
  for (const row of stored) {
    const { sourceReference } = JSON.parse(row.provisionalSnapshot ?? '{}') as Partial<FeedFacts>;
    if (sourceReference) byFeedId.set(sourceReference, row.id);
  }
  return byFeedId;
}

function describeRow(row: PairableRow): string {
  return `${row.date} ${row.merchantTexts[0] ?? ''} ${row.amount.toFixed(2)} ${row.currency}`;
}

function list(items: string[]): string {
  return items.slice(0, 5).join('; ') + (items.length > 5 ? `; and ${items.length - 5} more` : '');
}

/**
 * What the user should be able to check: every takeover is counted, one that
 * rests on amount and date alone is named, and so is every tie that was left as
 * separate transactions.
 */
export function pairingWarnings(
  { pairs, ambiguous }: FeedStatementPairing<PairableRow, PairableRow>,
  outcome: string,
): string[] {
  const warnings: string[] = [];
  if (pairs.length > 0) warnings.push(`${pairs.length} SimpleFIN transaction(s) ${outcome}`);
  const byAmountOnly = pairs.filter((p) => p.similarity === 0);
  if (byAmountOnly.length > 0) {
    warnings.push(
      `${byAmountOnly.length} of them matched on amount and date only, so check that these are the ` +
        `same charge: ${list(byAmountOnly.map((p) => `${describeRow(p.feed)} = ${describeRow(p.statement)}`))}.`,
    );
  }
  if (ambiguous.length > 0) {
    warnings.push(
      'Some SimpleFIN and statement rows have the same amount and close dates, and the app could ' +
        'not tell which belong together, so all of them were kept. Delete any that are duplicates: ' +
        `${list(ambiguous.map((g) => [...g.feed, ...g.statement].map(describeRow).join(' / ')))}.`,
    );
  }
  return warnings;
}
