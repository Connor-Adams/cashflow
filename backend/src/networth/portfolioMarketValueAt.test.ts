import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.join(__dirname, '..', '..');
const dbPath = path.join(backendRoot, 'data', 'test-portfolio-mv-at.sqlite');

let models: typeof import('../models/index.js');
let mod: typeof import('./portfolioMarketValueAt.js');

before(async () => {
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  process.env.DATABASE_PATH = dbPath;
  process.env.NODE_ENV = 'test';
  execFileSync('yarn', ['run', 'sequelize-cli', 'db:migrate'], {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_PATH: dbPath, NODE_ENV: 'development', GH_PACKAGES_TOKEN: 'dummy' },
    stdio: 'pipe',
  });
  models = await import('../models/index.js');
  mod = await import('./portfolioMarketValueAt.js');
});

after(async () => {
  await models?.sequelize.close();
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
});

beforeEach(async () => {
  await models.HoldingSnapshot.destroy({ where: {}, force: true });
  await models.SecurityPrice.destroy({ where: {}, force: true });
  await models.Security.destroy({ where: {}, force: true });
  await models.Account.destroy({ where: {}, force: true });
});

async function seedSecurity(symbol: string, currency = 'CAD') {
  return models.Security.create({
    symbol,
    name: symbol,
    currency,
  } as never);
}
async function seedAccount(name: string) {
  return models.Account.create({
    name,
    owner: 'me',
    accountType: 'investment',
    defaultCurrency: 'CAD',
  } as never);
}
async function seedHolding(accountId: number, securityId: number, date: string, qty: number) {
  await models.HoldingSnapshot.create({
    accountId,
    securityId,
    statementDate: date,
    quantity: String(qty),
    currency: 'CAD',
    sourceRowFingerprint: `${accountId}-${securityId}-${date}-${qty}`,
    importBatch: 'test',
  } as never);
}
async function seedPrice(securityId: number, pricedAt: string, price: number) {
  await models.SecurityPrice.create({
    securityId,
    provider: 'test',
    symbol: 'X',
    pricedAt: new Date(pricedAt),
    price: String(price),
    currency: 'CAD',
    fetchedAt: new Date(pricedAt),
  } as never);
}

test('portfolioMarketValueAt: uses latest holding <= asOf x latest price <= asOf', async () => {
  const acc = await seedAccount('RRSP');
  const sec = await seedSecurity('VFV');
  await seedHolding(acc.id, sec.id, '2026-01-31', 10);
  await seedHolding(acc.id, sec.id, '2026-02-28', 12); // after asOf
  await seedPrice(sec.id, '2026-01-30T16:00:00Z', 100);
  await seedPrice(sec.id, '2026-02-15T16:00:00Z', 110); // after asOf

  const result = await mod.portfolioMarketValueAt('2026-02-10', [acc.id]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].accountId, acc.id);
  assert.equal(result.rows[0].securityId, sec.id);
  assert.equal(result.rows[0].marketValue, 1000);
  assert.equal(result.rows[0].currency, 'CAD');
  assert.deepEqual(result.gaps, []);
});

test('portfolioMarketValueAt: emits price_unavailable gap when no price <= asOf', async () => {
  const acc = await seedAccount('RRSP');
  const sec = await seedSecurity('NEW');
  await seedHolding(acc.id, sec.id, '2026-02-01', 5);
  await seedPrice(sec.id, '2026-03-01T16:00:00Z', 50); // after asOf

  const result = await mod.portfolioMarketValueAt('2026-02-15', [acc.id]);
  assert.deepEqual(result.rows, []);
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].reason, 'price_unavailable');
  assert.equal(result.gaps[0].securityId, sec.id);
});

test('portfolioMarketValueAt: missing holding <= asOf is treated as zero position (no gap)', async () => {
  const acc = await seedAccount('RRSP');
  const sec = await seedSecurity('FUTURE');
  await seedHolding(acc.id, sec.id, '2026-04-01', 5); // after asOf
  await seedPrice(sec.id, '2026-02-01T16:00:00Z', 50);

  const result = await mod.portfolioMarketValueAt('2026-03-01', [acc.id]);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.gaps, []);
});

test('portfolioMarketValueAt: only includes holdings for given accountIds', async () => {
  const a1 = await seedAccount('A1');
  const a2 = await seedAccount('A2');
  const sec = await seedSecurity('VFV');
  await seedHolding(a1.id, sec.id, '2026-01-01', 10);
  await seedHolding(a2.id, sec.id, '2026-01-01', 99);
  await seedPrice(sec.id, '2026-01-01T16:00:00Z', 100);

  const result = await mod.portfolioMarketValueAt('2026-02-01', [a1.id]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].accountId, a1.id);
  assert.equal(result.rows[0].marketValue, 1000);
});

test('portfolioMarketValueAt: empty accountIds returns empty result', async () => {
  const result = await mod.portfolioMarketValueAt('2026-02-01', []);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.gaps, []);
});

test('portfolioMarketValueAt: falls back to HoldingSnapshot.marketValue when SecurityPrice missing', async () => {
  // Crypto / illiquid securities often have HoldingSnapshot.marketValue
  // imported from the bank CSV but no SecurityPrice row in our cache.
  // The function should use the imported value rather than dropping the row.
  const acc = await seedAccount('Crypto');
  const sec = await seedSecurity('BTC');
  await models.HoldingSnapshot.create({
    accountId: acc.id,
    securityId: sec.id,
    statementDate: '2026-02-01',
    quantity: '0.5',
    marketValue: '32000', // bank-imported total
    currency: 'CAD',
    sourceRowFingerprint: `${acc.id}-${sec.id}-fallback`,
    importBatch: 'test',
  } as never);
  // Intentionally NO SecurityPrice row.

  const result = await mod.portfolioMarketValueAt('2026-02-15', [acc.id]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].marketValue, 32000);
  assert.equal(result.rows[0].currency, 'CAD');
  assert.deepEqual(result.gaps, []);
});

test('portfolioMarketValueAt: prefers quote price over imported marketValue when both exist', async () => {
  const acc = await seedAccount('RRSP');
  const sec = await seedSecurity('VFV');
  await models.HoldingSnapshot.create({
    accountId: acc.id,
    securityId: sec.id,
    statementDate: '2026-02-01',
    quantity: '10',
    marketValue: '950', // stale import-time value
    currency: 'CAD',
    sourceRowFingerprint: `${acc.id}-${sec.id}-prefer`,
    importBatch: 'test',
  } as never);
  await seedPrice(sec.id, '2026-02-10T16:00:00Z', 100); // fresher quote

  const result = await mod.portfolioMarketValueAt('2026-02-15', [acc.id]);
  assert.equal(result.rows.length, 1);
  // Should use quote: 10 × 100 = 1000, NOT the stale 950
  assert.equal(result.rows[0].marketValue, 1000);
});

test('portfolioMarketValueAt: gaps only when neither quote nor imported marketValue exists', async () => {
  const acc = await seedAccount('RRSP');
  const sec = await seedSecurity('OBSCURE');
  await seedHolding(acc.id, sec.id, '2026-02-01', 5); // no marketValue, no price
  const result = await mod.portfolioMarketValueAt('2026-02-15', [acc.id]);
  assert.deepEqual(result.rows, []);
  assert.equal(result.gaps.length, 1);
});

test('portfolioMarketValueAt: excludes accounts closed on or before asOf', async () => {
  const acc = await seedAccount('Closed');
  const sec = await seedSecurity('VFV');
  await seedHolding(acc.id, sec.id, '2026-01-01', 10);
  await seedPrice(sec.id, '2026-01-01T16:00:00Z', 100);
  acc.set('closedAt', '2026-01-15');
  await acc.save();

  const result = await mod.portfolioMarketValueAt('2026-02-01', [acc.id]);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.gaps, []);
});

test('portfolioMarketValueAt: position absent from the account newest statement is valued at zero', async () => {
  const acc = await seedAccount('RRSP');
  const kept = await seedSecurity('KEPT');
  const sold = await seedSecurity('SOLD');
  // January statement holds both; the February statement lists only KEPT —
  // SOLD was fully liquidated and simply stops appearing (imports write no
  // zero-quantity tombstones).
  await seedHolding(acc.id, kept.id, '2026-01-31', 10);
  await seedHolding(acc.id, sold.id, '2026-01-31', 5);
  await seedHolding(acc.id, kept.id, '2026-02-28', 10);
  await seedPrice(kept.id, '2026-01-15T16:00:00Z', 100);
  await seedPrice(sold.id, '2026-01-15T16:00:00Z', 50);

  // After the February statement: SOLD no longer contributes.
  const after = await mod.portfolioMarketValueAt('2026-03-15', [acc.id]);
  assert.equal(after.rows.length, 1);
  assert.equal(after.rows[0].securityId, kept.id);
  assert.equal(after.rows[0].marketValue, 1000);
  assert.deepEqual(after.gaps, []);

  // Before the February statement the SOLD position still counts.
  const before = await mod.portfolioMarketValueAt('2026-02-10', [acc.id]);
  assert.equal(before.rows.length, 2);
  const soldRow = before.rows.find((r) => r.securityId === sold.id);
  assert.equal(soldRow?.marketValue, 250);
});

test('portfolioMarketValueAt: stale (sold) position emits no price_unavailable gap', async () => {
  const acc = await seedAccount('RRSP');
  const kept = await seedSecurity('KEPT');
  const sold = await seedSecurity('SOLD');
  await seedHolding(acc.id, sold.id, '2026-01-31', 5); // no price, no marketValue
  await seedHolding(acc.id, kept.id, '2026-02-28', 10);
  await seedPrice(kept.id, '2026-01-15T16:00:00Z', 100);

  const result = await mod.portfolioMarketValueAt('2026-03-15', [acc.id]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].securityId, kept.id);
  assert.deepEqual(result.gaps, []);
});

test('portfolioMarketValueAt: newer statement on one account does not zero another account positions', async () => {
  const a1 = await seedAccount('A1');
  const a2 = await seedAccount('A2');
  const sec = await seedSecurity('VFV');
  await seedHolding(a1.id, sec.id, '2026-01-31', 10);
  await seedHolding(a2.id, sec.id, '2026-02-28', 3);
  await seedPrice(sec.id, '2026-01-15T16:00:00Z', 100);

  const result = await mod.portfolioMarketValueAt('2026-03-15', [a1.id, a2.id]);
  assert.equal(result.rows.length, 2);
  const r1 = result.rows.find((r) => r.accountId === a1.id);
  assert.equal(r1?.marketValue, 1000);
});

test('portfolioMarketValueAt: same-day duplicate snapshots resolve to the newest row (id DESC)', async () => {
  // Re-importing a corrected statement for the same date persists both rows
  // (different fingerprints). The newest row must win deterministically,
  // matching routes/portfolio.ts's ['id', 'DESC'] tiebreaker.
  const acc = await seedAccount('RRSP');
  const sec = await seedSecurity('VFV');
  await seedHolding(acc.id, sec.id, '2026-01-31', 10);
  await seedHolding(acc.id, sec.id, '2026-01-31', 12); // corrected re-import
  await seedPrice(sec.id, '2026-01-15T16:00:00Z', 100);

  const result = await mod.portfolioMarketValueAt('2026-02-10', [acc.id]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].marketValue, 1200);
});

test('portfolioMarketValueAt: includes accounts closed after asOf', async () => {
  const acc = await seedAccount('Active');
  const sec = await seedSecurity('VFV');
  await seedHolding(acc.id, sec.id, '2026-01-01', 10);
  await seedPrice(sec.id, '2026-01-01T16:00:00Z', 100);
  acc.set('closedAt', '2026-03-01');
  await acc.save();

  const result = await mod.portfolioMarketValueAt('2026-02-01', [acc.id]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].marketValue, 1000);
});

test('portfolioMarketValueAt: a statement value beats a quote from before the statement', async () => {
  const acc = await seedAccount('TFSA');
  const sec = await seedSecurity('VFV');
  await seedHolding(acc.id, sec.id, '2026-07-31', 10);
  await models.HoldingSnapshot.update({ price: '12', marketValue: '120' } as never, { where: { accountId: acc.id } });
  await seedPrice(sec.id, '2026-06-19T20:00:00Z', 10);

  const stale = await mod.portfolioMarketValueAt('2026-07-31', [acc.id]);
  assert.equal(stale.rows[0].marketValue, 120);

  await seedPrice(sec.id, '2026-08-04T20:00:00Z', 13);
  const fresh = await mod.portfolioMarketValueAt('2026-08-05', [acc.id]);
  assert.equal(fresh.rows[0].marketValue, 130);
});

test('portfolioMarketValueAt: a statement value kept over a rejected quote keeps its own currency', async () => {
  const acc = await seedAccount('TFSA');
  const sec = await seedSecurity('GOLD', 'USD');
  await seedHolding(acc.id, sec.id, '2026-07-31', 1);
  await models.HoldingSnapshot.update({ price: '5000', marketValue: '5000' } as never, { where: { accountId: acc.id } });
  await seedPrice(sec.id, '2026-08-04T20:00:00Z', 2);
  await models.SecurityPrice.update({ currency: 'USD' } as never, { where: { securityId: sec.id } });

  const { rows } = await mod.portfolioMarketValueAt('2026-08-05', [acc.id]);
  assert.deepEqual([rows[0].marketValue, rows[0].currency], [5000, 'CAD']);
});
