import type { PdfLine, PdfParser, PdfParseResult, PdfStatementHeader } from './types';
import { normalizeMerchant } from '../normalizeMerchant';
import { MONTHS_SHORT, parseLongDate, parseMoney, toIso, type Period } from './dateHelpers';
import type { NormalizedHoldingSnapshot, NormalizedInvestmentActivity } from '../statementTypes';

/**
 * RBC investment statement parser — handles both:
 *   - Tax-Free Savings Account (TFSA, savings-deposit-only)
 *   - Registered Disability Savings Plan (RDSP, mutual funds + activity)
 *
 * Layout markers:
 *   Title:        "Your investment statement"
 *   Period:       "January 1, 2025 to December 31, 2025"
 *   Account:      "Your account number  435516430" (TFSA: label + digits on
 *                 same line), OR label on one line and "468184346  ..." on the
 *                 next (RDSP: label sits next to "Your branch" in a header row).
 *   Product:      "Tax-Free Savings Account" OR "Registered Disability Savings Plan"
 *
 * RDSP emits 3 array types:
 *   - transactions (cash side, from "Your savings deposit activity"; usually empty)
 *   - investmentActivities (from "Your investment activity with Royal Mutual Funds Inc.")
 *   - holdings (from "Your investment details with Royal Mutual Funds Inc.")
 *
 * TFSA emits ~empty arrays (Opening Balance = Closing Balance, no real activity).
 */

const ACCOUNT_RE = /Your account number\s+(\d{7,12})/;
const ACCOUNT_LABEL_RE = /Your account number/i;
const ACCOUNT_DIGITS_RE = /^\s*(\d{7,12})\b/;
const PERIOD_HEADER_RE = /^([A-Z][a-z]+\s+\d{1,2},\s+\d{4})\s+to\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})/;
const FUND_HEADING_RE = /^(.+?)\s+\(([A-Z]{3,4}\d{3,5})\)$/;
const ISO_DATE_RE = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{4})\b/; // "Dec 23 2025"
// Unanchored: these labels appear alone or after the row's date.
const BALANCE_ROW_RE = /Opening Balance|Closing Balance|Income Record Date Holdings/i;
const MONEY_TOKEN_RE = /^-?[\d,]+\.\d{2,8}$/; // unit prices can have many decimals

/**
 * Yield trimmed lines inside the section between the first match of
 * `sectionRe` and the first subsequent match of `endRe` (or end of input).
 * Used by all three body parsers (holdings, activity, savings deposit) to
 * avoid duplicating the "scan until section, then break on end marker" loop.
 */
function* iterSection(
  lines: PdfLine[],
  sectionRe: RegExp,
  endRe: RegExp,
): Generator<{ line: PdfLine; text: string }> {
  const startIdx = lines.findIndex((l) => sectionRe.test(l.text.trim()));
  if (startIdx === -1) return;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const text = lines[i].text.trim();
    if (endRe.test(text)) return;
    yield { line: lines[i], text };
  }
}

function isProductTfsa(lines: PdfLine[]): boolean {
  return lines.some((l) => /Tax-Free Savings Account/i.test(l.text));
}

function isProductRdsp(lines: PdfLine[]): boolean {
  return lines.some((l) => /Registered Disability Savings Plan/i.test(l.text));
}

export function parseRbcInvestmentHeader(lines: PdfLine[]): PdfStatementHeader {
  const page1 = lines.filter((l) => l.page === 1);

  let accountNumber: string | null = null;
  for (let i = 0; i < page1.length; i++) {
    const sameLine = ACCOUNT_RE.exec(page1[i].text);
    if (sameLine) {
      accountNumber = sameLine[1];
      break;
    }
    // RDSP layout: label "Your account number" sits on one line, the digits
    // appear on the next line (e.g. "468184346   1005 SPEERS RD").
    if (ACCOUNT_LABEL_RE.test(page1[i].text)) {
      const next = page1[i + 1];
      const nextMatch = next && ACCOUNT_DIGITS_RE.exec(next.text);
      if (nextMatch) {
        accountNumber = nextMatch[1];
        break;
      }
    }
  }
  if (!accountNumber) {
    throw new Error('RBC investment header: could not find account number');
  }
  const accountSuffix = accountNumber.slice(-4);

  // Find period: try a line that holds "<Long date> to <Long date>" first.
  let period: Period | null = null;
  for (const l of page1) {
    const m = PERIOD_HEADER_RE.exec(l.text.trim());
    if (!m) continue;
    const startIso = parseLongDate(m[1]);
    const endIso = parseLongDate(m[2]);
    if (startIso && endIso) {
      period = { start: startIso, end: endIso };
      break;
    }
  }
  if (!period) {
    throw new Error('RBC investment header: could not parse statement period');
  }

  let productLabel = 'RBC Investment';
  if (isProductTfsa(lines)) productLabel = 'Tax-Free Savings Account';
  else if (isProductRdsp(lines)) productLabel = 'Registered Disability Savings Plan';

  return {
    accountSuffix,
    productLabel,
    accountType: 'investment',
    periodStart: period.start,
    periodEnd: period.end,
  };
}

function parseShortDate(raw: string): string | null {
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return null;
  const month = MONTHS_SHORT[m[1]];
  if (month === undefined) return null;
  return toIso(Number(m[3]), month, Number(m[2]));
}

/**
 * Extract holdings from the "Your investment details with Royal Mutual Funds Inc."
 * section. Each fund row follows a heading line like
 * "RBC Select Growth Portfolio - Sr. A (RBF459)" and lists the numeric columns:
 *   [book cost per unit] [units] [unit price] [value] [book cost total]
 */
function parseInvestmentDetails(
  lines: PdfLine[],
  statementDate: string,
  defaultCurrency: string,
): Omit<NormalizedHoldingSnapshot, 'sourceRowFingerprint'>[] {
  const holdings: Omit<NormalizedHoldingSnapshot, 'sourceRowFingerprint'>[] = [];

  let pendingFund: { name: string; symbol: string } | null = null;

  for (const { text } of iterSection(
    lines,
    /Your investment details with Royal Mutual Funds Inc\./i,
    /Your investment activity with Royal Mutual Funds Inc\./i,
  )) {
    if (/Total\s*\$/i.test(text)) {
      pendingFund = null;
      continue;
    }
    const fundHeading = FUND_HEADING_RE.exec(text);
    if (fundHeading) {
      pendingFund = { name: fundHeading[1].trim(), symbol: fundHeading[2].trim() };
      continue;
    }
    if (!pendingFund) continue;
    // Numeric row: collect money tokens left-to-right. We split by whitespace on
    // the line text rather than by pdfjs `items` because pdfjs sometimes glues
    // a whole row of numbers into a single positioned item (string includes the
    // spaces), which would never match MONEY_TOKEN_RE.
    const tokenStrs = text.split(/\s+/).filter((t) => MONEY_TOKEN_RE.test(t));
    if (tokenStrs.length < 4) continue;
    const values = tokenStrs.map(parseMoney);
    // Columns (per the RBC RDSP example):
    //   [book cost/unit] [units] [unit price] [value] [book cost total]
    const [_bcPerUnit, units, unitPrice, marketValue, bookCostTotal] = values;
    void _bcPerUnit;
    if (!Number.isFinite(units) || !Number.isFinite(marketValue)) {
      pendingFund = null;
      continue;
    }
    holdings.push({
      statementDate,
      security: {
        symbol: pendingFund.symbol,
        name: pendingFund.name,
        assetType: 'mutual_fund',
        currency: defaultCurrency,
      },
      quantity: units,
      price: Number.isFinite(unitPrice) ? unitPrice : null,
      marketValue,
      costBasis: Number.isFinite(bookCostTotal) ? bookCostTotal : null,
      unrealizedGainLoss: null,
      currency: defaultCurrency,
      sourceReference: null,
    });
    pendingFund = null;
  }

  return holdings;
}

type Fund = { name: string; symbol: string };

/** One row of an activity table, with its text and numbers back together. */
type ActivityRow = {
  /** The fund heading the row sits under. Null in the savings deposit table. */
  fund: Fund | null;
  date: string;
  label: string;
  /** Always at least one; the first is the transaction amount. */
  columns: number[];
};

/**
 * Read the dated rows of an activity table. Rows that could not be put back
 * together are described in `warnings` rather than dropped in silence.
 *
 * Layout note: pdfjs splits each visual row into two y-buckets about 1.1 units
 * apart (above our Y_TOLERANCE), and the date goes with whichever half sits
 * closer to it. Both of these are one row:
 *
 *   "55.00  11.0000  5.000  105.000  1,155.00"
 *   " Dec 23 2025   Income Reinvested"
 *
 *   " Jun 03 2026   110.00  11.0000  10.000  110.000  1,210.00"
 *   "Investment Switch"
 *
 * So a numeric-only line waits in `pendingNumerics` for the date row below it,
 * and a date row with numbers but no label waits in `unlabelled` for the label
 * below it.
 *
 * Columns are split out of the line text, not the per-column `items` spans:
 * pdfjs glues a whole row into one span (see parseInvestmentDetails).
 *
 * Skipped row labels: Opening Balance, Closing Balance, Income Record Date
 * Holdings, "(<per-unit-detail>)".
 */
function* readActivityRows(
  section: Iterable<{ text: string }>,
  warnings: string[],
): Generator<ActivityRow> {
  let fund: Fund | null = null;
  let pendingNumerics: number[] = [];
  let unlabelled: Omit<ActivityRow, 'label'> | null = null;
  const warn = (date: string, missing: string): void => {
    warnings.push(`Skipped an activity row on ${date}: no ${missing} found for it`);
  };

  for (const { text } of section) {
    const row = unlabelled;
    unlabelled = null;
    if (row && isRowLabel(text)) {
      if (!BALANCE_ROW_RE.test(text)) yield { ...row, label: text };
      continue;
    }
    if (row) warn(row.date, 'description');

    const numbersAbove = pendingNumerics;
    pendingNumerics = [];

    const fundHeading = FUND_HEADING_RE.exec(text);
    if (fundHeading) {
      fund = { name: fundHeading[1].trim(), symbol: fundHeading[2].trim() };
      continue;
    }
    if (BALANCE_ROW_RE.test(text)) continue;

    const date = parseShortDate(text);
    const tokens = text.replace(ISO_DATE_RE, '').split(/\s+/).filter(Boolean);
    const inline = tokens.filter((t) => MONEY_TOKEN_RE.test(t)).map(parseMoney);
    if (!date) {
      if (inline.length === tokens.length) pendingNumerics = inline;
      continue;
    }
    const label = tokens.filter((t) => !MONEY_TOKEN_RE.test(t)).join(' ');
    const columns = inline.length > 0 ? inline : numbersAbove;
    if (columns.length === 0) warn(date, 'amount');
    else if (label) yield { fund, date, label, columns };
    else unlabelled = { fund, date, columns };
  }
  if (unlabelled) warn(unlabelled.date, 'description');
}

/**
 * Extract investment activities from "Your investment activity with Royal
 * Mutual Funds Inc." section.
 */
function parseInvestmentActivity(
  lines: PdfLine[],
  defaultCurrency: string,
  warnings: string[],
): Omit<NormalizedInvestmentActivity, 'sourceRowFingerprint'>[] {
  const activities: Omit<NormalizedInvestmentActivity, 'sourceRowFingerprint'>[] = [];
  const section = iterSection(
    lines,
    /Your investment activity with Royal Mutual Funds Inc\./i,
    /How to reach us|Information about your account|News you can use/i,
  );
  for (const { fund, date, label, columns } of readActivityRows(section, warnings)) {
    if (!fund) continue;
    // Columns per RBC: amount, unit_price, units, total_units, total_value
    const [amount, unitPrice, units] = columns;
    const activityType = classifyFundRow(label, units);
    // Same signs as every other importer: units traded are positive, and the
    // amount is what the trade did to cash.
    const traded = activityType === 'buy' || activityType === 'sell';
    const signed = traded ? Math.abs(amount) * (activityType === 'buy' ? -1 : 1) : amount;
    const quantity = traded ? Math.abs(units) : units;

    activities.push({
      activityType,
      tradeDate: date,
      settlementDate: null,
      description: `${label} — ${fund.name}`,
      security: {
        symbol: fund.symbol,
        name: fund.name,
        assetType: 'mutual_fund',
        currency: defaultCurrency,
      },
      quantity: Number.isFinite(quantity) ? quantity : null,
      price: Number.isFinite(unitPrice) ? unitPrice : null,
      amount: Number.isFinite(signed) ? signed : null,
      fees: null,
      currency: defaultCurrency,
      sourceReference: null,
    });
  }
  return activities;
}

/** Whether a line is the text half of an activity row, with no date or numbers of its own. */
function isRowLabel(text: string): boolean {
  return /^[A-Za-z]/.test(text)
    && !ISO_DATE_RE.test(text)
    && !FUND_HEADING_RE.test(text)
    && !/^Page \d+ of \d+/i.test(text)
    && !text.split(/\s+/).some((t) => MONEY_TOKEN_RE.test(t));
}

/**
 * RBC names the ways money reaches a fund in many ways (switch, contribution,
 * grant, bond). A row that moves units is a purchase or a sale whatever it is
 * called; left as `other`, new money would show up as investment growth.
 */
function classifyFundRow(
  label: string,
  units: number | undefined,
): NormalizedInvestmentActivity['activityType'] {
  const activityType = classifyActivityType(label);
  if (activityType !== 'other' || !units) return activityType;
  return units > 0 ? 'buy' : 'sell';
}

function classifyActivityType(label: string): NormalizedInvestmentActivity['activityType'] {
  const t = label.toLowerCase();
  if (/reinvest/.test(t)) return 'reinvestment';
  if (/income|dividend|distribution/.test(t)) return 'dividend';
  if (/interest/.test(t)) return 'interest';
  if (/buy|purchase/.test(t)) return 'buy';
  if (/sell|redemption/.test(t)) return 'sell';
  if (/fee|commission/.test(t)) return 'fee';
  if (/transfer/.test(t)) return 'transfer';
  return 'other';
}

/**
 * Parse the "Your savings deposit activity" cash-side rows: the interest-bearing
 * cash a TFSA holds, or where an RDSP keeps money until it is moved into a fund.
 */
function parseSavingsDeposit(
  lines: PdfLine[],
  defaultCurrency: string,
  warnings: string[],
): PdfParseResult['transactions'] {
  const txns: PdfParseResult['transactions'] = [];
  const section = iterSection(
    lines,
    /Your savings deposit activity/i,
    /Your investment activity|Information about your account/i,
  );
  for (const { date, label, columns } of readActivityRows(section, warnings)) {
    const [amount] = columns;
    txns.push({
      date,
      merchantRaw: label,
      merchantClean: normalizeMerchant(label),
      amount,
      currency: defaultCurrency,
      sourceReference: null,
      ...savingsDepositTxnType(label, amount),
    });
  }
  return txns;
}

/**
 * What the row's own wording says about its type. Money going out is at least
 * hinted: with nothing to go on it would be taken for a purchase and counted as
 * spending, when it only moved to a fund or another account.
 */
function savingsDepositTxnType(
  label: string,
  amount: number,
): Pick<PdfParseResult['transactions'][number], 'overrideTxnType' | 'txnTypeHint'> {
  if (/interest/i.test(label)) return { overrideTxnType: 'interest' };
  if (/switch|purchase|redemption/i.test(label)) return { overrideTxnType: 'investment' };
  return amount < 0 ? { txnTypeHint: 'transfer' } : {};
}

export const rbcInvestmentParser: PdfParser = {
  id: 'rbc_investment',
  label: 'RBC Investment (TFSA / RDSP)',
  sniff: (lines) => {
    const hasInvestmentTitle = lines.some((l) => /Your investment statement/i.test(l.text));
    if (!hasInvestmentTitle) return false;
    return isProductTfsa(lines) || isProductRdsp(lines);
  },
  parse: (lines, ctx): PdfParseResult => {
    const header = parseRbcInvestmentHeader(lines);
    const warnings: string[] = [];
    const transactions = parseSavingsDeposit(lines, ctx.defaultCurrency, warnings);
    const investmentActivities = parseInvestmentActivity(lines, ctx.defaultCurrency, warnings);
    const holdings = parseInvestmentDetails(lines, header.periodEnd, ctx.defaultCurrency);

    return {
      transactions,
      investmentActivities,
      holdings,
      header,
      warnings,
      parseErrors: [],
    };
  },
};
