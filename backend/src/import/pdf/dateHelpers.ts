/**
 * Shared date-parsing helpers used by the PDF statement parsers.
 *
 * Several statement layouts (Amex, CIBC, RBC, Wealthsimple) print
 * transaction-row dates as a 3-letter month and a day, with no year. The year is
 * inferred from the statement period; use the helpers here rather than a local
 * copy, because a charge can post weeks late and belong to the year before.
 */

export const MONTHS_SHORT: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

export type Period = { start: string; end: string };

export function toIso(year: number, monthZeroBased: number, day: number): string {
  const m = String(monthZeroBased + 1).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}`;
}

/**
 * Parse a long-form date in either ordering → ISO. Returns null on failure.
 *   month-first: "January 12, 2026"  (RBC/CIBC/Questrade statements)
 *   day-first:   "12 January 2026"   (Wise Canada statements)
 */
export function parseLongDate(s: string): string | null {
  const NAME = 'January|February|March|April|May|June|July|August|September|October|November|December';
  const monthFirst = new RegExp(`(${NAME})\\s+(\\d{1,2}),\\s+(\\d{4})`).exec(s);
  if (monthFirst) {
    const month = MONTHS_SHORT[monthFirst[1].slice(0, 3)];
    if (month !== undefined) return toIso(Number(monthFirst[3]), month, Number(monthFirst[2]));
  }
  const dayFirst = new RegExp(`(\\d{1,2})\\s+(${NAME})\\s+(\\d{4})`).exec(s);
  if (dayFirst) {
    const month = MONTHS_SHORT[dayFirst[2].slice(0, 3)];
    if (month !== undefined) return toIso(Number(dayFirst[3]), month, Number(dayFirst[1]));
  }
  return null;
}

/**
 * Parse a "<Mon DD[, YYYY]> to <Mon DD, YYYY>" period.
 * Both forms occur in real statements:
 *   "November 13 to December 12, 2025"          (same year, abbreviated start)
 *   "December 13, 2025 to January 12, 2026"     (year boundary, fully qualified start)
 */
export function parsePeriod(s: string): Period | null {
  const both = /([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})\s+to\s+([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})/.exec(s);
  if (both) {
    const startMonth = MONTHS_SHORT[both[1].slice(0, 3)];
    const endMonth = MONTHS_SHORT[both[4].slice(0, 3)];
    if (startMonth === undefined || endMonth === undefined) return null;
    return {
      start: toIso(Number(both[3]), startMonth, Number(both[2])),
      end: toIso(Number(both[6]), endMonth, Number(both[5])),
    };
  }
  const abbrev = /([A-Z][a-z]+)\s+(\d{1,2})\s+to\s+([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})/.exec(s);
  if (abbrev) {
    const startMonth = MONTHS_SHORT[abbrev[1].slice(0, 3)];
    const endMonth = MONTHS_SHORT[abbrev[3].slice(0, 3)];
    if (startMonth === undefined || endMonth === undefined) return null;
    const year = Number(abbrev[5]);
    const start = toIso(year, startMonth, Number(abbrev[2]));
    const end = toIso(year, endMonth, Number(abbrev[4]));
    return {
      start: start > end ? toIso(year - 1, startMonth, Number(abbrev[2])) : start,
      end,
    };
  }
  return null;
}

/**
 * Date columns in many statements are "Mon DD" with no year. Pick the year
 * (period-start or period-end) whose calendar makes the date land inside the
 * statement window with a small slack (trans date can precede period start
 * by a few days; post date sits inside).
 *
 * TRANSACTION dates (vs post dates — Amex resolves both here) can precede the
 * statement opening by weeks (delayed merchant postings: hotels, transit
 * aggregation, foreign merchants), including crossing into the prior calendar
 * year ("Dec 31" on a Jan 15-Feb 14 statement). When the tight window finds no
 * year, retry with a wide early window and startYear-1 as a candidate rather
 * than dropping the row.
 */
export function inferYearForMonthDay(monthDay: string, period: Period): number {
  const m = /([A-Z][a-z]{2})\s+(\d{1,2})/.exec(monthDay);
  if (!m) throw new Error(`Unparseable month-day: ${JSON.stringify(monthDay)}`);
  const month = MONTHS_SHORT[m[1]];
  if (month === undefined) throw new Error(`Unknown month abbreviation: ${m[1]}`);
  const day = Number(m[2]);

  const startMs = Date.parse(period.start + 'T00:00:00Z');
  const endMs = Date.parse(period.end + 'T00:00:00Z');
  const slackMs = 5 * 24 * 60 * 60 * 1000;
  const startYear = new Date(startMs).getUTCFullYear();
  const endYear = new Date(endMs).getUTCFullYear();

  const candidates = startYear === endYear ? [startYear] : [startYear, endYear];
  for (const year of candidates) {
    const ms = Date.UTC(year, month, day);
    if (ms >= startMs - slackMs && ms <= endMs + slackMs) return year;
  }
  // Fallback for early trans dates. Tried only after the tight window fails,
  // so in-period dates (incl. annual statements, where any month-day fits the
  // first pass) are never re-resolved into the prior year.
  const earlySlackMs = 45 * 24 * 60 * 60 * 1000;
  for (const year of [startYear - 1, ...candidates]) {
    const ms = Date.UTC(year, month, day);
    if (ms >= startMs - earlySlackMs && ms <= endMs + slackMs) return year;
  }
  throw new Error(
    `Month-day ${monthDay} does not fit statement period ${period.start}…${period.end}`,
  );
}

/** Convert "Mon DD" (with year inferred from period) to ISO. */
export function monthDayToIso(monthDay: string, period: Period): string {
  const year = inferYearForMonthDay(monthDay, period);
  const m = /([A-Z][a-z]{2})\s+(\d{1,2})/.exec(monthDay);
  if (!m) throw new Error(`Unparseable month-day: ${monthDay}`);
  const month = MONTHS_SHORT[m[1]];
  if (month === undefined) throw new Error(`Unknown month abbreviation: ${m[1]}`);
  return toIso(year, month, Number(m[2]));
}

/**
 * RBC personal-banking date columns are `D Mon` (day-first, abbreviated
 * month, no year): "4 Nov", "13 Nov", "1 Dec". Convert to ISO using the
 * statement period to disambiguate the year.
 */
export function dayMonthToIso(dayMonth: string, period: Period): string {
  const m = /^(\d{1,2})\s+([A-Z][a-z]{2})$/.exec(dayMonth.trim());
  if (!m) throw new Error(`Unparseable day-month: ${JSON.stringify(dayMonth)}`);
  const day = Number(m[1]);
  const monKey = m[2];
  const month = MONTHS_SHORT[monKey];
  if (month === undefined) throw new Error(`Unknown month abbreviation: ${monKey}`);
  // Reuse year-inference: build a "Mon DD" string that inferYearForMonthDay accepts.
  const year = inferYearForMonthDay(`${monKey} ${day}`, period);
  return toIso(year, month, day);
}

/** A cents-precision money token: "96.49", "1,234.56", "-6.00", "$270.49", "-$6.00". */
const STRICT_MONEY_TOKEN_RE = /^-?\$?[\d,]+\.\d{2}$/;

/**
 * The value of the last money-shaped whitespace-separated token in `text`, or
 * null when there is none. For statement balance lines ("Opening balance on
 * March 1, 2026   $1,234.56"): only tokens with cents count, so when the
 * dollar figure wrapped to the next line the year ("2026") or the day ("1,")
 * is not misread as the balance.
 */
export function lastMoneyTokenValue(text: string): number | null {
  const tokens = text.trim().split(/\s+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (!STRICT_MONEY_TOKEN_RE.test(tokens[i])) continue;
    const v = parseMoney(tokens[i]);
    if (Number.isFinite(v)) return v;
  }
  return null;
}

/** Parse a number string like "$1,234.56" or "(123.45)" or "12.34CR" or "-12.34". */
export function parseMoney(raw: string): number {
  const trimmed = raw.replace(/[\s$]/g, '');
  if (!trimmed) return NaN;
  // Parenthesized = negative ((123.45))
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(1, -1).replace(/,/g, '');
    const n = Number(inner);
    return Number.isFinite(n) ? -n : NaN;
  }
  // CR suffix = credit (treat as negative magnitude per common bank convention)
  const crMatch = /^(-?[\d,]+\.?\d*)\s*CR$/i.exec(trimmed);
  if (crMatch) {
    const n = Number(crMatch[1].replace(/,/g, ''));
    return Number.isFinite(n) ? -Math.abs(n) : NaN;
  }
  return Number(trimmed.replace(/,/g, ''));
}
