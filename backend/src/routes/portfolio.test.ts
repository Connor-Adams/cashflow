/**
 * DB-backed tests for the portfolio routes' latest-holdings selection.
 *
 * loadVisibleLatestHoldings must apply the same fully-sold inference as
 * networth/portfolioMarketValueAt (PR #604): a position absent from its
 * account's newest statement was fully sold (imports write no zero-quantity
 * tombstones), so carrying its last snapshot forward forever overstates the
 * Portfolio page and makes it disagree with net worth.
 *
 * Mounts the portfolio router behind a stubbed req.auth (visibleAccountWhere
 * only reads householdId / user.id / globalRole) on the per-process SQLite
 * test DB, exercising the real Sequelize queries via GET /allocation — the
 * leanest consumer of loadVisibleLatestHoldings.
 */
import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

process.env.DATABASE_PATH = ':memory:';

let models: typeof import('../models');
let app: express.Express;
let household: { id: number };

before(async () => {
  models = await import('../models');
  await models.sequelize.sync({ force: true });
  // The migrations create it; the projection upsert needs it.
  await models.sequelize.getQueryInterface().addIndex(
    'portfolio_forward_projections', ['household_id', 'security_id'], { unique: true },
  );
  const portfolioRouter = (await import('./portfolio')).default;
  app = express();
  app.use((req, _res, next) => {
    req.auth = {
      user: { id: 1, globalRole: 'member' },
      household,
      role: 'owner',
    } as unknown as NonNullable<typeof req.auth>;
    next();
  });
  app.use(portfolioRouter);
});

after(async () => {
  await models.sequelize.close();
});

beforeEach(async () => {
  await models.HoldingSnapshot.destroy({ where: {}, truncate: true });
  await models.InvestmentActivity.destroy({ where: {}, truncate: true });
  await models.PortfolioDailySnapshot.destroy({ where: {}, truncate: true });
  await models.SecurityPrice.destroy({ where: {}, truncate: true });
  await models.SecurityDailyPrice.destroy({ where: {}, truncate: true });
  await models.PortfolioForwardProjection.destroy({ where: {}, truncate: true });
  await models.SecurityDividend.destroy({ where: {}, truncate: true });
  await models.FxRate.destroy({ where: {}, truncate: true });
  await models.Security.destroy({ where: {}, truncate: true });
  await models.Account.destroy({ where: {}, truncate: true });
  await models.Household.destroy({ where: {}, truncate: true });
  household = await models.Household.create({ name: 'Portfolio Test HH' });
});

async function seedAccount(name: string): Promise<number> {
  const acc = await models.Account.create({
    householdId: household.id,
    ownerUserId: null,
    owner: 'me',
    visibility: 'shared',
    name,
    accountType: 'investment',
    defaultCurrency: 'CAD',
    shortCode: name.slice(0, 3).toUpperCase(),
  });
  return acc.id;
}

async function seedSecurity(symbol: string, currency = 'CAD') {
  return models.Security.create({
    symbol,
    name: symbol,
    currency,
  } as never);
}

async function seedHolding(
  accountId: number,
  securityId: number,
  statementDate: string,
  quantity: string,
  marketValue: string,
  costBasis?: string,
  currency = 'CAD',
): Promise<void> {
  await models.HoldingSnapshot.create({
    accountId,
    securityId,
    statementDate,
    quantity,
    marketValue,
    costBasis,
    currency,
    sourceRowFingerprint: crypto.randomBytes(16).toString('hex'),
    importBatch: 'portfolio-test',
  } as never);
}

test('GET /allocation: position absent from the account newest statement is excluded', async () => {
  const acc = await seedAccount('Brokerage');
  const kept = await seedSecurity('KEPT');
  const sold = await seedSecurity('SOLD');
  // January statement holds both; the February statement lists only KEPT —
  // SOLD was fully liquidated and simply stops appearing.
  await seedHolding(acc, kept.id, '2026-01-31', '10', '1000');
  await seedHolding(acc, sold.id, '2026-01-31', '5', '250');
  await seedHolding(acc, kept.id, '2026-02-28', '10', '1100');

  const res = await request(app).get('/allocation');
  assert.equal(res.status, 200);
  const symbols = (res.body.bySecurity as Array<{ symbol: string }>).map((r) => r.symbol);
  assert.deepEqual(symbols, ['KEPT']);
  assert.equal(res.body.bySecurity[0].marketValue, 1100);
});

test('GET /security/:id: fully-sold position reports zero current values but keeps history', async () => {
  const acc = await seedAccount('Brokerage');
  const kept = await seedSecurity('KEPT');
  const sold = await seedSecurity('SOLD');
  // January statement holds both; the February statement lists only KEPT —
  // SOLD was fully liquidated and simply stops appearing. The /security/:id
  // query is scoped to one security, so the fix must look up the account's
  // newest statement date across ALL securities.
  await seedHolding(acc, kept.id, '2026-01-31', '10', '1000', '900');
  await seedHolding(acc, sold.id, '2026-01-31', '5', '250', '200');
  await seedHolding(acc, kept.id, '2026-02-28', '10', '1100', '900');

  const res = await request(app).get(`/security/${sold.id}`);
  assert.equal(res.status, 200);

  assert.equal((res.body.perAccount as unknown[]).length, 1);
  const row = res.body.perAccount[0] as {
    currentQuantity: number;
    currentMarketValue: number;
    currentCostBasis: number;
    currentUnrealizedGainLoss: number | null;
  };
  assert.equal(row.currentQuantity, 0);
  assert.equal(row.currentMarketValue, 0);
  assert.equal(row.currentCostBasis, 0);
  assert.equal(row.currentUnrealizedGainLoss, null);

  assert.equal(res.body.combined.currentQuantity, 0);
  assert.equal(res.body.combined.currentMarketValue, 0);
  assert.equal(res.body.combined.currentCostBasis, 0);

  // Snapshot history is untouched — the drill page still shows the past.
  const history = res.body.holdings as Array<{ statementDate: string }>;
  assert.equal(history.length, 1);
  assert.equal(history[0].statementDate, '2026-01-31');
});

test('GET /security/:id: newer statement on another account does not zero this account', async () => {
  const a1 = await seedAccount('A1');
  const a2 = await seedAccount('A2');
  const sec = await seedSecurity('VFV');
  // a1's newest statement is January — its position is current for a1 even
  // though a2 has a newer statement. A global-newest-date check would
  // wrongly zero a1 here; staleness must be judged per account.
  await seedHolding(a1, sec.id, '2026-01-31', '10', '1000', '900');
  await seedHolding(a2, sec.id, '2026-02-28', '3', '300', '280');

  const res = await request(app).get(`/security/${sec.id}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.combined.currentQuantity, 13);
  assert.equal(res.body.combined.currentMarketValue, 1300);
  assert.equal(res.body.combined.currentCostBasis, 1180);
});

test('GET /allocation: newer statement on one account does not hide another account positions', async () => {
  const a1 = await seedAccount('A1');
  const a2 = await seedAccount('A2');
  const sec = await seedSecurity('VFV');
  // a1's newest statement is January — its position is current for a1 even
  // though a2 has a newer statement.
  await seedHolding(a1, sec.id, '2026-01-31', '10', '1000');
  await seedHolding(a2, sec.id, '2026-02-28', '3', '300');

  const res = await request(app).get('/allocation');
  assert.equal(res.status, 200);
  assert.equal((res.body.byAccount as unknown[]).length, 2);
  const total = (res.body.byAccount as Array<{ marketValue: number }>).reduce(
    (s, r) => s + r.marketValue,
    0,
  );
  assert.equal(total, 1300);
});

test('GET /security/:id: what a closed account last held is history, not a position', async () => {
  const open = await seedAccount('Open');
  const closed = await seedAccount('Closed');
  const sec = await seedSecurity('MOVED');
  await seedHolding(open, sec.id, '2026-02-28', '10', '100');
  await seedHolding(closed, sec.id, '2026-02-28', '7', '70');
  await models.Account.update({ closedAt: '2026-03-01' } as never, { where: { id: closed } });

  const { body } = await request(app).get(`/security/${sec.id}`);
  assert.deepEqual([body.combined.currentQuantity, body.combined.currentMarketValue], [10, 100]);
  assert.equal(body.holdings.length, 2, 'the old snapshot is still listed');
});

async function seedQuote(securityId: number, price: string, pricedAt: string, currency = 'CAD'): Promise<void> {
  await models.SecurityPrice.create({
    securityId, provider: 'test', symbol: 'TEST', pricedAt: new Date(pricedAt),
    price, currency, fetchedAt: new Date(pricedAt),
  } as never);
}

async function seedClose(securityId: number, date: string, close: string): Promise<void> {
  await models.SecurityDailyPrice.create({
    securityId, date, open: close, high: close, low: close, close, adjClose: close,
    volume: '0', source: 'test', fetchedAt: new Date(),
  } as never);
}

let tradeSeq = 0;
async function seedTrade(args: {
  accountId: number;
  securityId?: number;
  type: 'buy' | 'sell';
  date: string;
  quantity: string;
  amount: string;
  fees?: string;
  description?: string;
}): Promise<void> {
  await models.InvestmentActivity.create({
    accountId: args.accountId,
    householdId: household.id,
    securityId: args.securityId ?? null,
    activityType: args.type,
    tradeDate: args.date,
    quantity: args.quantity,
    amount: args.amount,
    fees: args.fees ?? null,
    currency: 'CAD',
    description: args.description ?? args.type,
    sourceRowFingerprint: `trade-${tradeSeq++}`,
    importBatch: 'portfolio-test',
  } as never);
}

test('GET /: unrealized is the live market value less the cost, not the broker figure on file', async () => {
  const acc = await seedAccount('Brokerage');
  const known = await seedSecurity('KNOWN');
  const noCost = await seedSecurity('NOCOST');
  await seedHolding(acc, known.id, '2026-01-31', '10', '1000', '900');
  await seedHolding(acc, noCost.id, '2026-01-31', '5', '250');
  // What the broker printed in January, next to a price from March.
  await models.HoldingSnapshot.update({ unrealizedGainLoss: '100' }, { where: {} });
  await seedQuote(known.id, '130', '2026-03-10T20:00:00Z');

  const res = await request(app).get('/');
  assert.equal(res.status, 200);
  const rows = res.body.holdings as Array<{ securityId: number; marketValue: number; unrealizedGainLoss: number | null }>;
  const row = (id: number) => rows.find((r) => r.securityId === id);
  assert.equal(row(known.id)?.marketValue, 1300);
  assert.equal(row(known.id)?.unrealizedGainLoss, 400);
  assert.equal(row(noCost.id)?.unrealizedGainLoss, null);
});

test('GET /security/:id: today compares the quote with the close before it, not with itself', async () => {
  const acc = await seedAccount('Brokerage');
  const sec = await seedSecurity('VFV');
  await seedHolding(acc, sec.id, '2026-01-31', '10', '1000', '900');
  await seedClose(sec.id, '2026-03-09', '100');
  await seedClose(sec.id, '2026-03-10', '105');
  await seedQuote(sec.id, '105', '2026-03-10T20:00:00Z');

  const res = await request(app).get(`/security/${sec.id}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.combined.todayChangePct, 5);
});

test('GET /security/:id: today is not available when the daily closes stopped long ago', async () => {
  const acc = await seedAccount('Brokerage');
  const sec = await seedSecurity('OLD');
  await seedHolding(acc, sec.id, '2026-01-31', '10', '1000', '900');
  await seedClose(sec.id, '2025-08-01', '80');
  await seedQuote(sec.id, '105', '2026-03-10T20:00:00Z');

  const res = await request(app).get(`/security/${sec.id}`);
  assert.equal(res.body.combined.todayChangePct, null);
});

type RealizedBody = {
  totals: Array<{ currency: string; realizedGain: number; eventCount: number }>;
  bySecurity: Array<{ securityId: number | null; symbol: string; realizedGain: number }>;
  events: Array<{ securityId: number | null; symbol: string; realizedGain: number }>;
  unmatchedSells: number;
};

async function getRealized(query = ''): Promise<RealizedBody> {
  const res = await request(app).get(`/realized${query}`);
  assert.equal(res.status, 200);
  return res.body as RealizedBody;
}

test('GET /realized: a closed option counts although its trades have no security', async () => {
  const acc = await seedAccount('Brokerage');
  await seedTrade({
    accountId: acc, type: 'buy', date: '2024-02-01', quantity: '4', amount: '-211', fees: '11',
    description: 'CALL .ABC 01/17/25 12.50 ABC MINING INC WE ACTED AS AGENT',
  });
  await seedTrade({
    accountId: acc, type: 'sell', date: '2024-03-01', quantity: '4', amount: '489', fees: '11',
    description: 'CALL .ABC 01/17/25 12.50 ABC MINING INC WE ACTED AS PRINCIPAL',
  });

  const body = await getRealized();
  assert.deepEqual(body.totals, [{ currency: 'CAD', realizedGain: 278, eventCount: 1 }]);
  assert.equal(body.events[0].securityId, null);
  assert.equal(body.events[0].symbol, 'CALL ABC 2025-01-17 12.5');
  assert.equal(body.unmatchedSells, 0);
  assert.equal((await getRealized('?dateFrom=2024-04-01')).events.length, 0);
});

test('GET /realized: two contracts on one underlying keep their own cost', async () => {
  const acc = await seedAccount('Brokerage');
  const option = (type: 'buy' | 'sell', date: string, amount: string, contract: string) =>
    seedTrade({ accountId: acc, type, date, quantity: '1', amount, description: contract });
  await option('buy', '2024-02-01', '-100', 'CALL .ABC 01/17/25 10');
  await option('buy', '2024-02-01', '-500', 'CALL .ABC 01/17/25 5');
  await option('sell', '2024-03-01', '150', 'CALL .ABC 01/17/25 10');
  await option('sell', '2024-03-01', '450', 'CALL .ABC 01/17/25 5');

  const body = await getRealized();
  assert.deepEqual(
    body.bySecurity.map((r) => [r.symbol, r.realizedGain]),
    [['CALL ABC 2025-01-17 10', 50], ['CALL ABC 2025-01-17 5', -50]],
  );
});

test('GET /realized: the same contract in two accounts is two positions', async () => {
  const a1 = await seedAccount('A1');
  const a2 = await seedAccount('A2');
  const description = 'PUT XYZ 01/17/25 40';
  await seedTrade({ accountId: a1, type: 'buy', date: '2024-02-01', quantity: '1', amount: '-100', description });
  await seedTrade({ accountId: a2, type: 'buy', date: '2024-02-01', quantity: '1', amount: '-300', description });
  await seedTrade({ accountId: a2, type: 'sell', date: '2024-03-01', quantity: '1', amount: '310', description });

  const body = await getRealized();
  assert.deepEqual(body.totals, [{ currency: 'CAD', realizedGain: 10, eventCount: 1 }]);
});

test('GET /realized: a sale with no matching buy, or no readable contract, is counted and left out', async () => {
  const acc = await seedAccount('Brokerage');
  // Nothing bought: the whole proceeds would read as a gain.
  await seedTrade({
    accountId: acc, type: 'sell', date: '2024-03-01', quantity: '2', amount: '900', description: 'CALL .ABC 01/17/25 10',
  });
  // More sold than bought: same problem for the difference.
  await seedTrade({
    accountId: acc, type: 'buy', date: '2024-02-01', quantity: '1', amount: '-100', description: 'PUT .ABC 01/17/25 10',
  });
  await seedTrade({
    accountId: acc, type: 'sell', date: '2024-03-02', quantity: '3', amount: '700', description: 'PUT .ABC 01/17/25 10',
  });
  await seedTrade({ accountId: acc, type: 'buy', date: '2024-02-01', quantity: '5', amount: '-50', description: 'ABC MINING INC' });
  await seedTrade({ accountId: acc, type: 'sell', date: '2024-03-03', quantity: '5', amount: '80', description: 'ABC MINING INC' });

  const body = await getRealized();
  assert.deepEqual(body.totals, []);
  assert.deepEqual(body.events, []);
  assert.equal(body.unmatchedSells, 3);
  assert.equal((await getRealized('?dateFrom=2024-03-02')).unmatchedSells, 2);
});

test('GET /realized: a listed security still uses its own trades only', async () => {
  const acc = await seedAccount('Brokerage');
  const sec = await seedSecurity('VFV');
  await seedTrade({ accountId: acc, securityId: sec.id, type: 'buy', date: '2024-02-01', quantity: '10', amount: '-1005', fees: '5' });
  await seedTrade({ accountId: acc, securityId: sec.id, type: 'sell', date: '2024-03-01', quantity: '10', amount: '1295', fees: '5' });

  const body = await getRealized();
  assert.deepEqual(body.bySecurity.map((r) => [r.securityId, r.symbol, r.realizedGain]), [[sec.id, 'VFV', 290]]);
});

const isoDaysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

async function seedSnapshot(accountId: number, date: string, marketValueCad: string): Promise<void> {
  await models.PortfolioDailySnapshot.create({
    householdId: household.id, accountId, date, currency: 'CAD', fxRateToCad: '1',
    marketValueNative: marketValueCad, marketValueCad, cashFlowNative: '0', cashFlowCad: '0',
    isPartial: false, missingDataReasons: null, computedAt: new Date(),
  } as never);
}

type Returns = { twrPct: number | null; benchmarkTwrPct: number | null; vsBenchmarkDeltaPct: number | null };

async function getPresetReturns(): Promise<Record<string, Returns>> {
  const res = await request(app).get('/performance');
  assert.equal(res.status, 200);
  return res.body.presetStats as Record<string, Returns>;
}

const returnsOf = (s: Returns) => [s.twrPct, s.benchmarkTwrPct, s.vsBenchmarkDeltaPct];

test('GET /performance: a range with nothing to measure has no return, not 0%', async () => {
  const acc = await seedAccount('Brokerage');
  assert.deepEqual(returnsOf((await getPresetReturns()).All), [null, null, null]);

  // Data exists, but none of it in the last month.
  await seedSnapshot(acc, isoDaysAgo(80), '1000');
  await seedSnapshot(acc, isoDaysAgo(60), '1100');
  const presets = await getPresetReturns();
  assert.equal(presets['1M'].twrPct, null);
  assert.ok(Math.abs((presets['3M'].twrPct as number) - 10) < 1e-6);
});

test('GET /performance: a real 0% stays 0, and a missing benchmark is not 0', async () => {
  const acc = await seedAccount('Brokerage');
  await seedSnapshot(acc, isoDaysAgo(20), '1000');
  await seedSnapshot(acc, isoDaysAgo(10), '1000');
  // The household's default benchmark, SPY, is not one of its securities.
  assert.deepEqual(returnsOf((await getPresetReturns())['1M']), [0, null, null]);
});

test('GET /performance: with a benchmark, the difference is against its own return', async () => {
  const acc = await seedAccount('Brokerage');
  await seedSnapshot(acc, isoDaysAgo(20), '1000');
  await seedSnapshot(acc, isoDaysAgo(10), '1100');
  const bench = await models.Security.create({
    householdId: household.id, symbol: 'SPY', name: 'SPY', currency: 'CAD',
  } as never);
  await seedClose(bench.id, isoDaysAgo(20), '100');
  await seedClose(bench.id, isoDaysAgo(10), '104');

  const month = (await getPresetReturns())['1M'];
  assert.ok(Math.abs((month.benchmarkTwrPct as number) - 4) < 1e-6);
  assert.ok(Math.abs((month.vsBenchmarkDeltaPct as number) - 6) < 1e-6);
});

// ─── A US stock whose statement prints value and cost in CAD ─────────────────
//
// 10 units quoted at USD 10 with USD 1.40 to the CAD: worth CAD 140. The
// statement printed CAD 130 for them and a cost of CAD 120.

const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const RATE_DATE = daysAgo(2);
const RATE_USED = { from: 'USD', to: 'CAD', rate: 1.4, ratedDate: RATE_DATE };

async function seedUsdStockPrintedInCad(quote = '10'): Promise<{ accountId: number; securityId: number }> {
  await models.FxRate.create({
    fromCurrency: 'USD', toCurrency: 'CAD', ratedDate: RATE_DATE, rate: '1.4', source: 'test', fetchedAt: new Date(),
  });
  const accountId = await seedAccount('Printed in CAD');
  await models.Account.update({ taxStatus: 'non_registered' }, { where: { id: accountId } });
  const { id: securityId } = await seedSecurity('USX', 'USD');
  await seedHolding(accountId, securityId, daysAgo(20), '10', '130', '120');
  await seedQuote(securityId, quote, new Date().toISOString(), 'USD');
  await seedClose(securityId, daysAgo(3), '9.5');
  for (const days of [30, 120, 210, 300]) {
    await models.SecurityDividend.create({
      securityId, exDividendDate: daysAgo(days), amount: '1.00', currency: 'USD', source: 'test', fetchedAt: new Date(),
    } as never);
  }
  return { accountId, securityId };
}

const near = (actual: number, expected: number, what: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: ${actual}, expected ${expected}`);

test('GET /: a USD quote on a row printed in CAD gives value, cost and gain in CAD', async () => {
  await seedUsdStockPrintedInCad();
  const { body } = await request(app).get('/');
  const [row] = body.holdings;
  assert.equal(row.currency, 'CAD');
  assert.deepEqual([row.marketValue, row.costBasis, row.unrealizedGainLoss], [140, 120, 20]);
  assert.deepEqual(body.totalsByCurrency, [{ currency: 'CAD', marketValue: 140 }]);
  assert.equal(body.unifiedTotal.marketValue, 140);
  assert.deepEqual(body.unifiedTotal.ratesUsed, [RATE_USED], 'the rate is stated');
  near(body.unifiedTotal.todayChangeCad, 7, 'today');
  near(row.yieldOnCostPct, (56 / 120) * 100, 'yield on cost');
});

test('GET /: a quote of another security leaves the statement value in the statement currency', async () => {
  await seedUsdStockPrintedInCad('0.5');
  const { body } = await request(app).get('/');
  const [row] = body.holdings;
  assert.deepEqual([row.marketValue, row.currency, row.unrealizedGainLoss], [130, 'CAD', 10]);
});

test('GET /allocation: a row printed in CAD counts in CAD', async () => {
  await seedUsdStockPrintedInCad();
  const { body } = await request(app).get('/allocation');
  const [row] = body.bySecurity;
  assert.deepEqual([row.marketValue, row.currency, row.percentage], [140, 'CAD', 100]);
});

test('GET /by-security: accounts that print one stock in CAD and in USD add up in CAD', async () => {
  const { securityId } = await seedUsdStockPrintedInCad();
  const other = await seedAccount('Kept in USD');
  await seedHolding(other, securityId, daysAgo(20), '10', '95', '90', 'USD');
  const { body } = await request(app).get('/by-security');
  const [row] = body.rows;
  assert.equal(row.currency, 'CAD');
  near(row.totalMarketValue, 280, 'value');
  near(row.totalCostBasis, 246, 'cost');
  near(row.unrealizedGainLoss, 34, 'gain');
  near(row.totalReturnPct, (34 / 246) * 100, 'total return');
  assert.deepEqual(
    row.accountBreakdown.map((a: { marketValue: number; costBasis: number }) => [a.marketValue, Math.round(a.costBasis)]).sort(),
    [[140, 120], [140, 126]],
  );
  near(body.unifiedTotal.todayChangeCad, 14, 'today');
  assert.deepEqual(body.unifiedTotal.ratesUsed, [RATE_USED]);
});

test('GET /by-security: a stock held only in USD stays in USD', async () => {
  const { id } = await seedSecurity('USY', 'USD');
  await models.FxRate.create({
    fromCurrency: 'USD', toCurrency: 'CAD', ratedDate: RATE_DATE, rate: '1.4', source: 'test', fetchedAt: new Date(),
  });
  await seedHolding(await seedAccount('Kept in USD'), id, daysAgo(20), '10', '95', '90', 'USD');
  await seedQuote(id, '10', new Date().toISOString(), 'USD');
  const { body } = await request(app).get('/by-security');
  const [row] = body.rows;
  assert.deepEqual([row.currency, row.totalMarketValue, row.totalCostBasis, row.unrealizedGainLoss], ['USD', 100, 90, 10]);
  assert.equal(body.unifiedTotal.marketValue, 140);
});

test('GET /security/:id: value, cost, gain and income are all in the stated currency', async () => {
  const { accountId, securityId } = await seedUsdStockPrintedInCad();
  await models.InvestmentActivity.create({
    accountId, householdId: household.id, securityId, activityType: 'dividend', tradeDate: daysAgo(30),
    description: 'dividend', amount: '10', currency: 'USD', sourceRowFingerprint: 'usx-dividend', importBatch: 'portfolio-test',
  } as never);
  const { body } = await request(app).get(`/security/${securityId}`);
  const { combined, perAccount: [account] } = body;
  assert.deepEqual([combined.currency, combined.currentMarketValue, combined.currentCostBasis], ['CAD', 140, 120]);
  assert.equal(account.currentUnrealizedGainLoss, 20);
  assert.equal(combined.income.dividend, 14);
  near(combined.yieldOnCostPct, (56 / 120) * 100, 'yield on cost');
  assert.deepEqual(combined.ratesUsed, [RATE_USED]);
});

test('GET /security/:id: a sold US stock that was traded in CAD shows its gain in CAD', async () => {
  const { accountId, securityId } = await seedUsdStockPrintedInCad();
  await models.HoldingSnapshot.destroy({ where: {}, truncate: true });
  await seedTrade({ accountId, securityId, type: 'buy', date: daysAgo(200), quantity: '10', amount: '-120' });
  await seedTrade({ accountId, securityId, type: 'sell', date: daysAgo(100), quantity: '10', amount: '150' });
  const { combined } = (await request(app).get(`/security/${securityId}`)).body;
  assert.deepEqual([combined.currency, combined.realizedTotal, combined.currentMarketValue], ['CAD', 30, 0]);
});

test('GET /security/:id: without a rate the figures are refused, not added up at parity', async () => {
  const { securityId } = await seedUsdStockPrintedInCad();
  await models.FxRate.destroy({ where: {}, truncate: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
  try {
    const res = await request(app).get(`/security/${securityId}`);
    assert.equal(res.status, 502);
    assert.match(res.body.error, /USD→CAD/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('GET /by-account-type: a gain in CAD is not offered as a loss to harvest', async () => {
  await seedUsdStockPrintedInCad();
  const { body } = await request(app).get('/by-account-type');
  const [row] = body.buckets[0].rows;
  assert.deepEqual([row.currency, row.marketValueCad, row.costBasis, row.unrealizedGainCad], ['CAD', 140, 120, 20]);
  assert.deepEqual(body.harvestCandidates, []);
  assert.deepEqual(body.ratesUsed, [RATE_USED]);
});

test('GET /forward-income: USD dividends stay USD, and yields use the value and cost as printed', async () => {
  await seedUsdStockPrintedInCad();
  const { body } = await request(app).get('/forward-income');
  const [row] = body.rows;
  assert.deepEqual([row.currency, row.projectedAnnualIncomeNative], ['USD', 40]);
  near(row.projectedAnnualIncomeCad, 56, 'income in CAD');
  near(row.currentMvNative, 130 / 1.4, 'value in USD');
  near(row.costBasisNative, 120 / 1.4, 'cost in USD');
  near(row.forwardYieldPct, (56 / 130) * 100, 'yield');
  near(body.totals.forwardYieldPct, (56 / 130) * 100, 'total yield');
  near(body.totals.forwardYieldOnCostPct, (56 / 120) * 100, 'total yield on cost');
});
