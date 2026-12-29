import type { FindOptions } from 'sequelize';
import { fromUnits, num, toUnits } from '../util/numbers';
import { classifyFlow, countsTowardNetSpend } from './classifyTransactionFlow';

/** One raw transaction row, as `FLOW_TOTALS_QUERY` loads it. */
export type FlowTotalsRow = {
  currency: string | null;
  amount: unknown;
  /** Signed like `amount`. */
  businessAmount: unknown;
  txnType: string | null;
  counterpartyRole: string | null;
  merchantRaw: string | null;
  merchantClean: string | null;
  finalCategory: string | null;
  'account.accountType': string | null;
};

/** What the classifier needs to tell spend from money moving; spread into a findAll. */
export const FLOW_TOTALS_QUERY: FindOptions = {
  attributes: [
    'currency', 'amount', 'businessAmount', 'txnType', 'counterpartyRole',
    'merchantRaw', 'merchantClean', 'finalCategory',
  ],
  include: [{ association: 'account', attributes: ['accountType'] }],
  raw: true,
};

export type FlowTotals = {
  /** Consumption, positive. */
  spend: number;
  /** Refunds and rewards, positive. */
  credits: number;
  /** The business part of both, signed as stored: spend is negative. */
  business: number;
};

/**
 * Per-currency totals for the pages that show a plain sum. A sum over raw
 * amounts also adds up transfers, card payments, investments and loans, so these
 * go through the same classifier as the dashboard headline.
 */
export function flowTotalsByCurrency(rows: readonly FlowTotalsRow[]): Map<string, FlowTotals> {
  const units = new Map<string, FlowTotals>();
  for (const row of rows) {
    const currency = (row.currency ?? '').toUpperCase().trim();
    if (!currency) continue;
    const totals = units.get(currency) ?? { spend: 0, credits: 0, business: 0 };
    units.set(currency, totals);
    const amount = num(row.amount) ?? 0;
    const flow = classifyFlow({
      amount,
      txnType: row.txnType,
      accountType: row['account.accountType'],
      merchantRaw: row.merchantRaw,
      merchantClean: row.merchantClean,
      category: row.finalCategory,
      counterpartyRole: row.counterpartyRole,
    });
    if (!countsTowardNetSpend(flow)) continue;
    if (flow === 'spend') totals.spend += toUnits(-amount);
    else totals.credits += toUnits(amount);
    totals.business += toUnits(num(row.businessAmount) ?? 0);
  }
  return new Map([...units].map(([currency, t]) => [currency, {
    spend: fromUnits(t.spend),
    credits: fromUnits(t.credits),
    business: fromUnits(t.business),
  }]));
}
