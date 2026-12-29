import { Router } from 'express';
import type { Request } from 'express';
import { Op } from 'sequelize';
import {
  CashflowSettings,
  Contact,
  PartnerSettlement,
  Transaction,
} from '../models';
import { CASHFLOW_SETTINGS_DEFAULTS } from '../models/CashflowSettings';
import { currentAuth } from '../auth/middleware';
import { num } from '../util/numbers';
import {
  buildFairnessByContact,
  buildFairnessMonthlyByContact,
  buildSettlementRecommendationByContact,
  projectSettlementContribution,
  type ContactMeta,
  type RawSettlementForPayback,
  type SettlementTotals,
  type SharedTxnRow,
} from '../summary/partnerFairness';
import {
  householdWhere,
  visibleTransactionWhere,
} from '../auth/scope';

const router = Router();

/**
 * Build the WHERE clause for the shared-transaction scan. Mirrors
 * `summary.ts:dateWhere` so the partner-fairness view stays in lock-step
 * with the existing partner totals — same scope, same date/currency
 * filters.
 *
 * Critically, we don't filter rows to `partner_share_amount != 0` at the
 * SQL level. We compute the share at the application layer so a single
 * SELECT brings back the rows the largest-shared and category-breakdown
 * panels need; SQLite would otherwise re-scan three times.
 */
function dateWhere(req: Request): Record<string, unknown> {
  const w: Record<string, unknown> = { ...visibleTransactionWhere(req) };
  if (req.query.dateFrom || req.query.dateTo) {
    const dateCond: { [Op.gte]?: string; [Op.lte]?: string } = {};
    if (req.query.dateFrom) dateCond[Op.gte] = String(req.query.dateFrom);
    if (req.query.dateTo) dateCond[Op.lte] = String(req.query.dateTo);
    w.date = dateCond;
  }
  if (req.query.currency) {
    w.currency = String(req.query.currency).toUpperCase().slice(0, 3);
  }
  return w;
}

function settlementWhere(req: Request): Record<string, unknown> {
  const w: Record<string, unknown> = { ...householdWhere(req) };
  if (req.query.dateFrom || req.query.dateTo) {
    const dateCond: { [Op.gte]?: string; [Op.lte]?: string } = {};
    if (req.query.dateFrom) dateCond[Op.gte] = String(req.query.dateFrom);
    if (req.query.dateTo) dateCond[Op.lte] = String(req.query.dateTo);
    w.settledDate = dateCond;
  }
  if (req.query.currency) {
    w.currency = String(req.query.currency).toUpperCase().slice(0, 3);
  }
  return w;
}

type RawTxnRow = {
  id: number;
  date: string;
  currency: string;
  amount: unknown;
  myShareAmount: unknown;
  partnerShareAmount: unknown;
  finalCategory: string | null;
  merchantClean: string | null;
  merchantRaw: string;
  ownershipType: string;
  ownershipContactId: number | null;
  counterpartyContactId: number | null;
  counterpartyRole: string | null;
  createdByUserId: number | null;
};

type RawSettlementRow = {
  contactId: number;
  currency: string;
  direction: 'i_paid_partner' | 'partner_paid_me';
  amount: unknown;
  settledDate: string;
  recordedByUserId: number | null;
  notes: string | null;
};

async function loadSharedTxns(req: Request): Promise<{
  sharedRows: SharedTxnRow[];
  settlementTotals: SettlementTotals[];
  monthlySettlements: Array<SettlementTotals & { month: string }>;
  rawSettlements: RawSettlementForPayback[];
  partnerContactIds: Set<number>;
  viewerUserId: number | null;
  contactsMeta: ContactMeta;
}> {
  // Resolve the viewing user so fairness/settlement projection is relative to
  // them. Tests may bypass auth — fall back to owner POV (null).
  let viewerUserId: number | null = null;
  try {
    viewerUserId = currentAuth(req).user.id;
  } catch {
    viewerUserId = null;
  }
  const [txns, settlements, contacts] = await Promise.all([
    Transaction.findAll({
      where: dateWhere(req),
      attributes: [
        'id',
        'date',
        'currency',
        'amount',
        'myShareAmount',
        'partnerShareAmount',
        'finalCategory',
        'merchantClean',
        'merchantRaw',
        'ownershipType',
        'ownershipContactId',
        'counterpartyContactId',
        'counterpartyRole',
        'createdByUserId',
      ],
      raw: true,
    }),
    PartnerSettlement.findAll({
      where: settlementWhere(req),
      attributes: ['contactId', 'currency', 'direction', 'amount', 'settledDate', 'recordedByUserId', 'notes'],
      raw: true,
    }),
    Contact.findAll({
      where: householdWhere(req),
      attributes: ['id', 'name', 'isPartner', 'loanDefault'],
      raw: true,
    }),
  ]);

  const typedContacts = contacts as Array<{
    id: number;
    name: string;
    isPartner: boolean | number;
    loanDefault: boolean | number | null;
  }>;
  const contactsById = new Map(typedContacts.map((c) => [c.id, c.name]));
  const contactsMeta: ContactMeta = new Map(
    typedContacts.map((c) => [
      c.id,
      { name: c.name, isPartner: Boolean(c.isPartner), loanDefault: Boolean(c.loanDefault) },
    ]),
  );
  const partnerContactIds = new Set<number>(
    typedContacts.filter((c) => Boolean(c.isPartner)).map((c) => c.id),
  );

  const sharedRows: SharedTxnRow[] = (txns as unknown as RawTxnRow[]).map((r) => ({
    txnId: r.id,
    date: r.date,
    currency: r.currency,
    category: r.finalCategory,
    merchant: r.merchantClean ?? r.merchantRaw,
    amount: num(r.amount) ?? 0,
    myShare: num(r.myShareAmount) ?? 0,
    partnerShare: num(r.partnerShareAmount) ?? 0,
    ownershipType: r.ownershipType,
    ownershipContactId: r.ownershipContactId,
    counterpartyContactId: r.counterpartyContactId,
    counterpartyRole: r.counterpartyRole,
    merchantRaw: r.merchantRaw,
    payerUserId: r.createdByUserId,
    contactName:
      r.ownershipContactId != null ? contactsById.get(r.ownershipContactId) ?? null : null,
  }));

  // Roll settlements up two ways: per (contactId, currency) for fairness,
  // and per (contactId, currency, month) for the monthly trend.
  const totalsByKey = new Map<string, SettlementTotals>();
  const monthlyByKey = new Map<string, SettlementTotals & { month: string }>();
  for (const s of settlements as unknown as RawSettlementRow[]) {
    const amount = num(s.amount) ?? 0;
    // Project the direction relative to the viewer before rolling up.
    const { iPaid, partnerPaid } = projectSettlementContribution(
      s.direction,
      amount,
      s.recordedByUserId,
      viewerUserId,
    );
    const totalsKey = `${s.contactId}\0${s.currency}`;
    const existing =
      totalsByKey.get(totalsKey) ??
      ({
        contactId: s.contactId,
        currency: s.currency,
        iPaid: 0,
        partnerPaid: 0,
      } satisfies SettlementTotals);
    existing.iPaid += iPaid;
    existing.partnerPaid += partnerPaid;
    totalsByKey.set(totalsKey, existing);

    const month = s.settledDate.slice(0, 7);
    const monthKey = `${s.contactId}\0${s.currency}\0${month}`;
    const monthly =
      monthlyByKey.get(monthKey) ??
      ({
        contactId: s.contactId,
        currency: s.currency,
        iPaid: 0,
        partnerPaid: 0,
        month,
      });
    monthly.iPaid += iPaid;
    monthly.partnerPaid += partnerPaid;
    monthlyByKey.set(monthKey, monthly);
  }

  const rawSettlements: RawSettlementForPayback[] = (settlements as unknown as RawSettlementRow[]).map(
    (s) => ({
      contactId: s.contactId,
      currency: s.currency,
      direction: s.direction,
      amount: num(s.amount) ?? 0,
      settledDate: s.settledDate,
      note: s.notes ?? null,
    }),
  );

  return {
    sharedRows,
    settlementTotals: Array.from(totalsByKey.values()),
    monthlySettlements: Array.from(monthlyByKey.values()),
    rawSettlements,
    partnerContactIds,
    viewerUserId,
    contactsMeta,
  };
}

/**
 * #375 — resolve the active user's `excludeNonPartnerInflows` preference.
 * Falls back to the bundled default when no `cashflow_settings` row exists.
 * Accepts a `?excludeNonPartnerInflows=true|false` query string override so
 * the frontend can preview both views without writing the preference.
 */
async function resolveExcludeNonPartnerInflows(req: Request): Promise<boolean> {
  const override = req.query.excludeNonPartnerInflows;
  if (override === 'true') return true;
  if (override === 'false') return false;
  let userId: number;
  try {
    userId = currentAuth(req).user.id;
  } catch {
    // No auth context (e.g. tests bypassing middleware) — use the default.
    return CASHFLOW_SETTINGS_DEFAULTS.excludeNonPartnerInflows;
  }
  // Deliberately NOT inside the try: a DB failure here must propagate. Falling
  // back to the default would compute fairness under the wrong preference.
  const row = await CashflowSettings.findOne({ where: { userId } });
  if (row) return row.excludeNonPartnerInflows;
  return CASHFLOW_SETTINGS_DEFAULTS.excludeNonPartnerInflows;
}

function currentMonthBoundaries(now: Date): { start: string; nextStart: string } {
  const y = now.getFullYear();
  const m = now.getMonth(); // 0-indexed
  const start = `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const nextDate = new Date(y, m + 1, 1);
  const nextY = nextDate.getFullYear();
  const nextM = nextDate.getMonth();
  const nextStart = `${nextY}-${String(nextM + 1).padStart(2, '0')}-01`;
  return { start, nextStart };
}

/**
 * GET /api/partner/fairness — per-contact fairness summary:
 *   - contacts[]: { contactId, contactName, isPartner, byCurrency[], paybacks[] }
 *   - excludeNonPartnerInflows
 *
 * Query: ?currency, ?dateFrom, ?dateTo — same shape as /api/summary/partner.
 */
router.get('/fairness', async (req, res, next) => {
  try {
    const { sharedRows, settlementTotals, rawSettlements, partnerContactIds, viewerUserId, contactsMeta } =
      await loadSharedTxns(req);
    const excludeNonPartnerInflows = await resolveExcludeNonPartnerInflows(req);
    const { start, nextStart } = currentMonthBoundaries(new Date());
    const contacts = buildFairnessByContact(
      sharedRows, settlementTotals, rawSettlements, start, nextStart,
      { partnerContactIds, excludeNonPartnerInflows, viewerUserId }, contactsMeta,
    );
    res.json({ contacts, excludeNonPartnerInflows });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/partner/monthly — historical fairness trend per (contact, currency, YYYY-MM):
 *   - contacts[]: { contactId, contactName, isPartner, points[] }
 *   - excludeNonPartnerInflows
 *
 * cumulativeBalance runs from the earliest month in the dataset (within the
 * requested date range, if any) — caller can omit dateFrom/dateTo for the
 * lifetime view.
 */
router.get('/monthly', async (req, res, next) => {
  try {
    const { sharedRows, monthlySettlements, partnerContactIds, viewerUserId, contactsMeta } =
      await loadSharedTxns(req);
    const excludeNonPartnerInflows = await resolveExcludeNonPartnerInflows(req);
    const contacts = buildFairnessMonthlyByContact(
      sharedRows, monthlySettlements,
      { partnerContactIds, excludeNonPartnerInflows, viewerUserId }, contactsMeta,
    );
    res.json({ contacts, excludeNonPartnerInflows });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/partner/settlement-recommendation — what should be paid right
 * now to bring the balance to zero, per contact and currency.
 *   - contacts[]: { contactId, contactName, recommendations[] }
 *   - excludeNonPartnerInflows
 *
 * Mirrors the same scope rules as /fairness; in practice callers will hit
 * this without date filters to get a lifetime recommendation.
 */
router.get('/settlement-recommendation', async (req, res, next) => {
  try {
    const { sharedRows, settlementTotals, rawSettlements, partnerContactIds, viewerUserId, contactsMeta } =
      await loadSharedTxns(req);
    const excludeNonPartnerInflows = await resolveExcludeNonPartnerInflows(req);
    const { start, nextStart } = currentMonthBoundaries(new Date());
    const fairnessContacts = buildFairnessByContact(
      sharedRows, settlementTotals, rawSettlements, start, nextStart,
      { partnerContactIds, excludeNonPartnerInflows, viewerUserId }, contactsMeta,
    );
    const contacts = buildSettlementRecommendationByContact(fairnessContacts);
    res.json({ contacts, excludeNonPartnerInflows });
  } catch (e) {
    next(e);
  }
});

export default router;
