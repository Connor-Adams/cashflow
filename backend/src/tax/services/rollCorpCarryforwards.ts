import type { Decimal } from '../util/decimal';
import type { CorpTaxReturn } from '../engine/types';
import { persistCarryforwards } from './persistCarryforwards';

export type CorpRollResult = {
  written: Array<{ kind: string; amount: string }>;
};

type CorpBalances = Record<
  'grip' | 'cda' | 'erdtoh' | 'nerdtoh' | 'non_cap_loss' | 'cap_loss', Decimal
>;

type ClosingTotals = Pick<CorpTaxReturn['totals'],
  'gripEnding' | 'cdaEnding' | 'erdtohEnding' | 'nerdtohEnding'
  | 'nonCapLossEnding' | 'netCapitalLossEnding'>;

/**
 * The balances a fiscal year closes on, which the next one opens on. Pure: a
 * projection calls this on a what-if return, so it must never write.
 */
export function computeCorpCarryforwards(totals: ClosingTotals): CorpBalances {
  return {
    grip: totals.gripEnding,
    cda: totals.cdaEnding,
    erdtoh: totals.erdtohEnding,
    nerdtoh: totals.nerdtohEnding,
    non_cap_loss: totals.nonCapLossEnding,
    cap_loss: totals.netCapitalLossEnding,
  };
}

/**
 * Roll forward a corporation's closing balances to its next fiscal year.
 *
 * `asOfYear` is the year the closing fiscal year STARTED in: the next one starts
 * a year later, and buildCorpFacts reads the row for the year before its start.
 */
export async function rollCorpCarryforwards(
  entityId: number,
  asOfYear: number,
  ret: CorpTaxReturn,
): Promise<CorpRollResult> {
  const balances = computeCorpCarryforwards(ret.totals);
  const written = await persistCarryforwards(entityId, asOfYear, balances);
  return {
    written: Object.entries(balances)
      .filter(([kind]) => written.has(kind))
      .map(([kind, amount]) => ({ kind, amount: amount.toFixed(4) })),
  };
}
