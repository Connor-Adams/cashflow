import { D, Decimal } from '../util/decimal';
import type { Bracket, RateTable } from './types';
import { RATES_2024 } from '../data/rates-2024';
import { RATES_2025 } from '../data/rates-2025';
import { RATES_2026 } from '../data/rates-2026';
import { RATES_2027 } from '../data/rates-2027';

/** Fixed by adding `backend/src/tax/data/rates-<year>.ts` to `RATE_TABLES`. */
export class RateTableMissingError extends Error {
  /** Read by the terminal error handler, so the message reaches the client. */
  // fallow-ignore-next-line unused-class-member
  readonly status = 409;
  constructor(year: number) {
    super(`No tax rates for ${year} yet, so tax for that year cannot be calculated.`);
    this.name = 'RateTableMissingError';
  }
}

/**
 * Exported so `engineVersion.ts` can fold every encoded constant into the cache
 * fingerprint. Treat as immutable — the fingerprint is memoised on first use.
 */
export const RATE_TABLES: Record<number, RateTable> = {
  2024: RATES_2024,
  2025: RATES_2025,
  2026: RATES_2026,
  // 2027 is a PROJECTION (2026 indexed by an assumed factor) so multi-year
  // scenario chains can roll forward past the last published year. See
  // rates-2027.ts before trusting any 2027 number.
  2027: RATES_2027,
};

export function ratesFor(year: number): RateTable {
  const t = RATE_TABLES[year];
  if (!t) throw new RateTableMissingError(year);
  return t;
}

export function supportedYears(): number[] {
  return Object.keys(RATE_TABLES).map(Number).sort((a, b) => a - b);
}

export function applyBrackets(taxableIncome: Decimal, brackets: Bracket[]): Decimal {
  let remaining = taxableIncome;
  let lowerBound = D('0');
  let tax = D('0');
  for (const b of brackets) {
    if (remaining.lessThanOrEqualTo(0)) break;
    const slice = b.upTo === null ? remaining : Decimal.min(remaining, b.upTo.minus(lowerBound));
    tax = tax.plus(slice.times(b.rate));
    remaining = remaining.minus(slice);
    lowerBound = b.upTo ?? lowerBound;
  }
  return tax;
}
