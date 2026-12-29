import { ensureFxRate } from '../fx/bankOfCanada';
import { FxRate } from '../models/FxRate';

export type RateToCad = { rate: number; ratedDate: string };
export type RatesToCad = ReadonlyMap<string, RateToCad>;

/**
 * The rate to CAD of each currency on `asOf`. When the Bank of Canada cannot be
 * reached, the newest stored rate is used however old it is, with its own date. A
 * currency with no rate at all is left out: callers must not value it at parity.
 */
export async function loadRatesToCad(currencies: Iterable<string>, asOf: string): Promise<Map<string, RateToCad>> {
  const rates = new Map<string, RateToCad>();
  for (const currency of new Set(currencies)) {
    const current = await ensureFxRate(currency, 'CAD', asOf);
    if (current) {
      rates.set(currency, { rate: Number(current.rate), ratedDate: current.ratedDate });
      continue;
    }
    const newest = await FxRate.findOne({
      where: { fromCurrency: currency, toCurrency: 'CAD' },
      order: [['ratedDate', 'DESC']],
    });
    if (newest) rates.set(currency, { rate: Number(newest.rate), ratedDate: newest.ratedDate });
  }
  return rates;
}

/** `amount` in another currency, through CAD. Null when a rate it needs is missing. */
export function exchange(amount: number, from: string, to: string, rates: RatesToCad): number | null {
  if (from === to) return amount;
  const fromRate = from === 'CAD' ? 1 : rates.get(from)?.rate;
  const toRate = to === 'CAD' ? 1 : rates.get(to)?.rate;
  return fromRate && toRate ? (amount * fromRate) / toRate : null;
}
