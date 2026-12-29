import type { Request } from 'express';
import { Op, type WhereOptions } from 'sequelize';
import { sequelize, Contact, PartnerSettlement, Transaction } from '../models';
import { householdWhere, visibleTransactionWhere } from '../auth/scope';
import { num } from '../util/numbers';
import {
  applySettlements,
  attributeSplitContact,
  resolveSolePartnerId,
  summarizeSettlements,
  type PartnerSettlementResult,
  type RawPartnerRow,
  type RawSettlementRow,
} from './partnerMath';
import { selectBalanceRows } from './partnerFairness';

export type PartnerBalanceFilters = {
  /** Inclusive lower bound on transaction date and settlement settledDate. */
  dateFrom?: string;
  /** Inclusive upper bound on transaction date and settlement settledDate. */
  dateTo?: string;
  /** ISO currency code; restricts both transactions and settlements. */
  currency?: string;
};

/**
 * The household's partner balance: split spend grouped per
 * (currency, ownershipType, ownershipContactId), attributed and netted against
 * settlements by `partnerMath.applySettlements`. A direct bank transfer that
 * counts (`partnerFairness.selectBalanceRows`) settles the same way a recorded
 * settlement does.
 *
 * This is the single loader behind the Reports partner card
 * (`GET /api/summary/partner`), the AI `partner_balance` answer and the
 * settlement insight, so they can never disagree on attribution (an unstamped
 * split belongs to the sole partner), on which payments count, or on settlement
 * matching (an unmatched settlement is surfaced in `unmatchedSettlements`,
 * never folded into a balance). A contact it lists owes what Partner Fairness
 * says they owe.
 */
export async function loadPartnerBalance(
  req: Request,
  filters: PartnerBalanceFilters = {},
): Promise<PartnerSettlementResult> {
  return loadPartnerBalanceInScope(
    { transactions: visibleTransactionWhere(req), household: householdWhere(req) },
    filters,
  );
}

/** {@link loadPartnerBalance} for callers with no request, e.g. scheduled jobs. */
export async function loadPartnerBalanceInScope(
  scope: { transactions: WhereOptions; household: WhereOptions },
  filters: PartnerBalanceFilters = {},
): Promise<PartnerSettlementResult> {
  const txnWhere: Record<string, unknown> = { ...scope.transactions };
  // The settledDate window mirrors the transaction date window so closing out
  // an old debt outside the range doesn't leak into a narrow report.
  const settlementWhere: Record<string, unknown> = { ...scope.household };
  if (filters.dateFrom || filters.dateTo) {
    const dateCond: { [Op.gte]?: string; [Op.lte]?: string } = {};
    if (filters.dateFrom) dateCond[Op.gte] = filters.dateFrom;
    if (filters.dateTo) dateCond[Op.lte] = filters.dateTo;
    txnWhere.date = dateCond;
    settlementWhere.settledDate = dateCond;
  }
  if (filters.currency) {
    const currency = filters.currency.toUpperCase().slice(0, 3);
    txnWhere.currency = currency;
    settlementWhere.currency = currency;
  }

  const [rows, contacts, settlementRows, transferRows] = await Promise.all([
    Transaction.findAll({
      where: txnWhere,
      attributes: [
        'currency',
        'ownershipType',
        'ownershipContactId',
        [sequelize.fn('SUM', sequelize.col('my_share_amount')), 'sumMy'],
        [sequelize.fn('SUM', sequelize.col('partner_share_amount')), 'sumPartner'],
      ],
      group: ['currency', 'ownershipType', 'ownershipContactId'],
      raw: true,
    }),
    Contact.findAll({
      where: scope.household,
      attributes: ['id', 'name', 'isPartner', 'loanDefault'],
      raw: true,
    }),
    PartnerSettlement.findAll({
      where: settlementWhere,
      attributes: ['contactId', 'currency', 'direction', 'amount'],
      raw: true,
    }),
    Transaction.findAll({
      where: {
        [Op.and]: [txnWhere, { partnerShareAmount: 0, counterpartyContactId: { [Op.ne]: null } }],
      },
      attributes: ['id', 'currency', 'amount', 'merchantRaw', 'counterpartyContactId', 'counterpartyRole'],
      raw: true,
    }),
  ]);

  type PartnerRow = {
    currency: string;
    ownershipType: string;
    ownershipContactId: number | null;
    sumMy: unknown;
    sumPartner: unknown;
  };
  type ContactRow = {
    id: number;
    name: string;
    isPartner: boolean | number;
    loanDefault: boolean | number | null;
  };
  const typedContacts = contacts as unknown as ContactRow[];
  const contactNames = new Map(typedContacts.map((c) => [c.id, c.name]));
  const partnerIds = typedContacts.filter((c) => Boolean(c.isPartner)).map((c) => c.id);
  const solePartnerId = resolveSolePartnerId(partnerIds);

  const rawRows: RawPartnerRow[] = (rows as unknown as PartnerRow[]).map((r) => ({
    currency: r.currency,
    ownershipType: r.ownershipType,
    ownershipContactId: r.ownershipContactId,
    contactName:
      r.ownershipContactId != null ? contactNames.get(r.ownershipContactId) ?? null : null,
    sumMy: num(r.sumMy),
    sumPartner: num(r.sumPartner),
  }));

  const payments = selectBalanceRows(
    transferRows.map((t) => ({
      txnId: t.id,
      currency: t.currency,
      amount: num(t.amount) ?? 0,
      partnerShare: 0,
      counterpartyContactId: t.counterpartyContactId,
      counterpartyRole: t.counterpartyRole,
      merchantRaw: t.merchantRaw,
    })),
    new Map(
      typedContacts.map((c) => [
        c.id,
        { isPartner: Boolean(c.isPartner), loanDefault: Boolean(c.loanDefault) },
      ]),
    ),
  );
  const { partnerOnlyRows, settlements } = settleWithTransfers(rawRows, payments, {
    solePartnerId,
    partnerIds: new Set(partnerIds),
  });

  return applySettlements(
    [...rawRows, ...partnerOnlyRows],
    summarizeSettlements([
      ...(settlementRows as unknown as RawSettlementRow[]),
      ...settlements,
    ]),
    { solePartnerId, contactNames },
  );
}

/**
 * Turn the direct transfers that count into settlements of the balances listed.
 *
 * With no split to settle, a non-partner's transfers are a plain loan and stay
 * on the People page. A partner's still move their balance, so `partnerOnlyRows`
 * gives them an empty row to land on.
 */
function settleWithTransfers(
  rawRows: readonly RawPartnerRow[],
  payments: ReadonlyArray<{ counterpartyContactId: number | null; currency: string; amount: number }>,
  { solePartnerId, partnerIds }: { solePartnerId: number | null; partnerIds: ReadonlySet<number> },
): { partnerOnlyRows: RawPartnerRow[]; settlements: RawSettlementRow[] } {
  const keyOf = (contactId: number | null, currency: string) => `${contactId}\0${currency}`;
  const listed = new Set(
    rawRows
      .filter((r) => r.ownershipType !== 'me' || r.sumPartner)
      .map((r) => keyOf(attributeSplitContact(r, solePartnerId), r.currency)),
  );
  const partnerOnlyRows: RawPartnerRow[] = [];
  const settlements: RawSettlementRow[] = [];
  for (const { counterpartyContactId: contactId, currency, amount } of payments) {
    if (contactId == null) continue;
    if (!listed.has(keyOf(contactId, currency))) {
      if (!partnerIds.has(contactId)) continue;
      listed.add(keyOf(contactId, currency));
      partnerOnlyRows.push({
        currency,
        ownershipType: 'partner',
        ownershipContactId: contactId,
        contactName: null,
        sumMy: 0,
        sumPartner: 0,
      });
    }
    settlements.push({
      contactId,
      currency,
      direction: amount > 0 ? 'partner_paid_me' : 'i_paid_partner',
      amount: Math.abs(amount),
    });
  }
  return { partnerOnlyRows, settlements };
}
