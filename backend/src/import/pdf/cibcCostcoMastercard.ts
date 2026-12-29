import type { PdfLine, PdfParser, PdfParseResult } from './types';
import { normalizeMerchant } from '../normalizeMerchant';
import { cardReconciliationErrors } from './cardReconciliation';
import { MONTHS_SHORT, monthDayToIso, parseLongDate, parseMoney, parsePeriod, toIso, type Period } from './dateHelpers';

export type CibcCostcoHeader = {
  statementDate: string;     // YYYY-MM-DD
  periodStart: string;       // YYYY-MM-DD
  periodEnd: string;         // YYYY-MM-DD
  accountLast4: string;      // e.g. "3114"
};

function findStatementDate(page1: PdfLine[]): string | null {
  for (let i = 0; i < page1.length; i++) {
    if (!/statement date/i.test(page1[i].text)) continue;
    const sameLine = parseLongDate(page1[i].text);
    if (sameLine) return sameLine;
    const next = page1[i + 1]?.text ?? '';
    const nextParsed = parseLongDate(next);
    if (nextParsed) return nextParsed;
  }
  return null;
}

function findPeriodFromHeader(page1: PdfLine[]): Period | null {
  for (let i = 0; i < page1.length; i++) {
    if (!/statement period/i.test(page1[i].text)) continue;
    const found = parsePeriod(page1[i].text) || parsePeriod(page1[i + 1]?.text ?? '');
    if (found) return found;
  }
  return null;
}

function findPeriodFromTransactionsHeader(lines: PdfLine[]): Period | null {
  for (const l of lines) {
    const m = /Transactions from\s+(.+)/.exec(l.text);
    if (!m) continue;
    const found = parsePeriod(m[1]);
    if (found) return found;
  }
  return null;
}

function findPeriod(lines: PdfLine[]): Period | null {
  return findPeriodFromHeader(lines.filter((l) => l.page === 1))
    ?? findPeriodFromTransactionsHeader(lines);
}

function findAccountLast4(page1: PdfLine[]): string | null {
  for (const l of page1) {
    const m = /5160\s+[Xx]{4}\s+[Xx]{4}\s+(\d{4})/.exec(l.text);
    if (m) return m[1];
  }
  return null;
}

export function parseCibcCostcoHeader(lines: PdfLine[]): CibcCostcoHeader {
  const page1 = lines.filter((l) => l.page === 1);
  const statementDate = findStatementDate(page1);
  if (!statementDate) throw new Error('CIBC Costco header: could not parse Statement Date');
  const period = findPeriod(lines);
  if (!period) throw new Error('CIBC Costco header: could not parse statement period');
  const last4 = findAccountLast4(page1);
  if (!last4) throw new Error('CIBC Costco header: could not parse account last4');
  return {
    statementDate,
    periodStart: period.start,
    periodEnd: period.end,
    accountLast4: last4,
  };
}

const MONEY = String.raw`(\$[\d,]+\.\d{2}(?:\s*CR\b)?)`;
const PREVIOUS_BALANCE_RE = new RegExp(String.raw`^\s*Previous balance\s+${MONEY}`);
const TOTAL_BALANCE_RE = new RegExp(String.raw`^\s*Total balance\s+=\s+${MONEY}`);
// A past-due account splits its minimum in two and prints this total of both.
const TOTAL_MINIMUM_RE = new RegExp(String.raw`Total Minimum Payment due\s+=\s+${MONEY}`);
const MINIMUM_RE = new RegExp(String.raw`^\s*Minimum Payment\s+${MONEY}`);
const DUE_DATE_RE = /Please pay this amount by\s+([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})/;

function firstMatch(lines: PdfLine[], re: RegExp): RegExpExecArray | null {
  for (const l of lines) {
    const m = re.exec(l.text);
    if (m) return m;
  }
  return null;
}

/** The bill on page 1. Amounts are what is owed; "CR" (card in credit) is negative. */
function parseBill(lines: PdfLine[]): {
  previousBalance: number | null;
  totalBalance: number | null;
  minimumPayment: number | null;
  paymentDueDate: string | null;
} {
  const page1 = lines.filter((l) => l.page === 1);
  const money = (re: RegExp): number | null => {
    const m = firstMatch(page1, re);
    return m ? parseMoney(m[1]) : null;
  };
  const due = firstMatch(page1, DUE_DATE_RE);
  const dueMonth = due ? MONTHS_SHORT[due[1]] : undefined;
  return {
    previousBalance: money(PREVIOUS_BALANCE_RE),
    totalBalance: money(TOTAL_BALANCE_RE),
    minimumPayment: money(TOTAL_MINIMUM_RE) ?? money(MINIMUM_RE),
    paymentDueDate: due && dueMonth !== undefined ? toIso(Number(due[3]), dueMonth, Number(due[2])) : null,
  };
}

export type CibcCostcoSection = 'payments' | 'interest' | 'charges';

/**
 * "INTEREST REVERSAL   -0.10***": an adjustment row. It has no rate column, and
 * the statement leaves it out of "Total interest this period".
 */
const ADJUSTMENT_AMOUNT_RE = /\*{3}$/;

type ParsedAmount = { magnitude: number; isCredit: boolean };

function parseRowAmount(amountStr: string): ParsedAmount {
  const cleaned = amountStr.replace(/[$,*]/g, '').trim();
  const crMatch = /^(-?)([\d.]+)\s*CR$/i.exec(cleaned);
  if (crMatch) return { magnitude: Number(crMatch[2]), isCredit: true };
  const n = Number(cleaned);
  return { magnitude: n, isCredit: cleaned.startsWith('-') };
}

function applySectionSign(magnitude: number, isCredit: boolean, section: CibcCostcoSection): number {
  const abs = Math.abs(magnitude);
  if (section === 'payments') return isCredit ? -abs : abs;
  return isCredit ? abs : -abs;
}

/**
 * Parse one transaction row from the layout-reconstructed line text.
 *
 * Strategy: trans-date and post-date are at the LEFT (fixed width); amount is
 * the LAST token on the line (decimal with optional CR / leading minus); the
 * description is everything in between, minus the spend-category column for
 * `charges` rows. We tokenize by run of 2+ spaces (the column separator).
 *
 * Dates by the TRANSACTION date (cols[0]), not the posting date (cols[1]) —
 * matches amex.ts (commit c4778778) and the CIBC CSV export, so the dedup
 * fingerprint lines up across PDF and CSV sources instead of double-counting.
 */
export function parseCibcCostcoRow(
  rawLine: string,
  period: Period,
  section: CibcCostcoSection,
): { date: string; merchantRaw: string; amount: number } {
  const line = rawLine.replace(/^\s+|\s+$/g, '');
  const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter((c) => c.length > 0);
  const hasExtraColumn = section !== 'payments' && !ADJUSTMENT_AMOUNT_RE.test(line);
  const minCols = section === 'payments' ? 3 : hasExtraColumn ? 5 : 4;
  if (cols.length < minCols) {
    throw new Error(
      `CIBC Costco row has too few columns (need ${minCols}, got ${cols.length}) — likely a collapsed column gap: ${JSON.stringify(rawLine)}`,
    );
  }
  const middleEnd = hasExtraColumn ? cols.length - 2 : cols.length - 1;
  const merchantRaw = cols.slice(2, middleEnd).join(' ').replace(/\s*Ý\s+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!merchantRaw) {
    throw new Error(`CIBC Costco row: empty merchant after column extraction: ${JSON.stringify(rawLine)}`);
  }
  const date = monthDayToIso(cols[0], period);
  const { magnitude, isCredit } = parseRowAmount(cols[cols.length - 1]);
  if (!Number.isFinite(magnitude)) {
    throw new Error(`CIBC Costco row has unparseable amount: ${JSON.stringify(cols[cols.length - 1])}`);
  }
  return { date, merchantRaw, amount: applySectionSign(magnitude, isCredit, section) };
}

const SECTION_HEADERS: Record<CibcCostcoSection, RegExp> = {
  payments: /^Your payments$/,
  interest: /^Your interest$/,
  charges: /^Your new charges and credits$/,
};

const SECTION_TOTAL_PATTERNS: Record<CibcCostcoSection, RegExp> = {
  payments: /^Total payments/i,
  interest: /^Total interest/i,
  charges: /^Total for /i,
};

const SECTION_SKIP_PATTERNS: RegExp[] = [
  /^Trans\s*$/, /^Post\s*$/, /^date\b/, /^Description\b/, /^Amount\(\$\)/,
  /^Spend Categories/, /^Annual interest rate/,
  /^Card number 5160 X{4} X{4} \d{4}$/,
  /^Ý Identifies transactions/, /^same rate\.$/,
];

function splitSections(lines: PdfLine[]): Record<CibcCostcoSection, PdfLine[]> {
  const buckets: Record<CibcCostcoSection, PdfLine[]> = {
    payments: [], interest: [], charges: [],
  };
  let current: CibcCostcoSection | null = null;
  for (const line of lines) {
    const trimmed = line.text.trim();

    const startedHere = (Object.keys(SECTION_HEADERS) as CibcCostcoSection[])
      .find((s) => SECTION_HEADERS[s].test(trimmed));
    if (startedHere) { current = startedHere; continue; }

    if (current) {
      if (SECTION_TOTAL_PATTERNS[current].test(trimmed)) {
        current = null;
        continue;
      }
      if (SECTION_SKIP_PATTERNS.some((re) => re.test(trimmed))) continue;
      if (/^[A-Z][a-z]{2}\s+\d{1,2}\s/.test(trimmed)) {
        buckets[current].push(line);
      }
    }
  }
  return buckets;
}

function stripProvinceSuffix(s: string): string {
  return s.replace(/\s+(?:AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)$/, '');
}

export const cibcCostcoMastercardParser: PdfParser = {
  id: 'cibc_costco_mastercard',
  label: 'CIBC Costco Mastercard',
  sniff: (lines) => lines.some((l) => l.text.includes('CIBC Costco Mastercard')),
  parse: (lines, ctx) => {
    const header = parseCibcCostcoHeader(lines);
    const period: Period = { start: header.periodStart, end: header.periodEnd };
    const sections = splitSections(lines);

    const transactions: PdfParseResult['transactions'] = [];
    const warnings: string[] = [];
    const parseErrors: PdfParseResult['parseErrors'] = [];

    const sectionTotals: Partial<Record<CibcCostcoSection, number>> = {};
    for (const line of lines) {
      const t = line.text.trim();
      for (const sec of Object.keys(SECTION_TOTAL_PATTERNS) as CibcCostcoSection[]) {
        if (SECTION_TOTAL_PATTERNS[sec].test(t)) {
          const m = /\$?([\d,]+\.\d{2})\s*(CR)?$/.exec(t);
          if (m) {
            const v = Number(m[1].replace(/,/g, ''));
            sectionTotals[sec] = m[2] ? -v : v;
          }
        }
      }
    }

    (Object.keys(sections) as CibcCostcoSection[]).forEach((sec) => {
      let parsedSum = 0;
      for (let i = 0; i < sections[sec].length; i++) {
        const line = sections[sec][i];
        try {
          const row = parseCibcCostcoRow(line.text, period, sec);
          const merchantStripped = stripProvinceSuffix(row.merchantRaw).trim();
          const merchantClean = normalizeMerchant(merchantStripped);
          transactions.push({
            date: row.date,
            merchantRaw: row.merchantRaw,
            merchantClean,
            amount: row.amount,
            currency: ctx.defaultCurrency,
            sourceReference: null,
          });
          // Accumulate in the statement's own sign convention: the printed
          // "Total for …" is NET (charges minus CR credits), and "payments"
          // is the only section whose rows map to positive cashflow amounts.
          // Summing absolute values would false-alarm on any CR credit and
          // could never catch a sign-flip bug.
          if (ADJUSTMENT_AMOUNT_RE.test(line.text.trim())) continue;
          parsedSum += sec === 'payments' ? row.amount : -row.amount;
        } catch (err) {
          parseErrors.push({ rowIndex: i + 1, message: (err as Error).message });
        }
      }
      const total = sectionTotals[sec];
      if (total !== undefined) {
        const diff = Math.abs(total - parsedSum);
        if (diff > 0.01) {
          warnings.push(
            `Section "${sec}" sum mismatch: parsed ${parsedSum.toFixed(2)} vs printed total ${total.toFixed(2)}`,
          );
        }
      }
    });

    const bill = parseBill(lines);
    parseErrors.push(...cardReconciliationErrors(bill.previousBalance, bill.totalBalance, transactions));

    // Both bundle entry points require `header` to resolve the account and throw
    // "produced no header for account match" without it. Map this parser's own
    // vendor header onto the shared PdfStatementHeader shape; `productLabel`
    // must match the PDF_ACCOUNT_TEMPLATES key in runImport.ts or the importer
    // forks a new account instead of reusing the existing card.
    return {
      transactions,
      header: {
        accountSuffix: header.accountLast4,
        productLabel: 'CIBC Costco Mastercard',
        accountType: 'credit_card',
        periodStart: header.periodStart,
        periodEnd: header.periodEnd,
        currency: ctx.defaultCurrency,
        statementBalance: bill.totalBalance,
        minimumPayment: bill.minimumPayment,
        paymentDueDate: bill.paymentDueDate,
      },
      ...(bill.totalBalance !== null
        ? { statementBalances: { opening: bill.previousBalance, closing: bill.totalBalance } }
        : {}),
      warnings,
      parseErrors,
    };
  },
};
