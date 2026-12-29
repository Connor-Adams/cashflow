import type { InvestmentActivity } from '../models/InvestmentActivity';
import { tradeCash } from './acb';

/**
 * What counts as money moving in or out of the portfolio that daily snapshots
 * measure.
 *
 * Snapshots value SECURITIES ONLY. They leave cash out because the ledger cannot
 * give a reliable cash balance: several importers never record deposits and
 * withdrawals as investment activity. A flow is therefore recognised where money
 * crosses between cash and securities, on the day of the trade:
 *
 *  - buy: inflow of what was paid, commission included. Where the money came
 *    from (a deposit that day, a deposit last month, a sale) does not matter.
 *  - sell: outflow of what was received, net of commission. Both are the
 *    activity's amount, which already has the commission in it (`tradeCash`).
 *  - cash income from a holding (dividend, interest, return of capital):
 *    outflow. The holding earned it, so it stays in the return after it is paid.
 *  - fee or withholding tax charged against a holding: inflow that buys nothing,
 *    so it lowers the return.
 *  - reinvested dividend: income and purchase cancel out, so no flow. If the
 *    dividend also has its own row, that row is the outflow and this one is an
 *    ordinary purchase.
 *  - in-kind transfer: the market value of the shares that moved. The ticket
 *    amount is a book cost and says nothing about what the shares are worth.
 *  - deposits, withdrawals and account-level fees or interest: not flows. They
 *    move cash, which is not measured.
 */
export interface SecurityFlowContext {
  /** Signed change in units this activity made to the position. */
  unitsMoved: number;
  /** Converts at the day's rate; null when the currency has no rate. */
  toCad: (amount: number, currency: string) => number | null;
  /** What `units` of this security are worth in CAD today; null when unpriced. */
  marketValueCad: (units: number) => number | null;
  /** The dividend behind this reinvestment has its own row (see above). */
  dividendRecorded: boolean;
}

/** Signed CAD flow of one activity: positive when money goes into securities. */
export function securityFlowCad(activity: InvestmentActivity, ctx: SecurityFlowContext): number {
  const amount = Number(activity.amount ?? 0);
  const cad = (value: number): number => ctx.toCad(value, activity.currency) ?? 0;
  // A trade with no usable amount falls back to what the units are worth, so a
  // gap in the import does not turn the whole trade into a gain or a loss.
  const traded = (cash: number): number => {
    const paid = amount === 0 ? null : ctx.toCad(cash, activity.currency);
    return paid ?? ctx.marketValueCad(ctx.unitsMoved) ?? 0;
  };

  switch (activity.activityType) {
    case 'buy':
      return traded(tradeCash(amount));
    case 'sell':
      return traded(-tradeCash(amount));
    case 'reinvestment':
      return ctx.dividendRecorded ? traded(Math.abs(amount)) : 0;
    case 'transfer':
    case 'transfer_in':
    case 'transfer_out':
      if (ctx.unitsMoved === 0) return 0;
      return ctx.marketValueCad(ctx.unitsMoved) ?? cad(Math.sign(ctx.unitsMoved) * Math.abs(amount));
    case 'dividend':
    case 'interest':
      return -cad(amount);
    case 'return_of_capital':
      return -cad(Math.abs(amount));
    case 'fee':
      return cad(Math.abs(amount));
    default:
      return 0;
  }
}

/**
 * Ids of the reinvestments whose dividend also has its own row in the same
 * account, within `windowDays`. Greedy 1:1, so one dividend row cannot cover two
 * reinvestments. Same pairing the tax builder uses (buildPersonalFacts.ts).
 */
export function reinvestmentsWithDividendRow(
  activities: InvestmentActivity[],
  windowDays: number,
): Set<number> {
  const paired = new Set<number>();
  const usedDividends = new Set<number>();
  const dividends = activities.filter((a) => a.activityType === 'dividend');
  for (const reinvestment of activities) {
    if (reinvestment.activityType !== 'reinvestment') continue;
    const match = dividends.find((d) =>
      !usedDividends.has(d.id)
      && d.accountId === reinvestment.accountId
      && d.securityId === reinvestment.securityId
      && Math.abs(Date.parse(d.tradeDate) - Date.parse(reinvestment.tradeDate)) <= windowDays * 86_400_000);
    if (!match) continue;
    usedDividends.add(match.id);
    paired.add(reinvestment.id);
  }
  return paired;
}
