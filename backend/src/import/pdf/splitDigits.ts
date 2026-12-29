/**
 * Wealthsimple PDFs kern a pair of 1s far enough apart that pdfjs puts a space
 * between them: "$11,250.00" arrives as "$1 1,250.00", "2026-11-04" as
 * "2026-1 1-04", "Oct 11" as "Oct 1 1".
 *
 * Columns are separated by 2+ spaces, so one space between two digits inside a
 * date or an amount is never a column boundary. Digits elsewhere (merchant
 * names, reference numbers) are left alone: a space there may be real.
 */

function untilStable(text: string, pass: (s: string) => string): string {
  let prev: string;
  let out = text;
  do {
    prev = out;
    out = pass(out);
  } while (out !== prev);
  return out;
}

/** Close the gaps inside ISO dates and dollar amounts. */
export function joinSplitDigits(text: string): string {
  return untilStable(text, (s) =>
    s
      // month, then day: "2026-1 1-04", "2026-09-1 1"
      .replace(/\b(\d{4}-\d) (\d-\d)/g, '$1$2')
      .replace(/\b(\d{4}-\d{2}-\d) (\d)/g, '$1$2')
      // dollars, then cents: "$1 1,250.00", "$2,91 1.1 1"
      .replace(/(\$\d[\d,]*) (?=[\d,]+(?: [\d,]+)*\.\d)/g, '$1')
      .replace(/(\$\d[\d,]*\.\d) (?=\d)/g, '$1'),
  );
}

/** Close the gap inside a "Mon D D" day: "Oct 1 1" → "Oct 11". */
export function joinSplitMonthDay(text: string): string {
  return text.replace(/\b([A-Z][a-z]{2} \d) (\d)\b/g, '$1$2');
}
