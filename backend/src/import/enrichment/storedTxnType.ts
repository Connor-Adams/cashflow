/**
 * What the row itself says its type is, for a backfill that would otherwise guess.
 *
 * The backfill sees only the narrative, and most narratives do not state a type:
 * "AMAZON.CA" for +180 is a refund because the statement printed "Refund" beside
 * it. Re-deriving from the words alone turned such a row into `unknown`, dropped
 * the link to its purchase and stopped it reducing spend.
 *
 * The answer ranks below a rule and a confident narrative (`resolveImportedTxnType`
 * takes it in the `txnTypeHint` tier), so real evidence still changes the type.
 *
 * Two stored types are not worth keeping by themselves, because what set them can
 * be taken away:
 *   - `transfer` on a row with no link. Linking a pair re-types a guessed leg to
 *     `transfer` (`linkTransferSibling`); once the pair is unlinked nothing vouches
 *     for it, and keeping it would hide real spend.
 *   - a type a user rule set. If the rule still matches it supplies the type again;
 *     if it was deleted or edited, the user withdrew it.
 * Both fall back to what the statement said, when the import recorded that.
 */
import type { Signal, TxnType } from './types';

/**
 * Types the classifier falls back to when the narrative told it nothing: a
 * negative amount defaults to `purchase`, a positive one to `unknown`. Only
 * these may be overwritten when a link reveals the row was internal movement.
 */
export const GUESSED_TXN_TYPES = ['purchase', 'unknown'];

export function storedTxnTypeEvidence(
  row: { txnType: string; linkedTransactionId: number | null },
  storedSignals: readonly Signal[],
): TxnType | null {
  const stated = storedSignals.find((s) => s.source === 'statement')?.fields.txnType ?? null;
  if (GUESSED_TXN_TYPES.includes(row.txnType)) return stated;
  if (row.linkedTransactionId == null) {
    const setByRule = storedSignals.some((s) => s.source === 'rule' && s.fields.txnType === row.txnType);
    if (row.txnType === 'transfer' || setByRule) return stated;
  }
  return row.txnType as TxnType;
}
