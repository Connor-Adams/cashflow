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
 *
 * A SimpleFIN row and a statement row for the same charge share no identity, so
 * they are matched after the tiers that look for one: a statement line takes a
 * leftover feed row over in place, and a feed row that a statement already has is
 * skipped. See provisionalPromotion.ts.
 */
import type { Transaction as SequelizeTransaction } from 'sequelize';
import { Transaction } from '../models';
import { findExistingForDedup, nearDuplicateWarnings } from './dedupExisting';
import { repeatFingerprint, stableIdentityFingerprint } from './fingerprint';
import type { FeedStatementPairing, PairableRow } from './feedStatementPairing';
import { normalizeSourceRef } from './normalizeSourceRef';
import {
  pairingWarnings,
  pairWithFeedRows,
  pairWithStatementRows,
  takeOverFeedRow,
  takenOverFeedIds,
} from './provisionalPromotion';

/** What the planner needs to know about an incoming row. */
export interface PlannableCashRow {
  date: string;
  merchantRaw: string;
  merchantClean: string;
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

/** Where one file's rows stand while the plan is being worked out. */
interface PlanState {
  accountId: number;
  rows: PlannableCashRow[];
  identities: string[];
  /** Stored row each incoming row turned out to be, by position. */
  matched: Map<number, number>;
  /** Stored rows that belong to a charge other than any incoming row still open. */
  spokenFor: Set<number>;
  /** Rows left alone because more than one stored row fits equally well. */
  undecided: Set<number>;
  nearMisses: Map<number, number[]>;
  t: SequelizeTransaction;
}

/** The incoming rows no stored row has been found for. */
function unmatched(state: PlanState): Map<number, PlannableCashRow> {
  return new Map([...state.rows.entries()].filter(([i]) => !state.matched.has(i)));
}

async function runDedupTiers(
  state: PlanState,
  incomingTier: 'provisional' | 'authoritative',
  tiers: 'exact' | 'fuzzy',
): Promise<void> {
  const { accountId, t } = state;
  for (const [i, row] of unmatched(state)) {
    if (state.undecided.has(i)) continue;
    const outcome = await findExistingForDedup({
      accountId,
      sourceIdentityFingerprint: state.identities[i],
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
      incomingTier,
      consumedExistingIds: new Set([...state.matched.values(), ...state.spokenFor]),
      tiers,
    });
    if (outcome.kind !== 'no-match') state.matched.set(i, outcome.existingId);
    else if (outcome.nearMissCandidateIds) state.nearMisses.set(i, outcome.nearMissCandidateIds);
  }
}

/** Statement lines take over the feed rows that showed the same charges first. */
async function takeOverFeedRows(state: PlanState, importHistoryId: number): Promise<string[]> {
  const { accountId, t } = state;
  const pairing = await pairWithFeedRows(accountId, unmatched(state), t);
  // Described before the takeover rewrites the stored rows.
  const warnings = pairingWarnings(
    pairing as FeedStatementPairing<PairableRow, PairableRow>,
    'were confirmed by this file and updated in place.',
  );
  for (const { feed, statement } of pairing.pairs) {
    const row = state.rows[statement.index];
    await takeOverFeedRow(
      feed.stored,
      {
        ...row,
        sourceReference: normalizeSourceRef(row.sourceReference),
        sourceIdentityFingerprint: state.identities[statement.index],
      },
      importHistoryId,
      t,
    );
    state.matched.set(statement.index, feed.stored.id);
  }
  return warnings;
}

/**
 * Feed rows skip the charges a statement already has.
 *
 * Every feed row takes part, including the ones that will not be inserted:
 * `covered` rows (older than the newest statement row) and rows already stored.
 * Each is some statement line's counterpart, and leaving it out would free that
 * line to absorb a different, later charge of the same amount.
 *
 * A wrong skip corrects itself, because the next statement brings the charge. A
 * wrong insert would not, so amount and date are enough here too.
 */
async function skipChargesOnStatements(
  state: PlanState,
  covered: PlannableCashRow[],
  takenOver: ReadonlyMap<string, number>,
): Promise<string[]> {
  const { accountId, rows, t } = state;
  const taking = new Map([...rows, ...covered].entries());
  for (const [i, row] of taking) {
    if (takenOver.has(normalizeSourceRef(row.sourceReference) ?? '')) taking.delete(i);
  }
  const matchedStatementRows = await Transaction.findAll({
    where: { id: [...state.matched.values()], sourceTier: 'authoritative' },
    attributes: ['id'],
    transaction: t,
  });
  const onStatement = new Set(matchedStatementRows.map((r) => r.id));
  for (const [i, id] of state.matched) if (onStatement.has(id)) taking.delete(i);

  const pairing = await pairWithStatementRows(accountId, taking, onStatement, t);
  const isNew = (i: number) => i < rows.length && !state.matched.has(i);
  const pairs = pairing.pairs.filter((p) => isNew(p.feed.index));
  const ambiguous = pairing.ambiguous.filter((g) => g.feed.some((f) => isNew(f.index)));
  for (const { feed, statement } of pairs) state.matched.set(feed.index, statement.stored.id);
  for (const { statement } of pairing.pairs) state.spokenFor.add(statement.stored.id);
  for (const f of ambiguous.flatMap((g) => g.feed)) state.undecided.add(f.index);
  return pairingWarnings(
    { pairs, ambiguous } as FeedStatementPairing<PairableRow, PairableRow>,
    'were already imported from a statement and were skipped.',
  );
}

export async function planCashRows(args: {
  accountId: number;
  rows: PlannableCashRow[];
  /** 'provisional' for a SimpleFIN sync, 'authoritative' for any file. */
  sourceTier: 'provisional' | 'authoritative';
  /** Feed rows the sync holds back because a statement covers their dates. */
  coveredRows?: PlannableCashRow[];
  /** The running import, recorded on any feed row it takes over. */
  importHistoryId: number;
  t: SequelizeTransaction;
}): Promise<CashRowsPlan> {
  const { accountId, rows, sourceTier, coveredRows = [], importHistoryId, t } = args;
  const state: PlanState = {
    accountId,
    rows,
    identities: rows.map((row) => stableIdentityFingerprint({ accountId, ...row })),
    matched: new Map(),
    spokenFor: new Set(),
    undecided: new Set(),
    nearMisses: new Map(),
    t,
  };
  const warnings: string[] = [];

  if (sourceTier === 'provisional') {
    const takenOver = await takenOverFeedIds(accountId, [...rows, ...coveredRows], t);
    for (const id of takenOver.values()) state.spokenFor.add(id);
    for (const [i, row] of rows.entries()) {
      const id = takenOver.get(normalizeSourceRef(row.sourceReference) ?? '');
      if (id != null) state.matched.set(i, id);
    }
    await runDedupTiers(state, sourceTier, 'exact');
    warnings.push(...(await skipChargesOnStatements(state, coveredRows, takenOver)));
    await runDedupTiers(state, sourceTier, 'fuzzy');
  } else {
    await runDedupTiers(state, sourceTier, 'exact');
    await runDedupTiers(state, sourceTier, 'fuzzy');
    warnings.push(...(await takeOverFeedRows(state, importHistoryId)));
  }

  const claimed = new Set<string>();
  const plans: CashRowPlan[] = [];
  const nearMisses: number[][] = [];
  for (const [i, row] of rows.entries()) {
    const existingId = state.matched.get(i);
    if (existingId != null) {
      plans.push({ action: 'skip', existingId });
      continue;
    }
    const nearMiss = state.nearMisses.get(i);
    if (nearMiss) nearMisses.push(nearMiss);
    plans.push({
      action: 'insert',
      sourceRowFingerprint: await claimFingerprint(accountId, row.sourceRowFingerprint, claimed, t),
      sourceIdentityFingerprint: state.identities[i],
    });
  }

  return {
    rows: plans,
    warnings: [...warnings, ...repeatedReferenceWarnings(rows, plans)],
    nearDuplicateWarnings: nearDuplicateWarnings(nearMisses),
  };
}
