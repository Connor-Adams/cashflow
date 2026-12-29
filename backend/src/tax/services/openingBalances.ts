/**
 * Contribution room from before the imported history.
 *
 * RRSP room builds up from a person's first job, so the app cannot work it out
 * from the years it holds. The CRA prints the real figure on every notice of
 * assessment; these functions store it and carry it into the years after.
 */
import { Carryforward, sequelize } from '../../models';
import { buildPersonalFacts } from '../builders/buildPersonalFacts';
import { RateTableMissingError, ratesFor, supportedYears } from '../engine/brackets';
import { buildT1 } from '../engine/t1';
import { parseSlipAmount } from '../util/parseSlipAmount';
import { rollPersonalCarryforwards } from './rollPersonalCarryforwards';

const OPENING_BALANCE_KINDS = ['rrsp_room', 'fhsa_room', 'fhsa_lifetime_contribs'] as const;
type OpeningBalanceKind = (typeof OPENING_BALANCE_KINDS)[number];

export interface OpeningBalances {
  asOfYear: number;
  /** Amounts as plain decimal strings. Only the balances the user filled in. */
  balances: Partial<Record<OpeningBalanceKind, string>>;
}

/** The column holds ten digits before the decimal point. */
const AMOUNT_LIMIT = 1e10;

/** Personal tax years end in December, so last year is the latest finished one. */
const lastFinishedYear = (now: Date): number => now.getFullYear() - 1;

/** Check what the user typed, before any of it is stored. */
export function parseOpeningBalances(
  body: Record<string, unknown>,
  now = new Date(),
): { value: OpeningBalances } | { error: string } {
  const asOfYear = Number(body.asOfYear);
  // The year after must have tax rates, or the balance could not be used.
  const first = supportedYears()[0] - 1;
  const last = lastFinishedYear(now);
  if (!Number.isInteger(asOfYear) || asOfYear < first || asOfYear > last) {
    return { error: `The tax year must be between ${first} and ${last}.` };
  }
  const typed = (body.balances ?? {}) as Record<string, unknown>;
  const balances: OpeningBalances['balances'] = {};
  for (const kind of OPENING_BALANCE_KINDS) {
    if (typed[kind] === undefined) continue;
    const amount = parseSlipAmount(typed[kind]);
    if (!amount || amount.lessThan(0) || amount.greaterThanOrEqualTo(AMOUNT_LIMIT)) {
      return { error: `"${String(typed[kind])}" is not an amount.` };
    }
    balances[kind] = amount.toFixed(4);
  }
  if (Object.keys(balances).length === 0) return { error: 'Enter at least one balance.' };
  return { value: { asOfYear, balances } };
}

/**
 * Store the balances and carry them forward. Returns the last year carried to.
 *
 * The entered year is closed too. The roll keeps what was entered, and without it
 * the balances left blank would be missing for the next year, which reads them
 * as zero.
 */
export async function saveOpeningBalances(
  entityId: number,
  { asOfYear, balances }: OpeningBalances,
  now = new Date(),
): Promise<number> {
  await sequelize.transaction(async (transaction) => {
    for (const [kind, amount] of Object.entries(balances)) {
      await Carryforward.upsert(
        { entityId, kind, asOfYear, amount, source: 'entered' } as never,
        { transaction },
      );
    }
  });
  return carryForward(entityId, asOfYear, now);
}

/**
 * Take back a year's entered balances, for one typed in under the wrong year.
 * The year is worked out from the imported history again. Returns false when
 * nothing was entered for it.
 */
export async function removeOpeningBalances(
  entityId: number,
  asOfYear: number,
  now = new Date(),
): Promise<boolean> {
  // Only the kinds the form takes: anything else could not be entered again.
  const removed = await Carryforward.destroy({
    where: { entityId, asOfYear, source: 'entered', kind: [...OPENING_BALANCE_KINDS] },
  });
  if (removed === 0) return false;
  await carryForward(entityId, asOfYear, now);
  return true;
}

/**
 * Close each year from `fromYear` to the last finished one again. Balances
 * already stored for those years were worked out from the old opening one. The
 * year before the first tax rates can be entered but not closed, so it is skipped.
 */
async function carryForward(entityId: number, fromYear: number, now: Date): Promise<number> {
  let through = fromYear;
  const first = Math.max(fromYear, supportedYears()[0]);
  for (let year = first; year <= lastFinishedYear(now); year += 1) {
    try {
      const rates = ratesFor(year);
      // One at a time: each year opens on the balances the one before closed on.
      const facts = await buildPersonalFacts(entityId, year);
      await rollPersonalCarryforwards(entityId, year, buildT1(facts, rates), facts, rates);
    } catch (err) {
      // Closing a year needs the next one's rates, which arrive a little late
      // every January. The years already closed stand.
      if (err instanceof RateTableMissingError) break;
      throw err;
    }
    through = year;
  }
  return through;
}
