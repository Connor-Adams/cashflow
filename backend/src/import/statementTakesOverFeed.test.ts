/**
 * A SimpleFIN row and the statement line for the same charge are one charge.
 *
 * The two word the payee differently and date it a day or two apart, and each
 * carries its own id, so no dedup tier could match them: every charge the feed
 * showed first was stored again when its statement was imported. On 2026-12-28
 * production held 27 such pairs out of 37 feed rows.
 *
 * The statement now takes the feed row over in place, so anything the user did
 * to it survives, and a sync that runs after the statement adds nothing.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedCashTransaction, StatementPreview } from './statementTypes';
import { addImportFingerprintIndexes } from '../../test/helpers/importIndexes';
import { resetTestDb } from '../../test/helpers/resetTestDb';

let models: typeof import('../models/index.js');
let commitStatementImport: typeof import('./commitStatementImport.js').commitStatementImport;
let importCsvFile: typeof import('./runImport.js').importCsvFile;
let parseStatementFile: typeof import('./parseStatementFile.js').parseStatementFile;
let rollback: typeof import('./rollbackImportBatch.js');
let rowFingerprint: typeof import('./fingerprint.js').rowFingerprint;

before(async () => {
  models = await import('../models/index.js');
  await resetTestDb(models.sequelize);
  await addImportFingerprintIndexes(models.sequelize);
  commitStatementImport = (await import('./commitStatementImport.js')).commitStatementImport;
  importCsvFile = (await import('./runImport.js')).importCsvFile;
  parseStatementFile = (await import('./parseStatementFile.js')).parseStatementFile;
  rollback = await import('./rollbackImportBatch.js');
  rowFingerprint = (await import('./fingerprint.js')).rowFingerprint;
});

beforeEach(async () => {
  await resetTestDb(models.sequelize);
});

after(async () => {
  await models.sequelize.close();
});

type Seed = { householdId: number; accountId: number };
type Row = { date: string; text: string; amount: number; ref?: string | null };

async function seed(): Promise<Seed> {
  const hh = await models.Household.create({ name: 'Feed' } as never);
  const acc = await models.Account.create({
    name: 'Visa',
    shortCode: 'VISA',
    owner: 'me',
    householdId: hh.id,
    defaultCurrency: 'CAD',
    accountType: 'credit',
    visibility: 'private',
  } as never);
  return { householdId: hh.id as number, accountId: acc.id as number };
}

function normalize(s: Seed, r: Row): NormalizedCashTransaction {
  const base = {
    date: r.date,
    merchantRaw: r.text,
    amount: r.amount,
    currency: 'CAD',
    sourceReference: r.ref ?? null,
  };
  return {
    ...base,
    merchantClean: r.text,
    sourceRowFingerprint: rowFingerprint({ accountId: s.accountId, ...base }),
  };
}

let run = 0;

function preview(s: Seed, rows: Row[], extra: Partial<StatementPreview>): StatementPreview {
  run += 1;
  return {
    previewToken: `tok-${run}`,
    fileName: `file-${run}`,
    contentHash: `hash-${run}`,
    accountId: s.accountId,
    householdId: s.householdId,
    importBatch: `batch-${run}`,
    usedParser: 'csv',
    transactions: rows.map((r) => normalize(s, r)),
    investmentActivities: [],
    holdings: [],
    warnings: [],
    rowErrors: 0,
    parseErrors: [],
    duplicateCounts: { transactions: 0, investmentActivities: 0, holdings: 0 },
    ...extra,
  };
}

/** What a nightly sync commits. `covered` rows predate the newest statement row. */
function sync(s: Seed, rows: Row[], covered: Row[] = []) {
  return commitStatementImport(
    preview(s, rows, {
      importBatch: `simplefin-1-${s.accountId}-${run + 1}`,
      usedProfileId: 'simplefin',
      sourceTier: 'provisional',
      coveredTransactions: covered.map((r) => normalize(s, r)),
    }),
    null,
    s.householdId,
  );
}

type Outcome = { inserted: number; skippedDuplicates: number; warnings: string[] };

function statement(s: Seed, rows: Row[]): Promise<Outcome> {
  return commitStatementImport(preview(s, rows, {}), null, s.householdId);
}

async function upload(s: Seed, rows: Row[]): Promise<Outcome> {
  run += 1;
  const out = (await importCsvFile({
    // The trailing newlines keep every upload's content hash distinct.
    buffer: Buffer.from(
      ['Date,Description,Amount', ...rows.map((r) => `${r.date},${r.text},${r.amount}`)].join('\n') +
        '\n'.repeat(run),
    ),
    fileName: 'card.csv',
    accountId: s.accountId,
    householdId: s.householdId,
    profileId: 'generic_simple',
  })) as unknown as Outcome;
  return { ...out, warnings: out.warnings ?? [] };
}

async function ledger(): Promise<string[]> {
  const rows = await models.Transaction.findAll({ order: [['date', 'ASC'], ['id', 'ASC']] });
  return rows.map((r) => `${r.date} ${r.merchantRaw} ${Number(r.amount)} ${r.sourceTier}`);
}

async function latestHistoryId(): Promise<number> {
  const h = await models.ImportHistory.findOne({ order: [['id', 'DESC']] });
  assert.ok(h);
  return h.id;
}

function rollbackArgs(s: Seed, importHistoryId: number) {
  const scope = { householdId: s.householdId };
  return { importHistoryId, householdScope: scope, transactionScope: scope };
}

const FEED: Row = { date: '2026-11-06', text: 'Guelph Grotto', amount: -84.1, ref: 'TRN-1' };
const LINE: Row = { date: '2026-11-05', text: 'GUELPH GROTTO GUELPH ON', amount: -84.1 };

for (const [path, load] of [
  ['statement commit', statement],
  ['CSV upload', upload],
] as const) {
  test(`${path}: a statement line takes over the feed row and keeps the user's edits`, async () => {
    const s = await seed();
    await sync(s, [FEED]);
    const [row] = await models.Transaction.findAll();
    await row.update({
      categoryOverride: 'Climbing',
      notes: 'with Sam',
      pctMeOverride: '50.00',
      reviewFlag: false,
      status: 'cleared',
    } as never);
    await models.Receipt.create({
      transactionId: row.id,
      storedFilename: 'r.pdf',
      originalName: 'r.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1,
    } as never);

    const out = await load(s, [LINE]);
    assert.equal(out.inserted, 0);
    assert.equal(out.skippedDuplicates, 1);
    assert.deepEqual(await ledger(), ['2026-11-05 GUELPH GROTTO GUELPH ON -84.1 authoritative']);
    await row.reload();
    assert.equal(row.categoryOverride, 'Climbing');
    assert.equal(row.notes, 'with Sam');
    assert.equal(Number(row.pctMeOverride), 50);
    assert.equal(row.reviewFlag, false);
    assert.equal(row.status, 'cleared');
    assert.equal(row.sourceReference, null, 'the feed id does not pose as a bank reference');
    assert.equal(await models.Receipt.count({ where: { transactionId: row.id } }), 1);
    assert.match(out.warnings.join('\n'), /1 SimpleFIN transaction/);

    // Importing the period again, and syncing it again, both add nothing.
    assert.equal((await load(s, [LINE])).inserted, 0);
    assert.equal((await sync(s, [FEED])).inserted, 0);
    assert.equal((await ledger()).length, 1);
  });
}

test('a payee with nothing in common still pairs on amount and date, and is named', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  const out = await statement(s, [{ ...LINE, text: 'CLIMBING CTR' }]);
  assert.equal(out.inserted, 0);
  assert.match(out.warnings.join('\n'), /Guelph Grotto.*CLIMBING CTR/);
});

test('one feed row absorbs one statement line', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  const out = await statement(s, [LINE, LINE]);
  assert.equal(out.inserted, 1);
  assert.equal((await ledger()).length, 2);
  assert.equal((await statement(s, [LINE, LINE])).inserted, 0, 'a re-import adds nothing');
});

test('a statement line that fits two different feed rows equally is stored and reported', async () => {
  const s = await seed();
  await sync(s, [
    { date: '2026-11-06', text: 'Alpha', amount: -10, ref: 'TRN-A' },
    { date: '2026-11-06', text: 'Bravo', amount: -10, ref: 'TRN-B' },
  ]);
  const out = await statement(s, [{ date: '2026-11-05', text: 'ZZZ', amount: -10 }]);
  assert.equal(out.inserted, 1);
  assert.deepEqual(await ledger(), [
    '2026-11-05 ZZZ -10 authoritative',
    '2026-11-06 Alpha -10 provisional',
    '2026-11-06 Bravo -10 provisional',
  ]);
  assert.match(out.warnings.join('\n'), /could not tell/i);
});

test('a line already stored from another file is not matched to a feed row instead', async () => {
  const s = await seed();
  await statement(s, [LINE]);
  await sync(s, [{ date: '2026-11-08', text: 'Guelph Grotto', amount: -20, ref: 'TRN-2' }]);
  await statement(s, [LINE]);
  assert.deepEqual(await ledger(), [
    '2026-11-05 GUELPH GROTTO GUELPH ON -84.1 authoritative',
    '2026-11-08 Guelph Grotto -20 provisional',
  ]);
});

test('a sync after the statement adds nothing and leaves the statement row alone', async () => {
  const s = await seed();
  await statement(s, [LINE]);
  for (let night = 0; night < 2; night += 1) {
    const out = await sync(s, [FEED]);
    assert.equal(out.inserted, 0);
    assert.equal(out.skippedDuplicates, 1);
  }
  const [row, ...rest] = await models.Transaction.findAll();
  assert.equal(rest.length, 0);
  assert.equal(row.merchantRaw, LINE.text);
  assert.equal(row.sourceReference, null);
});

test('a sync does not put its id on a statement row, so a later file can add the bank reference', async () => {
  const s = await seed();
  // Same day, same wording: the case the identity hash already matched.
  await statement(s, [{ ...FEED, ref: null }]);
  assert.equal((await sync(s, [FEED])).inserted, 0);
  const out = await statement(s, [{ ...FEED, ref: 'AT-1' }]);
  assert.equal(out.inserted, 0, 'the bank reference would have looked like a second charge');
  const [row, ...rest] = await models.Transaction.findAll();
  assert.equal(rest.length, 0);
  assert.equal(row.sourceReference, 'AT-1');
});

test('a taken-over row does not swallow the next charge of the same amount', async () => {
  const s = await seed();
  const next: Row = { ...FEED, date: '2026-11-07', ref: 'TRN-2' };
  await sync(s, [FEED]);
  await statement(s, [LINE]);
  const out = await sync(s, [FEED, next]);
  assert.equal(out.inserted, 1);
  assert.deepEqual(await ledger(), [
    '2026-11-05 GUELPH GROTTO GUELPH ON -84.1 authoritative',
    '2026-11-07 Guelph Grotto -84.1 provisional',
  ]);
});

test('two identical taps on one day, one of them on the statement so far', async () => {
  const s = await seed();
  const tap = (ref: string | null): Row => ({ date: '2026-12-08', text: 'PRESTO', amount: -3.35, ref });
  await sync(s, [tap('TRN-1')]);
  await statement(s, [tap(null)]);
  const out = await sync(s, [tap('TRN-1'), tap('TRN-2')]);
  assert.equal(out.inserted, 1, 'the second tap is its own charge');
  assert.equal((await sync(s, [tap('TRN-1'), tap('TRN-2')])).inserted, 0);
  assert.equal((await statement(s, [tap(null), tap(null)])).inserted, 0, 'and the full statement has both');
  assert.equal((await ledger()).length, 2);
});

test('a line worded and dated exactly like the feed row takes it over too', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  await statement(s, [{ ...FEED, ref: null }]);
  const [row, ...rest] = await models.Transaction.findAll();
  assert.equal(rest.length, 0);
  assert.equal(row.sourceTier, 'authoritative');
  assert.equal(row.sourceReference, null);
});

const TAP: Row = { date: '2026-12-08', text: 'Presto', amount: -3.35 };

test('a taken-over row keeps its own charge even when the feed stops listing it', async () => {
  const s = await seed();
  await sync(s, [{ ...TAP, ref: 'TRN-1' }]);
  await statement(s, [{ ...TAP, text: 'PRESTO' }]);
  assert.equal((await sync(s, [{ ...TAP, ref: 'TRN-2' }])).inserted, 1);
});

test('a charge already stored from both sources does not swallow another like it', async () => {
  // How the pairs from before this fix sit in the ledger until they are repaired.
  const s = await seed();
  await statement(s, [{ ...TAP, text: 'PRESTO' }]);
  await models.Transaction.create({
    ...normalize(s, { ...TAP, ref: 'TRN-1' }),
    accountId: s.accountId,
    householdId: s.householdId,
    importBatch: 'simplefin-1-1-1',
    sourceIdentityFingerprint: 'feed',
    sourceTier: 'provisional',
    status: 'posted',
  } as never);
  assert.equal((await sync(s, [{ ...TAP, ref: 'TRN-1' }, { ...TAP, ref: 'TRN-2' }])).inserted, 1);
});

test('a feed row the statement already covers keeps its line from being used twice', async () => {
  const s = await seed();
  await statement(s, [LINE]);
  // FEED is older than the newest statement row, so the sync does not offer it
  // for insertion, but LINE is still its line and not the next charge's.
  const next: Row = { ...FEED, date: '2026-11-07', ref: 'TRN-2' };
  const out = await sync(s, [next], [FEED]);
  assert.equal(out.inserted, 1);
  assert.equal((await ledger()).length, 2);
});

test('two feed rows are never paired with each other', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  const out = await sync(s, [{ ...FEED, date: '2026-11-07', ref: 'TRN-9' }]);
  assert.equal(out.inserted, 1);
});

test('rolling back the statement gives the feed row back, edits included', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  const [row] = await models.Transaction.findAll();
  const before = row.toJSON() as unknown as Record<string, unknown>;
  await statement(s, [LINE, { date: '2026-11-03', text: 'LOBLAWS', amount: -50 }]);
  const id = await latestHistoryId();
  await row.update({ notes: 'after the statement' } as never);

  const impact = await rollback.previewRollback(rollbackArgs(s, id));
  assert.equal(impact.canRollback, true, JSON.stringify(impact.blockers));
  assert.equal(impact.transactionCount, 1);
  assert.equal(impact.dependentCounts.feedRowsRestored, 1);
  const result = await rollback.executeRollback({ ...rollbackArgs(s, id), userId: 1 });
  assert.equal(result.deletedTransactions, 1);
  assert.equal(result.restoredFeedTransactions, 1);

  await row.reload();
  const now = row.toJSON() as unknown as Record<string, unknown>;
  for (const key of ['updatedAt', 'notes']) {
    delete before[key];
    delete now[key];
  }
  assert.deepEqual(now, before);
  assert.equal(row.notes, 'after the statement');

  assert.equal((await statement(s, [LINE])).inserted, 0, 'and the statement can take it over again');
});

test('a statement that only took feed rows over can still be rolled back', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  await statement(s, [LINE]);
  await rollback.executeRollback({ ...rollbackArgs(s, await latestHistoryId()), userId: 1 });
  assert.deepEqual(await ledger(), ['2026-11-06 Guelph Grotto -84.1 provisional']);
});

test('a sync cannot be rolled back once a statement has taken its rows over', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  const syncId = await latestHistoryId();
  await statement(s, [LINE]);
  const impact = await rollback.previewRollback(rollbackArgs(s, syncId));
  assert.deepEqual(impact.blockers.map((b) => b.code), ['confirmed_by_statement']);
});

test('the upload preview marks a line that will take a feed row over as already present', async () => {
  const s = await seed();
  await sync(s, [FEED]);
  const parsed = await parseStatementFile({
    buffer: Buffer.from(`Date,Description,Amount\n${LINE.date},${LINE.text},${LINE.amount}\n2026-11-05,OTHER,-1`),
    fileName: 'card.csv',
    accountId: s.accountId,
    householdId: s.householdId,
    profileId: 'generic_simple',
  });
  assert.ok(!('error' in parsed));
  assert.deepEqual(parsed.transactions.map((t) => t.duplicate), [true, false]);
  assert.deepEqual(await ledger(), ['2026-11-06 Guelph Grotto -84.1 provisional'], 'and writes nothing');
});
