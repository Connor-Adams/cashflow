import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PdfLine } from './types';
import { synthPdfLines } from '../../../test/helpers/syntheticPdf';
import { SYN_WS_ACCOUNT, SYN_WS_BROKERAGE } from '../../../test/helpers/syntheticStatements';
import {
  wsPdfCodeToActivity,
  WS_PDF_SKIP_CODES,
} from './wealthsimpleActivityCodes';
import {
  wealthsimpleBrokerageParser,
  parseWsBrokerageHeader,
} from './wealthsimpleBrokerage';

function mk(text: string, page = 1, y = 0): PdfLine {
  return { page, y, text };
}

// ---------------------------------------------------------------------------
// Taxonomy (shared wealthsimpleActivityCodes module)
// ---------------------------------------------------------------------------

test('wsPdfCodeToActivity aligns with TX_TO_ACTIVITY for shared codes', () => {
  assert.equal(wsPdfCodeToActivity('BUY'), 'buy');
  assert.equal(wsPdfCodeToActivity('SELL'), 'sell');
  assert.equal(wsPdfCodeToActivity('DIV'), 'dividend');
  assert.equal(wsPdfCodeToActivity('INT'), 'interest');
  assert.equal(wsPdfCodeToActivity('FPLINT'), 'interest');
  assert.equal(wsPdfCodeToActivity('FEE'), 'fee');
  assert.equal(wsPdfCodeToActivity('CONT'), 'transfer');
  assert.equal(wsPdfCodeToActivity('CRYPTORWD'), 'staking_reward');
});

test('wsPdfCodeToActivity maps cash-movement / transfer codes', () => {
  assert.equal(wsPdfCodeToActivity('DEP'), 'cash_movement');
  assert.equal(wsPdfCodeToActivity('WD'), 'cash_movement');
  assert.equal(wsPdfCodeToActivity('TRFIN'), 'transfer_in');
  assert.equal(wsPdfCodeToActivity('TRFOUT'), 'transfer_out');
  assert.equal(wsPdfCodeToActivity('ROC'), 'return_of_capital');
});

test('zero-cash stock-lending codes are flagged skip, not misclassified', () => {
  assert.ok(WS_PDF_SKIP_CODES.has('LOAN'));
  assert.ok(WS_PDF_SKIP_CODES.has('RECALL'));
  assert.equal(wsPdfCodeToActivity('LOAN'), null);
});

test('unknown code returns null', () => {
  assert.equal(wsPdfCodeToActivity('ZZZ'), null);
});

// ---------------------------------------------------------------------------
// Sniff + header (Task 6)
// ---------------------------------------------------------------------------

test('brokerage sniff accepts a managed account, but not fine print that mentions managed accounts', () => {
  const brand = mk('Wealthsimple Investments Inc.');
  assert.equal(wealthsimpleBrokerageParser.sniff([brand, mk(' MANAGED ACCOUNT')]), true);
  assert.equal(
    wealthsimpleBrokerageParser.sniff([brand, mk('managed accounts holding securities are protected by CIPF')]),
    false,
  );
});

test('brokerage sniff requires order-execution + Wealthsimple, not Questrade', () => {
  assert.equal(
    wealthsimpleBrokerageParser.sniff([
      mk('ORDER EXECUTION ONLY ACCOUNT'),
      mk('This statement is being issued to you by Wealthsimple Investments Inc.'),
      mk(' Account No.   Owner   Statement Period'),
    ]),
    true,
  );
  // A genuine Questrade statement has no "Wealthsimple" marker — must NOT match.
  assert.equal(
    wealthsimpleBrokerageParser.sniff([
      mk('QUESTRADE'),
      mk('Order execution only account'),
    ]),
    false,
  );
  // Missing the Wealthsimple marker.
  assert.equal(
    wealthsimpleBrokerageParser.sniff([mk('ORDER EXECUTION ONLY ACCOUNT')]),
    false,
  );
  // A WS statement that merely *mentions* Questrade (e.g. a transfer-in line)
  // must still match — the questrade parser's "Account #:" anchor keeps it from
  // mis-claiming these, so WS no longer has to exclude all Questrade mentions.
  assert.equal(
    wealthsimpleBrokerageParser.sniff([
      mk('ORDER EXECUTION ONLY ACCOUNT'),
      mk('Wealthsimple Investments Inc.'),
      mk('Transfer in from Questrade'),
    ]),
    true,
  );
});

test('brokerage parser declares cross-source dedup + ws_holding fingerprint', () => {
  assert.equal(wealthsimpleBrokerageParser.crossSourceDedup, 'fuzzy-window-5d');
  assert.equal(wealthsimpleBrokerageParser.holdingFingerprint, 'ws_holding');
});

test('brokerage header parses account no., period, TFSA label (real fixture line)', () => {
  const h = parseWsBrokerageHeader([
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' All figures in $CAD unless otherwise specified', 1, 781.5),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ6LMLTK8CAD   Connor Adams   2025-05-01 - 2025-05-31', 1, 749.6),
    mk(' Tax-Free Savings SDI Cash Account', 1, 699.9),
  ]);
  assert.equal(h.accountSuffix, 'HQ6LMLTK8CAD');
  assert.equal(h.accountType, 'investment');
  assert.equal(h.productLabel, 'Wealthsimple TFSA');
  assert.equal(h.periodStart, '2025-05-01');
  assert.equal(h.periodEnd, '2025-05-31');
  assert.equal(h.accountHolder, 'Connor Adams');
  assert.equal(h.currency, 'CAD');
});

test('brokerage header detects margin label + CAD currency from suffix (real fixture)', () => {
  const h = parseWsBrokerageHeader([
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ4TLFJ02CAD   Connor Adams   2026-04-01 - 2026-04-30', 1, 749.6),
    mk(' Self-directed Non-Registered Margin Account', 1, 699.9),
  ]);
  assert.equal(h.productLabel, 'Wealthsimple Investing');
  assert.equal(h.accountSuffix, 'HQ4TLFJ02CAD');
  assert.equal(h.currency, 'CAD');
});

test('brokerage header detects managed TFSA label (real fixture)', () => {
  const h = parseWsBrokerageHeader([
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' WK49ZLBK8CAD   Connor Adams   2025-02-01 - 2025-02-28', 1, 749.6),
    mk(' Tax-Free Savings Managed Cash Account', 1, 699.9),
  ]);
  assert.equal(h.productLabel, 'Wealthsimple TFSA');
  assert.equal(h.accountSuffix, 'WK49ZLBK8CAD');
});

test('brokerage label comes from the account-type line, not the statement-codes legend', () => {
  // Real-world regression: a Non-Registered account whose page-5 "Information
  // about Statement Codes" legend mentions FHSA/Tax-free must NOT be labeled
  // FHSA/TFSA. The label is the page-1 line after "Phone:".
  const h = parseWsBrokerageHeader([
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ4TLFJ02CAD   Connor Adams   2025-09-01 - 2025-09-30', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Self-directed Non-Registered Cash Account', 1, 699.9),
    mk('CONT - Contribution                 WDQ - FHSA Qualifying withdrawal', 5, 722.4),
    mk('TRFINTF - Tax-free transfer into the account', 5, 710.0),
  ]);
  assert.equal(h.productLabel, 'Wealthsimple Investing');
});

test('brokerage detects FHSA from a genuine FHSA account-type line', () => {
  const h = parseWsBrokerageHeader([
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ4TLFJ02CAD   Connor Adams   2025-09-01 - 2025-09-30', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' First Home Savings SDI Cash Account', 1, 699.9),
  ]);
  assert.equal(h.productLabel, 'Wealthsimple FHSA');
});

test('brokerage header throws when the account value line is absent', () => {
  assert.throws(
    () =>
      parseWsBrokerageHeader([
        mk('ORDER EXECUTION ONLY ACCOUNT'),
        mk(' Account No.   Owner   Statement Period'),
      ]),
    /Account No\./,
  );
});

// ---------------------------------------------------------------------------
// Holdings (Task 7) — RIGHT-anchored, real fixture lines from /tmp/ws_brk_cad
// and /tmp/ws_brk_margin.
// ---------------------------------------------------------------------------

const CAD_HEADER: PdfLine[] = [
  mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
  mk(' Account No.   Owner   Statement Period', 1, 762.2),
  mk(' HQ6LMLTK8CAD   Connor Adams   2025-05-01 - 2025-05-31', 1, 749.6),
  mk(' Tax-Free Savings SDI Cash Account', 1, 699.9),
];

test('brokerage parses self-directed (3-qty-col) Portfolio Equities holdings', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk('Portfolio Equities', 2, 786.3),
    mk(' Symbol   Total Quantity   Segregated   Quantity on      Market       Market        Book', 2, 769.6),
    mk('Quantity         Loan    Price* ($)       Value ($)      Cost* ($)', 2, 759.9),
    mk('Canadian Equities and Alternatives', 2, 743.7),
    mk(' BRP Inc   DOO   5.0509   2.0509   3.0000   $60.45 CAD   $305.32   $463.39', 2, 732.5),
    mk('The Toronto-Dominion Bank   TD   2.0766   2.0766   0.0000   $94.77 CAD   $196.79   $163.43', 2, 687.5),
    mk('Vanguard S&P 500 Index ETF   VFV   21.9905   21.9905   0.0000   $143.95     $3,165.53   $3,042.25', 2, 665.0),
    mk('CAD', 2, 655.2),
    mk(' US Equities and Alternatives', 2, 636.6),
    mk(' Total   $4,028.96   $4,108.04', 2, 615.1),
    mk(' Activity - Current period', 2, 403.1),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const holdings = result.holdings!;

  // The "Total" footer row must NOT be parsed as a holding.
  assert.equal(holdings.length, 3);

  const td = holdings.find((h) => h.security.symbol === 'TD')!;
  assert.equal(td.security.name, 'The Toronto-Dominion Bank');
  assert.equal(td.quantity, 2.0766); // first qty column = Total Quantity
  assert.equal(td.price, 94.77);
  assert.equal(td.marketValue, 196.79);
  assert.equal(td.costBasis, 163.43);
  assert.equal(td.currency, 'CAD'); // from "$94.77 CAD" suffix
  assert.equal(td.security.currency, 'CAD');
  assert.equal(td.statementDate, '2025-05-31'); // header.periodEnd
  assert.equal(td.security.assetType, null);
  assert.equal(td.unrealizedGainLoss, null);
  assert.equal(td.sourceReference, null);

  // VFV's price cell has no currency suffix (the orphan "CAD" wrapped to its
  // own bucket) → falls back to the current section currency (CAD).
  const vfv = holdings.find((h) => h.security.symbol === 'VFV')!;
  assert.equal(vfv.quantity, 21.9905);
  assert.equal(vfv.price, 143.95);
  assert.equal(vfv.marketValue, 3165.53);
  assert.equal(vfv.costBasis, 3042.25);
  assert.equal(vfv.currency, 'CAD');
});

test('brokerage parses managed (2-qty-col) holdings incl. a USD security valued in CAD', () => {
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' WK49ZLBK8CAD   Connor Adams   2025-02-01 - 2025-02-28', 1, 749.6),
    mk(' Tax-Free Savings Managed Cash Account', 1, 699.9),
    mk(' Portfolio Equities', 1, 354.4),
    mk(' Symbol   Total Quantity   Segregated         Market        Market         Book', 1, 337.7),
    mk('Quantity       Price* ($)        Value ($)       Cost* ($)', 1, 328.0),
    mk('Canadian Equities and Alternatives', 1, 311.8),
    mk(' BMO Canadian Bank Income Index ETF -         ZBI   0.1632   0.1632   $30.69 CAD   $5.00   $4.99', 1, 300.6),
    mk('CAD', 1, 290.8),
    mk('BMO Ultra Short-Term Bond ETF   ZST   0.6719   0.6719   $48.97 CAD   $32.90   $32.92', 1, 257.1),
    mk(' US Equities and Alternatives   (The conversion rate used to convert your month-end Market Value to CAD is: $1USD = $1.443800 CAD)', 1, 241.1),
    mk(' Series Portfolios - Panagram Bbb-b Clo            CLOZ   0.1123   0.1123   $27.08 USD   $4.39   $4.49', 1, 229.7),
    mk('ETF', 1, 219.9),
    mk(' Total   $49.74   $49.88', 1, 200.9),
    mk(' *Book Cost -   the total amount paid to purchase a security', 1, 180.7),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const holdings = result.holdings!;

  // 3 real holdings (ZBI, ZST, CLOZ); "Total" + orphan "CAD"/"ETF" excluded.
  assert.equal(holdings.length, 3);

  const zbi = holdings.find((h) => h.security.symbol === 'ZBI')!;
  assert.equal(zbi.quantity, 0.1632); // 2 qty cols → first is Total Quantity
  assert.equal(zbi.price, 30.69);
  assert.equal(zbi.marketValue, 5.0);
  assert.equal(zbi.costBasis, 4.99);
  assert.equal(zbi.currency, 'CAD');

  // CLOZ is in the US section AND has a "$27.08 USD" suffix.
  const cloz = holdings.find((h) => h.security.symbol === 'CLOZ')!;
  assert.equal(cloz.security.name, 'Series Portfolios - Panagram Bbb-b Clo');
  assert.equal(cloz.quantity, 0.1123);
  assert.equal(cloz.security.currency, 'USD'); // from "$27.08 USD" suffix
  // The heading says market value is converted: 0.1123 x 27.08 USD x 1.4438.
  assert.equal(cloz.currency, 'CAD');
  assert.equal(cloz.marketValue, 4.39);
  assert.equal(cloz.costBasis, 4.49);
  assert.equal(cloz.price, 39.09171861); // per unit, in the row's currency
});

// ---------------------------------------------------------------------------
// Activities (Task 8) — accumulate-until-next-row. Real fixture lines incl.
// wrap tails that START WITH A DATE (the reason a y-window does not work).
// ---------------------------------------------------------------------------

test('brokerage parses BUY activity (wrapped, executed-at date, qty, signed amount)', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk(' 2025-05-02   BUY   TD - The Toronto-Dominion Bank: Bought 0.0243 shares (executed at                            $2.14   $0.00   $50.84', 2, 375.2),
    mk('2025-05-01)', 2, 365.4),
    mk('2025-05-14   FPLINT   Stock lending monthly interest payment   $0.00   $0.01   $50.85', 2, 270.2),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const acts = result.investmentActivities!;

  const buy = acts.find((a) => a.activityType === 'buy')!;
  assert.equal(buy.security?.symbol, 'TD');
  assert.equal(buy.security?.name, 'The Toronto-Dominion Bank');
  assert.equal(buy.quantity, 0.0243);
  assert.equal(buy.amount, -2.14); // credit 0 − debit 2.14
  assert.equal(buy.tradeDate, '2025-05-01'); // executed-at, NOT the 05-02 row date
  assert.equal(buy.currency, 'CAD');
  assert.equal(buy.settlementDate, null);
  assert.match(buy.description, /executed at 2025-05-01\)/);

  const int = acts.find((a) => a.activityType === 'interest')!;
  assert.equal(int.amount, 0.01); // credit 0.01 − debit 0
  assert.equal(int.quantity, null);
  assert.equal(int.security, null);
  assert.equal(int.tradeDate, '2025-05-14'); // no executed-at → row date
});

test('brokerage drops zero-cash LOAN/RECALL rows but counts them in warnings', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk('2025-05-02   LOAN   PLUR - Plurilock Security Inc.: 7.0000 Shares on loan (executed at                                 $0.00   $0.00   $50.84', 2, 354.2),
    mk('2025-05-02)', 2, 344.4),
    mk('2025-05-08   RECALL   PLUR - Plurilock Security Inc.: Loan of 7.0000 shares terminated (executed at                      $0.00   $0.00   $50.84', 2, 333.2),
    mk('2025-05-08)', 2, 323.4),
    mk('2025-05-14   FPLINT   Stock lending monthly interest payment   $0.00   $0.01   $50.85', 2, 270.2),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const acts = result.investmentActivities!;
  // Only the FPLINT row survives; LOAN + RECALL are dropped.
  assert.equal(acts.length, 1);
  assert.equal(acts[0].activityType, 'interest');
  assert.ok(result.warnings.some((w) => /skip|LOAN|RECALL/i.test(w)));
  // The warning enumerates the skipped codes so nothing is silently lost.
  assert.ok(result.warnings.some((w) => /LOAN/.test(w) && /RECALL/.test(w)));
});

test('brokerage parses DIV wrapping 2 continuation lines (received-on date)', () => {
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' WK49ZLBK8CAD   Connor Adams   2025-02-01 - 2025-02-28', 1, 749.6),
    mk(' Tax-Free Savings Managed Cash Account', 1, 699.9),
    mk('Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk(' 2025-02-01   CONT   Contribution (executed at 2025-02-01)   $0.00   $50.00   $50.00', 2, 758.4),
    mk('2025-02-10   DIV   CLOZ - Series Portfolios - Panagram Bbb-b Clo ETF: Cash dividend                              $0.00   $0.03   $0.15', 2, 642.1),
    mk('distribution, received on 2025-02-10, record date of 2025-02-04, FX Rate:', 2, 632.4),
    mk('1.4383', 2, 622.6),
    mk('2025-02-28   FEE   Management fees for period 2025-02-01 to 2025-02-28 (executed at                              $0.02   $0.00   $0.13', 2, 611.4),
    mk('2025-02-28)', 2, 601.6),
    mk('LEVERAGE DISCLOSURE', 3, 778.0),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const acts = result.investmentActivities!;

  // CONT (transfer), DIV (dividend), FEE (fee) → 3 activities.
  assert.equal(acts.length, 3);

  const div = acts.find((a) => a.activityType === 'dividend')!;
  assert.equal(div.security?.symbol, 'CLOZ');
  assert.equal(div.security?.name, 'Series Portfolios - Panagram Bbb-b Clo ETF');
  assert.equal(div.amount, 0.03); // credit 0.03 − debit 0
  assert.equal(div.quantity, null); // dividends have no qty
  assert.equal(div.tradeDate, '2025-02-10'); // received on
  assert.match(div.description, /record date of 2025-02-04/); // continuation accumulated

  const cont = acts.find((a) => a.activityType === 'transfer')!;
  assert.equal(cont.amount, 50); // credit 50 − debit 0
  assert.equal(cont.security, null); // "Contribution ..." has no SYM - Name: pattern
  assert.equal(cont.tradeDate, '2025-02-01');

  const fee = acts.find((a) => a.activityType === 'fee')!;
  assert.equal(fee.amount, -0.02); // credit 0 − debit 0.02
  assert.equal(fee.tradeDate, '2025-02-28');
});

test('brokerage reads a description that starts on the next page, and stops before future settlements', () => {
  const lines = [
    mk('Wealthsimple Investments Inc.', 1, 100),
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 90),
    mk(' HQ1TEST00CAD   Test Person   2025-02-01 - 2025-02-28', 1, 80),
    mk(' Self-directed TFSA Account', 1, 70),
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 390),
    mk('2025-02-27   DIV   $0.00   $3.30   $8.80', 2, 60),
    mk(' 3/6', 3, 780),
    mk('Activity - Current period', 3, 760),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 3, 750),
    mk(' ACME - Acme Widgets Inc: Cash dividend distribution, received on', 3, 740),
    mk('2025-02-27, record date of 2025-02-10', 3, 730),
    mk(' Transactions for Future Settlement', 3, 700),
    mk(' Settlement Date   Transaction   Description   To be Debited ($)   To be Credited ($)', 3, 690),
    mk(' 2025-03-03   BUY   ACME - Acme Widgets Inc: Bought 0.0300 shares (executed at   $3.30   $0.00', 3, 680),
    mk('2025-02-28)', 3, 670),
  ];
  const out = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(out.investmentActivities.length, 1);
  const [dividend] = out.investmentActivities;
  assert.equal(dividend.security?.symbol, 'ACME');
  assert.equal(dividend.amount, 3.3);
  assert.equal(
    dividend.description,
    'ACME - Acme Widgets Inc: Cash dividend distribution, received on 2025-02-27, record date of 2025-02-10',
  );
});

test('brokerage emits DCTFEE on a cash account as a cash transaction, not an investment fee activity', () => {
  // DCTFEE (debit-card transaction fee) is a cash-account code: it must reach
  // the cash ledger via CASH_TXN_CODES, not be intercepted by the
  // InvestmentActivity taxonomy (which would understate spend and attach a
  // spurious investment fee to a chequing account).
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' WK3DD9X35CAD   Connor Adams   2026-02-01 - 2026-02-28', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Chequing Account', 1, 699.9),
    mk(' Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Charged ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk('2026-02-27   DCTFEE   Debit card transaction fee   $1.50   $0.00   $1,052.38', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(result.investmentActivities!.length, 0,
    `DCTFEE must not become an InvestmentActivity: ${JSON.stringify(result.investmentActivities)}`);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, -1.5); // Charged → outflow
  assert.equal(result.transactions[0].overrideTxnType, 'fee');
  assert.ok(!result.warnings.some((w) => /DCTFEE/.test(w)));
});

test('brokerage emits cash-account SPEND as a cash transaction (not an unmapped warn-skip)', () => {
  // Cash/Chequing accounts flow through this parser and carry cash-movement
  // codes the equity taxonomy does not map. These are now emitted as cash
  // Transaction rows (no longer dropped as "unmapped"). The mapped INT row
  // still becomes an InvestmentActivity, unchanged.
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' WK3DD9X35CAD   Connor Adams   2026-02-01 - 2026-02-28', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Chequing Account', 1, 699.9),
    mk(' Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk('2026-02-27   SPEND   Cash correction (executed at 2026-02-27)   $14.11   $0.00   $1,053.88', 2, 758.4),
    mk('2026-02-15   INT   Interest received   $0.00   $1.20   $1,068.00', 2, 747.0),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  // INT still becomes the only InvestmentActivity (unchanged).
  assert.equal(result.investmentActivities!.length, 1);
  assert.equal(result.investmentActivities![0].activityType, 'interest');
  // SPEND now becomes a cash Transaction (Charged 14.11 → outflow).
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, -14.11);
  assert.equal(result.transactions[0].currency, 'CAD');
  // It is NOT counted as an unmapped/skipped code anymore.
  assert.ok(!result.warnings.some((w) => /SPEND/.test(w)));
});

// ---------------------------------------------------------------------------
// Cash-account spend codes → cash Transactions (additive; equity behavior
// preserved). Real-shaped rows from WS Cash-account statements.
// ---------------------------------------------------------------------------

test('brokerage emits SPEND debit-card purchase as a negative cash transaction', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Charged ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk('2026-04-17   SPEND   Pizza Nova   $11.35   $0.00   $125.04', 2, 375.2),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  // One cash transaction, no investment activity for it.
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].merchantRaw, 'Pizza Nova');
  assert.equal(result.transactions[0].amount, -11.35); // Charged → outflow
  assert.equal(result.transactions[0].currency, 'CAD');
  assert.equal(result.transactions[0].sourceReference, null);
  // The WS SPEND code authoritatively types this as a purchase.
  assert.equal(result.transactions[0].overrideTxnType, 'purchase');
  assert.equal(result.investmentActivities!.length, 0);
  // SPEND is handled, not warned about.
  assert.ok(!result.warnings.some((w) => /SPEND/.test(w)));
});

test('brokerage emits E_TRFIN incoming e-transfer as a positive cash transaction', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Charged ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk('2026-04-13   E_TRFIN   Interac e-Transfer® Received   $0.00   $1,000.00   $7,248.76', 2, 375.2),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, 1000); // Credit → inflow
  assert.match(result.transactions[0].merchantRaw, /Interac e-Transfer/);
  // E_TRFIN says money came IN; it cannot tell an account funding transfer
  // from a payroll direct deposit, so it is a hint the narrative may beat.
  assert.equal(result.transactions[0].txnTypeHint, 'transfer');
  assert.equal(result.transactions[0].overrideTxnType, undefined);
  assert.equal(result.investmentActivities!.length, 0);
});

test('brokerage emits AFT_OUT bill payment as a negative cash transaction', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Charged ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk('2026-04-13   AFT_OUT   Pre-authorized Debit to AMEX BILL PYMT   $1,001.72   $0.00   $6,248.76', 2, 375.2),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, -1001.72); // Charged → outflow
  assert.match(result.transactions[0].merchantRaw, /AMEX/);
  // AFT_OUT means "money left the account" and covers both a plain transfer
  // and a card bill payment, so it is a HINT, not an override — otherwise it
  // suppresses detectTypeStage's card-payment rule and this row lands as a
  // transfer. It was asserted as `overrideTxnType` until that was fixed.
  assert.equal(result.transactions[0].txnTypeHint, 'transfer');
  assert.equal(result.transactions[0].overrideTxnType, undefined);
  assert.equal(result.investmentActivities!.length, 0);
});

test('brokerage REGRESSION: BUY equity + SPEND cash do not cross-contaminate', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Charged ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk(' 2025-05-02   BUY   TD - The Toronto-Dominion Bank: Bought 0.0243 shares (executed at                            $2.14   $0.00   $50.84', 2, 375.2),
    mk('2025-05-01)', 2, 365.4),
    mk('2026-04-22   SPEND   Harvey\'s   $17.61   $0.00   $107.43', 2, 355.6),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  // BUY still produces exactly one investmentActivity, unchanged.
  const buys = result.investmentActivities!.filter((a) => a.activityType === 'buy');
  assert.equal(buys.length, 1);
  assert.equal(buys[0].security?.symbol, 'TD');
  assert.equal(buys[0].quantity, 0.0243);
  assert.equal(buys[0].amount, -2.14);
  // SPEND produces exactly one cash transaction, unchanged by the BUY.
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].merchantRaw, "Harvey's");
  assert.equal(result.transactions[0].amount, -17.61);
  // No cross-contamination: BUY did not become a transaction, SPEND did not
  // become an investmentActivity.
  assert.equal(result.investmentActivities!.length, 1);
});

test('brokerage REGRESSION: pure TFSA (CONT + holding, no cash codes) → transactions stays empty', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk('Portfolio Equities', 2, 786.3),
    mk(' Symbol   Total Quantity   Segregated   Quantity on      Market       Market        Book', 2, 769.6),
    mk('Quantity         Loan    Price* ($)       Value ($)      Cost* ($)', 2, 759.9),
    mk('Canadian Equities and Alternatives', 2, 743.7),
    mk('The Toronto-Dominion Bank   TD   2.0766   2.0766   0.0000   $94.77 CAD   $196.79   $163.43', 2, 732.5),
    mk(' Total   $196.79   $163.43', 2, 615.1),
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk(' 2025-05-01   CONT   Contribution (executed at 2025-05-01)   $0.00   $50.00   $50.00', 2, 375.2),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  // No cash-spend codes → no cash transactions.
  assert.deepEqual(result.transactions, []);
  // The CONT still becomes a transfer investmentActivity (unchanged), and the
  // holding is still parsed.
  const cont = result.investmentActivities!.find((a) => a.activityType === 'transfer')!;
  assert.equal(cont.amount, 50);
  assert.equal(result.holdings!.length, 1);
  assert.equal(result.holdings![0].security.symbol, 'TD');
});

test('brokerage tracks per-table currency in split CAD/USD margin activity', () => {
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ4TLFJ02CAD   Connor Adams   2025-12-01 - 2025-12-31', 1, 749.6),
    mk(' Self-directed Non-Registered Margin Account', 1, 699.9),
    mk(' CAD Activity - Current period', 2, 679.9),
    mk(' Date   Transaction   Description   Debit ($CAD)   Credit ($CAD)   Balance ($CAD)', 2, 663.2),
    mk('2025-12-03   BUY   XEQT - iShares Core Equity ETF: Bought 1.0000 shares (executed at 2025-12-02)   $34.60   $0.00   $0.00', 2, 650.0),
    mk(' USD Activity - Current period', 2, 633.1),
    mk(' Date   Transaction   Description   Debit ($USD)   Credit ($USD)   Balance ($USD)', 2, 616.4),
    mk('2025-12-10   DIV   CLOZ - Panagram Clo ETF: Cash dividend distribution, received on 2025-12-10   $0.00   $0.05   $0.05', 2, 600.0),
    mk('STATEMENT NOTES', 3, 694.6),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const acts = result.investmentActivities!;
  const buy = acts.find((a) => a.activityType === 'buy')!;
  assert.equal(buy.currency, 'CAD');
  assert.equal(buy.security?.currency, 'CAD');
  const div = acts.find((a) => a.activityType === 'dividend')!;
  assert.equal(div.currency, 'USD'); // under the "USD Activity" table
  assert.equal(div.security?.currency, 'USD');
});

// ---------------------------------------------------------------------------
// Review fixes (2026-06): underscore codes, amended-footer noise, crypto qty.
// ---------------------------------------------------------------------------

test('brokerage handles a leading underscore-code row (AFT_IN) without corrupting the next BUY', () => {
  // Real-world: an AFT_IN deposit is the FIRST activity row. WS codes with
  // underscores must be RECOGNIZED as rows (so they finalize before the BUY)
  // and never bleed into the following activity's description. AFT_IN is a
  // cash-funding code → it now becomes a cash Transaction (it is no longer
  // dropped/warned), while the BUY is parsed independently and cleanly.
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk('2026-04-30   AFT_IN   Direct deposit   $0.00   $7,229.27   $7,229.27', 2, 375.2),
    mk(' 2026-04-30   BUY   TD - The Toronto-Dominion Bank: Bought 0.0243 shares (executed at                            $2.14   $0.00   $7,227.13', 2, 365.4),
    mk('2026-04-29)', 2, 355.6),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const acts = result.investmentActivities!;

  // AFT_IN → cash transaction (positive: Credit $7,229.27). Only the BUY is an
  // investmentActivity.
  assert.equal(acts.length, 1);
  const buy = acts[0];
  assert.equal(buy.activityType, 'buy');
  assert.equal(buy.security?.symbol, 'TD');
  assert.equal(buy.quantity, 0.0243);
  // The AFT_IN row must NOT have leaked into the BUY's description.
  assert.doesNotMatch(buy.description, /AFT_IN/);
  assert.doesNotMatch(buy.description, /Direct deposit/);
  // AFT_IN is handled as a cash transaction (not lost, not warned as unmapped).
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].merchantRaw, 'Direct deposit');
  assert.equal(result.transactions[0].amount, 7229.27);
  assert.ok(!result.warnings.some((w) => /AFT_IN/.test(w)));
});

test('brokerage skips an "Amended - Version" footer so it does not join a buy description', () => {
  // Amended statements carry a per-page footer like "Amended - Version: 2  3/6"
  // that must NOT accumulate onto the pending activity's description (which
  // would lose the symbol/qty wrap tail).
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk(' 2025-05-02   BUY   TD - The Toronto-Dominion Bank: Bought 0.0243 shares (executed at                            $2.14   $0.00   $50.84', 2, 375.2),
    mk(' Amended - Version: 2   3/6', 2, 90.0),
    mk('2025-05-01)', 2, 365.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const buy = result.investmentActivities!.find((a) => a.activityType === 'buy')!;
  assert.doesNotMatch(buy.description, /Amended/);
  assert.equal(buy.security?.symbol, 'TD');
  assert.equal(buy.quantity, 0.0243);
  assert.equal(buy.tradeDate, '2025-05-01'); // executed-at tail still captured
});

test('brokerage extracts crypto BUY symbol + quantity (cryptocurrency assetType)', () => {
  // Crypto rows have no "<TICKER> - <Name>:" prefix and no "shares" keyword —
  // "Purchase of 0.0544286100 ETH (executed at ...)". Quantity + symbol must
  // still be extracted (the fuzzy matcher keys on quantity to dedup against
  // CSV-imported crypto), and the security is tagged cryptocurrency.
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ6R28910CAD   Connor Adams   2024-10-01 - 2024-10-31', 1, 749.6),
    mk(' Self-directed Non-Registered Crypto Account', 1, 699.9),
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk('2024-10-22   BUY   Purchase of 0.0544286100 ETH (executed at 2024-10-23), FX Rate: 1.3877,                 $200.00   $0.00   $0.00', 2, 375.2),
    mk('Fee charged $3.94', 2, 365.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  const buy = result.investmentActivities!.find((a) => a.activityType === 'buy')!;
  assert.equal(buy.activityType, 'buy');
  assert.equal(buy.security?.symbol, 'ETH');
  assert.equal(buy.security?.name, 'ETH'); // crypto: symbol == name
  assert.equal(buy.security?.assetType, 'cryptocurrency');
  assert.equal(buy.quantity, 0.0544286100);
  assert.equal(buy.tradeDate, '2024-10-23'); // executed-at, not the 10-22 row date
  assert.equal(buy.amount, -200); // credit 0 − debit 200
});

// ---------------------------------------------------------------------------
// Deposit accounts (WS Cash / Chequing / Save)
//
// These run through this same parser, but they are bank accounts: every row on
// them is a cash-ledger event and belongs in `transactions`, not
// `investmentActivities`. Wealthsimple relabelled their codes in the 2026-07
// statement cycle — the recurring AMEX pre-authorized debit that carried
// AFT_OUT in June arrived as WD in July, and an incoming Interac e-Transfer
// moved from E_TRFIN to CONT. Because `wsPdfCodeToActivity` is consulted before
// CASH_TXN_CODES, WD/DEP/WDQ/CONT were intercepted as investment activities and
// the July cash flow never reached the ledger. Routing keys off the account
// type the caller supplies, not off a code list WS can rename again.
// ---------------------------------------------------------------------------

const DEPOSIT_HEADER: PdfLine[] = [
  mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
  mk('Wealthsimple Investments Inc.', 1, 780.0),
  mk(' Account No.   Owner   Statement Period', 1, 762.2),
  mk(' WK3DD9X35CAD   Connor Adams   2026-07-01 - 2026-07-31', 1, 749.6),
  mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
  mk(' Chequing Account', 1, 699.9),
  mk(' Activity - Current period', 2, 786.3),
  mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
];

test('deposit account: WD pre-authorized debit becomes a cash transaction, not a cash_movement activity', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-15   WD   Pre-authorized Debit to AMEX BILL PYMT   $11,922.90   $0.00   $2,410.55', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.investmentActivities!.length, 0);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, -11922.9);
  assert.equal(result.transactions[0].merchantRaw, 'Pre-authorized Debit to AMEX BILL PYMT');
  // A hint, so detectTypeStage can promote this to `payment` at commit time.
  assert.equal(result.transactions[0].txnTypeHint, 'transfer');
});

test('deposit account: CONT incoming e-transfer becomes a cash transaction', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-19   CONT   Interac e-Transfer® Received from ZHENYUN GAO   $0.00   $150.00   $2,560.55', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.investmentActivities!.length, 0);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, 150);
  assert.equal(result.transactions[0].txnTypeHint, 'transfer');
});

test('deposit account: INT interest received becomes a cash transaction typed interest', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-01   INT   Interest received (executed at 2026-07-01)   $0.00   $8.58   $2,419.13', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.investmentActivities!.length, 0);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, 8.58);
  assert.equal(result.transactions[0].overrideTxnType, 'interest');
});

test('deposit account: TRFIN / TRFOUT money transfers become cash transactions', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-14   TRFIN   Money transfer into the account (executed at 2026-07-14)   $0.00   $6,000.00   $8,419.13', 2, 758.4),
    mk('2026-07-06   TRFOUT   Money transfer out of the account (executed at 2026-07-06)   $1,001.34   $0.00   $7,417.79', 2, 747.0),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.investmentActivities!.length, 0);
  assert.equal(result.transactions.length, 2);
  assert.deepEqual(
    result.transactions.map((t) => t.amount).sort((a, b) => a - b),
    [-1001.34, 6000],
  );
  assert.ok(result.transactions.every((t) => t.txnTypeHint === 'transfer'));
});

test('deposit account: the trade-date parenthetical still wins over the posting date', () => {
  // "executed at" is the real event date; the row's first cell is the posting
  // date. The cash branch already honoured this for SPEND — deposit routing
  // must not regress it.
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-31   TRFOUT   Money transfer out of the account (executed at 2026-07-28)   $250.00   $0.00   $2,160.55', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].date, '2026-07-28');
});

test('deposit account: SPEND still routes to the cash ledger with its purchase type', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-11   SPEND   Bar Burrito   $14.11   $0.00   $2,396.44', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.investmentActivities!.length, 0);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, -14.11);
  assert.equal(result.transactions[0].overrideTxnType, 'purchase');
});

test('deposit account: zero-cash skip codes stay skipped, never become transactions', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-20   JRL   Journal entry   $0.00   $0.00   $2,410.55', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.deepEqual(result.transactions, []);
  assert.equal(result.investmentActivities!.length, 0);
  assert.ok(result.warnings.some((w) => /JRL/.test(w)));
});

test('deposit account: a security-bearing row stays an investment activity', () => {
  // A deposit statement should never carry one, but if it does, fabricating a
  // cash transaction would lose the security. Keep it as investment activity.
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-22   BUY   VFV - Vanguard S&P 500 Index ETF: Bought 1.0 shares (executed at 2026-07-22)   $150.00   $0.00   $2,260.55', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.deepEqual(result.transactions, []);
  assert.equal(result.investmentActivities!.length, 1);
  assert.equal(result.investmentActivities![0].security!.symbol, 'VFV');
});

test('brokerage account: CONT and INT are unaffected by deposit routing', () => {
  const lines: PdfLine[] = [
    ...CAD_HEADER,
    mk(' Activity - Current period', 2, 403.1),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 386.4),
    mk(' 2026-07-01   CONT   Contribution (executed at 2026-07-01)   $0.00   $50.00   $50.00', 2, 375.2),
    mk(' 2026-07-01   INT   Interest received   $0.00   $1.20   $51.20', 2, 364.0),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'investment',
  });
  assert.deepEqual(result.transactions, []);
  assert.equal(result.investmentActivities!.length, 2);
});

// ---------------------------------------------------------------------------
// Authoritative code vs guessed code.
//
// SPEND / OBP / INT / FEE name what the row IS. The movement codes
// (WD / DEP / CONT / TRFIN / TRFOUT / AFT_* / E_TRF*) only say which direction
// the money went, and Wealthsimple uses the same code for a plain withdrawal
// and for a credit-card bill payment. Those emit a hint the narrative detector
// is allowed to beat.
// ---------------------------------------------------------------------------

test('deposit account: an ambiguous movement code emits a hint, never an override', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-15   WD   Pre-authorized Debit to AMEX BILL PYMT   $11,922.90   $0.00   $2,410.55', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.transactions[0].txnTypeHint, 'transfer');
  assert.equal(result.transactions[0].overrideTxnType, undefined);
});

test('deposit account: SPEND stays authoritative', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-11   SPEND   Bar Burrito   $14.11   $0.00   $2,396.44', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.transactions[0].overrideTxnType, 'purchase');
  assert.equal(result.transactions[0].txnTypeHint, undefined);
});

test('deposit account: INT stays authoritative', () => {
  const lines: PdfLine[] = [
    ...DEPOSIT_HEADER,
    mk('2026-07-01   INT   Interest received (executed at 2026-07-01)   $0.00   $8.58   $2,419.13', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, {
    defaultCurrency: 'CAD',
    accountType: 'checking',
  });
  assert.equal(result.transactions[0].overrideTxnType, 'interest');
  assert.equal(result.transactions[0].txnTypeHint, undefined);
});

// ---------------------------------------------------------------------------
// Forward fix (part 1a): a cash crossing on a BROKERAGE account must produce its
// cash leg at import time, not only an InvestmentActivity.
//
// Without this the converter is a permanent cleanup job rather than a one-off:
// every new statement re-creates the hole that lost a $15,000 owner draw. The
// mirror also has to carry an authoritative txnType, because the allowlisted codes
// are absent from CASH_CODE_TXN_TYPE, so it would otherwise be typed 'unknown' for
// a positive row — and because the narrative detector matches "transfer out of the
// account" but not "transfer into the account".
// ---------------------------------------------------------------------------

test('brokerage TRFOUT emits both an activity and a typed cash mirror', () => {
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ8H0GZ07CAD   Connor Adams   2026-01-01 - 2026-01-31', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Margin Account', 1, 699.9),
    mk(' Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk('2026-01-10   TRFOUT   Money transfer out of the account   $15,000.00   $0.00   $0.00', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });

  // The investment side is unchanged — this is the account's own ledger.
  assert.equal(result.investmentActivities!.length, 1);
  assert.equal(result.investmentActivities![0].activityType, 'transfer_out');

  // And the cash side now exists, so the tax engine can see the draw.
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, -15000);
  // Authoritative, not a hint: the narrative cannot be relied on for the
  // symmetric "transfer into the account" wording.
  assert.equal(result.transactions[0].overrideTxnType, 'transfer');
});

test('brokerage TRFIN — the wording the narrative detector misses — also mirrors', () => {
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ8H0GZ07CAD   Connor Adams   2026-07-01 - 2026-07-31', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Margin Account', 1, 699.9),
    mk(' Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk('2026-07-06   TRFIN   Money transfer into the account   $0.00   $10,000.00   $10,000.00', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(result.investmentActivities!.length, 1);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].amount, 10000);
  assert.equal(result.transactions[0].overrideTxnType, 'transfer');
});

test('a brokerage BUY still produces no cash mirror', () => {
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ8H0GZ07CAD   Connor Adams   2026-01-01 - 2026-01-31', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Margin Account', 1, 699.9),
    mk(' Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk('2026-01-02   BUY   XEQT - iShares: Bought 100 shares (executed at 2026-01-02)   $7,500.51   $0.00   $0.00', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(result.investmentActivities!.length, 1);
  assert.equal(result.transactions.length, 0);
});

test('an in-kind securities transfer gets NO cash mirror', () => {
  // TRFINTF maps to transfer_in, but shares moving in kind are not cash. The
  // retroactive converter gates on `securityId == null`; the forward fix must gate
  // on the same thing or it invents money that never moved.
  const lines: PdfLine[] = [
    mk('ORDER EXECUTION ONLY ACCOUNT', 1, 798.8),
    mk(' Account No.   Owner   Statement Period', 1, 762.2),
    mk(' HQ8H0GZ07CAD   Connor Adams   2026-01-01 - 2026-01-31', 1, 749.6),
    mk('Phone: (416) 595-7200 Fax: (647) 245-1002', 1, 713.2),
    mk(' Margin Account', 1, 699.9),
    mk(' Activity - Current period', 2, 786.3),
    mk(' Date   Transaction   Description   Debit ($)   Credit ($)   Balance ($)', 2, 769.6),
    mk('2026-01-15   TRFINTF   XEQT - iShares Core Equity ETF: Transferred in 100 shares   $0.00   $12,345.00   $12,345.00', 2, 758.4),
  ];
  const result = wealthsimpleBrokerageParser.parse(lines, { defaultCurrency: 'CAD' });
  assert.equal(result.investmentActivities!.length, 1, 'still an activity');
  assert.equal(
    result.transactions.length,
    0,
    `securities are not cash: ${JSON.stringify(result.transactions)}`,
  );
});

// ---------------------------------------------------------------------------
// The synthetic statement the async-import integration tests push through the
// pipeline as a rendered PDF (test/helpers/syntheticStatements.ts).
// ---------------------------------------------------------------------------

test('synthetic WS brokerage statement parses to 2 holdings + 3 activities', () => {
  const result = wealthsimpleBrokerageParser.parse(synthPdfLines(SYN_WS_BROKERAGE), { defaultCurrency: 'CAD' });
  assert.equal(wealthsimpleBrokerageParser.sniff(synthPdfLines(SYN_WS_BROKERAGE)), true);
  assert.equal(result.header?.accountSuffix, SYN_WS_ACCOUNT);
  assert.equal(result.header?.productLabel, 'Wealthsimple TFSA');
  assert.deepEqual(
    result.holdings!.map((h) => [h.security.symbol, h.quantity, h.marketValue, h.costBasis]).sort(),
    [['EXBK', 2.5, 200, 190], ['SMPL', 10, 250, 240]],
  );
  assert.deepEqual(
    result.investmentActivities!.map((a) => [a.activityType, a.tradeDate, a.amount]),
    [['transfer', '2024-05-02', 100], ['buy', '2024-05-03', -50], ['interest', '2024-05-15', 0.01]],
  );
  assert.deepEqual(result.warnings, []);
});
