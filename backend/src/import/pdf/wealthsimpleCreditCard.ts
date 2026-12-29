import type { PdfLine, PdfParser, PdfParseResult, PdfStatementHeader } from './types';
import type { TxnType } from '../enrichment/types';
import { normalizeMerchant } from '../normalizeMerchant';
import { MONTHS_SHORT, monthDayToIso, toIso, type Period } from './dateHelpers';
import { cardReconciliationErrors } from './cardReconciliation';
import { joinSplitDigits, joinSplitMonthDay } from './splitDigits';

/**
 * Wealthsimple credit card statement. Two page headers over one layout:
 *
 *   "Credit card statement" + "dddd dd** **** dddd"        to September 2026
 *   "October statement"     + "Primary: **** **** **** dddd"  from October 2026
 */

// "Apr 15 — May 14, 2026"  (em/en dash). Start month/day, end month/day/year.
const PERIOD_RE =
  /([A-Z][a-z]{2})\s+(\d{1,2})\s*[—–-]\s*([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})/;

function parsePeriod(lines: PdfLine[]): Period {
  for (const l of lines) {
    const m = PERIOD_RE.exec(l.text);
    if (!m) continue;
    const startMonth = MONTHS_SHORT[m[1]];
    const endMonth = MONTHS_SHORT[m[3]];
    if (startMonth === undefined || endMonth === undefined) continue;
    const endYear = Number(m[5]);
    // Start year = endYear unless the range crosses a Dec→Jan boundary.
    const startYear = startMonth > endMonth ? endYear - 1 : endYear;
    return {
      start: toIso(startYear, startMonth, Number(m[2])),
      end: toIso(endYear, endMonth, Number(m[4])),
    };
  }
  throw new Error('WS credit card: could not parse statement period');
}

const MONTH_TITLE_RE = /^[A-Z][a-z]+ statement$/;
const MASKED_CARD_RE = /\b\d{4}\s+\d{2}\*{2}\s+\*{4}\s+(\d{4})\b/;
const PRIMARY_CARD_RE = /^\s*Primary:\s*\*{4}\s+\*{4}\s+\*{4}\s+(\d{4})\b/;

function parseLast4(lines: PdfLine[]): string {
  for (const l of lines) {
    const m = MASKED_CARD_RE.exec(l.text);
    if (m) return m[1];
  }
  // A card replaced during the period prints one line per number, oldest first.
  const cards = lines.map((l) => PRIMARY_CARD_RE.exec(l.text)?.[1]).filter((c) => c !== undefined);
  const newest = cards.at(-1);
  if (newest === undefined) throw new Error('WS credit card: could not parse card last-4');
  return newest;
}

/** Amount printed after `label`; negative when printed with a minus. Null when absent. */
function parseSummaryMoney(lines: PdfLine[], label: string): number | null {
  const re = new RegExp(String.raw`\b${label}\s+([–-]?)\$([\d,]+\.\d{2})`);
  for (const l of lines) {
    const m = re.exec(joinSplitDigits(l.text));
    if (!m) continue;
    const amount = Number(m[2].replace(/,/g, ''));
    return m[1] === '' ? amount : -amount;
  }
  return null;
}

const DUE_DATE_RE = /\b([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})\b/;

/** "PAYMENT DUE DATE" heads a column, with "Jun 11, 2026" on the line below. */
function parseDueDate(lines: PdfLine[]): string | null {
  for (const [i, l] of lines.entries()) {
    if (!/payment due date/i.test(l.text)) continue;
    for (const candidate of lines.slice(i, i + 2)) {
      const m = DUE_DATE_RE.exec(joinSplitMonthDay(candidate.text));
      const month = m ? MONTHS_SHORT[m[1]] : undefined;
      if (m && month !== undefined) return toIso(Number(m[3]), month, Number(m[2]));
    }
  }
  return null;
}

export function parseWsCreditCardHeader(lines: PdfLine[]): PdfStatementHeader {
  const period = parsePeriod(lines);
  return {
    accountSuffix: parseLast4(lines),
    productLabel: 'Wealthsimple Credit Card',
    accountType: 'credit_card',
    periodStart: period.start,
    periodEnd: period.end,
    currency: 'CAD',
    statementBalance: parseSummaryMoney(lines, 'New balance'),
    minimumPayment: parseSummaryMoney(lines, 'Minimum payment'),
    paymentDueDate: parseDueDate(lines),
  };
}

const MONTH_DAY_RE = /^([A-Z][a-z]{2})\s+(\d{1,2})\b/;

// Amount like "$10.49" or "–$4,404.43" (U+2013) or "-$4,404.43".
function parseAmount(raw: string): { magnitude: number; isCredit: boolean } {
  const isCredit = /^[–-]/.test(raw.trim());
  const n = Number(raw.replace(/[–\-$,\s]/g, ''));
  return { magnitude: n, isCredit };
}

const TYPE_RE = /\b(Purchase|Payment|Refund|Reversal|Interest|Fee|Cash advance)\b/i;

/**
 * Map the credit-card statement TYPE column to the authoritative `TxnType`.
 * Stamped onto overrideTxnType so the commit pipeline types the row by the
 * printed type instead of guessing from the narrative. Unknown types (e.g.
 * "Cash advance", "Reversal") return undefined → let enrichment decide.
 */
function ccTypeToTxnType(type: string): TxnType | undefined {
  switch (type.trim().toLowerCase()) {
    case 'purchase': return 'purchase';
    case 'payment': return 'payment';
    case 'refund': return 'refund';
    case 'interest': return 'interest';
    case 'fee': return 'fee';
    default: return undefined; // e.g. cash advance → let enrichment decide
  }
}

export const wealthsimpleCreditCardParser: PdfParser = {
  id: 'wealthsimple_credit_card',
  label: 'Wealthsimple Credit Card',
  sniff: (lines) => {
    const has = (re: RegExp): boolean => lines.some((l) => re.test(l.text.trim()));
    if (!has(/Wealthsimple/)) return false;
    // The month-only title says nothing about a card, so it needs one printed.
    return has(/Credit card statement/) || (has(MONTH_TITLE_RE) && has(PRIMARY_CARD_RE));
  },
  parse: (lines, ctx): PdfParseResult => {
    const header = parseWsCreditCardHeader(lines);
    const period: Period = { start: header.periodStart, end: header.periodEnd };
    const transactions: PdfParseResult['transactions'] = [];
    const warnings: string[] = [];
    const parseErrors: PdfParseResult['parseErrors'] = [];

    let idx = 0;
    let parsedPurchases = 0;
    for (const l of lines) {
      const cols = l.text.trim().split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
      // A data row starts with two "Mon DD" date columns.
      if (cols.length < 4) continue;
      // "Oct 1 1" would otherwise read as the 1st.
      cols[0] = joinSplitMonthDay(cols[0]);
      cols[1] = joinSplitMonthDay(cols[1]);
      if (!MONTH_DAY_RE.test(cols[0]) || !MONTH_DAY_RE.test(cols[1])) continue;
      if (!TYPE_RE.test(cols[2])) continue;
      idx += 1;
      try {
        const merchantRaw = cols.slice(3, cols.length - 1).join(' ').replace(/\s+/g, ' ').trim();
        const { magnitude, isCredit } = parseAmount(cols[cols.length - 1]);
        if (!Number.isFinite(magnitude)) {
          throw new Error(`unparseable amount ${JSON.stringify(cols[cols.length - 1])}`);
        }
        const abs = Math.abs(magnitude);
        // Cashflow convention: positive = credit, negative = charge.
        // Payments/refunds (printed with leading "–") are credits → positive.
        // Purchases (printed positive) are charges → negative.
        const amount = isCredit ? abs : -abs;
        transactions.push({
          date: monthDayToIso(cols[0], period),
          merchantRaw,
          merchantClean: normalizeMerchant(merchantRaw),
          amount,
          currency: ctx.defaultCurrency,
          sourceReference: null,
          // TYPE column (cols[2]) authoritatively types the row.
          overrideTxnType: ccTypeToTxnType(cols[2]),
        });
        // Bug 1 fix: only count rows whose Activity TYPE is "Purchase" toward the
        // Purchases reconciliation total (fees have their own "+ Fees" line).
        if (/^Purchase$/i.test(cols[2])) {
          parsedPurchases += abs;
        }
      } catch (err) {
        parseErrors.push({ rowIndex: idx, message: (err as Error).message });
      }
    }

    const opening = parseSummaryMoney(lines, 'Previous balance');
    const closing = header.statementBalance ?? null;
    parseErrors.push(...cardReconciliationErrors(opening, closing, transactions));
    if (opening === null || closing === null) {
      const purchasesTotal = parseSummaryMoney(lines, 'Purchases');
      if (purchasesTotal !== null && Math.abs(parsedPurchases - purchasesTotal) > 0.01) {
        warnings.push(
          `Purchases total mismatch: parsed ${parsedPurchases.toFixed(2)} vs statement ${purchasesTotal.toFixed(2)}`,
        );
      }
    }

    return {
      transactions,
      header,
      ...(closing !== null ? { statementBalances: { opening, closing } } : {}),
      warnings,
      parseErrors,
    };
  },
};
