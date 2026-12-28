import type { Decimal } from '../util/decimal';
import type { CorpTaxReturn } from '../engine/types';
import { persistCarryforwards } from './persistCarryforwards';

export type CorpRollResult = {
  written: Array<{ kind: string; amount: string }>;
};

type CorpBalances = Record<'grip' | 'cda' | 'erdtoh' | 'nerdtoh', Decimal>;

/**
 * The balances a fiscal year closes on, which the next one opens on. Pure: a
 * projection calls this on a what-if return, so it must never write.
 */
export function computeCorpCarryforwards(
  totals: Pick<CorpTaxReturn['totals'], 'gripEnding' | 'cdaEnding' | 'erdtohEnding' | 'nerdtohEnding'>,
): CorpBalances {
  return {
    grip: totals.gripEnding,
    cda: totals.cdaEnding,
    erdtoh: totals.erdtohEnding,
    nerdtoh: totals.nerdtohEnding,
  };
}

/**
 * Roll forward corp carryforwards from fiscal year ending in N to year N+1.
 * Reads CorpTaxReturn.totals (ending balances after dividend refund + additions).
 */
export async function rollCorpCarryforwards(
  entityId: number,
  asOfYear: number,  // typically: fiscalYear.endDate.slice(0, 4) - 0 (year of fiscal year end)
  ret: CorpTaxReturn,
): Promise<CorpRollResult> {
  const balances = computeCorpCarryforwards(ret.totals);
  await persistCarryforwards(entityId, asOfYear, balances);
  return {
    written: Object.entries(balances).map(([kind, amount]) => ({ kind, amount: amount.toFixed(4) })),
  };
}
