/**
 * Pair SimpleFIN feed rows with the statement rows that describe the same
 * charge.
 *
 * Nothing identifies a charge across the two sources. The ids differ, the payee
 * is worded differently ("Guelph Grotto" / "GUELPH GROTTO GUELPH ON") and the
 * dates drift. What does hold is the amount, so rows of one account pair when
 * the amount and currency agree and the dates are close, and the text only
 * decides between candidates.
 *
 * Pure and direction-free: a statement import pairs its lines with stored feed
 * rows, a sync pairs its rows with stored statement rows, and a one-off repair
 * of rows already stored twice can pass both sides from the database.
 */
import { aggressiveMerchantKey } from './dedupExisting';

/**
 * How far apart the two dates may be. On 2026-12-28 production held 27 charges
 * stored from both sources: 11 dated the same day, 15 one day apart and 1 two
 * days apart. Three leaves a day of slack for a weekend without reaching the
 * next occurrence of a weekly charge.
 */
export const PAIRING_WINDOW_DAYS = 3;

/** Below this, two texts share no more than unrelated ones do by chance. */
const MIN_SIMILARITY = 0.5;

export interface PairableRow {
  /** ISO date. */
  date: string;
  amount: number;
  currency: string;
  /** Every wording of the payee the row carries; the best match counts. */
  merchantTexts: ReadonlyArray<string | null | undefined>;
}

export interface FeedStatementPair<F, S> {
  feed: F;
  statement: S;
  /** 0 when the pair rests on amount and date alone. */
  similarity: number;
}

export interface FeedStatementPairing<F, S> {
  pairs: FeedStatementPair<F, S>[];
  /** Rows that match each other equally well in more than one way. */
  ambiguous: Array<{ feed: F[]; statement: S[] }>;
}

function bigrams(key: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < key.length - 1; i += 1) out.add(key.slice(i, i + 2));
  return out;
}

/**
 * How alike two payees are: 1 for the same wording, otherwise how much of the
 * shorter one appears in the longer, up to 0.9. Measured against the shorter
 * because a statement appends a branch number and a city to the name the feed
 * gives. Identical wording stays on top, so "PRESTO" goes with "Presto" before
 * "PRESTO FARE TORONTO" does.
 */
export function merchantSimilarity(
  a: PairableRow['merchantTexts'],
  b: PairableRow['merchantTexts'],
): number {
  let best = 0;
  for (const left of a.map(aggressiveMerchantKey)) {
    for (const right of b.map(aggressiveMerchantKey)) {
      if (left !== '' && left === right) return 1;
      const [leftPairs, rightPairs] = [bigrams(left), bigrams(right)];
      const smaller = Math.min(leftPairs.size, rightPairs.size);
      if (smaller === 0) continue;
      const shared = [...leftPairs].filter((pair) => rightPairs.has(pair)).length;
      best = Math.max(best, shared / smaller);
    }
  }
  return best < MIN_SIMILARITY ? 0 : Math.min(0.9, Math.round(best * 10) / 10);
}

function dayNumber(isoDate: string): number {
  return Date.parse(`${isoDate}T00:00:00Z`) / 86_400_000;
}

interface Edge<F, S> {
  feed: F;
  statement: S;
  similarity: number;
  days: number;
}

/** Group edges that share a row, directly or through other edges. */
function connected<F, S>(edges: Edge<F, S>[]): Edge<F, S>[][] {
  const groups: Edge<F, S>[][] = [];
  for (const edge of edges) {
    const touching = groups.filter((g) =>
      g.some((e) => e.feed === edge.feed || e.statement === edge.statement),
    );
    const merged = [...touching.flat(), edge];
    for (const g of touching) groups.splice(groups.indexOf(g), 1);
    groups.push(merged);
  }
  return groups;
}

function byDate<T extends PairableRow>(rows: Iterable<T>): T[] {
  return [...new Set(rows)].sort((a, b) => a.date.localeCompare(b.date));
}

function sameText(rows: PairableRow[]): boolean {
  return new Set(rows.map((r) => aggressiveMerchantKey(r.merchantTexts[0]))).size === 1;
}

/** Rows no one could tell apart: same day, same wording. */
function interchangeable(rows: PairableRow[]): boolean {
  return sameText(rows) && new Set(rows.map((r) => r.date)).size === 1;
}

/**
 * Pair two runs of one merchant's equal charges in date order: as many pairs as
 * the window allows, then the smallest total distance. Order matters for a daily
 * fare that posts a day late, where each line sits closest to the wrong row.
 *
 * A feed row dated before its statement line costs half a day more, which only
 * decides exact ties. The feed carries the posting date, and the statement date
 * is usually the same day or the one before.
 */
function pairRun<F extends PairableRow, S extends PairableRow>(
  feed: F[],
  statement: S[],
): Array<[F, S]> {
  type Best = { count: number; cost: number; pairs: Array<[F, S]> };
  const better = (a: Best, b: Best): Best =>
    b.count > a.count || (b.count === a.count && b.cost < a.cost) ? b : a;
  let previous: Best[] = Array.from({ length: statement.length + 1 }, () => ({
    count: 0,
    cost: 0,
    pairs: [],
  }));
  for (const f of feed) {
    const current: Best[] = [previous[0]];
    for (const [j, s] of statement.entries()) {
      let best = better(previous[j + 1], current[j]);
      const drift = dayNumber(f.date) - dayNumber(s.date);
      if (Math.abs(drift) <= PAIRING_WINDOW_DAYS) {
        best = better(best, {
          count: previous[j].count + 1,
          cost: previous[j].cost + Math.abs(drift) + (drift < 0 ? 0.5 : 0),
          pairs: [...previous[j].pairs, [f, s]],
        });
      }
      current.push(best);
    }
    previous = current;
  }
  return previous[statement.length].pairs;
}

/**
 * Pair rows one to one, the best merchant match first and the closest date
 * next. Rows that tie are paired in order when it cannot matter which goes with
 * which, and are otherwise reported as ambiguous and left alone, so the caller
 * can keep both rather than merge the wrong two.
 */
export function pairFeedWithStatement<F extends PairableRow, S extends PairableRow>(
  feed: readonly F[],
  statement: readonly S[],
): FeedStatementPairing<F, S> {
  const out: FeedStatementPairing<F, S> = { pairs: [], ambiguous: [] };
  const settled = new Set<F | S>();
  const settle = (f: F, s: S, similarity: number) => {
    out.pairs.push({ feed: f, statement: s, similarity });
    settled.add(f).add(s);
  };

  const edges = feed.flatMap((f) =>
    statement.flatMap((s): Edge<F, S>[] => {
      if (f.amount !== s.amount || f.currency.toUpperCase() !== s.currency.toUpperCase()) return [];
      const days = Math.abs(dayNumber(f.date) - dayNumber(s.date));
      if (days > PAIRING_WINDOW_DAYS) return [];
      return [
        { feed: f, statement: s, days, similarity: merchantSimilarity(f.merchantTexts, s.merchantTexts) },
      ];
    }),
  );
  const open = (e: Edge<F, S>) => !settled.has(e.feed) && !settled.has(e.statement);
  const levels = [...new Set(edges.map((e) => e.similarity))].sort((a, b) => b - a);

  for (const similarity of levels) {
    const level = edges.filter((e) => e.similarity === similarity && open(e));
    for (const group of connected(level)) {
      const feedRows = byDate(group.map((e) => e.feed));
      const statementRows = byDate(group.map((e) => e.statement));
      if (sameText(feedRows) && sameText(statementRows)) {
        for (const [f, s] of pairRun(feedRows, statementRows)) settle(f, s, similarity);
        continue;
      }
      for (let days = 0; days <= PAIRING_WINDOW_DAYS; days += 1) {
        for (const tie of connected(group.filter((e) => e.days === days && open(e)))) {
          const tiedFeed = byDate(tie.map((e) => e.feed));
          const tiedStatement = byDate(tie.map((e) => e.statement));
          // Every row of the shorter side gets a partner whichever way they are
          // dealt out, so the choice is free when the longer side is uniform.
          const longer = tiedFeed.length >= tiedStatement.length ? tiedFeed : tiedStatement;
          const shorter = longer === tiedFeed ? tiedStatement : tiedFeed;
          if (interchangeable(longer) || (longer.length === shorter.length && interchangeable(shorter))) {
            for (let i = 0; i < shorter.length; i += 1) settle(tiedFeed[i], tiedStatement[i], similarity);
          } else {
            out.ambiguous.push({ feed: tiedFeed, statement: tiedStatement });
            for (const row of [...tiedFeed, ...tiedStatement]) settled.add(row);
          }
        }
      }
    }
  }
  return out;
}
