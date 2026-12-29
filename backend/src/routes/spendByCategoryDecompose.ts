import { splitTxnByItems, type AllocatorTxn } from '../import/splitTxnByItems';
import type { ItemAllocationContext } from '../summary/loadItemAllocations';
import type { CategoryTree } from '../categories/rollup';
import { isNonSpend } from '../summary/classifyTransactionFlow';
import { categoryIdResolver } from '../summary/spendTree';

export type DecomposeRow = {
  id: number;
  amount: unknown;
  finalCategory: string | null;
  finalCategoryId: number | null;
  txnType: string | null;
  accountType: string | null;
  counterpartyRole?: string | null;
};

type ResolveCategoryId = ReturnType<typeof categoryIdResolver>;

function num(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

type Accumulators = {
  amountById: Map<number, number>;
  countById: Map<number, number>;
  uncat: number;
  uncatCount: number;
};

/**
 * Add one signed allocation (spend is negative) to its category, or to uncat,
 * and mark it as touched by this transaction. The sign is kept because an
 * item can be a discount: as an absolute amount it was added to spend.
 */
function bumpCategory(
  alloc: { category: string | null; categoryId: number | null; amount: number },
  touched: Set<number | null>,
  acc: Accumulators,
  resolve: ResolveCategoryId,
): void {
  const id = resolve(alloc.categoryId, alloc.category);
  const amount = -alloc.amount;
  if (id != null) {
    acc.amountById.set(id, (acc.amountById.get(id) ?? 0) + amount);
    touched.add(id);
  } else {
    acc.uncat += amount;
    touched.add(null);
  }
}

/** Update per-category transaction counts from the set of categories touched. */
function recordTouchedCounts(touched: Set<number | null>, acc: Accumulators): void {
  for (const id of touched) {
    if (id == null) acc.uncatCount += 1;
    else acc.countById.set(id, (acc.countById.get(id) ?? 0) + 1);
  }
}

/** Decompose one transaction into per-item allocations and credit each category. */
function decomposeLinkedRow(
  t: DecomposeRow,
  a: number,
  links: ReturnType<ItemAllocationContext['linksByTxn']['get']> & object,
  ctx: ItemAllocationContext,
  currency: string,
  acc: Accumulators,
  resolve: ResolveCategoryId,
): void {
  const allocatorTxn: AllocatorTxn = {
    id: t.id,
    amount: String(a),
    currency,
    finalCategory: t.finalCategory,
    finalCategoryId: t.finalCategoryId,
    finalBusiness: false,
    finalSplitType: '',
    businessAmount: '0',
  };
  const allocations = splitTxnByItems({
    txn: allocatorTxn,
    links,
    ordersById: ctx.ordersById,
    itemsByOrder: ctx.itemsByOrder,
  });
  const touched = new Set<number | null>();
  for (const alloc of allocations) {
    bumpCategory(alloc, touched, acc, resolve);
  }
  recordTouchedCounts(touched, acc);
}

/**
 * Spend-by-category that decomposes accepted-linked itemized transactions into
 * their per-item categories (via splitTxnByItems), falling back to the txn's
 * own finalCategory when it has no usable links. Same return shape as the
 * direct aggregator; grand total is invariant because splitTxnByItems
 * reconciles allocations to the transaction amount (it books rounding/
 * uncategorized drift back to finalCategory).
 */
// CRAP inflated by test-mode coverage gaps (same rationale as old aggregateSpendByCategoryId)
// fallow-ignore-next-line complexity
export function aggregateSpendByCategoryDecomposed(
  rows: DecomposeRow[],
  tree: CategoryTree,
  ctx: ItemAllocationContext,
  currency: string,
): { amountById: Map<number, number>; countById: Map<number, number>; uncat: number; uncatCount: number } {
  const acc: Accumulators = {
    amountById: new Map(),
    countById: new Map(),
    uncat: 0,
    uncatCount: 0,
  };

  const resolve = categoryIdResolver(tree);

  for (const t of rows) {
    if (isNonSpend(t.txnType, t.accountType ?? null, t.counterpartyRole)) continue;
    const a = num(t.amount);
    if (a == null) continue;

    const links = ctx.linksByTxn.get(t.id);
    if (links && links.length > 0) {
      decomposeLinkedRow(t, a, links, ctx, currency, acc, resolve);
    } else {
      const touched = new Set<number | null>();
      bumpCategory({ category: t.finalCategory, categoryId: t.finalCategoryId, amount: a }, touched, acc, resolve);
      recordTouchedCounts(touched, acc);
    }
  }

  return acc;
}
