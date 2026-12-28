/**
 * Recognise the same product in two copies of one order (the CSV report, the
 * receipt email, the page the bookmarklet reads), whose items carry no shared id.
 */
import { num } from '../util/numbers';
import { normalizeTitle } from './normalizeAmazonOrder';

export type ProductLine = {
  title: string;
  quantity: number;
  unitPrice: string | number | null;
  totalPrice: string | number | null;
};

/**
 * Pair each incoming item with the kept item for the same product, surest match
 * first: the same title, price and quantity; then the same title and quantity
 * where one copy has no price; then a truncated title (see `isTruncatedTwin`).
 *
 * Every item is used at most once, so an order that really lists one product on
 * two lines keeps both. Truncated titles pair only when neither side has a
 * second candidate: two variants can share a price and the start of a title.
 *
 * `titleIsEnough` also pairs equal titles whose price or quantity differs. That
 * is right when the incoming copy is a newer reading of the same source, and
 * wrong between two sources, where it may be another line.
 */
export function pairSameProducts<K extends ProductLine, I extends ProductLine>(
  kept: K[],
  incoming: I[],
  { titleIsEnough = false }: { titleIsEnough?: boolean } = {},
): Map<I, K> {
  const pairs = new Map<I, K>();
  const free = new Set(kept);
  const pairWhere = (isSame: (k: K, i: I) => boolean) => {
    for (const item of incoming) {
      if (pairs.has(item)) continue;
      const twin = [...free].find((k) => sameTitle(k, item) && isSame(k, item));
      if (!twin) continue;
      pairs.set(item, twin);
      free.delete(twin);
    }
  };
  pairWhere(sameLine);
  pairWhere((k, i) => k.quantity === i.quantity && (linePriceCents(k) == null || linePriceCents(i) == null));
  if (titleIsEnough) pairWhere(() => true);

  const unpaired = incoming.filter((item) => !pairs.has(item));
  for (const item of unpaired) {
    const candidates = [...free].filter((k) => isTruncatedTwin(k, item));
    if (candidates.length !== 1) continue;
    if (unpaired.filter((other) => isTruncatedTwin(candidates[0], other)).length !== 1) continue;
    pairs.set(item, candidates[0]);
  }
  return pairs;
}

/** Whether `candidate`, a title for the same product, says more than `current`. */
export function isFullerTitle(candidate: string, current: string): boolean {
  return normalizeTitle(candidate).length > normalizeTitle(current).length;
}

function sameTitle(a: ProductLine, b: ProductLine): boolean {
  return a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
}

function linePriceCents(item: ProductLine): number | null {
  const total = num(item.totalPrice);
  if (total != null) return Math.round(total * 100);
  const unit = num(item.unitPrice);
  return unit == null ? null : Math.round(unit * item.quantity * 100);
}

function sameLine(a: ProductLine, b: ProductLine): boolean {
  return a.quantity === b.quantity && linePriceCents(a) === linePriceCents(b);
}

/** The same known price and quantity, with one title the start of the other. */
function isTruncatedTwin(a: ProductLine, b: ProductLine): boolean {
  return (
    linePriceCents(a) != null &&
    sameLine(a, b) &&
    (isTruncationOf(a.title, b.title) || isTruncationOf(b.title, a.title))
  );
}

/** Fewer characters than this ("USB C Cable") name a kind of product, not one. */
const MIN_TRUNCATED_TITLE = 20;

/** Whether `short` is `long` or its beginning, ignoring case and punctuation
 * (which also drops a trailing "..."). */
function isTruncationOf(short: string, long: string): boolean {
  const start = normalizeTitle(short);
  const full = normalizeTitle(long);
  if (start.length < MIN_TRUNCATED_TITLE || start.length > full.length) return false;
  // "Size 1" is not the start of "Size 10".
  const cutsANumber = /\d$/.test(start) && /^\d/.test(full.slice(start.length));
  return full.startsWith(start) && !cutsANumber;
}
