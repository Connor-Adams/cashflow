import type { PdfLine } from './types';
import type { NormalizedHoldingSnapshot } from '../statementTypes';

/**
 * Positions and closing cash of a Wealthsimple brokerage statement.
 *
 * The app reads a position missing from an account's newest snapshot as sold
 * (portfolio/latestHoldings.ts), so what comes out of here has to be the whole
 * account: every position, priced or not, plus cash. The statement prints a
 * "Total Portfolio" to check that against, and a table that misses it is
 * reported and not stored.
 */

export type Holding = Omit<NormalizedHoldingSnapshot, 'sourceRowFingerprint'>;

const TICKER_RE = /^[A-Z][A-Z0-9.]{0,9}$/;
// A money cell: optional $, optional leading -, digits w/ commas, optional
// decimals, optional trailing " CAD"/" USD".
export const MONEY_CELL_RE = /^\$?-?[\d,]+(?:\.\d+)?(?:\s*(?:CAD|USD))?$/;

/** Strip $, commas, currency suffix, spaces → Number. */
export function num(s: string): number {
  return Number(s.replace(/[$,]/g, '').replace(/\s*(?:CAD|USD)\s*$/i, '').trim());
}

export function tokenize(text: string): string[] {
  return text
    .trim()
    .split(/\s{2,}/)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** Currency suffix on a money cell, e.g. "$20.00 USD" → "USD"; else null. */
function cellCurrency(cell: string): string | null {
  const m = /\b(CAD|USD)\b/.exec(cell);
  return m ? m[1] : null;
}

const SECTION_RE = /^(?:Portfolio (?:Equities|Assets)|Crypto Portfolio)\b/i;
const SECTION_END_RE = /^Activity\b|Current period|Stock Lending|STATEMENT NOTES/i;
// A long price runs into the value column with one space between them.
const JOINED_MONEY_RE = /(\$[\d,]+\.\d+(?: (?:CAD|USD))?) (?=\$)/g;
/** Printed for the price and value of a security that has stopped trading. */
const NO_PRICE = 'N/A';

const isValueCell = (cell: string): boolean => cell === NO_PRICE || MONEY_CELL_RE.test(cell);
const valueOrNull = (cell: string): number | null => (cell === NO_PRICE ? null : num(cell));

type PositionRow = {
  name: string;
  symbol: string;
  quantity: number;
  /** Price, market value and book cost, as printed. */
  cells: [price: string, value: string, cost: string];
};

/**
 * One table row, read from the right: the number of quantity columns varies
 * (3 for self-directed, 2 for managed), so the last three cells are price,
 * market value and book cost, and the first numeric column is the total held.
 */
function readPosition(text: string, nextLine: string): PositionRow | null {
  const cols = tokenize(text.replace(JOINED_MONEY_RE, '$1   '));
  if (cols.length < 6 || !TICKER_RE.test(cols[1])) return null;
  const [price, value, cost] = cols.slice(-3);
  if (![price, value, cost].every(isValueCell)) return null;
  return {
    // A footnote marker takes the name's place and pushes the name down a line.
    name: /^\d+$/.test(cols[0]) ? nextLine : cols[0],
    symbol: cols[1],
    quantity: num(cols[2]),
    cells: [price, value, cost],
  };
}

type PositionContext = {
  statementDate: string;
  accountCurrency: string;
  /** Currency of the "Canadian Equities" / "US Equities" block the row is in. */
  sectionCurrency: string;
  crypto: boolean;
  /** Value and cost are printed in the account's currency, whatever the price is in. */
  valuesConverted: boolean;
};

function toHolding(row: PositionRow, ctx: PositionContext): Holding {
  const [priceCell, valueCell, costCell] = row.cells;
  const priceCurrency = cellCurrency(priceCell) ?? (ctx.crypto ? 'USD' : ctx.sectionCurrency);
  const currency = ctx.valuesConverted ? ctx.accountCurrency : priceCurrency;
  const marketValue = valueOrNull(valueCell);
  // `price` is kept in the row's currency, so a converted row takes it from the value.
  const perUnit =
    marketValue !== null && row.quantity > 0 ? Number((marketValue / row.quantity).toFixed(8)) : null;
  return {
    statementDate: ctx.statementDate,
    security: {
      symbol: row.symbol,
      name: row.name,
      assetType: ctx.crypto ? 'cryptocurrency' : null,
      currency: ctx.crypto ? ctx.accountCurrency : priceCurrency,
    },
    quantity: row.quantity,
    price: currency === priceCurrency ? valueOrNull(priceCell) : perUnit,
    marketValue,
    costBasis: valueOrNull(costCell),
    unrealizedGainLoss: null,
    currency,
    sourceReference: null,
  };
}

function parsePositions(lines: PdfLine[], statementDate: string, accountCurrency: string): Holding[] {
  const out: Holding[] = [];
  const valuesConverted = lines.some((l) => /convert your month-end Market Value to CAD/i.test(l.text));
  let section: { crypto: boolean } | null = null;
  let sectionCurrency = accountCurrency;
  for (const [i, line] of lines.entries()) {
    const text = line.text.trim();
    if (SECTION_RE.test(text)) {
      section = { crypto: /^Crypto/i.test(text) };
      continue;
    }
    if (!section) continue;
    if (SECTION_END_RE.test(text)) break;
    if (/^(US|United States)\s+Equities/i.test(text)) sectionCurrency = 'USD';
    if (/^Canadian\s+Equities/i.test(text)) sectionCurrency = 'CAD';
    const row = readPosition(text, lines[i + 1]?.text.trim() ?? '');
    if (!row) continue;
    out.push(toHolding(row, { statementDate, accountCurrency, sectionCurrency, valuesConverted, ...section }));
  }
  return out;
}

/**
 * The closing cash balance per currency, or null when the statement prints
 * none. An account that can hold both currencies prints three columns —
 * combined, CAD, USD — and the first is the other two added up.
 */
function parseClosingCash(lines: PdfLine[], accountCurrency: string): Record<string, number> | null {
  const line = lines.find((l) => /^\s*Closing Cash Balance\s/i.test(l.text));
  if (!line) return null;
  const cells = tokenize(line.text).slice(1);
  if (cells.length >= 3 && cells.slice(0, 3).every((c) => MONEY_CELL_RE.test(c))) {
    return { CAD: num(cells[1]), USD: num(cells[2]) };
  }
  return cells[0] && MONEY_CELL_RE.test(cells[0]) ? { [accountCurrency]: num(cells[0]) } : null;
}

/**
 * Cash in the shape the holdings report gives it (wealthsimpleHoldingsParse.ts):
 * the currency code as symbol and name, one unit per dollar. Same shape, same
 * security row.
 */
function cashHolding(currency: string, amount: number, statementDate: string): Holding {
  return {
    statementDate,
    security: { symbol: currency, name: currency, assetType: 'currency', currency },
    quantity: amount,
    price: 1,
    marketValue: amount,
    costBasis: amount,
    unrealizedGainLoss: 0,
    currency,
    sourceReference: null,
  };
}

/** The printed total and the USD rate it was converted at. */
function printedTotal(lines: PdfLine[]): { total: number | null; usdRate: number | null } {
  let total: number | null = null;
  let usdRate: number | null = null;
  for (const { text } of lines) {
    const totalMatch = /^\s*Total Portfolio\s+(\$[\d,]+\.\d{2})/.exec(text);
    if (totalMatch && total === null) total = num(totalMatch[1]);
    const rateMatch = /to convert your month-end .+ to CAD is: \$1 ?USD = \$([\d.]+) ?CAD/.exec(text);
    if (rateMatch && usdRate === null) usdRate = Number(rateMatch[1]);
  }
  return { total, usdRate };
}

/** What is wrong with `holdings` against the printed total, or null. */
function totalMismatch(holdings: Holding[], lines: PdfLine[], accountCurrency: string): string | null {
  const { total, usdRate } = printedTotal(lines);
  if (total === null) return null;
  let sum = 0;
  for (const h of holdings) {
    const rate = h.currency === accountCurrency ? 1 : usdRate;
    // Nothing to convert with, so nothing to compare.
    if (rate === null) return null;
    sum += (h.marketValue ?? 0) * rate;
  }
  // Every value is rounded to the cent on its own.
  if (Math.abs(sum - total) <= 0.01 * (holdings.length + 1)) return null;
  return `holdings add up to ${sum.toFixed(2)} but the statement's total is ${total.toFixed(2)}; holdings not imported`;
}

export function parseWsHoldings(
  lines: PdfLine[],
  statementDate: string,
  accountCurrency: string,
): { holdings: Holding[]; warnings: string[] } {
  const holdings = parsePositions(lines, statementDate, accountCurrency);
  const cash = parseClosingCash(lines, accountCurrency);
  for (const [currency, amount] of Object.entries(cash ?? {})) {
    if (amount !== 0) holdings.push(cashHolding(currency, amount, statementDate));
  }
  // An emptied account would otherwise leave no snapshot, and the last one with
  // positions in it would stay the newest.
  if (cash && holdings.length === 0) holdings.push(cashHolding(accountCurrency, 0, statementDate));

  const mismatch = totalMismatch(holdings, lines, accountCurrency);
  return mismatch
    ? { holdings: [], warnings: [`WS brokerage: ${mismatch}`] }
    : { holdings, warnings: [] };
}
