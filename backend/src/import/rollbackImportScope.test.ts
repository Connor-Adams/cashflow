/**
 * A rollback removes the rows that one import created, and nothing else.
 *
 * It used to select rows by `import_batch`, the display label. The default label
 * is "<YYYY-MM> <account>" from the month of the UPLOAD, so an October and a
 * November statement uploaded on the same day carry the same one, and rolling
 * back November deleted October as well.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let models: typeof import('../models/index.js');
let rollback: typeof import('./rollbackImportBatch.js');
let importCsvFile: typeof import('./runImport.js').importCsvFile;
let importWsHoldingsFile: typeof import('./runImport.js').importWsHoldingsFile;
let parseStatementFile: typeof import('./parseStatementFile.js').parseStatementFile;
let commitStatementImport: typeof import('./commitStatementImport.js').commitStatementImport;

before(async () => {
  models = await import('../models/index.js');
  await resetTestDb(models.sequelize);
  rollback = await import('./rollbackImportBatch.js');
  ({ importCsvFile, importWsHoldingsFile } = await import('./runImport.js'));
  parseStatementFile = (await import('./parseStatementFile.js')).parseStatementFile;
  commitStatementImport = (await import('./commitStatementImport.js')).commitStatementImport;
});

beforeEach(async () => {
  await resetTestDb(models.sequelize);
});

after(async () => {
  await models.sequelize.close();
});

type Seed = { householdId: number; userId: number; accountId: number };

async function seedAccount(base: Omit<Seed, 'accountId'>, shortCode: string): Promise<number> {
  const acc = await models.Account.create({
    name: `Card ${shortCode}`,
    shortCode,
    owner: 'me',
    householdId: base.householdId,
    ownerUserId: base.userId,
    defaultCurrency: 'CAD',
    accountType: 'credit',
    visibility: 'private',
  } as never);
  return acc.id as number;
}

async function seed(): Promise<Seed> {
  const hh = await models.Household.create({ name: 'Rollback scope' } as never);
  const user = await models.User.create({
    email: `scope-${Math.random()}@test.local`,
    displayName: 'Scope',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: '{}',
  } as never);
  const base = { householdId: hh.id as number, userId: user.id as number };
  return { ...base, accountId: await seedAccount(base, 'VISA1') };
}

const LABEL = '2026-12 VISA1';
const OCTOBER = ['2026-10-08,OCT SHOP,-10', '2026-10-09,OCT CAFE,-20'];
const NOVEMBER = ['2026-11-08,NOV SHOP,-30'];

function csv(rows: string[]): Buffer {
  return Buffer.from(['Date,Description,Amount', ...rows].join('\n'));
}

async function upload(s: Seed, rows: string[], batchLabel = LABEL): Promise<number> {
  await importCsvFile({
    buffer: csv(rows),
    fileName: 'upload.csv',
    accountId: s.accountId,
    householdId: s.householdId,
    userId: s.userId,
    profileId: 'generic_simple',
    batchLabel,
  });
  return latestHistoryId();
}

async function commit(s: Seed, rows: string[], batchLabel = LABEL): Promise<number> {
  const parsed = await parseStatementFile({
    buffer: csv(rows),
    fileName: 'statement.csv',
    accountId: s.accountId,
    householdId: s.householdId,
    profileId: 'generic_simple',
    batchLabel,
  });
  assert.ok(!('error' in parsed));
  await commitStatementImport(parsed, s.userId, s.householdId);
  return latestHistoryId();
}

async function latestHistoryId(): Promise<number> {
  const h = await models.ImportHistory.findOne({ order: [['id', 'DESC']] });
  assert.ok(h);
  return h.id;
}

/** Make an import look like one from before rows carried an import id. */
async function forgetImportIds(historyId: number): Promise<void> {
  await models.Transaction.update({ importHistoryId: null }, { where: { importHistoryId: historyId } });
}

function args(s: Seed, importHistoryId: number) {
  const scope = { householdId: s.householdId };
  return { importHistoryId, householdScope: scope, transactionScope: scope };
}

async function merchants(where: Record<string, unknown> = {}): Promise<string[]> {
  return (await models.Transaction.findAll({ where })).map((t) => t.merchantRaw).sort();
}

async function status(historyId: number): Promise<string | undefined> {
  return (await models.ImportHistory.findByPk(historyId))?.status;
}

for (const [path, run] of [
  ['CSV upload', upload],
  ['statement commit', commit],
] as const) {
  test(`${path}: rolling back one of two imports that share a label leaves the other`, async () => {
    const s = await seed();
    const october = await run(s, OCTOBER);
    const november = await run(s, NOVEMBER);

    const impact = await rollback.previewRollback(args(s, november));
    assert.equal(impact.canRollback, true, JSON.stringify(impact.blockers));
    assert.equal(impact.transactionCount, 1);

    const result = await rollback.executeRollback({ ...args(s, november), userId: s.userId });
    assert.equal(result.deletedTransactions, 1);
    assert.deepEqual(await merchants(), ['OCT CAFE', 'OCT SHOP']);
    assert.equal(await status(november), 'rolled_back');
    assert.equal(await status(october), 'success', 'the other import is not marked rolled back');

    // And the rolled-back file can be imported again.
    await run(s, NOVEMBER);
    assert.deepEqual(await merchants(), ['NOV SHOP', 'OCT CAFE', 'OCT SHOP']);
  });
}

test('a row matched by a second import still belongs to the import that created it', async () => {
  const s = await seed();
  await upload(s, OCTOBER);
  const overlap = await upload(s, [...OCTOBER, ...NOVEMBER]);
  await rollback.executeRollback({ ...args(s, overlap), userId: s.userId });
  assert.deepEqual(await merchants(), ['OCT CAFE', 'OCT SHOP']);
});

test('an import that inserted nothing has nothing to roll back, whatever shares its label', async () => {
  const s = await seed();
  const first = await upload(s, OCTOBER);
  await forgetImportIds(first);
  const empty = await upload(s, [...OCTOBER].reverse());
  const impact = await rollback.previewRollback(args(s, empty));
  assert.equal(impact.canRollback, false);
  assert.deepEqual(impact.blockers.map((b) => b.code), ['not_found']);
  assert.equal(impact.transactionCount, 0);
});

test('older rows without an import id roll back by label when one import carries it', async () => {
  const s = await seed();
  const october = await upload(s, OCTOBER);
  await forgetImportIds(october);
  // Same label on another account: not this import's rows.
  const other = { ...s, accountId: await seedAccount(s, 'VISA2') };
  const elsewhere = await upload(other, ['2026-10-10,OTHER CARD,-5']);
  await forgetImportIds(elsewhere);

  const result = await rollback.executeRollback({ ...args(s, october), userId: s.userId });
  assert.equal(result.deletedTransactions, 2);
  assert.deepEqual(await merchants(), ['OTHER CARD']);
  assert.equal(await status(elsewhere), 'success');
});

test('older rows are not rolled back when two live imports share the label', async () => {
  const s = await seed();
  const october = await upload(s, OCTOBER);
  const november = await upload(s, NOVEMBER);
  await forgetImportIds(october);
  await forgetImportIds(november);

  const impact = await rollback.previewRollback(args(s, november));
  assert.equal(impact.canRollback, false);
  assert.deepEqual(impact.blockers.map((b) => b.code), ['ambiguous_label']);
  assert.match(impact.blockers[0].message, /2 imports/);
  await assert.rejects(
    rollback.executeRollback({ ...args(s, november), userId: s.userId }),
    rollback.RollbackBlockedError,
  );
  assert.equal((await merchants()).length, 3);
});

test('a later import that knows its own rows does not make an older label ambiguous', async () => {
  const s = await seed();
  const october = await upload(s, OCTOBER);
  await forgetImportIds(october);
  await upload(s, NOVEMBER);
  const result = await rollback.executeRollback({ ...args(s, october), userId: s.userId });
  assert.equal(result.deletedTransactions, 2);
  assert.deepEqual(await merchants(), ['NOV SHOP']);
});

test('a row another import links to blocks the rollback in either direction', async () => {
  const s = await seed();
  const october = await upload(s, OCTOBER);
  const november = await upload(s, NOVEMBER);
  const original = await models.Transaction.findOne({ where: { merchantRaw: 'OCT SHOP' } });
  const refund = await models.Transaction.findOne({ where: { merchantRaw: 'NOV SHOP' } });
  assert.ok(original && refund);
  await refund.update({ linkedTransactionId: original.id });

  for (const id of [october, november]) {
    const impact = await rollback.previewRollback(args(s, id));
    assert.deepEqual(impact.blockers.map((b) => b.code), ['cross_batch_link']);
  }
});

test('a re-uploaded holdings report keeps the first import as the owner of its snapshots', async () => {
  const s = await seed();
  await models.Account.update({ accountType: 'investment' }, { where: { id: s.accountId } });
  const report = (price: number) =>
    Buffer.from(
      [
        'Account Name,Account Type,Account Classification,Account Number,Symbol,Exchange,MIC,Name,Security Type,Quantity,Position Direction,Market Price,Market Price Currency,Book Value (CAD),Book Value Currency (CAD),Book Value (Market),Book Value Currency (Market),Market Value,Market Value Currency,Market Unrealized Returns,Market Unrealized Returns Currency',
        `TFSA,TFSA,Self-directed,VISA1,XEQT,TSX,XTSE,iShares XEQT,EXCHANGE_TRADED_FUND,1,LONG,${price},CAD,30,CAD,30,CAD,${price},CAD,1,CAD`,
        '"As of 2026-12-20 16:00 GMT-04:00"',
      ].join('\n'),
    );
  const load = async (price: number) => {
    const r = await importWsHoldingsFile({
      buffer: report(price),
      fileName: 'holdings.csv',
      householdId: s.householdId,
      userId: s.userId,
    });
    return { r, id: await latestHistoryId() };
  };
  const first = await load(31);
  assert.equal(first.r.inserted, 1, JSON.stringify(first.r));
  const second = await load(32);
  assert.equal(second.r.updated, 1);
  const [snapshot] = await models.HoldingSnapshot.findAll();
  assert.equal(snapshot.importHistoryId, first.id);

  // The refresh created nothing, so there is nothing of its own to remove.
  const impact = await rollback.previewRollback(args(s, second.id));
  assert.deepEqual(impact.blockers.map((b) => b.code), ['not_found']);
});

test('the safety check inside executeRollback reads through its own transaction', async () => {
  const s = await seed();
  const october = await upload(s, OCTOBER);
  const outside: string[] = [];
  const original = models.sequelize.query.bind(models.sequelize);
  models.sequelize.query = ((sql: unknown, options?: { transaction?: unknown }) => {
    const text = typeof sql === 'string' ? sql : String((sql as { query?: string }).query);
    if (!options?.transaction) outside.push(text);
    return original(sql as never, options as never);
  }) as never;
  try {
    await rollback.executeRollback({ ...args(s, october), userId: s.userId });
  } finally {
    models.sequelize.query = original as never;
  }
  assert.deepEqual(outside, [], 'a check outside the transaction cannot stop a racing edit');
});
