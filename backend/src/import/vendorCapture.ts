import crypto from 'crypto';
import type { Transaction } from 'sequelize';
import { sequelize, ExternalOrder, ExternalOrderItem } from '../models';
import { findExternalOrderForDedupe } from '../models/externalOrderDedupe';
import { isFullerTitle, pairSameProducts } from '../amazon/pairOrderItems';
import { num } from '../util/numbers';

export interface CapturedItemInput {
  title: string;
  quantity?: number;
  unitPrice?: number | null;
  totalPrice?: number | null;
}

export interface CapturedOrderInput {
  vendorOrderId: string | null;
  orderDate: string;
  total: number;
  currency: string;
  paymentLast4: string | null;
  items: CapturedItemInput[];
}

export interface CaptureOrdersArgs {
  householdId: number;
  userId: number;
  vendor: string;
  source: string;
  orders: CapturedOrderInput[];
}

export interface CaptureOrderOutcome {
  vendorOrderId: string | null;
  externalOrderId: number;
  status: 'created' | 'updated' | 'skipped';
}

export interface CaptureResult {
  created: number;
  updated: number;
  skipped: number;
  orders: CaptureOrderOutcome[];
}

function stableHash(parts: Array<string | number | null>): string {
  return crypto
    .createHash('sha256')
    .update(parts.map((p) => (p == null ? '' : String(p))).join('|'))
    .digest('hex')
    .slice(0, 32);
}

function buildDedupeKey(vendor: string, order: CapturedOrderInput): string {
  if (order.vendorOrderId) return `${vendor}:${order.vendorOrderId}`;
  return `${vendor}:${stableHash([
    order.orderDate,
    order.total,
    order.paymentLast4,
    order.items[0]?.title ?? '',
  ])}`;
}

function itemRow(externalOrderId: number, it: CapturedItemInput) {
  return {
    externalOrderId,
    title: it.title,
    quantity: it.quantity ?? 1,
    unitPrice: it.unitPrice != null ? String(it.unitPrice) : null,
    totalPrice: it.totalPrice != null ? String(it.totalPrice) : null,
    inferredCategory: null,
    businessUsePercent: null,
    confidence: null,
    rawPayload: null,
  };
}

/** Whether a captured amount is known and says something new about a stored one. */
function isNewAmount(captured: number | null | undefined, stored: string | null): captured is number {
  return captured != null && num(stored) !== captured;
}

/**
 * What a captured item changes on the stored item for the same product. Only
 * what the page shows is ever written, so the user's category and business
 * overrides and the AI's fields stay, and a price the page lacks is kept.
 */
function itemChanges(stored: ExternalOrderItem, captured: CapturedItemInput): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  if (isFullerTitle(captured.title, stored.title)) changes.title = captured.title;
  if (captured.quantity != null && captured.quantity !== stored.quantity) changes.quantity = captured.quantity;
  if (isNewAmount(captured.unitPrice, stored.unitPrice)) changes.unitPrice = String(captured.unitPrice);
  if (isNewAmount(captured.totalPrice, stored.totalPrice)) changes.totalPrice = String(captured.totalPrice);
  return changes;
}

/**
 * Bring an order's stored items in line with a new capture of it, and say
 * whether anything changed. Items still on the page are updated in place. The
 * rest are swapped for the page's new items, unless the capture lists fewer
 * items than are stored: then the stored list is the fuller one and stays.
 */
async function refreshItems(
  externalOrderId: number,
  capturedItems: CapturedItemInput[],
  transaction: Transaction,
): Promise<boolean> {
  const stored = await ExternalOrderItem.findAll({
    where: { externalOrderId },
    order: [['id', 'ASC']],
    transaction,
  });
  const captured = capturedItems.map((input) => ({
    input,
    title: input.title,
    quantity: input.quantity ?? 1,
    unitPrice: input.unitPrice ?? null,
    totalPrice: input.totalPrice ?? null,
  }));
  const twins = pairSameProducts(stored, captured, { titleIsEnough: true });

  let changed = false;
  for (const [{ input }, twin] of twins) {
    const changes = itemChanges(twin, input);
    if (Object.keys(changes).length === 0) continue;
    await twin.update(changes as never, { transaction });
    changed = true;
  }

  if (captured.length < stored.length) return changed;
  const matched = new Set(twins.values());
  const gone = stored.filter((item) => !matched.has(item));
  const added = captured.filter((item) => !twins.has(item));
  if (gone.length > 0) {
    await ExternalOrderItem.destroy({ where: { id: gone.map((item) => item.id) }, transaction });
  }
  if (added.length > 0) {
    await ExternalOrderItem.bulkCreate(added.map(({ input }) => itemRow(externalOrderId, input)), { transaction });
  }
  return changed || gone.length > 0 || added.length > 0;
}

export async function captureOrders(args: CaptureOrdersArgs): Promise<CaptureResult> {
  if (!args.vendor || !args.vendor.trim()) {
    throw new Error('vendor is required');
  }
  if (!args.source) {
    throw new Error('source is required');
  }
  if (!Array.isArray(args.orders)) {
    throw new Error('orders must be an array');
  }

  const vendor = args.vendor.toLowerCase();
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const outcomes: CaptureOrderOutcome[] = [];

  for (const order of args.orders) {
    const dedupeKey = buildDedupeKey(vendor, order);
    await sequelize.transaction(async (t) => {
      // findExternalOrderForDedupe (not a plain findOne) restores a row
      // already soft-deleted by mergeDuplicateAmazonOrders instead of
      // missing it and colliding with the unique (household_id, dedupe_key)
      // index on create().
      const existing = await findExternalOrderForDedupe(
        { householdId: args.householdId, dedupeKey },
        t,
      );
      if (!existing) {
        const row = await ExternalOrder.create(
          {
            householdId: args.householdId,
            createdByUserId: args.userId,
            vendor,
            vendorOrderId: order.vendorOrderId,
            dedupeKey,
            orderDate: order.orderDate,
            shipmentDate: null,
            subtotal: null,
            tax: null,
            shipping: null,
            total: String(order.total),
            currency: order.currency || 'CAD',
            paymentLast4: order.paymentLast4,
            source: args.source,
            rawPayload: { items: order.items },
          },
          { transaction: t },
        );
        if (order.items.length > 0) {
          await ExternalOrderItem.bulkCreate(
            order.items.map((it) => itemRow(row.id, it)),
            { transaction: t },
          );
        }
        created++;
        outcomes.push({ vendorOrderId: order.vendorOrderId, externalOrderId: row.id, status: 'created' });
        return;
      }

      // Two captures of one order at once would both add the same new item.
      await existing.reload({ transaction: t, lock: t.LOCK.UPDATE });
      // The page does not always show the card. That is no reason to forget it.
      const paymentLast4 = order.paymentLast4 ?? existing.paymentLast4;
      const itemsChanged = await refreshItems(existing.id, order.items, t);

      if (
        !itemsChanged &&
        Number(existing.total) === Number(order.total) &&
        existing.orderDate === order.orderDate &&
        existing.paymentLast4 === paymentLast4
      ) {
        skipped++;
        outcomes.push({ vendorOrderId: order.vendorOrderId, externalOrderId: existing.id, status: 'skipped' });
        return;
      }

      await existing.update(
        {
          total: String(order.total),
          orderDate: order.orderDate,
          paymentLast4,
          currency: order.currency || existing.currency,
          source: args.source,
          // Keep what else is known, such as the Gmail message id a merge left here.
          rawPayload: { ...(existing.rawPayload as Record<string, unknown> | null), items: order.items },
        },
        { transaction: t },
      );

      updated++;
      outcomes.push({ vendorOrderId: order.vendorOrderId, externalOrderId: existing.id, status: 'updated' });
    });
  }

  return { created, updated, skipped, orders: outcomes };
}
