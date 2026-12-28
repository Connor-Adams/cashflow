import { logger } from '../observability/logger';

export type AllocatorTxn = {
  id: number;
  amount: string;
  currency: string;
  finalCategory: string | null;
  finalCategoryId?: number | null;
  finalBusiness: boolean;
  finalSplitType: string;
  businessAmount: string;
};

export type AllocatorLink = {
  externalOrderId: number;
  linkedAmount: string | null;
};

export type AllocatorOrder = {
  id: number;
  subtotal: string | null;
  tax: string | null;
  shipping: string | null;
  total: string | null;
  currency: string;
};

export type AllocatorItem = {
  id: number;
  totalPrice: string | null;
  unitPrice: string | null;
  quantity: number;
  inferredCategory: string | null;
  inferredCategoryId?: number | null;
  categoryOverride: string | null;
  categoryOverrideId?: number | null;
  businessUsePercent: string | null;
  businessUseOverride: string | null;
};

export type AllocatorInput = {
  txn: AllocatorTxn;
  links: AllocatorLink[];
  ordersById: Map<number, AllocatorOrder>;
  itemsByOrder: Map<number, AllocatorItem[]>;
};

export type CategoryAllocation = {
  category: string | null;
  categoryId: number | null;
  amount: number;
  businessAmount: number;
  currency: string;
};

function n(v: string | null): number {
  if (v == null || v === '') return 0;
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

function itemBase(item: AllocatorItem): number {
  if (item.totalPrice != null) return n(item.totalPrice);
  if (item.unitPrice != null) return n(item.unitPrice) * (item.quantity || 1);
  return 0;
}

function effectiveCategory(item: AllocatorItem, txnCategory: string | null): string | null {
  return item.categoryOverride ?? item.inferredCategory ?? txnCategory;
}

function effectiveCategoryId(item: AllocatorItem, txnCategoryId: number | null): number | null {
  return item.categoryOverrideId ?? item.inferredCategoryId ?? txnCategoryId;
}

/**
 * Business fraction (0..1) for an item. Explicit per-item percentages win;
 * otherwise fall back to the txn-level business fraction so itemizing a
 * business txn doesn't silently re-book its spend as personal (imported
 * Amazon/receipt items usually carry no business pct at all).
 */
function effectiveBusinessFraction(item: AllocatorItem, fallback: number): number {
  if (item.businessUseOverride != null) return n(item.businessUseOverride) / 100;
  if (item.businessUsePercent != null) return n(item.businessUsePercent) / 100;
  return fallback;
}

type ItemPortion = { item: AllocatorItem; portion: number };

function sumPortions(portions: ItemPortion[]): number {
  return portions.reduce((sum, { portion }) => sum + portion, 0);
}

/**
 * What each of one order's items contributes to the linked charge: its price
 * plus its share of tax and shipping, scaled down when the items add up to more
 * than the part of the order this link pays for.
 */
function itemPortions(link: AllocatorLink, order: AllocatorOrder, items: AllocatorItem[]): ItemPortion[] {
  const orderTotal = n(order.total);
  const linkAmt = link.linkedAmount != null ? n(link.linkedAmount) : orderTotal;
  const share = orderTotal > 0 ? linkAmt / orderTotal : 1;

  const baseSum = items.reduce((s, it) => s + itemBase(it), 0);
  if (baseSum <= 0) {
    return items.map((item) => ({ item, portion: linkAmt / items.length }));
  }

  const extras = (n(order.tax) + n(order.shipping)) * share;
  const portions = items.map((item) => {
    const base = itemBase(item);
    return { item, portion: base * share + extras * (base / baseSum) };
  });
  const sum = sumPortions(portions);
  // No known order amount (0) means there is nothing to cap against.
  if (linkAmt <= 0 || sum <= linkAmt) return portions;
  return portions.map(({ item, portion }) => ({ item, portion: portion * (linkAmt / sum) }));
}

/**
 * Split one transaction's amount over the categories of the items it paid for.
 *
 * The allocations add up to the transaction amount and none exceeds it: an
 * order's items never count for more than the order cost, and all orders
 * together never for more than the charge. What the items leave unexplained
 * goes to the transaction's own category. Item lines can be worth more than was
 * paid (a product stored twice, a discount, one charge of several for the same
 * order). Those are scaled down rather than booked in full with an
 * opposite-signed correction: consumers that read spend rows only (budgets), or
 * absolute amounts (reporting), would count more spend than was charged.
 */
export function splitTxnByItems(input: AllocatorInput): CategoryAllocation[] {
  const { txn, links, ordersById, itemsByOrder } = input;
  const txnAmount = n(txn.amount);
  const sign = txnAmount < 0 ? -1 : 1;
  const txnAbs = Math.abs(txnAmount);

  const usable = links.filter((l) => {
    const order = ordersById.get(l.externalOrderId);
    const items = itemsByOrder.get(l.externalOrderId);
    if (order == null || items == null || items.length === 0) return false;
    // Cross-currency order/item prices are not txn-currency amounts; allocating
    // them as-is skews category totals by the FX factor (and dumps the
    // difference into a phantom drift row). Matching only penalizes currency
    // mismatch and manual links never check it, so guard here.
    return (
      !order.currency ||
      !txn.currency ||
      order.currency.toUpperCase() === txn.currency.toUpperCase()
    );
  });
  if (usable.length === 0) {
    const bizAmt = n(txn.businessAmount);
    return [
      {
        category: txn.finalCategory,
        categoryId: txn.finalCategoryId ?? null,
        amount: txnAmount,
        businessAmount: bizAmt,
        currency: txn.currency,
      },
    ];
  }

  // Fraction of the txn that is business spend (0..1). businessAmount carries
  // the txn's sign, so the ratio is positive; clamp for safety.
  const txnBizRatio = txnAmount !== 0 ? n(txn.businessAmount) / txnAmount : 0;
  const txnBizFraction = Number.isFinite(txnBizRatio)
    ? Math.min(Math.max(txnBizRatio, 0), 1)
    : 0;

  const txnCategoryId = txn.finalCategoryId ?? null;
  const bucket = new Map<string, CategoryAllocation>();
  const add = (cat: string | null, catId: number | null, amount: number, businessAmount: number) => {
    const key = cat ?? '';
    const existing = bucket.get(key);
    if (existing) {
      existing.amount += amount;
      existing.businessAmount += businessAmount;
    } else {
      bucket.set(key, {
        category: cat,
        categoryId: catId,
        amount,
        businessAmount,
        currency: txn.currency,
      });
    }
  };

  const orderPortions = usable.map((link) => itemPortions(
    link,
    ordersById.get(link.externalOrderId)!,
    itemsByOrder.get(link.externalOrderId)!,
  ));
  const itemized = sumPortions(orderPortions.flat());
  const chargeScale = itemized > txnAbs ? txnAbs / itemized : 1;

  for (const { item, portion: orderPortion } of orderPortions.flat()) {
    const portion = orderPortion * chargeScale;
    const cat = effectiveCategory(item, txn.finalCategory);
    const catId = effectiveCategoryId(item, txnCategoryId);
    const biz = effectiveBusinessFraction(item, txnBizFraction) * portion;
    add(cat, catId, portion * sign, biz * sign);
  }

  const drift = txnAbs - itemized;
  if (Math.abs(drift) >= 0.005) {
    logger.info({
      txnId: txn.id,
      expected: txnAbs,
      computed: itemized,
      drift,
    }, 'split_txn_drift');
    if (drift > 0) add(txn.finalCategory, txnCategoryId, drift * sign, drift * sign * txnBizFraction);
  }

  return Array.from(bucket.values());
}
