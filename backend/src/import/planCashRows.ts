/**
 * Decide, for one file's worth of cash rows, which are already in the ledger
 * and which are new.
 *
 * Both importers (`runImport.importCsvFile` and `commitStatementImport`) call
 * this before inserting anything. They used to dedup and insert row by row, each
 * in its own copy of the loop, which made the answer depend on file order: a
 * loose match on an early row could take the stored row a later line matched
 * exactly. Planning the whole file first lets the exact tiers claim their rows
 * before any inferred match runs.
 *
 * The rule throughout is that one stored row absorbs one incoming row, so two
 * identical charges in a file need two stored rows before both count as
 * duplicates.
 */
import type { Transaction as SequelizeTransaction } from 'sequelize';
import { Transaction } from '../models';
import { findExistingForDedup, nearDuplicateWarnings, type DedupOutcome } from './dedupExisting';
import { repeatFingerprint, stableIdentityFingerprint } from './fingerprint';
import { normalizeSourceRef } from './normalizeSourceRef';

/** What the planner needs to know about an incoming row. */
export interface PlannableCashRow {
  date: string;
  merchantRaw: string;
  amount: number;
  currency: string;
  sourceReference: string | null | undefined;
  /** The row's plain `rowFingerprint`, with no repeat ordinal applied. */
  sourceRowFingerprint: string;
}

export type CashRowPlan =
  | { action: 'skip'; existingId: number }
  | { action: 'insert'; sourceRowFingerprint: string; sourceIdentityFingerprint: string };

export interface CashRowsPlan {
  /** One entry per incoming row, in file order. */
  rows: CashRowPlan[];
  /** Things the import did that the user should be able to check. */
  warnings: string[];
  /** Rows inserted although a near-identical one sits a day away. */
  nearDuplicateWarnings: string[];
}

/**
 * The fingerprint a new row is stored under: its plain one, or the first
 * unused repeat of it when a stored row or an earlier row of this file already
 * holds that. Only called for rows the dedup tiers found to be new, so a taken
 * fingerprint here means a second identical charge, not a duplicate.
 */
async function claimFingerprint(
  accountId: number,
  base: string,
  claimed: Set<string>,
  t: SequelizeTransaction,
): Promise<string> {
  for (let occurrence = 1; ; occurrence += 1) {
    const candidate = repeatFingerprint(base, occurrence);
    if (claimed.has(candidate)) continue;
    const stored = await Transaction.count({
      where: { accountId, sourceRowFingerprint: candidate },
      transaction: t,
    });
    if (stored > 0) continue;
    claimed.add(candidate);
    return candidate;
  }
}

/** A bank reference should be unique, so the same one twice deserves a look. */
function repeatedReferenceWarnings(rows: PlannableCashRow[], plans: CashRowPlan[]): string[] {
  const seen = new Set<string>();
  const repeated: string[] = [];
  rows.forEach((row, i) => {
    const ref = normalizeSourceRef(row.sourceReference);
    if (ref == null) return;
    const key = `${ref}|${row.amount}|${row.currency}`;
    if (seen.has(key) && plans[i].action === 'insert') repeated.push(ref);
    seen.add(key);
  });
  if (repeated.length === 0) return [];
  return [
    `${repeated.length} row(s) carry the same bank reference and amount as another row in this ` +
      `file (${[...new Set(repeated)].slice(0, 5).join(', ')}) and were imported as separate ` +
      'charges. Delete the extra one if the file listed a charge twice.',
  ];
}

export async function planCashRows(args: {
  accountId: number;
  rows: PlannableCashRow[];
  t: SequelizeTransaction;
}): Promise<CashRowsPlan> {
  const { accountId, rows, t } = args;
  const identities = rows.map((row) => stableIdentityFingerprint({ accountId, ...row }));
  const outcomes = new Map<number, DedupOutcome>();
  const consumedExistingIds = new Set<number>();

  for (const tiers of ['exact', 'fuzzy'] as const) {
    for (const [i, row] of rows.entries()) {
      const settled = outcomes.get(i);
      if (settled && settled.kind !== 'no-match') continue;
      const outcome = await findExistingForDedup({
        accountId,
        sourceIdentityFingerprint: identities[i],
        sourceReference: normalizeSourceRef(row.sourceReference),
        sourceRowFingerprint: row.sourceRowFingerprint,
        t,
        // Imported rows are stored as 'posted'. Threading the posted-row context
        // is what turns the fuzzy tiers on.
        incomingStatus: 'posted',
        incomingDate: row.date,
        incomingAmount: row.amount,
        incomingCurrency: row.currency,
        incomingMerchantRaw: row.merchantRaw,
        consumedExistingIds,
        tiers,
      });
      outcomes.set(i, outcome);
      if (outcome.kind !== 'no-match') consumedExistingIds.add(outcome.existingId);
    }
  }

  const claimed = new Set<string>();
  const plans: CashRowPlan[] = [];
  const nearMisses: number[][] = [];
  for (const [i, row] of rows.entries()) {
    const outcome = outcomes.get(i);
    if (outcome && outcome.kind !== 'no-match') {
      plans.push({ action: 'skip', existingId: outcome.existingId });
      continue;
    }
    if (outcome?.nearMissCandidateIds) nearMisses.push(outcome.nearMissCandidateIds);
    plans.push({
      action: 'insert',
      sourceRowFingerprint: await claimFingerprint(accountId, row.sourceRowFingerprint, claimed, t),
      sourceIdentityFingerprint: identities[i],
    });
  }

  return {
    rows: plans,
    warnings: repeatedReferenceWarnings(rows, plans),
    nearDuplicateWarnings: nearDuplicateWarnings(nearMisses),
  };
}
