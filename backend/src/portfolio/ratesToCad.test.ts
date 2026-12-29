import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_PATH = ':memory:';

let models: typeof import('../models');
let loadRatesToCad: typeof import('./ratesToCad').loadRatesToCad;
let exchange: typeof import('./ratesToCad').exchange;
const realFetch = globalThis.fetch;

before(async () => {
  models = await import('../models');
  await models.sequelize.sync({ force: true });
  ({ loadRatesToCad, exchange } = await import('./ratesToCad'));
  globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  await models.sequelize.close();
});

beforeEach(async () => {
  await models.FxRate.destroy({ where: {}, truncate: true });
});

async function seedRate(ratedDate: string, rate: string): Promise<void> {
  await models.FxRate.create({
    fromCurrency: 'USD', toCurrency: 'CAD', ratedDate, rate, source: 'test', fetchedAt: new Date(),
  });
}

test('loadRatesToCad: the newest rate at or before the day, with its date', async () => {
  await seedRate('2026-02-26', '1.39');
  await seedRate('2026-02-27', '1.4');
  const rates = await loadRatesToCad(['CAD', 'USD', 'USD'], '2026-03-02');
  assert.deepEqual([...rates], [
    ['CAD', { rate: 1, ratedDate: '2026-03-02' }],
    ['USD', { rate: 1.4, ratedDate: '2026-02-27' }],
  ]);
});

test('loadRatesToCad: an old rate is used when no newer one can be had, and no rate is not 1', async () => {
  await seedRate('2025-06-30', '1.3');
  const rates = await loadRatesToCad(['USD', 'EUR'], '2026-03-02');
  assert.deepEqual(rates.get('USD'), { rate: 1.3, ratedDate: '2025-06-30' });
  assert.equal(rates.has('EUR'), false);
});

test('exchange: goes through CAD, needs no rate for one currency, and is null without one', () => {
  const rates = new Map([['USD', { rate: 1.4, ratedDate: '2026-03-02' }], ['EUR', { rate: 1.6, ratedDate: '2026-03-02' }]]);
  assert.equal(exchange(10, 'USD', 'CAD', rates), 14);
  assert.equal(exchange(14, 'CAD', 'USD', rates)?.toFixed(6), '10.000000');
  assert.equal(exchange(14, 'EUR', 'USD', rates)?.toFixed(6), '16.000000');
  assert.equal(exchange(10, 'GBP', 'GBP', rates), 10);
  assert.equal(exchange(10, 'GBP', 'CAD', rates), null);
  assert.equal(exchange(10, 'CAD', 'GBP', rates), null);
});
