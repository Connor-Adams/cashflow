import { Op } from 'sequelize';
import { sequelize } from '../db';
import { ExternalOrder, ExternalOrderItem, TransactionOrderLink, Receipt, ExternalOrderTender } from '../models';
import { logger } from '../observability/logger';
import { normalizeTitle } from './normalizeAmazonOrder';

/**
 * Fold Amazon orders that share a vendorOrderId into one row.
 *
 * The `amazon_report` CSV and the receipt email are two views of the same
 * order, and today they compete as separate ExternalOrders because the email
 * path (integrations/scanReceipts.ts) deliberately mixes the Gmail message id
 * into its dedupeKey so re-scans stay idempotent — which also means it never
 * collides with the CSV row's dedupeKey for the same vendorOrderId. Production
 * shows the CSV row carries a PER-SHIPMENT PARTIAL total while the email
 * carries the full order total that matches the card charge: of 75 shared
 * order ids, 16 have report_total < gmail_total, and in those cases the email
 * total equals the charge exactly. So the larger total wins.
 *
 * Orders with a null vendorOrderId are untouched — `amazonOrderDedupeKey`
 * already handles those.
 *
 * Design notes (deviating from a naive "destroy the losers" merge):
 *  - The OLDEST row (lowest id) survives. This is a stable, deterministic
 *    choice — every other field is unioned/coalesced onto it regardless of
 *    which source it came from, so survivorship doesn't privilege one source's
 *    data, only its identity (its id keeps working for anything already
 *    referencing it).
 *  - TransactionOrderLinks on a losing order are RE-POINTED at the survivor,
 *    not destroyed. A user may have already reviewed/accepted (or rejected) a
 *    match against whichever row got matched first — most likely the email
 *    row, since it usually carries the correct full total and therefore
 *    scores an exact-cent match. Destroying that link would silently discard
 *    the user's decision; runAmazonMatching's re-scoring pass afterward would
 *    likely reconstruct an equivalent 'suggested' link, but a manual
 *    'accepted' (or 'rejected') link is not rederivable that way. When both
 *    the survivor and a loser already have a link to the same transaction,
 *    the more authoritative one wins: accepted > rejected > suggested, then
 *    higher confidence.
 *  - Receipts and ExternalOrderTenders on a losing order are re-pointed too,
 *    for the same reason — a user may have manually attached a receipt image
 *    to whichever row existed at the time.
 *  - Items are unioned onto the survivor, one line per product. A losing item
 *    whose twin the survivor already holds is folded into that twin: the same
 *    title, line price and quantity, or the same price and quantity with one
 *    title a truncation of the other (the email cuts long titles short, the CSV
 *    does not). See `pairSameProducts`. Anything less certain is kept, so an
 *    order can still list a product twice. That does not inflate spend:
 *    `splitTxnByItems` caps an order's items at what the order cost.
 *
 * Idempotent: once a vendorOrderId's losers are destroyed, later runs see a
 * single row for that id and skip it.
 */
export async function mergeDuplicateAmazonOrders(args: {
  householdId: number;
}): Promise<{ merged: number }> {
  const orders = await ExternalOrder.findAll({
    where: {
      householdId: args.householdId,
      vendor: 'amazon',
      vendorOrderId: { [Op.ne]: null },
    },
    order: [['id', 'ASC']],
  });

  const groups = new Map<string, ExternalOrder[]>();
  for (const o of orders) {
    const key = String(o.vendorOrderId);
    const list = groups.get(key) ?? [];
    list.push(o);
    groups.set(key, list);
  }

  let merged = 0;
  for (const [vendorOrderId, group] of groups) {
    if (group.length < 2) continue;

    // Oldest row survives; every other field is unioned/coalesced onto it below.
    const [survivor, ...losers] = group;

    try {
      await sequelize.transaction(async (t) => {
        const largestTotalOrder = group.reduce<ExternalOrder | null>((best, o) => {
          const n = numberOrNull(o.total);
          if (n == null) return best;
          const bestN = best == null ? null : numberOrNull(best.total);
          return bestN == null || n > bestN ? o : best;
        }, null);

        // ProcessedEmailMessage.external_order_id is ON DELETE SET NULL,
        // so once the email-sourced loser is destroyed below, rawPayload
        // .gmailMessageId is the only remaining path back to the Gmail message
        // (scanReceipts.ts's findExistingOrderForMessage falls back to it).
        // Never overwrite a gmailMessageId the survivor already carries.
        const survivorGmailMessageId = extractGmailMessageId(survivor.rawPayload);
        const gmailMessageId =
          survivorGmailMessageId ?? group.map((o) => extractGmailMessageId(o.rawPayload)).find((id) => id != null) ?? null;

        await survivor.update(
          {
            // Keep the original string value (never reconstruct via Number/toFixed)
            // so we don't lose precision on a DECIMAL(14,4) column.
            total: largestTotalOrder ? largestTotalOrder.total : survivor.total,
            orderDate: survivor.orderDate ?? group.find((o) => o.orderDate != null)?.orderDate ?? null,
            paymentLast4:
              survivor.paymentLast4 ?? group.find((o) => o.paymentLast4 != null)?.paymentLast4 ?? null,
            subtotal: survivor.subtotal ?? group.find((o) => o.subtotal != null)?.subtotal ?? null,
            tax: survivor.tax ?? group.find((o) => o.tax != null)?.tax ?? null,
            shipping: survivor.shipping ?? group.find((o) => o.shipping != null)?.shipping ?? null,
            shipmentDate:
              survivor.shipmentDate ?? group.find((o) => o.shipmentDate != null)?.shipmentDate ?? null,
            rawPayload:
              gmailMessageId != null
                ? {
                    ...(survivor.rawPayload != null && typeof survivor.rawPayload === 'object'
                      ? (survivor.rawPayload as Record<string, unknown>)
                      : {}),
                    gmailMessageId,
                  }
                : survivor.rawPayload,
          },
          { transaction: t },
        );

        for (const loser of losers) {
          // --- items: union onto the survivor, folding the same product into one line ---
          const [survivorItems, loserItems] = await Promise.all([
            ExternalOrderItem.findAll({ where: { externalOrderId: survivor.id }, transaction: t }),
            ExternalOrderItem.findAll({ where: { externalOrderId: loser.id }, transaction: t }),
          ]);
          const twins = pairSameProducts(survivorItems, loserItems);
          for (const item of loserItems) {
            const twin = twins.get(item);
            if (!twin) {
              await item.update({ externalOrderId: survivor.id }, { transaction: t });
              continue;
            }
            // Copy what only the losing item knows before discarding it, so a
            // nightly merge never silently deletes a user's choice.
            const patch = missingItemFields(twin, item);
            if (normalizeTitle(item.title).length > normalizeTitle(twin.title).length) patch.title = item.title;
            if (Object.keys(patch).length > 0) await twin.update(patch as never, { transaction: t });
            await item.destroy({ transaction: t });
          }

          // --- transaction<->order links: re-parent, resolving same-transaction conflicts ---
          const loserLinks = await TransactionOrderLink.findAll({
            where: { externalOrderId: loser.id },
            transaction: t,
          });
          for (const link of loserLinks) {
            const existing = await TransactionOrderLink.findOne({
              where: { transactionId: link.transactionId, externalOrderId: survivor.id },
              transaction: t,
            });
            if (!existing) {
              await link.update({ externalOrderId: survivor.id }, { transaction: t });
              continue;
            }
            if (linkPrecedence(link) > linkPrecedence(existing)) {
              await existing.update(
                {
                  confidence: link.confidence,
                  matchReason: link.matchReason,
                  status: link.status,
                  linkedAmount: link.linkedAmount,
                },
                { transaction: t },
              );
            }
            await link.destroy({ transaction: t });
          }

          // --- receipts & tenders: re-parent so nothing gets orphaned/nulled ---
          await Receipt.update(
            { externalOrderId: survivor.id },
            { where: { externalOrderId: loser.id }, transaction: t },
          );
          await ExternalOrderTender.update(
            { externalOrderId: survivor.id },
            { where: { externalOrderId: loser.id }, transaction: t },
          );

          await loser.destroy({ transaction: t });
        }
      });

      merged += 1;
      logger.info({ vendorOrderId, folded: losers.length }, 'amazon_duplicate_orders_merged');
    } catch (err) {
      // This used to reject the whole function on one bad group —
      // and since mergeDuplicateAmazonOrders is the first statement of
      // runAmazonMatching, that silently blocked matching entirely, every
      // night, once the cron (gmailReceiptScan.ts) started calling it
      // unattended. Each group's transaction is already atomic (rolled back
      // on throw); isolate the group itself too, so one bad group can never
      // take down every other group's merge.
      logger.error({ err, vendorOrderId }, 'amazon_duplicate_orders_merge_failed');
    }
  }

  return { merged };
}

/** The Gmail message id an ExternalOrder's rawPayload carries, or null. Every
 * gmail-scan order stamps this at creation (scanReceipts.ts). */
function extractGmailMessageId(rawPayload: unknown): string | null {
  if (rawPayload != null && typeof rawPayload === 'object' && 'gmailMessageId' in rawPayload) {
    const v = (rawPayload as Record<string, unknown>).gmailMessageId;
    return typeof v === 'string' ? v : null;
  }
  return null;
}

/**
 * Item fields worth keeping from a discarded twin: the user's overrides, and
 * the category, name and prices a source or the AI supplied. Each group is one
 * fact, led by its value, and is taken whole or not at all. Filling them in
 * field by field could pair one item's category name with the other's id.
 */
const COALESCED_ITEM_FIELDS = [
  ['categoryOverride', 'categoryOverrideId'],
  ['businessUseOverride'],
  ['businessUsePercent'],
  ['inferredCategory', 'inferredCategoryId', 'confidence'],
  ['displayName', 'displayNameConfidence'],
  ['itemNumber'],
  ['unitPrice'],
] as const;

/** The facts the survivor's item lacks and its losing twin carries. A value the
 * survivor's item already has always wins. */
function missingItemFields(survivorItem: ExternalOrderItem, loserItem: ExternalOrderItem): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const group of COALESCED_ITEM_FIELDS) {
    if (survivorItem[group[0]] != null || loserItem[group[0]] == null) continue;
    for (const field of group) patch[field] = loserItem[field];
  }
  return patch;
}

type ProductLine = Pick<ExternalOrderItem, 'title' | 'quantity' | 'unitPrice' | 'totalPrice'>;

/**
 * Pair each losing item with the survivor's item for the same product. Every
 * item is used at most once, so an order that really lists one product on two
 * lines keeps both. Truncated titles pair only when neither side has a second
 * candidate: two variants can share a price and the start of a title.
 */
function pairSameProducts<T extends ProductLine>(survivorItems: T[], loserItems: T[]): Map<T, T> {
  const twins = new Map<T, T>();
  const free = new Set(survivorItems);
  for (const item of loserItems) {
    const twin = [...free].find((s) => s.title === item.title && sameLine(s, item));
    if (!twin) continue;
    twins.set(item, twin);
    free.delete(twin);
  }

  const unpaired = loserItems.filter((item) => !twins.has(item));
  for (const item of unpaired) {
    const candidates = [...free].filter((s) => isTruncatedTwin(s, item));
    if (candidates.length !== 1) continue;
    if (unpaired.filter((other) => isTruncatedTwin(candidates[0], other)).length !== 1) continue;
    twins.set(item, candidates[0]);
  }
  return twins;
}

function linePriceCents(item: ProductLine): number | null {
  const total = numberOrNull(item.totalPrice);
  if (total != null) return Math.round(total * 100);
  const unit = numberOrNull(item.unitPrice);
  return unit == null ? null : Math.round(unit * item.quantity * 100);
}

function sameLine(a: ProductLine, b: ProductLine): boolean {
  return a.quantity === b.quantity && linePriceCents(a) === linePriceCents(b);
}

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

function numberOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const STATUS_RANK: Record<string, number> = { accepted: 3, rejected: 2, suggested: 1 };

/** Higher wins a conflict: an explicit user decision (accepted/rejected) beats
 * a mere suggestion, and within the same status a higher confidence wins. */
function linkPrecedence(link: { status: string; confidence: string }): number {
  const statusRank = STATUS_RANK[link.status] ?? 0;
  const confidence = numberOrNull(link.confidence) ?? 0;
  return statusRank * 1000 + confidence;
}
