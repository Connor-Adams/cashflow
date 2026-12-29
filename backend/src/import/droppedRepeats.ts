/**
 * Find the repeat charges an earlier import of the same file dropped.
 *
 * Importers used to keep one copy of a charge a file listed twice (two bag fees
 * on one day) and count the other as a duplicate. They store both now, but the
 * old files still count as fully imported, so uploading one again changed
 * nothing and the second charge could only be added by hand.
 *
 * Only repeats are returned, never the file's other rows. A row missing from the
 * ledger may have been deleted on purpose, and uploading the file again must not
 * bring it back.
 */
import { Op } from 'sequelize';
import { HoldingSnapshot, Transaction } from '../models';
import { stableIdentityFingerprint } from './fingerprint';
import type { PlannableCashRow } from './planCashRows';
import type { NormalizedHoldingSnapshot } from './statementTypes';

/** What an upload says when it added nothing but these. */
export const DROPPED_REPEATS_NOTE =
  'This file was already imported. Only repeat charges that were left out last time were added.';

/** The same, for holdings. */
export const NEW_HOLDINGS_NOTE =
  'This file was already imported. Only holdings that were not stored last time were added.';

/** Said when an import would have to guess which missing rows are new. */
export const ROWS_REMOVED_NOTE =
  'This file was imported before, and rows from it have since been removed or changed. The app ' +
  'cannot tell those from rows it has only now learned to read, so it did not add them back. To ' +
  'bring in the whole file, roll back its earlier import and import it again.';

export interface DroppedRepeats<T> {
  /** Every copy of each charge the file repeats and the ledger is short of. */
  rows: T[];
  /** How many of those copies the ledger does not have. */
  missing: number;
}

/**
 * Every copy of each charge the file lists more often than the ledger holds it,
 * including the copies already stored: `planCashRows` needs those to see that
 * just the remaining ones are new.
 *
 * `droppable` is how many the earlier imports can have dropped (see
 * `findPriorImports`). When more copies are missing than that, some were deleted
 * since and there is no telling which.
 */
export async function findDroppedRepeats<T extends PlannableCashRow>(
  accountId: number,
  rows: T[],
  droppable: number,
): Promise<DroppedRepeats<T>> {
  const none = { rows: [], missing: 0 };
  if (droppable === 0) return none;
  const copies = new Map<string, T[]>();
  for (const row of rows) {
    const identity = stableIdentityFingerprint({ accountId, ...row });
    copies.set(identity, [...(copies.get(identity) ?? []), row]);
  }
  const repeated = [...copies].filter(([, group]) => group.length > 1);
  if (repeated.length === 0) return none;

  const stored = await Transaction.findAll({
    where: {
      accountId,
      sourceIdentityFingerprint: { [Op.in]: repeated.map(([identity]) => identity) },
    },
    attributes: ['id', 'sourceIdentityFingerprint'],
  });
  const missingFrom = ([identity, group]: [string, T[]]): number => {
    const held = stored.filter((t) => t.sourceIdentityFingerprint === identity).length;
    return held === 0 ? 0 : Math.max(0, group.length - held);
  };
  const incomplete = repeated.filter((entry) => missingFrom(entry) > 0);
  const missing = incomplete.reduce((sum, entry) => sum + missingFrom(entry), 0);
  if (missing > droppable) return none;
  return { rows: incomplete.flatMap(([, group]) => group), missing };
}

type StoredHolding = { security: { symbol: string; currency: string } | null };

/**
 * The statement's holdings that are not stored.
 *
 * Unlike the rows above, these are safe to add at any time. A snapshot is what
 * the account held on one day, and nobody can delete a single one, so a missing
 * one was never read. Without this, one changed trade in a month would keep that
 * month's holdings out for good.
 *
 * They are matched on day and security, not on the fingerprint: that one keeps
 * the symbol the row was imported with, and merging two securities changes it.
 *
 * `notReadBefore` also counts those stored after the import `priorImportId`, so
 * the caller can tell how many of a file's other rows that import did not read.
 */
export async function findNewHoldings(
  accountId: number,
  rows: NormalizedHoldingSnapshot[],
  priorImportId: number,
): Promise<{ holdings: NormalizedHoldingSnapshot[]; notReadBefore: number }> {
  if (rows.length === 0) return { holdings: [], notReadBefore: 0 };
  const stored = await HoldingSnapshot.findAll({
    where: { accountId, statementDate: { [Op.in]: rows.map((row) => row.statementDate) } },
    include: [{ association: 'security', attributes: ['symbol', 'currency'] }],
  });
  const key = (date: string, security?: { symbol: string; currency: string } | null) =>
    [date, security?.symbol.trim().toUpperCase(), security?.currency.trim().toUpperCase()].join('|');
  const importOf = new Map(
    stored.map((h) => [key(h.statementDate, (h as unknown as StoredHolding).security), h.importHistoryId]),
  );
  const importIds = rows.map((row) => importOf.get(key(row.statementDate, row.security)));
  const holdings = rows.filter((_, i) => importIds[i] === undefined);
  const storedSince = importIds.filter((id) => id != null && id > priorImportId).length;
  return { holdings, notReadBefore: holdings.length + storedSince };
}
