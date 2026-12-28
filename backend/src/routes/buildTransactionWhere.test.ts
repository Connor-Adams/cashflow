/**
 * Unit tests for buildTransactionFilterWhere — the helper that maps incoming
 * query/body fields to a Sequelize `where` clause. Exercised here without a
 * database so we can pin down quirky behaviors (rejected values, ids parsing,
 * date-range composition) the integration suite doesn't isolate.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Op } from 'sequelize';
import type { Request } from 'express';
import { buildTransactionFilterWhere } from './transactions';

// `buildTransactionFilterWhere` calls `visibleTransactionWhere(req)`, which
// reads `req.auth`. To keep these tests focused on the field-mapping logic
// (not the scope clause), we stub a superadmin auth — the scope helper then
// returns `{}` and the resulting `where` only contains keys our function
// added.
function fakeReq(): Request {
  return {
    headers: {},
    query: {},
    body: {},
    auth: {
      user: { globalRole: 'superadmin' },
      household: { id: 1 },
      role: 'owner',
    },
  } as unknown as Request;
}

test('buildTransactionFilterWhere: empty source under superadmin scope is empty', async () => {
  // Superadmin scope returns {}, so with no filter fields the where is empty.
  // This pins the "no-filter no-scope-keys" baseline that the assertions
  // below build on.
  const where = await buildTransactionFilterWhere(fakeReq(), {});
  assert.deepEqual(where, {});
});

test('buildTransactionFilterWhere: ids string with all-invalid entries collapses to id=-1', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { ids: 'abc,xyz,---' });
  assert.equal(where.id, -1);
});

test('buildTransactionFilterWhere: ids string with mixed valid/invalid keeps only valid positive ints', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { ids: '1,abc,2' });
  assert.deepEqual(where.id, [1, 2]);
});

test('buildTransactionFilterWhere: ids string with all valid ints round-trips', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { ids: '10,20,30' });
  assert.deepEqual(where.id, [10, 20, 30]);
});

test('buildTransactionFilterWhere: empty ids string is ignored (no id clause)', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { ids: '' });
  assert.ok(!('id' in where));
});

test('buildTransactionFilterWhere: reviewFlag accepts string "true" and boolean true', async () => {
  const a = await buildTransactionFilterWhere(fakeReq(), { reviewFlag: 'true' });
  assert.equal(a.reviewFlag, true);
  const b = await buildTransactionFilterWhere(fakeReq(), { reviewFlag: true });
  assert.equal(b.reviewFlag, true);
});

test('buildTransactionFilterWhere: reviewFlag accepts string "false" and boolean false', async () => {
  const a = await buildTransactionFilterWhere(fakeReq(), { reviewFlag: 'false' });
  assert.equal(a.reviewFlag, false);
  const b = await buildTransactionFilterWhere(fakeReq(), { reviewFlag: false });
  assert.equal(b.reviewFlag, false);
});

test('buildTransactionFilterWhere: accountId="notanumber" is a 400', async () => {
  // NaN used to reach the query and fail there with a 500.
  await assert.rejects(buildTransactionFilterWhere(fakeReq(), { accountId: 'notanumber' }), {
    status: 400,
    message: 'accountId must be a positive integer',
  });
});

test('buildTransactionFilterWhere: empty dateFrom is ignored (falsy guard)', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { dateFrom: '' });
  assert.ok(!('date' in where));
});

test('buildTransactionFilterWhere: both dateFrom and dateTo populate Op.gte and Op.lte', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), {
    dateFrom: '2025-01-01',
    dateTo: '2025-12-31',
  });
  const dateClause = where.date as { [Op.gte]?: string; [Op.lte]?: string };
  assert.equal(dateClause[Op.gte], '2025-01-01');
  assert.equal(dateClause[Op.lte], '2025-12-31');
});

test('buildTransactionFilterWhere: dateFrom only populates Op.gte without Op.lte', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { dateFrom: '2025-06-01' });
  const dateClause = where.date as { [Op.gte]?: string; [Op.lte]?: string };
  assert.equal(dateClause[Op.gte], '2025-06-01');
  assert.equal(dateClause[Op.lte], undefined);
});

test('buildTransactionFilterWhere: currency is uppercased and truncated to 3 chars', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { currency: 'usd' });
  assert.equal(where.currency, 'USD');
  const w2 = await buildTransactionFilterWhere(fakeReq(), { currency: 'EURO' });
  assert.equal(w2.currency, 'EUR');
});

// `category` resolves against the household's category tree, so it is covered by
// transactions.filterParity.test.ts, which has a database.
test('buildTransactionFilterWhere: importBatch passes through as a string', async () => {
  const where = await buildTransactionFilterWhere(fakeReq(), { importBatch: 'batch-2025-06' });
  assert.equal(where.importBatch, 'batch-2025-06');
});
