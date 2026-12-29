import type { StatementParseError } from './types';

/**
 * Reconciliation gate shared by the card parsers. A card's balances are the
 * amount owed, so a charge (negative) raises them: opening - Σsigned = closing.
 *
 * A mismatch is `blocking`: rows were missed or misread, so the import must be
 * refused. Returns nothing when a balance is missing, since there is then
 * nothing to check against.
 */
export function cardReconciliationErrors(
  opening: number | null,
  closing: number | null,
  transactions: ReadonlyArray<{ amount: number }>,
): StatementParseError[] {
  if (opening === null || closing === null) return [];
  const sumSigned = transactions.reduce((acc, t) => acc + t.amount, 0);
  const recomputed = opening - sumSigned;
  if (Math.abs(recomputed - closing) <= 0.015) return [];
  return [{
    rowIndex: -1,
    blocking: true,
    message:
      `statement does not reconcile: opening ${opening} - sum ${sumSigned.toFixed(2)} = ${recomputed.toFixed(2)}, expected closing ${closing}`,
  }];
}
