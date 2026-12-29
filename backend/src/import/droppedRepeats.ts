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

/**
 * Every copy of each charge the file lists more often than the ledger holds it,
 * including the copies already stored: `planCashRows` needs those to see that
 * just the remaining ones are new.
 *
 * `skippedBefore` is how many rows the earlier import skipped as duplicates. A
 * repeat it dropped is among them, so when more copies are missing than were
 * skipped, some were deleted since and there is no telling which.
 */
export async function findDroppedRepeats<T extends PlannableCashRow>(
  accountId: number,
  rows: T[],
  skippedBefore: number | null | undefined,
): Promise<T[]> {
  if (!skippedBefore) return [];
  const copies = new Map<string, T[]>();
  for (const row of rows) {
    const identity = stableIdentityFingerprint({ accountId, ...row });
    copies.set(identity, [...(copies.get(identity) ?? []), row]);
  }
  const repeated = [...copies].filter(([, group]) => group.length > 1);
  if (repeated.length === 0) return [];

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
  if (missing > skippedBefore) return [];
  return incomplete.flatMap(([, group]) => group);
}
