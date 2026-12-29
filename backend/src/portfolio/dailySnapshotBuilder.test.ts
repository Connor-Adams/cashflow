import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { buildCashFlowSeries, computeTwr, computeXirr, type DailyPoint } from './returns';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.join(__dirname, '..', '..');
const dbPath = path.join(backendRoot, 'data', 'test-daily-snapshot-builder.sqlite');

let models: typeof import('../models');
let builder: typeof import('./dailySnapshotBuilder');

before(async () => {
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  process.env.DATABASE_PATH = dbPath;
  process.env.NODE_ENV = 'test';
  execFileSync('yarn', ['run', 'sequelize-cli', 'db:migrate'], {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_PATH: dbPath, NODE_ENV: 'development' },
    stdio: 'pipe',
  });
  models = await import('../models');
  builder = await import('./dailySnapshotBuilder');
});

after(async () => { await models.sequelize.close(); });

beforeEach(async () => {
  await models.PortfolioDailySnapshot.destroy({ where: {}, truncate: true });
  await models.InvestmentActivity.destroy({ where: {}, truncate: true });
  await models.SecurityDailyPrice.destroy({ where: {}, truncate: true });
  await models.HoldingSnapshot.destroy({ where: {}, truncate: true });
  await models.Security.destroy({ where: {}, truncate: true });
  await models.Account.destroy({ where: {}, truncate: true });
  await models.Household.destroy({ where: {}, truncate: true });
  await models.FxRate.destroy({ where: {}, truncate: true });
});

async function seedHousehold(id = 1) {
  return models.Household.create({ id, name: 'Test', benchmarkSymbol: 'SPY' });
}

async function seedAccount(args: { householdId: number; id?: number; currency?: string }) {
  return models.Account.create({
    id: args.id,
    householdId: args.householdId,
    name: 'Acct',
    owner: 'shared',
    accountType: 'investment',
    defaultCurrency: args.currency ?? 'CAD',
  });
}

async function seedSecurity(args: { id?: number; symbol?: string; currency?: string; householdId?: number }) {
  return models.Security.create({
    id: args.id,
    householdId: args.householdId ?? 1,
    symbol: args.symbol ?? 'VCN',
    name: 'Test Sec',
    assetType: 'etf',
    currency: args.currency ?? 'CAD',
  });
}

async function seedDailyPrice(args: { securityId: number; date: string; adjClose: number; close?: number }) {
  const close = args.close ?? args.adjClose;
  return models.SecurityDailyPrice.create({
    securityId: args.securityId,
    date: args.date,
    open: String(close),
    high: String(close),
    low: String(close),
    close: String(close),
    adjClose: String(args.adjClose),
    volume: '0',
    source: 'test',
    fetchedAt: new Date(),
  });
}

async function seedFx(args: { fromCurrency: string; toCurrency?: string; ratedDate: string; rate: number }) {
  return models.FxRate.create({
    fromCurrency: args.fromCurrency,
    toCurrency: args.toCurrency ?? 'CAD',
    ratedDate: args.ratedDate,
    rate: String(args.rate),
    source: 'test',
    fetchedAt: new Date(),
  });
}

async function seedBuyActivity(args: { accountId: number; securityId: number; tradeDate: string; quantity: string; amount?: string }) {
  return models.InvestmentActivity.create({
    accountId: args.accountId,
    householdId: 1,
    securityId: args.securityId,
    activityType: 'buy',
    tradeDate: args.tradeDate,
    quantity: args.quantity,
    price: '100',
    amount: args.amount ?? '100',
    currency: 'CAD',
    description: 'Buy',
    sourceRowFingerprint: `buy-${args.tradeDate}-${args.securityId}`,
    importBatch: 'test',
  });
}

async function seedTransfer(args: { accountId: number; tradeDate: string; amount: string }) {
  return models.InvestmentActivity.create({
    accountId: args.accountId,
    householdId: 1,
    securityId: null,
    activityType: 'transfer',
    tradeDate: args.tradeDate,
    amount: args.amount,
    currency: 'CAD',
    description: 'Deposit',
    sourceRowFingerprint: `xfer-${args.tradeDate}-${args.accountId}`,
    importBatch: 'test',
  });
}

async function seedReinvestment(args: { accountId: number; securityId: number; tradeDate: string; quantity: string; amount?: string }) {
  return models.InvestmentActivity.create({
    accountId: args.accountId,
    householdId: 1,
    securityId: args.securityId,
    activityType: 'reinvestment',
    tradeDate: args.tradeDate,
    quantity: args.quantity,
    price: '100',
    amount: args.amount ?? '0',
    currency: 'CAD',
    description: 'Reinvest',
    sourceRowFingerprint: `reinv-${args.tradeDate}-${args.securityId}`,
    importBatch: 'test',
  });
}

let activitySeq = 0;
async function seedActivity(args: {
  accountId: number;
  securityId: number | null;
  tradeDate: string;
  activityType: string;
  quantity?: string | null;
  amount?: string | null;
  splitRatio?: string | null;
  settlementDate?: string | null;
  currency?: string;
}) {
  return models.InvestmentActivity.create({
    accountId: args.accountId,
    householdId: 1,
    securityId: args.securityId,
    activityType: args.activityType,
    tradeDate: args.tradeDate,
    settlementDate: args.settlementDate ?? null,
    quantity: args.quantity ?? null,
    amount: args.amount ?? null,
    splitRatio: args.splitRatio ?? null,
    currency: args.currency ?? 'CAD',
    description: args.activityType,
    sourceRowFingerprint: `act-${args.activityType}-${args.tradeDate}-${activitySeq++}`,
    importBatch: 'test',
  });
}

async function seedHoldingSnapshot(args: {
  accountId: number;
  securityId: number;
  statementDate: string;
  quantity: string;
  marketValue: string;
  currency?: string;
}) {
  return models.HoldingSnapshot.create({
    accountId: args.accountId,
    householdId: 1,
    securityId: args.securityId,
    statementDate: args.statementDate,
    quantity: args.quantity,
    price: null,
    marketValue: args.marketValue,
    currency: args.currency ?? 'CAD',
    sourceRowFingerprint: `hold-${args.statementDate}-${args.securityId}`,
    importBatch: 'test',
  });
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);
}

/** One close per calendar day, all at `price`, so any return in the result is spurious. */
async function seedFlatPrices(securityId: number, from: string, days: number, price: number) {
  for (let i = 0; i < days; i++) {
    await seedDailyPrice({ securityId, date: addDays(from, i), adjClose: price });
  }
}

async function buildAndLoad(householdId: number, fromDate: string, toDate: string) {
  await builder.buildDailySnapshotsForHousehold({ householdId, fromDate, toDate });
  return models.PortfolioDailySnapshot.findAll({
    where: { householdId }, order: [['date', 'ASC'], ['accountId', 'ASC']],
  });
}

/** The household-level aggregation GET /portfolio/performance feeds to computeTwr. */
function toPoints(rows: Array<{ date: string; marketValueCad: string; cashFlowCad: string }>): DailyPoint[] {
  const byDate = new Map<string, DailyPoint>();
  for (const r of rows) {
    const p = byDate.get(r.date) ?? { date: r.date, marketValueCad: 0, cashFlowCad: 0 };
    p.marketValueCad += Number(r.marketValueCad);
    p.cashFlowCad += Number(r.cashFlowCad);
    byDate.set(r.date, p);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function mwr(points: DailyPoint[]): number | null {
  return computeXirr(buildCashFlowSeries(points, points[points.length - 1].marketValueCad));
}

function approx(actual: number | null, expected: number, eps = 0.01) {
  assert.ok(actual != null && Math.abs(actual - expected) < eps, `expected ~${expected}, got ${actual}`);
}

test('greenfield: builds one snapshot per day for one account holding one security', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  for (let d = 1; d <= 5; d++) {
    await seedDailyPrice({ securityId: sec.id, date: `2026-01-0${d}`, adjClose: 100 });
  }

  const r = await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-01',
    toDate: '2026-01-05',
  });
  assert.equal(r.daysBuilt, 5);
  const rows = await models.PortfolioDailySnapshot.findAll({ where: { householdId: hh.id }, order: [['date', 'ASC']] });
  assert.equal(rows.length, 5);
  assert.equal(Number(rows[0].marketValueNative), 1000);
  assert.equal(rows[0].currency, 'CAD');
  assert.equal(Number(rows[0].marketValueCad), 1000);
  assert.equal(rows[0].isPartial, false);
});

test('USD account: fx_rate_to_cad applied + market_value_cad correct', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'USD' });
  const sec = await seedSecurity({ currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.37 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-01',
    toDate: '2026-01-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id } });
  assert.ok(row);
  assert.equal(Number(row!.marketValueNative), 1000);
  assert.equal(Number(row!.fxRateToCad), 1.37);
  assert.equal(Number(row!.marketValueCad), 1370);
});

test('missing daily price → is_partial=true + missing_data_reasons populated', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'MISSING' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  // No SecurityDailyPrice seeded.

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-01',
    toDate: '2026-01-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id } });
  assert.ok(row);
  assert.equal(row!.isPartial, true);
  assert.ok((row!.missingDataReasons ?? []).some((r: string) => r.includes('no_price:MISSING')));
});

test('missing FX → is_partial=true + reason populated', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'USD' });
  const sec = await seedSecurity({ currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });
  // No FX seeded.

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-01',
    toDate: '2026-01-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id } });
  assert.ok(row);
  assert.equal(row!.isPartial, true);
  assert.ok((row!.missingDataReasons ?? []).some((r: string) => r.includes('no_fx:USD')));
});

test('a cash deposit alone is not a flow: the snapshots value securities, not cash', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  await seedTransfer({ accountId: acct.id, tradeDate: '2026-01-01', amount: '500' });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-01',
    toDate: '2026-01-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id } });
  assert.ok(row);
  assert.equal(Number(row!.marketValueCad), 0);
  assert.equal(Number(row!.cashFlowNative), 0);
  assert.equal(Number(row!.cashFlowCad), 0);
});

test('idempotent: re-running same range produces same row count', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });

  await builder.buildDailySnapshotsForHousehold({ householdId: hh.id, fromDate: '2026-01-01', toDate: '2026-01-01' });
  await builder.buildDailySnapshotsForHousehold({ householdId: hh.id, fromDate: '2026-01-01', toDate: '2026-01-01' });
  const rows = await models.PortfolioDailySnapshot.findAll({ where: { householdId: hh.id } });
  assert.equal(rows.length, 1);
});

test('a day is stored for every account or for none', async () => {
  await seedHousehold(1);
  const first = await seedAccount({ householdId: 1 });
  const second = await seedAccount({ householdId: 1, id: 2 });
  const sec = await seedSecurity({ symbol: 'VFV', currency: 'CAD', householdId: 1 });
  await seedFlatPrices(sec.id, '2026-05-10', 3, 100);
  for (const account of [first, second]) {
    await seedBuyActivity({ accountId: account.id, securityId: sec.id, tradeDate: '2026-05-10', quantity: '10' });
  }
  // Stands in for the process being stopped between the two accounts of a day.
  await models.sequelize.query(
    `CREATE TRIGGER stop_midway BEFORE INSERT ON portfolio_daily_snapshots
     WHEN NEW.account_id = ${second.id} AND NEW.date = '2026-05-12'
     BEGIN SELECT RAISE(ABORT, 'stopped'); END`,
  );
  try {
    const result = await builder.buildDailySnapshotsForHousehold({
      householdId: 1, fromDate: '2026-05-10', toDate: '2026-05-12',
    });
    assert.equal(result.errors.length, 1);
  } finally {
    await models.sequelize.query('DROP TRIGGER stop_midway');
  }
  assert.equal(await models.PortfolioDailySnapshot.count({ where: { date: '2026-05-12' } }), 0);

  // The next run therefore starts at that day instead of after it.
  await builder.buildDailySnapshotsForHousehold({ householdId: 1, toDate: '2026-05-12' });
  assert.equal(await models.PortfolioDailySnapshot.count({ where: { date: '2026-05-12' } }), 2);
});

test('markDailySnapshotsStaleForHousehold deletes rows >= fromDate', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  await models.PortfolioDailySnapshot.bulkCreate([
    { householdId: hh.id, accountId: acct.id, date: '2026-01-01', marketValueNative: '0', currency: 'CAD', fxRateToCad: '1', marketValueCad: '0', cashFlowNative: '0', cashFlowCad: '0', isPartial: false, missingDataReasons: null, computedAt: new Date() },
    { householdId: hh.id, accountId: acct.id, date: '2026-06-01', marketValueNative: '0', currency: 'CAD', fxRateToCad: '1', marketValueCad: '0', cashFlowNative: '0', cashFlowCad: '0', isPartial: false, missingDataReasons: null, computedAt: new Date() },
    { householdId: hh.id, accountId: acct.id, date: '2026-12-01', marketValueNative: '0', currency: 'CAD', fxRateToCad: '1', marketValueCad: '0', cashFlowNative: '0', cashFlowCad: '0', isPartial: false, missingDataReasons: null, computedAt: new Date() },
  ]);
  await builder.markDailySnapshotsStaleForHousehold(hh.id, '2026-06-01');
  const remaining = await models.PortfolioDailySnapshot.findAll({ where: { householdId: hh.id } });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].date, '2026-01-01');
});

test('buildDailySnapshotsForAllHouseholds iterates households', async () => {
  await seedHousehold(1);
  await seedHousehold(2);
  const acct1 = await seedAccount({ householdId: 1, id: 10 });
  const acct2 = await seedAccount({ householdId: 2, id: 20 });
  const sec = await seedSecurity({});
  await seedBuyActivity({ accountId: acct1.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '5' });
  await seedBuyActivity({ accountId: acct2.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '7' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });

  const r = await builder.buildDailySnapshotsForAllHouseholds({ toDate: '2026-01-01' });
  assert.equal(r.households, 2);
  assert.ok(r.daysBuilt >= 2);
});

test('carry-forward within window: priced through D-3, held on D → MV = qty × price(D-3), is_partial stale reason', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'STALE' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  // Priced only through 2026-01-02 (= D-3 for D=2026-01-05), adjClose 50.
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 50 });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-02', adjClose: 50 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-05',
    toDate: '2026-01-05',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-01-05' } });
  assert.ok(row);
  // 10 units carried forward at the most recent price (50) within the staleness window.
  assert.equal(Number(row!.marketValueNative), 500);
  assert.equal(row!.isPartial, true);
  assert.ok(
    (row!.missingDataReasons ?? []).some((r: string) => r.includes('stale_price:STALE')),
    `expected stale_price reason, got ${JSON.stringify(row!.missingDataReasons)}`,
  );
});

test('carry-forward beyond window (last price D-30, window 10) → MV 0', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'OLD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  // Last price 30 calendar days before the valued day → beyond the 10-day window.
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 50 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-31',
    toDate: '2026-01-31',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-01-31' } });
  assert.ok(row);
  assert.equal(Number(row!.marketValueNative), 0);
  assert.equal(row!.isPartial, true);
});

test('broker fallback: zero daily prices + holdings_snapshot market_value + only reinvestment activity → MV ≈ broker value, flagged broker_value', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'RBF459' });
  // Only a reinvestment activity — no buy/sell/transfer.
  await seedReinvestment({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '109.844' });
  // No SecurityDailyPrice rows at all for this security.
  await seedHoldingSnapshot({
    accountId: acct.id,
    securityId: sec.id,
    statementDate: '2026-01-01',
    quantity: '109.844',
    marketValue: '98503.94',
  });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-02',
    toDate: '2026-01-02',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-01-02' } });
  assert.ok(row);
  assert.equal(Number(row!.marketValueNative), 98503.94);
  assert.equal(row!.isPartial, true);
  assert.ok(
    (row!.missingDataReasons ?? []).some((r: string) => r.includes('broker_value:RBF459')),
    `expected broker_value reason, got ${JSON.stringify(row!.missingDataReasons)}`,
  );
});

test('reinvestment increments running qty (priced day uses price × reinvested units)', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'DRIP' });
  await seedReinvestment({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '5' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 20 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id,
    fromDate: '2026-01-01',
    toDate: '2026-01-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-01-01' } });
  assert.ok(row);
  // 5 reinvested units × price 20 = 100.
  assert.equal(Number(row!.marketValueNative), 100);
  assert.equal(row!.isPartial, false);
});

test('split: 2-for-1 doubles tracked qty so MV stays continuous across the split date', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'SPLT' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '100' });
  await seedActivity({
    accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02',
    activityType: 'split', splitRatio: '2',
  });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });
  // Post-split price halves.
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-02', adjClose: 50 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id, fromDate: '2026-01-01', toDate: '2026-01-02',
  });
  const rows = await models.PortfolioDailySnapshot.findAll({
    where: { householdId: hh.id }, order: [['date', 'ASC']],
  });
  assert.equal(Number(rows[0].marketValueNative), 10000); // 100 × 100
  assert.equal(Number(rows[1].marketValueNative), 10000); // 200 × 50, not 100 × 50
});

test('in-kind transfer_in increments qty and transfer_out decrements it', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'XFER' });
  await seedActivity({
    accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01',
    activityType: 'transfer_in', quantity: '10', amount: '900',
  });
  await seedActivity({
    accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02',
    activityType: 'transfer_out', quantity: '4', amount: '-400',
  });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-02', adjClose: 100 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id, fromDate: '2026-01-01', toDate: '2026-01-02',
  });
  const rows = await models.PortfolioDailySnapshot.findAll({
    where: { householdId: hh.id }, order: [['date', 'ASC']],
  });
  assert.equal(Number(rows[0].marketValueNative), 1000); // 10 × 100 received
  assert.equal(Number(rows[1].marketValueNative), 600); // 6 × 100 after out-transfer
});

test('in-kind transfers are flows at the market value that moved, not the ticket amount', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'XFER' });
  // Tickets carry book cost (900 / 380); the shares were worth 100 each.
  await seedActivity({
    accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01',
    activityType: 'transfer_in', quantity: '10', amount: '900',
  });
  await seedActivity({
    accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02',
    activityType: 'transfer_out', quantity: '4', amount: '-380',
  });
  await seedFlatPrices(sec.id, '2026-01-01', 2, 100);

  const rows = await buildAndLoad(hh.id, '2026-01-01', '2026-01-02');
  assert.deepEqual(rows.map((r) => Number(r.cashFlowCad)), [1000, -400]);
  approx(computeTwr(toPoints(rows)), 0);
});

test('weekend FX gap: carries the last published rate forward instead of valuing at parity', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'USD' });
  const sec = await seedSecurity({ currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02', quantity: '10' });
  // Saturday price exists, but BoC publishes business days only (Friday).
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-03', adjClose: 100 });
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-02', rate: 1.37 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id, fromDate: '2026-01-03', toDate: '2026-01-03',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-01-03' } });
  assert.ok(row);
  assert.equal(Number(row!.fxRateToCad), 1.37);
  assert.equal(Number(row!.marketValueCad), 1370);
  assert.equal(row!.isPartial, false);
});

test('FX older than the carry-forward window is still applied but flags stale_fx', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'USD' });
  const sec = await seedSecurity({ currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-02-01', adjClose: 100 });
  // Last FX rate 31 days before the valued day — beyond the 10-day window.
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.37 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id, fromDate: '2026-02-01', toDate: '2026-02-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-02-01' } });
  assert.ok(row);
  assert.equal(Number(row!.marketValueCad), 1370); // stale rate beats parity
  assert.equal(row!.isPartial, true);
  assert.ok(
    (row!.missingDataReasons ?? []).some((r: string) => r.includes('stale_fx:USD')),
    `expected stale_fx reason, got ${JSON.stringify(row!.missingDataReasons)}`,
  );
});

test('valuation uses unadjusted close, not dividend-deflated adjClose', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({ symbol: 'DIVD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  // Stock traded at $100; adjClose deflated to $90 by later distributions.
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', close: 100, adjClose: 90 });

  await builder.buildDailySnapshotsForHousehold({
    householdId: hh.id, fromDate: '2026-01-01', toDate: '2026-01-01',
  });
  const row = await models.PortfolioDailySnapshot.findOne({ where: { householdId: hh.id, date: '2026-01-01' } });
  assert.ok(row);
  assert.equal(Number(row!.marketValueNative), 1000); // 10 × close(100)
});

// ─── Each position is valued in its own currency ─────────────────────────────

test('USD security held in a CAD account is converted to CAD', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'CAD' });
  const usd = await seedSecurity({ symbol: 'NVDA', currency: 'USD' });
  const cad = await seedSecurity({ symbol: 'XEQT', currency: 'CAD' });
  await seedBuyActivity({ accountId: acct.id, securityId: usd.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedBuyActivity({ accountId: acct.id, securityId: cad.id, tradeDate: '2026-01-01', quantity: '5' });
  await seedDailyPrice({ securityId: usd.id, date: '2026-01-01', adjClose: 100 });
  await seedDailyPrice({ securityId: cad.id, date: '2026-01-01', adjClose: 40 });
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.37 });

  const [row] = await buildAndLoad(hh.id, '2026-01-01', '2026-01-01');
  assert.equal(Number(row.marketValueCad), 1570); // 10 × 100 × 1.37 + 5 × 40
  assert.equal(Number(row.marketValueNative), 1570); // native = the account's currency
  assert.equal(row.currency, 'CAD');
  assert.equal(row.isPartial, false);
});

test('CAD security held in a USD account is not multiplied by the USD rate', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'USD' });
  const sec = await seedSecurity({ symbol: 'XEQT', currency: 'CAD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 50 });
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.25 });

  const [row] = await buildAndLoad(hh.id, '2026-01-01', '2026-01-01');
  assert.equal(Number(row.marketValueCad), 500);
  assert.equal(Number(row.marketValueNative), 400);
  assert.equal(Number(row.fxRateToCad), 1.25);
});

test('a USD/CAD move shows up in the return of a USD holding', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'CAD' });
  const sec = await seedSecurity({ symbol: 'NVDA', currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedFlatPrices(sec.id, '2026-01-01', 2, 100);
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.25 });
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-02', rate: 1.5 });

  const rows = await buildAndLoad(hh.id, '2026-01-01', '2026-01-02');
  approx(computeTwr(toPoints(rows)), 20);
});

test('broker fallback is converted from the holding snapshot currency, not the account currency', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'CAD' });
  const sec = await seedSecurity({ symbol: 'FUND', currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: sec.id, statementDate: '2026-01-01',
    quantity: '10', marketValue: '1000', currency: 'USD',
  });
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.37 });

  const [row] = await buildAndLoad(hh.id, '2026-01-01', '2026-01-01');
  assert.equal(Number(row.marketValueCad), 1370);
});

test('a held currency with no rate is left out and flagged, never valued at parity', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'CAD' });
  const eur = await seedSecurity({ symbol: 'ASML', currency: 'EUR' });
  const cad = await seedSecurity({ symbol: 'XEQT', currency: 'CAD' });
  await seedBuyActivity({ accountId: acct.id, securityId: eur.id, tradeDate: '2026-01-01', quantity: '1' });
  await seedBuyActivity({ accountId: acct.id, securityId: cad.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedFlatPrices(eur.id, '2026-01-01', 1, 700);
  await seedFlatPrices(cad.id, '2026-01-01', 1, 30);

  const [row] = await buildAndLoad(hh.id, '2026-01-01', '2026-01-01');
  assert.equal(Number(row.marketValueCad), 300);
  assert.equal(row.isPartial, true);
  assert.deepEqual(row.missingDataReasons, ['no_fx:EUR']);
});

test('a USD account with no USD rate stores no CAD value rather than a parity one', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'USD' });
  const sec = await seedSecurity({ currency: 'USD' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10' });
  await seedFlatPrices(sec.id, '2026-01-01', 1, 100);

  const [row] = await buildAndLoad(hh.id, '2026-01-01', '2026-01-01');
  assert.equal(Number(row.marketValueNative), 1000);
  assert.equal(Number(row.marketValueCad), 0);
  assert.equal(Number(row.fxRateToCad), 0);
  assert.equal(row.isPartial, true);
});

// ─── Money moving in or out is not return ────────────────────────────────────

test('a deposit followed days later by the buy it funds is not a return', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedFlatPrices(sec.id, '2026-01-01', 6, 100);
  await seedTransfer({ accountId: acct.id, tradeDate: '2026-01-01', amount: '1000' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02', quantity: '10', amount: '-1000' });
  await seedTransfer({ accountId: acct.id, tradeDate: '2026-01-04', amount: '500' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-05', quantity: '5', amount: '-500' });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-06'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [0, 1000, 1000, 1000, 1500, 1500]);
  assert.deepEqual(points.map((p) => p.cashFlowCad), [0, 1000, 0, 0, 500, 0]);
  approx(computeTwr(points), 0);
  approx(mwr(points), 0);
});

test('a buy funded by cash already in the account is not a return', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedFlatPrices(sec.id, '2026-01-01', 3, 100);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02', quantity: '5', amount: '-500' });

  approx(computeTwr(toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-03'))), 0);
});

test('selling and withdrawing the proceeds later is not a loss', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedFlatPrices(sec.id, '2026-01-01', 5, 100);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  await seedActivity({
    accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-03',
    activityType: 'sell', quantity: '4', amount: '400',
  });
  await seedTransfer({ accountId: acct.id, tradeDate: '2026-01-05', amount: '-400' });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-05'));
  assert.deepEqual(points.map((p) => p.cashFlowCad), [1000, 0, -400, 0, 0]);
  approx(computeTwr(points), 0);
  approx(mwr(points), 0);
});

test('a real price gain survives a mid-period buy', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-01', adjClose: 100 });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-02', adjClose: 110 });
  await seedDailyPrice({ securityId: sec.id, date: '2026-01-03', adjClose: 110 });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-03', quantity: '90', amount: '-9900' });

  approx(computeTwr(toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-03'))), 10);
});

test('cash dividends, interest and return of capital from a holding count as return', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedFlatPrices(sec.id, '2026-01-01', 4, 100);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  for (const [date, activityType] of [
    ['2026-01-02', 'dividend'], ['2026-01-03', 'interest'], ['2026-01-04', 'return_of_capital'],
  ] as const) {
    await seedActivity({ accountId: acct.id, securityId: sec.id, tradeDate: date, activityType, amount: '10' });
  }

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-04'));
  assert.deepEqual(points.map((p) => p.cashFlowCad), [1000, -10, -10, -10]);
  approx(computeTwr(points), (1.01 ** 3 - 1) * 100);
});

test('income from a position the snapshots never valued is not credited to the others', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  const untracked = await seedSecurity({ symbol: 'VDY' }); // held before the import window: no buy on file
  await seedFlatPrices(sec.id, '2026-01-01', 2, 100);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  await seedActivity({ accountId: acct.id, securityId: untracked.id, tradeDate: '2026-01-02', activityType: 'dividend', amount: '200' });

  approx(computeTwr(toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-02'))), 0);
});

test('a reinvested dividend counts once, with or without its own dividend row', async () => {
  const hh = await seedHousehold();
  const sec = await seedSecurity({});
  await seedFlatPrices(sec.id, '2026-01-01', 3, 100);
  for (const [accountId, hasDividendRow] of [[10, false], [20, true]] as const) {
    await seedAccount({ householdId: hh.id, id: accountId });
    await seedActivity({ accountId, securityId: sec.id, tradeDate: '2026-01-01', activityType: 'buy', quantity: '10', amount: '-1000' });
    if (hasDividendRow) {
      await seedActivity({ accountId, securityId: sec.id, tradeDate: '2026-01-02', activityType: 'dividend', amount: '100' });
    }
    await seedActivity({ accountId, securityId: sec.id, tradeDate: '2026-01-03', activityType: 'reinvestment', quantity: '1', amount: '100' });
  }

  const rows = await buildAndLoad(hh.id, '2026-01-01', '2026-01-03');
  for (const accountId of [10, 20]) {
    approx(computeTwr(toPoints(rows.filter((r) => r.accountId === accountId))), 10);
  }
});

test('trade amounts convert from the currency of the activity row', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id, currency: 'CAD' });
  const sec = await seedSecurity({ symbol: 'VTI', currency: 'USD' });
  await seedFlatPrices(sec.id, '2026-01-01', 2, 100);
  await seedFx({ fromCurrency: 'USD', ratedDate: '2026-01-01', rate: 1.5 });
  await seedActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', activityType: 'buy', quantity: '10', amount: '-1000', currency: 'USD' });
  await seedActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-02', activityType: 'buy', quantity: '2', amount: '-300', currency: 'CAD' });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-02'));
  assert.deepEqual(points.map((p) => p.cashFlowCad), [1500, 300]);
  approx(computeTwr(points), 0);
});

test('buying something with no price is not a loss, and its first price is not a gain', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  const fund = await seedSecurity({ symbol: 'RBF459' });
  await seedFlatPrices(sec.id, '2026-01-01', 4, 100);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', quantity: '50', amount: '-5000' });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-04', quantity: '50', marketValue: '5100',
  });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-04'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [1000, 1000, 1000, 6100]);
  // The fund joins the measured portfolio, at its value, the day it is first valued.
  assert.deepEqual(points.map((p) => p.cashFlowCad), [1000, 0, 0, 5100]);
  approx(computeTwr(points), 0);
});

test('units traded after a statement move the broker value, so the trade is not a return', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const fund = await seedSecurity({ symbol: 'RBF459' });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-01', quantity: '50', amount: '-5000' });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-01', quantity: '50', marketValue: '5000',
  });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', quantity: '10', amount: '-1000' });
  await seedActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-03', activityType: 'sell', quantity: '30', amount: '3000' });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-03'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [5000, 6000, 3000]);
  approx(computeTwr(points), 0);
});

test('a trade not settled by the statement day is added to the units the statement lists', async () => {
  // A broker statement lists settled units. These 30 were bought on the 2nd and
  // settle on the 5th, so the statement of the 3rd still says 50.
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const fund = await seedSecurity({ symbol: 'FUNDX' });
  const statement = (statementDate: string, quantity: string, marketValue: string) =>
    seedHoldingSnapshot({ accountId: acct.id, securityId: fund.id, statementDate, quantity, marketValue });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-01', quantity: '50', amount: '-5000' });
  await statement('2026-01-01', '50', '5000');
  await seedActivity({
    accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', settlementDate: '2026-01-05',
    activityType: 'buy', quantity: '30', amount: '-3000',
  });
  await statement('2026-01-03', '50', '5000');
  await statement('2026-01-06', '80', '8000');

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-07'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [5000, 8000, 8000, 8000, 8000, 8000, 8000]);
  approx(computeTwr(points), 0);
});

test('a sale not settled by the statement day is taken off the units the statement lists', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const fund = await seedSecurity({ symbol: 'FUNDX' });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-01', quantity: '50', amount: '-5000' });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-01', quantity: '50', marketValue: '5000',
  });
  await seedActivity({
    accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', settlementDate: '2026-01-04',
    activityType: 'sell', quantity: '20', amount: '2000',
  });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-03', quantity: '50', marketValue: '5000',
  });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-05'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [5000, 3000, 3000, 3000, 3000]);
  approx(computeTwr(points), 0);
});

test('a trade settling on the statement day is already in the statement', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const fund = await seedSecurity({ symbol: 'FUNDX' });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-01', quantity: '50', amount: '-5000' });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-01', quantity: '50', marketValue: '5000',
  });
  await seedActivity({
    accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', settlementDate: '2026-01-03',
    activityType: 'buy', quantity: '30', amount: '-3000',
  });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-03', quantity: '80', marketValue: '8000',
  });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-04'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [5000, 8000, 8000, 8000]);
  approx(computeTwr(points), 0);
});

test('a one-day incremental build stores the same rows as a full rebuild', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  const fund = await seedSecurity({ symbol: 'RBF459' });
  await seedFlatPrices(sec.id, '2026-01-01', 4, 100);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', quantity: '50', amount: '-5000' });
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-03', quantity: '50', marketValue: '5100',
  });
  await seedBuyActivity({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-04', quantity: '10', amount: '-1020' });
  const pick = (rows: Array<{ date: string; marketValueCad: string; cashFlowCad: string }>) =>
    rows.map((r) => [r.date, Number(r.marketValueCad), Number(r.cashFlowCad)]);

  const full = pick(await buildAndLoad(hh.id, '2026-01-01', '2026-01-04'));
  await models.PortfolioDailySnapshot.destroy({ where: {}, truncate: true });
  for (let d = 1; d <= 4; d++) {
    await builder.buildDailySnapshotsForHousehold({ householdId: hh.id, fromDate: `2026-01-0${d}`, toDate: `2026-01-0${d}` });
  }
  const daily = pick(await models.PortfolioDailySnapshot.findAll({ where: { householdId: hh.id }, order: [['date', 'ASC']] }));
  assert.deepEqual(daily, full);
  assert.deepEqual(full[3], ['2026-01-04', 7120, 1020]);
});

test('a position held before its first recorded row enters at its value, not as a gain', async () => {
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  const fund = await seedSecurity({ symbol: 'RBF459' });
  const drip = await seedSecurity({ symbol: 'VDY' });
  await seedFlatPrices(sec.id, '2026-01-01', 3, 100);
  await seedFlatPrices(drip.id, '2026-01-01', 3, 50);
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-01', quantity: '10', amount: '-1000' });
  // Both were bought before the imported history starts: the only rows are DRIPs.
  await seedHoldingSnapshot({
    accountId: acct.id, securityId: fund.id, statementDate: '2026-01-01', quantity: '100', marketValue: '9000',
  });
  await seedReinvestment({ accountId: acct.id, securityId: fund.id, tradeDate: '2026-01-02', quantity: '1', amount: '90' });
  await seedReinvestment({ accountId: acct.id, securityId: drip.id, tradeDate: '2026-01-02', quantity: '2', amount: '100' });

  const points = toPoints(await buildAndLoad(hh.id, '2026-01-01', '2026-01-03'));
  assert.deepEqual(points.map((p) => p.marketValueCad), [1000, 10190, 10190]);
  assert.deepEqual(points.map((p) => p.cashFlowCad), [1000, 9190, 0]);
  approx(computeTwr(points), 0);
});

test('the first snapshot is the first security trade, not an earlier deposit', async () => {
  // The benchmark line is scaled from the first snapshot's value, so a run of
  // $0 days before the first purchase would flatten it to zero.
  const hh = await seedHousehold();
  const acct = await seedAccount({ householdId: hh.id });
  const sec = await seedSecurity({});
  await seedFlatPrices(sec.id, '2026-01-05', 2, 100);
  await seedTransfer({ accountId: acct.id, tradeDate: '2026-01-01', amount: '1000' });
  await seedBuyActivity({ accountId: acct.id, securityId: sec.id, tradeDate: '2026-01-05', quantity: '10', amount: '-1000' });

  await builder.buildDailySnapshotsForHousehold({ householdId: hh.id, toDate: '2026-01-06' });
  const rows = await models.PortfolioDailySnapshot.findAll({ where: { householdId: hh.id }, order: [['date', 'ASC']] });
  assert.deepEqual(rows.map((r) => r.date), ['2026-01-05', '2026-01-06']);
});
