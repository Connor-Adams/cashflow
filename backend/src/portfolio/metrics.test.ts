/**
 * Unit tests for the pure compute helpers in metrics.ts.
 * Loader is exercised end-to-end via the route integration tests
 * (Task 2 / Task 3); this file only covers the pure math.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRowMetrics,
  computeWeightPct,
  computeTotalReturnPct,
  computeUnifiedTodayDelta,
  loadMetricsContext,
  previousClose,
  quoteDay,
  type MetricsContext,
} from './metrics';

function emptyContext(): MetricsContext {
  return {
    latestDaily: new Map(),
    prevDaily: new Map(),
    daily30dAgo: new Map(),
    latestQuotes: new Map(),
    divPerUnit30d: new Map(),
    divPerUnit365d: new Map(),
    fxRates: new Map(),
    securityCurrency: new Map([[1, 'CAD']]),
    realizedBySec: new Map(),
    dividendsBySec: new Map(),
    interestBySec: new Map(),
  };
}

test('computeRowMetrics returns all-null when context is empty', () => {
  const m = computeRowMetrics({ ctx: emptyContext(), securityId: 1, qty: 10, costBasis: 100, currency: 'CAD' });
  assert.equal(m.todayChangePct, null);
  assert.equal(m.thirtyDayReturnPct, null);
  assert.equal(m.yieldOnCostPct, null);
});

test('computeRowMetrics computes todayChangePct from latestQuote + prevDaily', () => {
  const ctx = emptyContext();
  ctx.latestQuotes.set(1, { price: 110, currency: 'USD' });
  ctx.prevDaily.set(1, { close: 100, adjClose: 100, date: '2026-05-23' });
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: 800, currency: 'CAD' });
  assert.equal(m.todayChangePct, 10);
});

test('computeRowMetrics todayChangePct null when no latestQuote', () => {
  const ctx = emptyContext();
  ctx.prevDaily.set(1, { close: 100, adjClose: 100, date: '2026-05-23' });
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: 800, currency: 'CAD' });
  assert.equal(m.todayChangePct, null);
});

test('computeRowMetrics thirtyDayReturnPct adds dividends to numerator', () => {
  const ctx = emptyContext();
  ctx.latestQuotes.set(1, { price: 110, currency: 'USD' });
  ctx.daily30dAgo.set(1, { close: 100 });
  ctx.divPerUnit30d.set(1, 2);
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: 800, currency: 'CAD' });
  // ((110 + 2) - 100) / 100 = 12 %
  assert.equal(m.thirtyDayReturnPct, 12);
});

test('computeRowMetrics thirtyDayReturnPct falls back to latestDaily when no quote', () => {
  const ctx = emptyContext();
  ctx.latestDaily.set(1, { close: 110, adjClose: 110, date: '2026-05-24' });
  ctx.daily30dAgo.set(1, { close: 100 });
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: 800, currency: 'CAD' });
  assert.equal(m.thirtyDayReturnPct, 10);
});

test('computeRowMetrics yieldOnCostPct uses div_per_unit_365d * qty / costBasis', () => {
  const ctx = emptyContext();
  ctx.divPerUnit365d.set(1, 2.5);
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: 500, currency: 'CAD' });
  // (2.5 * 10 / 500) * 100 = 5
  assert.equal(m.yieldOnCostPct, 5);
});

test('computeRowMetrics yieldOnCostPct null when costBasis is null', () => {
  const ctx = emptyContext();
  ctx.divPerUnit365d.set(1, 2.5);
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: null, currency: 'CAD' });
  assert.equal(m.yieldOnCostPct, null);
});

test('computeRowMetrics yieldOnCostPct null when costBasis is zero', () => {
  const ctx = emptyContext();
  ctx.divPerUnit365d.set(1, 2.5);
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 10, costBasis: 0, currency: 'CAD' });
  assert.equal(m.yieldOnCostPct, null);
});

test('computeRowMetrics yieldOnCostPct null when qty is zero (sold-out position)', () => {
  const ctx = emptyContext();
  ctx.divPerUnit365d.set(1, 2.5);
  const m = computeRowMetrics({ ctx, securityId: 1, qty: 0, costBasis: 500, currency: 'CAD' });
  assert.equal(m.yieldOnCostPct, null);
});

test('computeWeightPct correct when unifiedTotal > 0', () => {
  assert.equal(computeWeightPct({ ctx: emptyContext(), cadMarketValue: 250, unifiedTotalCad: 1000 }), 25);
});

test('computeWeightPct null when unifiedTotal is null', () => {
  assert.equal(computeWeightPct({ ctx: emptyContext(), cadMarketValue: 250, unifiedTotalCad: null }), null);
});

test('computeWeightPct null when unifiedTotal is zero', () => {
  assert.equal(computeWeightPct({ ctx: emptyContext(), cadMarketValue: 250, unifiedTotalCad: 0 }), null);
});

test('computeTotalReturnPct includes realized + dividends + interest', () => {
  const ctx = emptyContext();
  ctx.realizedBySec.set(1, 50);
  ctx.dividendsBySec.set(1, 30);
  ctx.interestBySec.set(1, 5);
  // (currentMV 200 + realized 50 + (30 + 5) - cost 100) / 100 * 100 = 185%
  const v = computeTotalReturnPct({ ctx, securityId: 1, currentMV: 200, costBasis: 100, currency: 'CAD' });
  assert.equal(v, 185);
});

test('computeTotalReturnPct null when costBasis is null', () => {
  const v = computeTotalReturnPct({ ctx: emptyContext(), securityId: 1, currentMV: 200, costBasis: null, currency: 'CAD' });
  assert.equal(v, null);
});

test('computeTotalReturnPct null when costBasis is zero', () => {
  const v = computeTotalReturnPct({ ctx: emptyContext(), securityId: 1, currentMV: 200, costBasis: 0, currency: 'CAD' });
  assert.equal(v, null);
});

test('computeUnifiedTodayDelta sums only securities with prev-day prices', () => {
  const ctx = emptyContext();
  // Sec 1: full data
  ctx.latestQuotes.set(1, { price: 110, currency: 'USD' });
  ctx.prevDaily.set(1, { close: 100, adjClose: 100, date: '2026-05-23' });
  ctx.fxRates.set('USD', { rate: 1.35, ratedDate: '2026-05-23' });
  // Sec 2: no prev daily → excluded entirely
  ctx.latestQuotes.set(2, { price: 50, currency: 'CAD' });
  // Sec 3: CAD, no FX needed
  ctx.latestQuotes.set(3, { price: 22, currency: 'CAD' });
  ctx.prevDaily.set(3, { close: 20, adjClose: 20, date: '2026-05-23' });

  const out = computeUnifiedTodayDelta({
    ctx,
    holdings: [
      { securityId: 1, quantity: 10 },
      { securityId: 2, quantity: 5 },
      { securityId: 3, quantity: 10 },
    ],
  });
  // Sec 1: today 110*10*1.35 = 1485; prev 100*10*1.35 = 1350
  // Sec 3: today 22*10 = 220; prev 20*10 = 200
  // sumToday = 1705; sumPrev = 1550; delta = 155; pct = 155/1550*100 = 10
  assert.equal(out.todayChangeCad, 155);
  assert.equal(out.todayChangePct, 10);
});

test('computeUnifiedTodayDelta null when no securities have prev-day data', () => {
  const ctx = emptyContext();
  ctx.latestQuotes.set(1, { price: 110, currency: 'CAD' });
  const out = computeUnifiedTodayDelta({
    ctx,
    holdings: [{ securityId: 1, quantity: 10 }],
  });
  assert.equal(out.todayChangeCad, null);
  assert.equal(out.todayChangePct, null);
});

test('computeUnifiedTodayDelta null when FX rate missing for a non-CAD currency', () => {
  const ctx = emptyContext();
  ctx.latestQuotes.set(1, { price: 110, currency: 'USD' });
  ctx.prevDaily.set(1, { close: 100, adjClose: 100, date: '2026-05-23' });
  // no fxRates.set('USD', ...)  → security skipped
  const out = computeUnifiedTodayDelta({
    ctx,
    holdings: [{ securityId: 1, quantity: 10 }],
  });
  assert.equal(out.todayChangeCad, null);
  assert.equal(out.todayChangePct, null);
});

test('thirtyDayReturnPct must not double-count a dividend already deflated into adjClose', async () => {
  // Stock trades flat at $100 all month and pays $2 mid-window. Yahoo deflates
  // the 30d-ago adjClose to ~98.04, but the dividend is added explicitly via
  // divPerUnit30d — using adjClose as the base counts it twice (~4.04%).
  // True 30-day total return: (100 + 2 - 100) / 100 = 2%.
  const { sequelize } = await import('../db');
  await sequelize.sync({ force: true });
  const { SecurityDailyPrice, SecurityDividend, Security, Household } = await import('../models');
  await Household.create({ id: 1, name: 'T' });
  const sec = await Security.create({
    householdId: 1, symbol: 'FLAT', name: 'Flat Corp', assetType: 'stock', currency: 'CAD',
  });

  const day = (offset: number) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
  await SecurityDailyPrice.create({
    securityId: sec.id, date: day(35), open: '100', high: '100', low: '100',
    close: '100', adjClose: '98.04', volume: '0', source: 'test', fetchedAt: new Date(),
  });
  await SecurityDailyPrice.create({
    securityId: sec.id, date: day(0), open: '100', high: '100', low: '100',
    close: '100', adjClose: '100', volume: '0', source: 'test', fetchedAt: new Date(),
  });
  await SecurityDividend.create({
    securityId: sec.id, exDividendDate: day(15), amount: '2', currency: 'CAD',
    source: 'test', fetchedAt: new Date(),
  });

  const ctx = await loadMetricsContext({
    securityIds: [sec.id], currencies: ['CAD'], accountIds: [],
  });
  const m = computeRowMetrics({ ctx, securityId: sec.id, qty: 10, costBasis: 1000, currency: 'CAD' });
  assert.ok(m.thirtyDayReturnPct != null);
  assert.ok(
    Math.abs((m.thirtyDayReturnPct as number) - 2) < 0.01,
    `expected ~2%, got ${m.thirtyDayReturnPct}`,
  );
});

// ---------------------------------------------------------------------------
// Today's change: which close a quote is compared with
// ---------------------------------------------------------------------------

const closes = (...dates: string[]) => dates.map((date) => ({ date }));

test('previousClose skips the close of the day the quote is from', () => {
  assert.equal(previousClose(closes('2026-03-10', '2026-03-09'), '2026-03-10')?.date, '2026-03-09');
});

test('previousClose uses the newest close when the quote day has none yet', () => {
  assert.equal(previousClose(closes('2026-03-09', '2026-03-06'), '2026-03-10')?.date, '2026-03-09');
});

test('previousClose reaches back over a weekend and a long holiday', () => {
  // 2026-03-09 is a Monday.
  assert.equal(previousClose(closes('2026-03-09', '2026-03-06'), '2026-03-09')?.date, '2026-03-06');
  assert.equal(previousClose(closes('2026-12-24'), '2027-01-03')?.date, '2026-12-24');
});

test('previousClose is null when the series stopped more than 10 days before the quote', () => {
  assert.equal(previousClose(closes('2026-12-24'), '2027-01-04'), null);
  assert.equal(previousClose(closes('2026-05-25', '2026-05-22'), '2026-12-24'), null);
  assert.equal(previousClose([], '2026-03-10'), null);
});

test('previousClose ignores closes newer than an old quote', () => {
  assert.equal(previousClose(closes('2026-03-12', '2026-03-11', '2026-03-09'), '2026-03-10')?.date, '2026-03-09');
});

test('quoteDay is the trading day in the exchange timezone, and the UTC day for crypto', () => {
  // 8 pm in Toronto, already the next day in UTC.
  const evening = new Date('2026-03-11T00:00:00Z');
  assert.equal(quoteDay(evening, 'equity'), '2026-03-10');
  assert.equal(quoteDay(evening, null), '2026-03-10');
  // Crypto trades around the clock and its daily closes are cut at UTC midnight.
  assert.equal(quoteDay(evening, 'cryptocurrency'), '2026-03-11');
});

test('loadMetricsContext: today compares each quote with the close before its own day', async () => {
  const { sequelize } = await import('../db');
  await sequelize.sync({ force: true });
  const { SecurityDailyPrice, SecurityPrice, Security, Household } = await import('../models');
  await Household.create({ id: 1, name: 'T' });
  const seed = async (symbol: string, prices: Array<[string, string]>, quote: string, pricedAt: string) => {
    const sec = await Security.create({
      householdId: 1, symbol, name: symbol, assetType: 'equity', currency: 'CAD',
    });
    for (const [date, close] of prices) {
      await SecurityDailyPrice.create({
        securityId: sec.id, date, open: close, high: close, low: close, close, adjClose: close,
        volume: '0', source: 'test', fetchedAt: new Date(),
      });
    }
    await SecurityPrice.create({
      securityId: sec.id, provider: 'test', symbol, pricedAt: new Date(pricedAt),
      price: quote, currency: 'CAD', fetchedAt: new Date(pricedAt),
    });
    return sec.id;
  };
  // Quoted in the evening, after that day's close was already stored.
  const evening = await seed('EVE', [['2026-03-09', '100'], ['2026-03-10', '110']], '110', '2026-03-11T00:30:00Z');
  // Quoted before that day's close exists.
  const midday = await seed('MID', [['2026-03-06', '50'], ['2026-03-09', '80']], '84', '2026-03-10T17:00:00Z');
  // Daily closes stopped months ago.
  const stopped = await seed('OLD', [['2025-08-01', '10'], ['2025-08-04', '10']], '40', '2026-03-10T17:00:00Z');

  const ctx = await loadMetricsContext({
    securityIds: [evening, midday, stopped], currencies: ['CAD'], accountIds: [],
  });
  const today = (securityId: number) =>
    computeRowMetrics({ ctx, securityId, qty: 1, costBasis: null, currency: 'CAD' }).todayChangePct;
  assert.equal(today(evening), 10);
  assert.equal(today(midday), 5);
  assert.equal(today(stopped), null);

  // The stopped series is in neither side of the portfolio figure.
  const total = computeUnifiedTodayDelta({
    ctx,
    holdings: [evening, midday, stopped].map((securityId) => ({ securityId, quantity: 1, currency: 'CAD' })),
  });
  assert.equal(total.todayChangeCad, 14);
  assert.ok(Math.abs((total.todayChangePct as number) - (14 / 180) * 100) < 1e-9);
});

// ─── Per-unit figures are in the security's currency, a row can be in CAD ────

test('yield on cost converts the dividends to the currency of the cost', () => {
  const ctx = emptyContext();
  ctx.securityCurrency.set(1, 'USD');
  ctx.divPerUnit365d.set(1, 1);
  const args = { ctx, securityId: 1, qty: 10, costBasis: 100, currency: 'CAD' };
  assert.equal(computeRowMetrics(args).yieldOnCostPct, null, 'no rate, no figure');
  ctx.fxRates.set('USD', { rate: 1.4, ratedDate: '2026-03-02' });
  assert.equal(computeRowMetrics(args).yieldOnCostPct?.toFixed(6), '14.000000');
  assert.equal(computeRowMetrics({ ...args, currency: 'USD' }).yieldOnCostPct, 10);
});

test('total return converts gains and income to the currency of the cost', () => {
  const ctx = emptyContext();
  ctx.securityCurrency.set(1, 'USD');
  ctx.realizedBySec.set(1, 10);
  ctx.dividendsBySec.set(1, 5);
  const args = { ctx, securityId: 1, currentMV: 140, costBasis: 100, currency: 'CAD' };
  assert.equal(computeTotalReturnPct(args), null, 'no rate, no figure');
  ctx.fxRates.set('USD', { rate: 1.4, ratedDate: '2026-03-02' });
  assert.equal(computeTotalReturnPct(args)?.toFixed(6), '61.000000');
});

test('income that could not be converted makes the total return unknown, not smaller', () => {
  const ctx = emptyContext();
  ctx.dividendsBySec.set(1, null);
  assert.equal(computeTotalReturnPct({ ctx, securityId: 1, currentMV: 140, costBasis: 100, currency: 'CAD' }), null);
});

test('loadMetricsContext: dividends and income in another currency are put in the security currency', async () => {
  const { Account, FxRate, Household, InvestmentActivity, Security, SecurityDividend } = await import('../models');
  const hh = await Household.create({ name: 'Two currencies' });
  const account = await Account.create({
    householdId: hh.id, name: 'Two currencies', owner: 'me', accountType: 'investment', shortCode: 'TWO',
  } as never);
  const sec = await Security.create({ householdId: hh.id, symbol: 'USX', name: 'USX', currency: 'USD' } as never);
  const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  await FxRate.create({
    fromCurrency: 'USD', toCurrency: 'CAD', ratedDate: daysAgo(1), rate: '1.4', source: 'test', fetchedAt: new Date(),
  });
  for (const [exDividendDate, amount, currency] of [[daysAgo(100), '1', 'USD'], [daysAgo(60), '1.4', 'CAD']]) {
    await SecurityDividend.create({
      securityId: sec.id, exDividendDate, amount, currency, source: 'test', fetchedAt: new Date(),
    } as never);
  }
  await InvestmentActivity.create({
    householdId: hh.id, accountId: account.id, securityId: sec.id, activityType: 'dividend', tradeDate: daysAgo(60),
    description: 'dividend', amount: '14', currency: 'CAD', sourceRowFingerprint: 'usx-dividend', importBatch: 'test',
  } as never);
  const ctx = await loadMetricsContext({ securityIds: [sec.id], currencies: [], accountIds: [account.id] });
  assert.equal(ctx.divPerUnit365d.get(sec.id)?.toFixed(6), '2.000000');
  assert.equal(ctx.dividendsBySec.get(sec.id)?.toFixed(6), '10.000000');
});
