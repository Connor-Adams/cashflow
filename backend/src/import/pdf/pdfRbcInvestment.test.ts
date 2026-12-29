/**
 * Unit tests for the RBC investment (TFSA / RDSP) PDF parser body sections.
 *
 * pdfjs v5 glues an entire transaction row into a SINGLE positioned span (see
 * the parseInvestmentDetails comment and rbcPersonalBanking.ts) — so the
 * savings-deposit parser must extract money tokens from the LINE TEXT, not
 * from per-column `items` spans, or real TFSA cash rows vanish silently.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PdfLine, PdfTextSpan } from './types';
import { rbcInvestmentParser } from './rbcInvestment';

/** A line whose entire row of text is ONE glued span (pdfjs v5 behavior). */
function mkGlued(text: string, page = 1, y = 0, x = 47): PdfLine {
  const span: PdfTextSpan = { x, width: text.length * 5, str: text.trim() };
  return { page, y, text, items: [span] };
}

function tfsaHeader(): PdfLine[] {
  return [
    mkGlued('Your investment statement', 1, 780),
    mkGlued('January 1, 2025 to December 31, 2025', 1, 760),
    mkGlued('Your account number  435516430', 1, 700),
    mkGlued('Tax-Free Savings Account', 1, 680),
  ];
}

test('sniff — matches TFSA investment statement', () => {
  assert.equal(rbcInvestmentParser.sniff(tfsaHeader()), true);
});

test('savings deposit row glued into a single span is parsed, not silently dropped', () => {
  const lines: PdfLine[] = [
    ...tfsaHeader(),
    mkGlued('Your savings deposit activity', 2, 600),
    mkGlued('RBC Savings Deposit', 2, 588),
    mkGlued('Opening Balance   0.00', 2, 576),
    mkGlued('Dec 23 2025   Contribution   1,000.00   1,000.00', 2, 564),
    mkGlued('Closing Balance   1,000.00', 2, 552),
    mkGlued('Information about your account', 2, 500),
  ];
  const out = rbcInvestmentParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(
    out.transactions.length,
    1,
    `expected 1 savings txn, got ${JSON.stringify(out.transactions)}`,
  );
  const t = out.transactions[0];
  assert.equal(t.date, '2025-12-23');
  assert.equal(t.merchantRaw, 'Contribution');
  assert.equal(t.amount, 1000);
  assert.equal(t.currency, 'CAD');
});

test('savings deposit section with only opening/closing balances emits no transactions', () => {
  const lines: PdfLine[] = [
    ...tfsaHeader(),
    mkGlued('Your savings deposit activity', 2, 600),
    mkGlued('RBC Savings Deposit', 2, 588),
    mkGlued('Opening Balance   1,000.00', 2, 576),
    mkGlued('Closing Balance   1,000.00', 2, 552),
    mkGlued('Information about your account', 2, 500),
  ];
  const out = rbcInvestmentParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.deepEqual(out.transactions, []);
});

// ---- Fund activity. The numbers and the label of one row are extracted as two
// lines about 1.1 units apart, and either can come first. ----

function fundStatement(...activityRows: string[]): PdfLine[] {
  const texts = [
    'Your investment activity with Royal Mutual Funds Inc.',
    'Transaction                 transaction ($)   price ($)           of units    units you own   Total value ($)',
    'Example Growth Portfolio - Sr. A (RBF999)',
    ...activityRows,
    'Page 6 of 8',
    'How to reach us   How to invest with us',
  ];
  return [
    mkGlued('Your investment statement', 1, 780),
    mkGlued('April 1, 2026 to June 30, 2026', 1, 760),
    mkGlued('Your account number  100000001', 1, 700),
    mkGlued('Registered Disability Savings Plan', 1, 680),
    ...texts.map((text, i) => mkGlued(text, 6, 600 - i * 12)),
  ];
}

function fundActivities(...activityRows: string[]) {
  const out = rbcInvestmentParser.parse(fundStatement(...activityRows), { defaultCurrency: 'CAD' });
  return {
    warnings: out.warnings,
    rows: (out.investmentActivities ?? []).map((a) => ({
      type: a.activityType,
      date: a.tradeDate,
      description: a.description,
      quantity: a.quantity,
      price: a.price,
      amount: a.amount,
    })),
  };
}

const OPENING = ['10.0000   100.000   1,000.00', 'Opening Balance'];
const CLOSING = ['Jun 30 2026                              12.0000   110.000   1,320.00', 'Closing Balance'];

test('fund activity: a switch into the fund with its label on the next line is a purchase', () => {
  const { rows, warnings } = fundActivities(
    ...OPENING,
    'Jun 03 2026                       110.00   11.0000   10.000   110.000   1,210.00',
    'Investment Switch',
    ...CLOSING,
  );
  assert.deepEqual(rows, [{
    type: 'buy',
    date: '2026-06-03',
    description: 'Investment Switch — Example Growth Portfolio - Sr. A',
    quantity: 10,
    price: 11,
    amount: -110,
  }]);
  assert.deepEqual(warnings, []);
});

test('fund activity: a closing balance with its label on the next line is not an activity', () => {
  assert.deepEqual(fundActivities(...OPENING, ...CLOSING).rows, []);
});

test('fund activity: reinvested income reads the same whichever line comes first', () => {
  const numbers = '55.00   11.0000   5.000   105.000   1,155.00';
  const expected = [{
    type: 'reinvestment',
    date: '2026-06-23',
    description: 'Income Reinvested — Example Growth Portfolio - Sr. A',
    quantity: 5,
    price: 11,
    amount: 55,
  }];
  const labelLast = fundActivities(
    ...OPENING,
    'Jun 23 2026   Income Record Date Holdings   100.000',
    `Jun 23 2026                           ${numbers}`,
    'Income Reinvested',
    '0.0000   0.000',
    '( 0.5500000 per Unit )',
    ...CLOSING,
  );
  const numbersFirst = fundActivities(
    ...OPENING,
    'Jun 23 2026   Income Record Date Holdings   100.000',
    numbers,
    'Jun 23 2026   Income Reinvested',
    '0.0000   0.000',
    '( 0.5500000 per Unit )',
    '12.0000   105.000   1,260.00',
    'Jun 30 2026   Closing Balance',
  );
  assert.deepEqual(labelLast.rows, expected);
  assert.deepEqual(numbersFirst.rows, expected);
});

test('fund activity: a switch out of the fund is a sale', () => {
  const { rows } = fundActivities(
    ...OPENING,
    'Jun 03 2026                       -110.00   11.0000   -10.000   90.000   990.00',
    'Investment Switch',
    ...CLOSING,
  );
  assert.deepEqual(rows.map((r) => [r.type, r.quantity, r.amount]), [['sell', 10, 110]]);
});

test('fund activity: an unfamiliar label that moves units is still money in or out', () => {
  const { rows } = fundActivities(
    ...OPENING,
    'Jun 03 2026                       110.00   11.0000   10.000   110.000   1,210.00',
    'Government Grant',
    ...CLOSING,
  );
  assert.deepEqual(rows.map((r) => [r.type, r.quantity, r.amount]), [['buy', 10, -110]]);
});

test('fund activity: return of capital, which moves no units, is left as it was', () => {
  const { rows } = fundActivities(
    'Jun 01 2026   Return of Capital   30.00',
    '(0.0800000)',
    ...OPENING,
    ...CLOSING,
  );
  assert.deepEqual(rows, [{
    type: 'other',
    date: '2026-06-01',
    description: 'Return of Capital — Example Growth Portfolio - Sr. A',
    quantity: null,
    price: null,
    amount: 30,
  }]);
});

test('fund activity: a row with no label is reported, never guessed at', () => {
  const { rows, warnings } = fundActivities(
    ...OPENING,
    'Jun 03 2026                       110.00   11.0000   10.000   110.000   1,210.00',
    'Jun 05 2026                       220.00   11.0000   20.000   130.000   1,430.00',
    'Purchase',
    ...CLOSING,
  );
  assert.deepEqual(rows.map((r) => [r.type, r.date]), [['buy', '2026-06-05']]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2026-06-03/);
});

// ---- Savings deposit rows split into two lines the same way. ----

function savingsDeposit(...rows: string[]) {
  const texts = [
    'Your investment activity with Royal Bank of Canada',
    'Your savings deposit activity',
    'Amount of',
    'Transaction                                        transaction ($)   Total value ($)',
    'RBC Savings Deposit',
    ...rows,
    'Page 4 of 8',
  ];
  const lines = [
    ...fundStatement(...OPENING, ...CLOSING).slice(0, 4),
    ...texts.map((text, i) => mkGlued(text, 4, 690 - i * 12)),
    ...fundStatement(...OPENING, ...CLOSING).slice(4),
  ];
  const out = rbcInvestmentParser.parse(lines, { defaultCurrency: 'CAD' });
  return {
    warnings: out.warnings,
    rows: out.transactions.map((t) => ({
      date: t.date,
      text: t.merchantRaw,
      amount: t.amount,
      type: t.overrideTxnType ?? null,
      hint: t.txnTypeHint ?? null,
    })),
  };
}

const INTEREST = { date: '2026-06-03', text: 'Interest Reinvested', amount: 1.25, type: 'interest', hint: null };
const SWITCH = { date: '2026-06-03', text: 'Investment Switch', amount: -501.25, type: 'investment', hint: null };

test('savings deposit: rows with their numbers on the line above are read', () => {
  const { rows, warnings } = savingsDeposit(
    '500.00',
    'Opening Balance',
    '1.25   501.25',
    'Jun 03 2026   Interest Reinvested',
    '-501.25   0.00',
    'Jun 03 2026   Investment Switch',
    '0.00',
    'Jun 30 2026   Closing Balance',
  );
  assert.deepEqual(rows, [INTEREST, SWITCH]);
  assert.deepEqual(warnings, []);
});

test('savings deposit: rows with their label on the line below are read the same', () => {
  const { rows, warnings } = savingsDeposit(
    '500.00',
    'Opening Balance',
    'Jun 03 2026                       1.25   501.25',
    'Interest Reinvested',
    'Jun 03 2026                       -501.25   0.00',
    'Investment Switch',
    'Jun 30 2026                       0.00',
    'Closing Balance',
  );
  assert.deepEqual(rows, [INTEREST, SWITCH]);
  assert.deepEqual(warnings, []);
});

test('savings deposit: money going out is never left to be guessed as spending', () => {
  const { rows } = savingsDeposit('-40.00   460.00', 'Jun 10 2026   Withdrawal');
  assert.deepEqual(rows, [
    { date: '2026-06-10', text: 'Withdrawal', amount: -40, type: null, hint: 'transfer' },
  ]);
});

test('a row with a label but no amount is reported, not dropped in silence', () => {
  const { rows, warnings } = savingsDeposit('Jun 10 2026   Contribution', '500.00', 'Jun 30 2026   Closing Balance');
  assert.deepEqual(rows, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2026-06-10/);
});
