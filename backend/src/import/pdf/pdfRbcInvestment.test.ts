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

// ─── fund activity (all values below are made up) ───────────────────────────

/** An RDSP statement whose fund activity section holds `rows`. */
function rdspActivity(...rows: string[]) {
  const lines: PdfLine[] = [
    mkGlued('Your investment statement', 1, 780),
    mkGlued('April 1, 2027 to June 30, 2027', 1, 760),
    mkGlued('Your account number  400000001', 1, 700),
    mkGlued('Registered Disability Savings Plan', 1, 680),
    mkGlued('Your investment activity with Royal Mutual Funds Inc.', 2, 600),
    mkGlued('Example Growth Portfolio - Sr. A (RBF999)', 2, 588),
    ...rows.map((text, i) => mkGlued(text, 2, 576 - i)),
    mkGlued('How to reach us', 2, 100),
  ];
  const out = rbcInvestmentParser.parse(lines, { defaultCurrency: 'CAD' });
  return (out.investmentActivities ?? []).map((a) => [
    a.tradeDate,
    a.activityType,
    a.description,
    a.quantity,
    a.price,
    a.amount,
  ]);
}

test('fund activity: the row label may sit on the line below its numbers', () => {
  assert.deepEqual(
    rdspActivity(
      '40.0000   1,000.000   40,000.00',
      'Opening Balance',
      'Apr 23 2027                           410.00   41.0000   10.000   1,010.000   41,410.00',
      'Income Reinvested',
      'Jun 30 2027                                   42.0000   1,010.000   42,420.00',
      'Closing Balance',
    ),
    [['2027-04-23', 'reinvestment', 'Income Reinvested — Example Growth Portfolio - Sr. A', 10, 41, 410]],
  );
});

test('fund activity: numbers above the label still parse', () => {
  assert.deepEqual(
    rdspActivity('410.00   41.0000   10.000   1,010.000   41,410.00', 'Apr 23 2027   Income Reinvested'),
    [['2027-04-23', 'reinvestment', 'Income Reinvested — Example Growth Portfolio - Sr. A', 10, 41, 410]],
  );
});

test('fund activity: an investment switch is a buy or a sell by the way the units move', () => {
  assert.deepEqual(
    rdspActivity(
      'May 03 2027                       800.00   40.0000   20.000   1,020.000   40,800.00',
      'Investment Switch',
      'May 04 2027                       -400.00   40.0000   -10.000   1,010.000   40,400.00',
      'Investment Switch',
    ),
    [
      ['2027-05-03', 'buy', 'Investment Switch — Example Growth Portfolio - Sr. A', 20, 40, -800],
      ['2027-05-04', 'sell', 'Investment Switch — Example Growth Portfolio - Sr. A', 10, 40, 400],
    ],
  );
});
