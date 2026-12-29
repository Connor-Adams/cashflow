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
import { Transaction } from '../models';
import { stableIdentityFingerprint } from './fingerprint';
import type { PlannableCashRow } from './planCashRows';

/** What an upload says when it added nothing but these. */
export const DROPPED_REPEATS_NOTE =
  'This file was already imported. Only repeat charges that were left out last time were added.';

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
