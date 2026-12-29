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
 *
 * A person's tag on the row (`counterpartyRole`) is not a guess and comes first:
 * see `taggedTxnType`. It is how a correction to one row is made to stay.
 */
import { MONEY_OWED_ROLES } from '../../summary/classifyTransactionFlow';
import type { Signal, TxnType } from './types';

/**
 * Types the classifier falls back to when the narrative told it nothing: a
 * negative amount defaults to `purchase`, a positive one to `unknown`. Only
 * these may be overwritten when a link reveals the row was internal movement.
 */
export const GUESSED_TXN_TYPES = ['purchase', 'unknown'];

/** Tags that say money sent to a person bought something. */
const PAID_FOR_ROLES: ReadonlySet<string> = new Set(['purchase', 'rent', 'gift']);

interface TaggedRow {
  amount: string | number;
  counterpartyRole: string | null;
}

/**
 * The type a person's tag gives a row, or null when it does not settle one. The
 * bank words a loan to a person and a payment to them for goods alike, and the
 * detector reads both the same way, so only the tag can tell them apart.
 */
export function taggedTxnType(row: TaggedRow): TxnType | null {
  if (row.counterpartyRole == null) return null;
  if (MONEY_OWED_ROLES.has(row.counterpartyRole)) return 'transfer';
  return PAID_FOR_ROLES.has(row.counterpartyRole) && Number(row.amount) < 0 ? 'purchase' : null;
}

export function storedTxnTypeEvidence(
  row: { txnType: string; linkedTransactionId: number | null } & TaggedRow,
  storedSignals: readonly Signal[],
): TxnType | null {
  const tagged = taggedTxnType(row);
  if (tagged != null) return tagged;
  const stated = storedSignals.find((s) => s.source === 'statement')?.fields.txnType ?? null;
  if (GUESSED_TXN_TYPES.includes(row.txnType)) return stated;
  if (row.linkedTransactionId == null) {
    const setByRule = storedSignals.some((s) => s.source === 'rule' && s.fields.txnType === row.txnType);
    if (row.txnType === 'transfer' || setByRule) return stated;
  }
  return row.txnType as TxnType;
}
