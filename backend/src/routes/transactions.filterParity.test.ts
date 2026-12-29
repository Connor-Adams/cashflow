/**
 * The transactions list, its CSV export and the filter-mode bulk patch must
 * select the same rows for the same filter. "Apply to all 12 matching" used to
 * ignore filters it did not recognise and overwrite every transaction the
 * remaining ones matched, so these tests drive the real router end to end.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

process.env.DATABASE_PATH = ':memory:';

type TxnSeed = Record<string, unknown> & { merchantClean: string };

let models: typeof import('../models');
let app: express.Express;
let household: { id: number };
let userId: number;
let visaId: number;
let chequingId: number;
let foodId: number;
let groceriesId: number;
let labelId: number;
let seq = 0;

async function seedTxn(seed: TxnSeed): Promise<number> {
  seq += 1;
  const row = await models.Transaction.create({
    householdId: household.id,
    accountId: visaId,
    importBatch: 'parity',
    date: '2026-12-01',
    merchantRaw: String(seed.merchantClean).toUpperCase(),
    amount: '-10.0000',
    currency: 'CAD',
    sourceRowFingerprint: `parity-row-${seq}`,
    sourceIdentityFingerprint: `parity-id-${seq}`,
    visibility: 'shared',
    ...seed,
  } as never);
  return row.id;
}

/** Tag a row the way production rows are tagged: leaf name plus its id. */
function tagged(name: string, id: number): Record<string, unknown> {
  return { autoCategory: name, autoCategoryId: id, finalCategory: name, finalCategoryId: id };
}

async function listIds(filter: Record<string, unknown>): Promise<number[]> {
  const res = await request(app).get('/api/transactions').query({ ...filter, pageSize: 100 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.data as Array<{ id: number }>).map((r) => r.id).sort((a, b) => a - b);
}

async function exportIds(filter: Record<string, unknown>): Promise<number[]> {
  const res = await request(app).get('/api/transactions/export').query(filter);
  assert.equal(res.status, 200, res.text);
  return res.text
    .split('\r\n')
    .slice(1)
    .filter((line) => line.length > 0)
    .map((line) => Number(line.split(',')[0]))
    .sort((a, b) => a - b);
}

function bulkFilter(body: Record<string, unknown>): request.Test {
  return request(app).post('/api/transactions/bulk-patch-filter').send(body);
}

async function businessIds(): Promise<number[]> {
  const rows = await models.Transaction.findAll({ where: { businessOverride: true }, order: [['id', 'ASC']] });
  return rows.map((r) => r.id);
}

before(async () => {
  models = await import('../models');
  await models.sequelize.sync({ force: true });
  const user = await models.User.create({
    email: 'parity@test.local',
    displayName: 'Parity User',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: 'x',
  } as never);
  userId = user.id;
  const transactionsRouter = (await import('./transactions')).default;
  const rulesRouter = (await import('./rules')).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = {
      user: { id: userId, globalRole: 'member' },
      household,
      role: 'owner',
    } as unknown as NonNullable<typeof req.auth>;
    next();
  });
  app.use('/api/transactions', transactionsRouter);
  app.use('/api/rules', rulesRouter);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message });
    },
  );
});

after(async () => {
  await models.sequelize.close();
});

beforeEach(async () => {
  for (const model of [
    models.TransactionLabel,
    models.TransactionRevision,
    models.Transaction,
    models.Rule,
    models.Label,
    models.Account,
  ]) {
    await (model as typeof models.Transaction).destroy({ where: {}, force: true });
  }
  await models.Category.destroy({ where: {} });
  household = await models.Household.create({ name: `Parity HH ${seq}` } as never);
  visaId = (await models.Account.create({ householdId: household.id, name: 'Visa', visibility: 'shared' } as never)).id;
  chequingId = (
    await models.Account.create({ householdId: household.id, name: 'Chequing', visibility: 'shared' } as never)
  ).id;
  foodId = (await models.Category.create({ householdId: household.id, name: 'Food', parentId: null, icon: null })).id;
  groceriesId = (
    await models.Category.create({ householdId: household.id, name: 'Groceries', parentId: foodId, icon: null })
  ).id;
  labelId = (await models.Label.create({ householdId: household.id, name: 'Trip' } as never)).id;
});

test('list, export and bulk patch select the same rows for every filter', async () => {
  const target = await seedTxn({
    merchantClean: 'Costco Wholesale',
    merchantCanonical: 'Costco',
    accountId: chequingId,
    txnType: 'refund',
    autoSource: 'rule',
    autoConfidence: 'low',
    reviewFlag: true,
    status: 'pending',
    importBatch: 'target-batch',
    importConfidence: 'needs_review',
    importConfidenceFlags: JSON.stringify(['missing_category']),
    ...tagged('Groceries', groceriesId),
  });
  await models.TransactionLabel.create({ transactionId: target, labelId } as never);
  const others = [
    await seedTxn({ merchantClean: 'Shell', merchantCanonical: 'Shell', ...tagged('Food', foodId) }),
    await seedTxn({ merchantClean: 'Esso', autoSource: 'ai', autoConfidence: 'high' }),
  ];

  const filters: Array<Record<string, unknown>> = [
    { ids: String(target) },
    { labels: String(labelId) },
    { accountId: chequingId },
    { merchant: 'Costco' },
    { merchantCanonical: 'Costco' },
    { txnType: 'refund' },
    { autoSource: 'rule' },
    { autoConfidence: 'low' },
    { reviewFlag: true },
    { status: 'pending' },
    { importBatch: 'target-batch' },
    { importConfidence: 'needs_review' },
    { confidenceFlag: 'missing_category' },
    { category: 'Food / Groceries' },
    // Last: the patches above are what make the target a business row.
    { business: true },
  ];
  for (const filter of filters) {
    const label = JSON.stringify(filter);
    assert.deepEqual(await listIds(filter), [target], `list ${label}`);
    assert.deepEqual(await exportIds(filter), [target], `export ${label}`);
    const res = await bulkFilter({ filter, expectedCount: 1, patch: { businessOverride: true } });
    assert.equal(res.status, 200, `bulk ${label}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body.ids, [target], `bulk ${label}`);
  }
  assert.deepEqual(await businessIds(), [target], `rows ${others.join(',')} must be untouched`);
});

test('bulk patch accepts ids and labels as arrays and never widens on them', async () => {
  const a = await seedTxn({ merchantClean: 'A' });
  await seedTxn({ merchantClean: 'B' });
  await models.TransactionLabel.create({ transactionId: a, labelId } as never);

  const byIds = await bulkFilter({ filter: { ids: [a] }, expectedCount: 1, patch: { businessOverride: true } });
  assert.deepEqual(byIds.body.ids, [a]);
  const byLabels = await bulkFilter({ filter: { labels: [labelId] }, expectedCount: 1, patch: { businessOverride: true } });
  assert.deepEqual(byLabels.body.ids, [a]);
  const none = await bulkFilter({ filter: { ids: [] }, expectedCount: 0, patch: { businessOverride: true } });
  assert.deepEqual(none.body, { updated: 0, ids: [] });
});

test('an unknown filter key is refused by bulk patch, list and export', async () => {
  await seedTxn({ merchantClean: 'A' });
  const bulk = await bulkFilter({ filter: { colour: 'red' }, expectedCount: 1, patch: { businessOverride: true } });
  assert.equal(bulk.status, 400);
  assert.match(bulk.body.error, /colour/);
  assert.deepEqual(await businessIds(), []);

  for (const path of ['/api/transactions', '/api/transactions/export']) {
    const res = await request(app).get(path).query({ colour: 'red' });
    assert.equal(res.status, 400, path);
    assert.match(res.body.error, /colour/);
  }
});

test('a filter value the server cannot use is refused, not ignored', async () => {
  await seedTxn({ merchantClean: 'A' });
  const bad: Array<Record<string, unknown>> = [
    { status: 'nope' },
    { reviewFlag: 'maybe' },
    { accountId: 'abc' },
    { importConfidence: 'x' },
    { reimbursable: 'x' },
    { dateFrom: 'null' },
    { category: ['a', 'b'] },
  ];
  for (const filter of bad) {
    const res = await bulkFilter({ filter, expectedCount: 1, patch: { businessOverride: true } });
    assert.equal(res.status, 400, JSON.stringify(filter));
    assert.match(res.body.error, new RegExp(Object.keys(filter)[0]));
  }
  const notObject = await bulkFilter({ filter: 'ids=1', expectedCount: 1, patch: { businessOverride: true } });
  assert.equal(notObject.status, 400);
  assert.deepEqual(await businessIds(), []);
});

test('bulk patch refuses when the confirmed count no longer matches, and writes nothing', async () => {
  await seedTxn({ merchantClean: 'A' });
  await seedTxn({ merchantClean: 'B' });
  const res = await bulkFilter({
    filter: { importBatch: 'parity' },
    expectedCount: 1,
    patch: { businessOverride: true },
  });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /2 transactions/);
  assert.match(res.body.error, /1 you confirmed/);
  assert.deepEqual(await businessIds(), []);
});

test('bulk patch refuses a request without a confirmed count', async () => {
  await seedTxn({ merchantClean: 'A' });
  for (const expectedCount of [undefined, null, -1, 'x']) {
    const res = await bulkFilter({ filter: {}, expectedCount, patch: { businessOverride: true } });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /expectedCount/);
  }
  assert.deepEqual(await businessIds(), []);
});

test('category filter: a nested path matches its rows and a parent includes its descendants', async () => {
  const groceries = await seedTxn({ merchantClean: 'Superstore', ...tagged('Groceries', groceriesId) });
  const food = await seedTxn({ merchantClean: 'Food stall', ...tagged('Food', foodId) });
  await seedTxn({ merchantClean: 'Uncategorised' });

  assert.deepEqual(await listIds({ category: 'Food / Groceries' }), [groceries]);
  assert.deepEqual(await listIds({ category: 'Groceries' }), [groceries]);
  assert.deepEqual(await listIds({ category: 'groceries' }), [groceries]);
  assert.deepEqual(await listIds({ category: 'Food' }), [groceries, food]);
});

test('category filter: matches rows whose name was stored without an id, or as a path', async () => {
  const nameOnly = await seedTxn({ merchantClean: 'Name only' });
  const pathRow = await seedTxn({ merchantClean: 'Path row' });
  // Static updates bypass the model hook, as the older enrichment writers did.
  await models.Transaction.update(
    { finalCategory: 'Groceries', finalCategoryId: null },
    { where: { id: nameOnly } },
  );
  await models.Transaction.update(
    { finalCategory: 'Food / Groceries', finalCategoryId: groceriesId },
    { where: { id: pathRow } },
  );
  assert.deepEqual(await listIds({ category: 'Food / Groceries' }), [nameOnly, pathRow]);
});

test('category filter: an unknown name gives an empty list, not an error', async () => {
  await seedTxn({ merchantClean: 'A', ...tagged('Groceries', groceriesId) });
  assert.deepEqual(await listIds({ category: 'Nope' }), []);
  assert.deepEqual(await listIds({ category: 'Food / Nope' }), []);
  assert.deepEqual(await listIds({ category: ' / ' }), []);
});

test('category filter: (uncategorized) covers every row the dashboard bar counts', async () => {
  const none = await seedTxn({ merchantClean: 'None' });
  const blank = await seedTxn({ merchantClean: 'Blank' });
  const literal = await seedTxn({ merchantClean: 'Literal' });
  await models.Transaction.update({ finalCategory: ' ' }, { where: { id: blank } });
  await models.Transaction.update({ finalCategory: 'Uncategorized' }, { where: { id: literal } });
  await seedTxn({ merchantClean: 'Tagged', ...tagged('Groceries', groceriesId) });

  assert.deepEqual(await listIds({ category: '(uncategorized)' }), [none, blank, literal]);
  assert.deepEqual(await listIds({ category: '(none)' }), [none]);
});

test('merchant filter: matches the name the dashboard and the row show', async () => {
  const canonical = await seedTxn({ merchantClean: 'COSTCO W123', merchantCanonical: 'Costco' });
  const clean = await seedTxn({ merchantClean: 'Costco', merchantCanonical: '  ' });
  await seedTxn({ merchantClean: 'Costco Gas' });

  assert.deepEqual(await listIds({ merchant: 'Costco' }), [canonical, clean]);
  assert.deepEqual(await listIds({ merchant: 'COSTCO W123' }), [canonical]);
  assert.deepEqual(await listIds({ merchant: 'Nobody' }), []);
});

test('filters keep the private-visibility scope when they add their own OR', async () => {
  await seedTxn({ merchantClean: 'Costco', visibility: 'private', createdByUserId: null });
  const visible = await seedTxn({ merchantClean: 'Costco' });
  assert.deepEqual(await listIds({ merchant: 'Costco' }), [visible]);
  assert.deepEqual(await listIds({ category: '(uncategorized)' }), [visible]);
});

test('every bulk and single patch stores the leaf name and its id, never a path', async () => {
  const a = await seedTxn({ merchantClean: 'A' });
  const b = await seedTxn({ merchantClean: 'B' });
  const c = await seedTxn({ merchantClean: 'C' });
  const patch = { categoryOverride: 'Food / Groceries' };

  assert.equal((await request(app).post('/api/transactions/bulk-patch').send({ ids: [a], patch })).status, 200);
  assert.equal((await bulkFilter({ filter: { ids: [b] }, expectedCount: 1, patch })).status, 200);
  const single = await request(app).patch(`/api/transactions/${c}`).send(patch);
  assert.equal(single.status, 200);
  assert.equal(single.body.finalCategory, 'Groceries');

  for (const id of [a, b, c]) {
    const row = await models.Transaction.findByPk(id);
    assert.deepEqual(
      [row?.categoryOverride, row?.categoryOverrideId, row?.finalCategory, row?.finalCategoryId],
      ['Groceries', groceriesId, 'Groceries', groceriesId],
    );
  }
});

test('tagging by id replaces a path left in final_category by enrichment', async () => {
  const id = await seedTxn({ merchantClean: 'Path row' });
  await models.Transaction.update(
    {
      autoCategory: 'Food / Groceries',
      autoCategoryId: groceriesId,
      finalCategory: 'Food / Groceries',
      finalCategoryId: groceriesId,
    },
    { where: { id } },
  );
  const res = await request(app).patch(`/api/transactions/${id}`).send({ categoryOverrideId: groceriesId });
  assert.equal(res.status, 200);
  const row = await models.Transaction.findByPk(id);
  assert.equal(row?.categoryOverride, 'Groceries');
  assert.equal(row?.finalCategory, 'Groceries');
  assert.equal(row?.finalCategoryId, groceriesId);
});

test('creating a rule with a path stores the leaf name in the column and the action', async () => {
  for (const extra of [{}, { actions: [{ type: 'set_category', payload: { category: 'Food / Groceries' } }] }]) {
    const res = await request(app)
      .post('/api/rules')
      .send({ merchantPattern: 'superstore', matchKind: 'substring', category: 'Food / Groceries', ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const rule = await models.Rule.findByPk(res.body.id);
    assert.equal(rule?.category, 'Groceries');
    assert.equal(rule?.categoryId, groceriesId);
    assert.deepEqual(
      (rule?.actions as Array<{ type: string }>).filter((x) => x.type === 'set_category'),
      [{ type: 'set_category', payload: { category: 'Groceries' } }],
    );
  }
});
