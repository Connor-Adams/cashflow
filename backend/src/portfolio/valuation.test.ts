/**
 * Unit tests for the pure holding-valuation helper.
 *
 * Covers the quote-vs-broker per-unit sanity guard added for issue #549:
 * a live quote that diverges implausibly from the broker-imported per-unit
 * price (a symbol→ticker collision, e.g. "GOLD" resolving to GoldMining Inc
 * GOLD.TO) must NOT override the correct broker-imported market value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  inOneCurrency,
  quoteForHolding,
  resolveHoldingMarketValue,
  valueHolding,
  QUOTE_DIVERGENCE_RATIO,
} from './valuation';

test('resolveHoldingMarketValue — quote used when no broker value to compare', () => {
  const r = resolveHoldingMarketValue({
    quantity: 10,
    importedValue: null,
    importedPrice: null,
    quotePrice: 5,
  });
  assert.equal(r.marketValue, 50);
  assert.equal(r.usedQuote, true);
});

test('resolveHoldingMarketValue — falls back to imported value when no quote', () => {
  const r = resolveHoldingMarketValue({
    quantity: 10,
    importedValue: 123.45,
    importedPrice: 12.345,
    quotePrice: null,
  });
  assert.equal(r.marketValue, 123.45);
  assert.equal(r.usedQuote, false);
});

test('resolveHoldingMarketValue — zero when neither quote nor imported value', () => {
  const r = resolveHoldingMarketValue({
    quantity: 10,
    importedValue: null,
    importedPrice: null,
    quotePrice: null,
  });
  assert.equal(r.marketValue, 0);
  assert.equal(r.usedQuote, false);
});

test('resolveHoldingMarketValue — quote used when within tolerance of broker per-unit', () => {
  // Broker per-unit 100; quote 120 (1.2x) — a plausible market move, accept.
  const r = resolveHoldingMarketValue({
    quantity: 4,
    importedValue: 400,
    importedPrice: 100,
    quotePrice: 120,
  });
  assert.equal(r.marketValue, 480);
  assert.equal(r.usedQuote, true);
});

test('resolveHoldingMarketValue — GOLD collision: penny-stock quote rejected, broker value kept', () => {
  // Real prod case (#549): broker "Physically backed gold" ~$6233/oz CAD,
  // qty ~0.5054, imported MV $3150.53. Yahoo resolves bare "GOLD" to GOLD.TO
  // (GoldMining Inc) ~$1.56 → would compute $0.79. Guard must reject the quote.
  const r = resolveHoldingMarketValue({
    quantity: 0.5054,
    importedValue: 3150.53,
    importedPrice: 6233.0,
    quotePrice: 1.56,
  });
  assert.equal(r.marketValue, 3150.53);
  assert.equal(r.usedQuote, false);
});

test('resolveHoldingMarketValue — quote far above broker per-unit also rejected', () => {
  // Inverse collision: quote 100x the broker per-unit price → reject.
  const r = resolveHoldingMarketValue({
    quantity: 2,
    importedValue: 20,
    importedPrice: 10,
    quotePrice: 1000,
  });
  assert.equal(r.marketValue, 20);
  assert.equal(r.usedQuote, false);
});

test('resolveHoldingMarketValue — derives broker per-unit from MV/qty when price missing', () => {
  // No importedPrice, but importedValue/qty = 10 per unit; quote 4000 → reject.
  const r = resolveHoldingMarketValue({
    quantity: 5,
    importedValue: 50,
    importedPrice: null,
    quotePrice: 4000,
  });
  assert.equal(r.marketValue, 50);
  assert.equal(r.usedQuote, false);
});

test('resolveHoldingMarketValue — guard inactive when broker per-unit unknown', () => {
  // importedValue present but qty is 0 and no importedPrice → cannot derive a
  // per-unit reference, so the guard cannot fire; quote is used.
  const r = resolveHoldingMarketValue({
    quantity: 0,
    importedValue: 50,
    importedPrice: null,
    quotePrice: 4000,
  });
  assert.equal(r.marketValue, 0); // qty 0 → 0 * quote
  assert.equal(r.usedQuote, true);
});

test('QUOTE_DIVERGENCE_RATIO is a sane order-of-magnitude band', () => {
  assert.ok(QUOTE_DIVERGENCE_RATIO >= 2 && QUOTE_DIVERGENCE_RATIO <= 10);
});

test('quoteForHolding: a quote older than the statement gives way to the statement value', () => {
  const quote = { pricedAt: new Date('2026-06-19T20:00:00Z') };
  const holding = { statementDate: '2026-07-31', marketValue: '120.00' };
  assert.equal(quoteForHolding(holding, quote), undefined);
  assert.equal(quoteForHolding({ ...holding, statementDate: '2026-06-19' }, quote), quote, 'same day');
  assert.equal(quoteForHolding({ ...holding, statementDate: '2026-05-31' }, quote), quote, 'newer quote');
  assert.equal(quoteForHolding({ ...holding, marketValue: null }, quote), quote, 'no statement value to use');
  assert.equal(quoteForHolding(holding, undefined), undefined);
});

// ─── A statement can print a US stock in CAD while its quote is in USD ───────

const RATES = new Map([['CAD', { rate: 1, ratedDate: '2026-03-02' }], ['USD', { rate: 1.4, ratedDate: '2026-03-02' }]]);
const NO_RATES = new Map<string, { rate: number; ratedDate: string }>();
const printedInCad = {
  statementDate: '2026-02-28', quantity: '10', price: '13', marketValue: '130', costBasis: '120', currency: 'CAD',
};
const usdQuote = (price: string) => ({ price, currency: 'USD', pricedAt: new Date('2026-03-02T20:00:00Z') });

test('valueHolding: value and cost in one currency are left alone', () => {
  const quote = { ...usdQuote('10'), currency: 'CAD' };
  assert.deepEqual(valueHolding(printedInCad, quote, NO_RATES), { marketValue: 100, costBasis: 120, currency: 'CAD' });
});

test('valueHolding: a USD quote on a row printed in CAD puts value and cost in CAD', () => {
  assert.deepEqual(valueHolding(printedInCad, usdQuote('10'), RATES), { marketValue: 140, costBasis: 120, currency: 'CAD' });
  assert.deepEqual(
    valueHolding({ ...printedInCad, costBasis: null }, usdQuote('10'), RATES),
    { marketValue: 140, costBasis: null, currency: 'CAD' },
  );
});

test('valueHolding: a CAD quote on a row printed in USD converts the cost', () => {
  const printedInUsd = { ...printedInCad, currency: 'USD' };
  const valued = valueHolding(printedInUsd, { ...usdQuote('18'), currency: 'CAD' }, RATES);
  assert.deepEqual(valued, { marketValue: 180, costBasis: 168, currency: 'CAD' });
});

test('valueHolding: a value taken from the statement is in the statement currency', () => {
  const statement = { marketValue: 130, costBasis: 120, currency: 'CAD' };
  assert.deepEqual(valueHolding(printedInCad, usdQuote('0.5'), RATES), statement, 'quote of another security');
  assert.deepEqual(valueHolding(printedInCad, usdQuote('10'), NO_RATES), statement, 'no rate to convert the quote');
  const older = { ...usdQuote('10'), pricedAt: new Date('2026-02-01T20:00:00Z') };
  assert.deepEqual(valueHolding(printedInCad, older, RATES), statement, 'quote older than the statement');
});

test('valueHolding: with no rate and no statement value, the cost is left out', () => {
  const unpriced = { ...printedInCad, price: null, marketValue: null };
  assert.deepEqual(valueHolding(unpriced, usdQuote('10'), NO_RATES), { marketValue: 100, costBasis: null, currency: 'USD' });
});

test('inOneCurrency: rows that agree keep their currency, rows that do not become CAD', () => {
  const usd = { marketValue: 100, costBasis: 80, currency: 'USD' };
  const cad = { marketValue: 140, costBasis: null, currency: 'CAD' };
  assert.deepEqual(inOneCurrency([usd, usd], NO_RATES), [usd, usd]);
  assert.deepEqual(inOneCurrency([usd, cad], RATES), [{ marketValue: 140, costBasis: 112, currency: 'CAD' }, cad]);
  assert.equal(inOneCurrency([usd, cad], NO_RATES), null, 'they cannot be added up');
});
