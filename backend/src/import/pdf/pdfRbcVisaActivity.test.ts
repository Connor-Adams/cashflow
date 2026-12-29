import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PdfLine } from './types';
import { parseRbcVisaActivity, rbcVisaParser } from './rbcVisa';

function mk(text: string, page = 1, y = 0): PdfLine {
  return { page, y, text };
}

const PERIOD = { start: '2025-11-08', end: '2025-12-08' };

test('parseRbcVisaActivity takes the LAST money token as the amount (a $ figure in the description does not steal it)', () => {
  // The description carries a "$5.00 CREDIT" promo blurb before the real amount
  // column. The amount column is the LAST money token on the row ($42.99).
  const lines: PdfLine[] = [
    mk('ACTIVITY DESCRIPTION'),
    mk('NOV 12  NOV 14  AMAZON $5.00 CREDIT PURCHASE  $42.99'),
    mk('TOTAL ACCOUNT BALANCE'),
  ];
  const { rows, parseErrors } = parseRbcVisaActivity(lines, PERIOD);
  assert.equal(parseErrors.length, 0, JSON.stringify(parseErrors));
  assert.equal(rows.length, 1);
  // Sign flip: PDF positive charge → cashflow negative.
  assert.equal(rows[0].amount, -42.99);
  assert.ok(rows[0].description.includes('AMAZON'), rows[0].description);
});

test('parseRbcVisaActivity keeps the single-token amount when the description has no $ figure', () => {
  const lines: PdfLine[] = [
    mk('ACTIVITY DESCRIPTION'),
    mk('DEC 01  DEC 01  ANNUAL FEE  $39.00'),
    mk('TOTAL ACCOUNT BALANCE'),
  ];
  const { rows } = parseRbcVisaActivity(lines, PERIOD);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, -39.0);
});

test('rbcVisaParser surfaces a reconciliation warning when parsed charges disagree with the printed purchases total', () => {
  const lines: PdfLine[] = [
    mk('Signature® RBC Rewards® Visa‡'),
    mk('CONNOR ADAMS 4510 15** **** 5234'),
    mk('STATEMENT FROM NOV 08 TO DEC 8, 2025'),
    mk('ACTIVITY DESCRIPTION'),
    mk('NOV 12  NOV 14  SPOTIFY  $14.34'),
    mk('NOV 20  NOV 22  GROCERY  $20.00'),
    // Printed purchases total disagrees (real sum is 34.34).
    mk('Total purchases, cash advances & interest  $99.99'),
    mk('TOTAL ACCOUNT BALANCE'),
  ];
  const res = rbcVisaParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(res.transactions.length, 2);
  assert.equal(res.warnings.length, 1, JSON.stringify(res.warnings));
  assert.ok(/mismatch/i.test(res.warnings[0]), res.warnings[0]);
  // The printed total line must not leak into the last transaction description.
  assert.ok(
    !res.transactions[1].merchantRaw.toLowerCase().includes('total purchases'),
    res.transactions[1].merchantRaw,
  );
});

test('rbcVisaParser does not warn when parsed charges match the printed purchases total', () => {
  const lines: PdfLine[] = [
    mk('Signature® RBC Rewards® Visa‡'),
    mk('CONNOR ADAMS 4510 15** **** 5234'),
    mk('STATEMENT FROM NOV 08 TO DEC 8, 2025'),
    mk('ACTIVITY DESCRIPTION'),
    mk('NOV 12  NOV 14  SPOTIFY  $14.34'),
    mk('NOV 20  NOV 22  GROCERY  $20.00'),
    mk('Total purchases, cash advances & interest  $34.34'),
    mk('TOTAL ACCOUNT BALANCE'),
  ];
  const res = rbcVisaParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.deepEqual(res.warnings, []);
});

test('rbcVisaParser does not warn (soft) when no printed total is present', () => {
  const lines: PdfLine[] = [
    mk('Signature® RBC Rewards® Visa‡'),
    mk('CONNOR ADAMS 4510 15** **** 5234'),
    mk('STATEMENT FROM NOV 08 TO DEC 8, 2025'),
    mk('ACTIVITY DESCRIPTION'),
    mk('NOV 12  NOV 14  SPOTIFY  $14.34'),
    mk('TOTAL ACCOUNT BALANCE'),
  ];
  const res = rbcVisaParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.deepEqual(res.warnings, []);
});

// ─── The bill, the period and the side panel (made-up values, real layout) ───

function visa(rows: PdfLine[], opts: { period?: string; previous?: string; balance?: string } = {}): PdfLine[] {
  return [
    mk('Signature® RBC Rewards® Visa‡'),
    mk(' SAM SAMPLE   4510 15** **** 1111'),
    mk(opts.period ?? 'STATEMENT FROM NOV 08 TO DEC 8, 2025'),
    mk(` PREVIOUS ACCOUNT BALANCE   ${opts.previous ?? '$20.00'}   IMPORTANT INFORMATION`),
    mk('ACTIVITY DESCRIPTION   AMOUNT ($)'),
    ...rows,
    mk(' TOTAL ACCOUNT BALANCE   $70.00           Minimum payment   $10.00'),
    mk(' Payment due date   DEC 29, 2025'),
    mk(`estimate is based on the Total Account Balance shown on this statement     NEW BALANCE   ${opts.balance ?? '$70.00'}`),
    mk(' NEW BALANCE           MINIMUM PAYMENT      PAYMENT DUE DATE      AMOUNT PAID'),
  ];
}
const parseVisa = (lines: PdfLine[]) => rbcVisaParser.parse(lines, { defaultCurrency: 'CAD' });

test('rbcVisaParser reads the bill: balance, minimum payment and due date', () => {
  const res = parseVisa(visa([mk('NOV 12   NOV 14   CORNER SHOP   $50.00')]));
  assert.deepEqual(res.parseErrors, []);
  assert.equal(res.header?.statementBalance, 70);
  assert.equal(res.header?.minimumPayment, 10);
  assert.equal(res.header?.paymentDueDate, '2025-12-29');
  assert.deepEqual(res.statementBalances, { opening: 20, closing: 70 });
});

test('rbcVisaParser reads a period that prints the year on both dates', () => {
  const res = parseVisa(
    visa([mk('DEC 20   DEC 22   CORNER SHOP   $50.00')], { period: 'STATEMENT FROM DEC 14, 2026 TO JAN 11, 2027' }),
  );
  assert.equal(res.header?.periodStart, '2026-12-14');
  assert.equal(res.header?.periodEnd, '2027-01-11');
  assert.equal(res.transactions[0].date, '2026-12-20');
});

test('rbcVisaParser blocks a statement whose rows do not reach the new balance', () => {
  const res = parseVisa(visa([mk('NOV 12   NOV 14   CORNER SHOP   $40.00')]));
  assert.ok(res.parseErrors.some((e) => e.blocking), JSON.stringify(res.parseErrors));
});

test('rbcVisaParser keeps the side panel out of the merchant name', () => {
  const at = (...cells: Array<[number, number, string]>): PdfLine => ({
    page: 1,
    y: 0,
    text: cells.map((c) => c[2]).join('   '),
    items: cells.map(([x, width, str]) => ({ x, width, str })),
  });
  const res = parseVisa(
    visa([
      at([178, 170, 'ACTIVITY DESCRIPTION AMOUNT ($)']),
      at([59, 183, 'NOV 12 NOV 14 CORNER SHOP ANYTOWN'], [322, 22, '$30.00'], [391, 58, 'CONTACT US']),
      at([128, 66, '11111111111111111111111']),
      at([391, 199, 'Customer Service / Lost & Stolen 1-800-000-0000']),
      at([59, 286, 'NOV 20 NOV 21 PURCHASE INTEREST 20.99% $20.00']),
      at([391, 199, 'Minimum payment $10.00']),
    ]),
  );
  assert.deepEqual(res.parseErrors, []);
  assert.deepEqual(res.transactions.map((t) => [t.merchantRaw, t.amount]), [
    ['CORNER SHOP ANYTOWN', -30],
    ['PURCHASE INTEREST 20.99%', -20],
  ]);
});
