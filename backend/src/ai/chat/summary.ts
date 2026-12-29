/**
 * The figures behind `get_summary`. They come from the aggregators the pages
 * use, never from a SUM of our own: a card payment, a transfer and a paycheck
 * are all amounts, and only the flow classification tells them from spending.
 * Every row belongs to one currency.
 */
import { Account, Transaction } from '../../models';
import { visibleAccountWhere } from '../../auth/scope';
import {
  aggregateDashboard,
  type AccountRow,
  type DashboardAggregates,
  type SummaryTxnRow,
} from '../../summary/aggregateDashboard';
import { loadItemAllocationContext } from '../../summary/loadItemAllocations';
import { loadPartnerBalance } from '../../summary/partnerBalance';
import { PERIOD_FIELDS, parseFilter, scopeRequest, transactionWhere, type ChatScope } from './transactionFilter';

type Summarize = (period: Record<string, unknown>, ctx: ChatScope) => Promise<Record<string, unknown>>;

export const SUMMARY_SCOPES: Record<string, Summarize> = {
  dashboard: async (period, ctx) => ({
    by_currency: Array.from((await loadDashboard(period, ctx)).metricsByCurrency.values(), (m) => ({
      currency: m.currency,
      ...spendFigures(m),
      total_payments: m.totalPayments,
      transaction_count: m.transactionCount,
    })),
  }),

  monthly: async (period, ctx) => ({
    by_month: Array.from((await loadDashboard(period, ctx)).monthlyByCurrency.values(), (m) => ({
      month: m.month,
      currency: m.currency,
      ...spendFigures(m),
      total_payments: m.totalPayments,
    })).sort((a, b) => a.month.localeCompare(b.month) || a.currency.localeCompare(b.currency)),
  }),

  business: async (period, ctx) => ({
    by_currency: [...(await loadDashboard(period, ctx)).netSpendByBusiness.values()]
      .filter((b) => b.business)
      .map((b) => ({ currency: b.currency, ...spendFigures({ ...b, totalIncome: b.income }) })),
  }),

  partner: async (period, ctx) => {
    const f = parseFilter(period, PERIOD_FIELDS);
    const { byCurrency, unmatchedSettlements } = await loadPartnerBalance(scopeRequest(ctx), {
      dateFrom: f.date_from as string | undefined,
      dateTo: f.date_to as string | undefined,
      currency: f.currency as string | undefined,
    });
    return {
      balances: byCurrency
        // The loader also returns the rows that are nobody's but mine.
        .filter((r) => r.ownershipContactId != null || Math.abs(r.net) >= 0.005)
        .map((r) => ({
          partner: r.contactName,
          currency: r.currency,
          partner_share_of_spend: cents(r.rawNet),
          settled: cents(r.settledAmount),
          balance: cents(r.net),
          direction: r.direction,
        })),
      unmatched_settlements: unmatchedSettlements.map((s) => ({
        partner: s.contactName,
        currency: s.currency,
        i_paid: cents(s.iPaid),
        partner_paid: cents(s.partnerPaid),
      })),
    };
  },
};

function spendFigures(m: {
  totalSpend: number;
  totalCredits: number;
  netSpend: number;
  totalIncome: number;
}): Record<string, number> {
  return {
    total_spend: m.totalSpend,
    total_credits: m.totalCredits,
    net_spend: m.netSpend,
    total_income: m.totalIncome,
  };
}

function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

/** The same rows, accounts and item allocations as GET /api/summary/dashboard. */
async function loadDashboard(period: Record<string, unknown>, ctx: ChatScope): Promise<DashboardAggregates> {
  const [rows, accounts] = await Promise.all([
    Transaction.findAll({
      where: transactionWhere(period, ctx, PERIOD_FIELDS),
      attributes: [
        'id',
        'accountId',
        'date',
        'currency',
        'finalCategory',
        'finalBusiness',
        'finalSplitType',
        'merchantRaw',
        'merchantClean',
        'merchantCanonical',
        'amount',
        'businessAmount',
        'reviewFlag',
        'txnType',
        'linkedTransactionId',
        'counterpartyRole',
      ],
      order: [['id', 'ASC']],
      raw: true,
    }) as unknown as Promise<SummaryTxnRow[]>,
    Account.findAll({
      where: visibleAccountWhere(scopeRequest(ctx)),
      attributes: ['id', 'name', 'shortCode', 'accountType'],
      raw: true,
    }) as unknown as Promise<AccountRow[]>,
  ]);
  return aggregateDashboard(
    rows,
    new Map(accounts.map((a) => [a.id, a])),
    await loadItemAllocationContext(rows.map((r) => r.id)),
  );
}
