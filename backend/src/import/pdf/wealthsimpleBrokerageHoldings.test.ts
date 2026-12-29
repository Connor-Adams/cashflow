import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PdfLine, PdfParseContext } from './types';
import { wealthsimpleBrokerageParser } from './wealthsimpleBrokerage';

// Every account, name and amount here is made up; only the layout is real.

function lines(...texts: string[]): PdfLine[] {
  return texts.map((text) => ({ page: 1, y: 0, text }));
}

const HEADER = [
  'ORDER EXECUTION ONLY ACCOUNT',
  ' Account No.   Owner   Statement Period',
  ' AB1234567CAD   Sam Sample   2027-10-01 - 2027-10-31',
  'Phone: (000) 000-0000 Fax: (000) 000-0000',
  ' Order Execution Only TFSA Account',
];

/** The "Portfolio Cash" block of an account that can hold both currencies. */
function dualCash(combined: string, cad: string, usd: string): string[] {
  return [
    ' Portfolio Cash',
    ' Combined ($CAD)*   CAD Transactions ($CAD)   USD Transactions ($USD)',
    ' Last Statement Cash Balance   $1.00   $1.00   $0.00',
    `Closing Cash Balance   ${combined}   ${cad}   ${usd}`,
    ' * The conversion rate used to convert your month-end Portfolio Closing Cash Balance to CAD is: $1 USD = $1.500000 CAD.',
    'Prior month conversion rate used to convert your Last Statement Cash Balance to CAD is $1 USD = $1.250000 CAD.',
  ];
}

const ASSETS = [
  'Portfolio Assets',
  ' Symbol   Total     Segregated  Quantity on       Market        Market         Book',
  'Quantity        Quantity        Loan    Price* ($)       Value* ($)       Cost* ($)',
  'Canadian Equities and Alternatives',
];

function parse(texts: string[], accountType: PdfParseContext['accountType'] = 'investment') {
  return wealthsimpleBrokerageParser.parse(lines(...HEADER, ...texts), {
    defaultCurrency: 'CAD',
    accountType,
  });
}

/** symbol, currency, quantity, price, market value, cost. */
function rows(texts: string[], accountType?: PdfParseContext['accountType']) {
  return (parse(texts, accountType).holdings ?? []).map((h) => [
    h.security.symbol,
    h.currency,
    h.quantity,
    h.price,
    h.marketValue,
    h.costBasis,
  ]);
}

test('WS holdings: reads the "Portfolio Assets" table, wrapped currencies and all', () => {
  const texts = [
    'Total Portfolio   $6,350.00   100.00   $5,000.00   100.00',
    ...dualCash('$0.00', '$0.00', '$0.00'),
    ...ASSETS,
    // both currencies wrapped to the next line
    ' Sample Core ETF   AAA   100.0000   100.0000   0.0000   $40.00 CAD   $4,000.00     $3,000.00',
    'CAD       CAD',
    // the price column runs into the value column
    'Example Investments Inc. - Large       BBB   10.0000   10.0000   0.0000   $180.00 $1,800.00 CAD   $1,500.00 CAD',
    'Index ETF                                        CAD',
    // every currency wrapped
    'Physically backed gold   GOLD   0.0800   0.0800   0.0000   $5,000.00      $400.00      $350.00',
    'CAD       CAD       CAD',
    ' US Equities and Alternatives',
    ' Example US Co   CCC   1.0000   0.0000   1.0000   $100.00 USD   $100.00 USD   $80.00 USD',
    '*Book Cost -   the total amount paid to purchase a security',
    ' Stock Lending',
    ' CCC   $0.00   $94.00   $0.00   $92.00',
    ' CAD Activity - Current period',
  ];
  assert.deepEqual(rows(texts), [
    ['AAA', 'CAD', 100, 40, 4000, 3000],
    ['BBB', 'CAD', 10, 180, 1800, 1500],
    ['GOLD', 'CAD', 0.08, 5000, 400, 350],
    ['CCC', 'USD', 1, 100, 100, 80],
  ]);
  assert.deepEqual(parse(texts).warnings, []);
});

test('WS holdings: closing cash is a holding per currency, never the combined figure', () => {
  const texts = [
    'Total Portfolio   $1,300.00   100.00   $1,200.00   100.00',
    ...dualCash('$300.00', '$150.00', '$100.00'),
    ...ASSETS,
    ' Sample Core ETF   AAA   25.0000   25.0000   0.0000   $40.00 CAD   $1,000.00 CAD   $900.00 CAD',
    ' CAD Activity - Current period',
  ];
  assert.deepEqual(rows(texts), [
    ['AAA', 'CAD', 25, 40, 1000, 900],
    ['CAD', 'CAD', 150, 1, 150, 150],
    ['USD', 'USD', 100, 1, 100, 100],
  ]);
  // The identity the holdings report gives cash, so both land on one security.
  const cash = parse(texts).holdings?.[1];
  assert.deepEqual(cash?.security, { symbol: 'CAD', name: 'CAD', assetType: 'currency', currency: 'CAD' });
  assert.equal(cash?.statementDate, '2027-10-31');
  assert.equal(cash?.unrealizedGainLoss, 0);
});

test('WS holdings: an account with one cash column reads the figure next to the label', () => {
  assert.deepEqual(
    rows([
      'Total Portfolio   $1,010.50   100.00   $910.50   100.00',
      'Closing Cash Balance   $10.50                           Dividends   $3.00',
      'Portfolio Equities',
      ' Sample Core ETF   AAA   25.0000   25.0000   0.0000   $40.00 CAD   $1,000.00 CAD   $900.00 CAD',
      ' Activity - Current period',
    ]),
    [
      ['AAA', 'CAD', 25, 40, 1000, 900],
      ['CAD', 'CAD', 10.5, 1, 10.5, 10.5],
    ],
  );
});

test('WS holdings: a zero balance adds no cash row beside other holdings', () => {
  assert.deepEqual(
    rows([
      ...dualCash('$0.00', '$0.00', '$0.00'),
      ...ASSETS,
      ' Sample Core ETF   AAA   25.0000   25.0000   0.0000   $40.00 CAD   $1,000.00 CAD   $900.00 CAD',
    ]),
    [['AAA', 'CAD', 25, 40, 1000, 900]],
  );
});

test('WS holdings: an emptied account still leaves a snapshot', () => {
  // With no row at all the previous statement would stay the newest one, and
  // what it lists would count as still held.
  assert.deepEqual(
    rows([
      'Total Portfolio   $0.00   100.00   $0.00   100.00',
      ...dualCash('$0.00', '$0.00', '$0.00'),
      ' CAD Activity - Current period',
    ]),
    [['CAD', 'CAD', 0, 1, 0, 0]],
  );
});

test('WS holdings: a chequing or savings account gets no cash holding', () => {
  // Its balance comes from its transactions, so a holding would count it twice.
  const texts = [
    'Total Portfolio   $150.00   100.00   $150.00   100.00',
    'Closing Cash Balance   $150.00                           Dividends   $0.00',
    ' Activity - Current period',
  ];
  assert.deepEqual(rows(texts, 'checking'), []);
  assert.deepEqual(rows(texts, 'savings'), []);
  assert.deepEqual(rows(texts, 'investment'), [['CAD', 'CAD', 150, 1, 150, 150]]);
});

test('WS holdings: a position without a price is kept, with no value', () => {
  // Dropping it would read as sold.
  const texts = [
    'Total Portfolio   $1,000.00   100.00   $1,050.00   100.00',
    ...dualCash('$0.00', '$0.00', '$0.00'),
    ...ASSETS,
    ' Sample Core ETF   AAA   25.0000   25.0000   0.0000   $40.00 CAD   $1,000.00 CAD   $900.00 CAD',
    // the footnote marker takes the name's place and the name wraps
    '1   HLT   250.0000   250.0000   0.0000   N/A   N/A   $150.00 CAD',
    'Halted Example Inc.',
  ];
  assert.deepEqual(rows(texts), [
    ['AAA', 'CAD', 25, 40, 1000, 900],
    ['HLT', 'CAD', 250, null, null, 150],
  ]);
  assert.equal(parse(texts).holdings?.[1].security.name, 'Halted Example Inc.');
  assert.deepEqual(parse(texts).warnings, []);
});

test('WS holdings: crypto is valued in the account currency though priced in USD', () => {
  const texts = [
    'Total Portfolio   $1,210.00   100.00   $1,000.00   100.00',
    ...dualCash('$10.00', '$10.00', '$0.00'),
    ' Crypto Portfolio',
    ' Crypto Staking Rewards',
    ' Crypto Asset   Symbol   Rewards',
    ' Examplecoin   EXC   0.0001000000',
    ' Holdings',
    ' Crypto Asset   Symbol   Total Quantity   Segregated Quantity   Staked     Market   Market     Book',
    ' Examplecoin   EXC   0.0100000000   0.0100000000   0.0000000000   $80,000.00  $1,200.00   $990.00',
    'USD',
    ' Total',
    '$1,200.00   $990.00',
    ' (The conversion rate used to convert your month-end Market Value to CAD is: $1USD = $1.500000 CAD)',
    ' Activity - Current period',
  ];
  assert.deepEqual(rows(texts), [
    ['EXC', 'CAD', 0.01, 120000, 1200, 990],
    ['CAD', 'CAD', 10, 1, 10, 10],
  ]);
  assert.equal(parse(texts).holdings?.[0].security.assetType, 'cryptocurrency');
});

test('WS holdings: a table that misses the printed total is not stored', () => {
  // A row the parser cannot read is absent, and absent means sold.
  const r = parse([
    'Total Portfolio   $1,300.00   100.00   $1,200.00   100.00',
    ...dualCash('$0.00', '$0.00', '$0.00'),
    ...ASSETS,
    ' Sample Core ETF   AAA   25.0000   25.0000   0.0000   $40.00 CAD   $1,000.00 CAD   $900.00 CAD',
    'Unreadable row   300.00',
  ]);
  assert.deepEqual(r.holdings, []);
  assert.match(r.warnings.join('\n'), /1000\.00.*1300\.00/);
});
