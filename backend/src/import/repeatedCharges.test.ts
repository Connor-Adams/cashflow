/**
 * Two real, identical charges in one file (two transit taps, two coffees) must
 * both be stored, and importing the file again must still add nothing.
 *
 * Every dedup tier except the narrative-rename one used to match the row this
 * same import had just inserted, and the unique index on
 * (account_id, source_row_fingerprint) refused the second row even when a tier
 * did not. So a repeat was dropped and counted as a duplicate, silently, and
 * the account came out short.
 *
 * The rule is one stored row absorbs one incoming row, in every tier.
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
let rowFingerprint: typeof import('./fingerprint.js').rowFingerprint;

before(async () => {
  models = await import('../models/index.js');
  await resetTestDb(models.sequelize);
  await addImportFingerprintIndexes(models.sequelize);
  commitStatementImport = (await import('./commitStatementImport.js')).commitStatementImport;
  importCsvFile = (await import('./runImport.js')).importCsvFile;
  parseStatementFile = (await import('./parseStatementFile.js')).parseStatementFile;
  rowFingerprint = (await import('./fingerprint.js')).rowFingerprint;
});

beforeEach(async () => {
  await resetTestDb(models.sequelize);
});

after(async () => {
  await models.sequelize.close();
});

type Seed = { householdId: number; accountId: number };

async function seed(): Promise<Seed> {
  const hh = await models.Household.create({ name: 'Repeats' } as never);
  const acc = await models.Account.create({
    name: 'Transit Card',
    owner: 'me',
    householdId: hh.id,
    defaultCurrency: 'CAD',
    accountType: 'credit',
    visibility: 'private',
  } as never);
  return { householdId: hh.id as number, accountId: acc.id as number };
}

type Row = { date: string; merchantRaw: string; amount: number; ref?: string | null };

const TAP: Row = { date: '2026-12-08', merchantRaw: 'PRESTO FARE TORONTO', amount: -3.35 };
const GROCERIES: Row = { date: '2026-12-09', merchantRaw: 'LOBLAWS', amount: -50 };

function preview(s: Seed, rows: Row[]): StatementPreview {
  const transactions: NormalizedCashTransaction[] = rows.map((r) => ({
    date: r.date,
    merchantRaw: r.merchantRaw,
    merchantClean: r.merchantRaw,
    amount: r.amount,
    currency: 'CAD',
    sourceReference: r.ref ?? null,
    sourceRowFingerprint: rowFingerprint({
      accountId: s.accountId,
      date: r.date,
      amount: r.amount,
      currency: 'CAD',
      merchantRaw: r.merchantRaw,
      sourceReference: r.ref ?? null,
    }),
  }));
  return {
    previewToken: 'tok',
    fileName: 'statement.csv',
    contentHash: `hash-${Math.random()}`,
    accountId: s.accountId,
    householdId: s.householdId,
    importBatch: '2026-12 Transit Card',
    usedParser: 'csv',
    transactions,
    investmentActivities: [],
    holdings: [],
    warnings: [],
    rowErrors: 0,
    parseErrors: [],
    duplicateCounts: { transactions: 0, investmentActivities: 0, holdings: 0 },
  };
}

function csv(rows: Row[], trailer = ''): Buffer {
  return Buffer.from(
    ['Date,Description,Amount', ...rows.map((r) => `${r.date},${r.merchantRaw},${r.amount}`)].join('\n') +
      trailer,
  );
}

async function importCsv(s: Seed, buffer: Buffer): Promise<{ inserted: number; skippedDuplicates: number }> {
  return (await importCsvFile({
    buffer,
    fileName: 'card.csv',
    accountId: s.accountId,
    householdId: s.householdId,
    profileId: 'generic_simple',
  })) as unknown as { inserted: number; skippedDuplicates: number };
}

async function total(accountId: number): Promise<number> {
  const rows = await models.Transaction.findAll({ where: { accountId } });
  return Math.round(rows.reduce((sum, r) => sum + Number(r.amount), 0) * 100) / 100;
}

test('statement path: two identical charges in one file both land, and a re-import adds nothing', async () => {
  const s = await seed();
  const first = await commitStatementImport(preview(s, [TAP, TAP, GROCERIES]), null, s.householdId);
  assert.equal(first.insertedTransactions, 3);
  assert.equal(first.skippedDuplicates, 0);
  assert.equal(await total(s.accountId), -56.7);

  const again = await commitStatementImport(preview(s, [TAP, TAP, GROCERIES]), null, s.householdId);
  assert.equal(again.insertedTransactions, 0);
  assert.equal(again.skippedDuplicates, 3);
  assert.equal(await total(s.accountId), -56.7);
});

test('CSV upload path: two identical charges in one file both land, and a re-import adds nothing', async () => {
  const s = await seed();
  const first = await importCsv(s, csv([TAP, TAP, GROCERIES]));
  assert.equal(first.inserted, 3);
  assert.equal(first.skippedDuplicates, 0);
  assert.equal(await total(s.accountId), -56.7);

  // A trailing newline changes the content hash, so the already-imported
  // short-circuit does not fire and the row-level dedup has to hold.
  const again = await importCsv(s, csv([TAP, TAP, GROCERIES], '\n'));
  assert.equal(again.inserted, 0);
  assert.equal(again.skippedDuplicates, 3);
  assert.equal(await total(s.accountId), -56.7);
});

test('the first occurrence keeps the plain row fingerprint; only the repeat gets its own', async () => {
  const s = await seed();
  const p = preview(s, [TAP, TAP]);
  await commitStatementImport(p, null, s.householdId);
  const rows = await models.Transaction.findAll({ where: { accountId: s.accountId }, order: [['id', 'ASC']] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sourceRowFingerprint, p.transactions[0].sourceRowFingerprint);
  assert.notEqual(rows[1].sourceRowFingerprint, rows[0].sourceRowFingerprint);
  assert.equal(
    rows[1].sourceIdentityFingerprint,
    rows[0].sourceIdentityFingerprint,
    'both still answer to the same identity, so a later file can match either',
  );
});

test('a later file listing one more of the same charge inserts exactly the extra one', async () => {
  const s = await seed();
  await commitStatementImport(preview(s, [TAP]), null, s.householdId);
  const second = await commitStatementImport(preview(s, [TAP, TAP, TAP]), null, s.householdId);
  assert.equal(second.insertedTransactions, 2);
  assert.equal(second.skippedDuplicates, 1);
  assert.equal(await total(s.accountId), -10.05);
});

test('repeats survive the reference tier and the cross-parser drift tier too', async () => {
  const s = await seed();
  const byRef: Row = { date: '2026-12-10', merchantRaw: 'COFFEE', amount: -4, ref: 'CHQ-1' };
  await commitStatementImport(preview(s, [byRef]), null, s.householdId);
  // Same bank reference and amount twice: one is the stored row, one is new.
  const refs = await commitStatementImport(preview(s, [byRef, byRef]), null, s.householdId);
  assert.equal(refs.insertedTransactions, 1);
  assert.ok(
    refs.warnings.some((w) => /same bank reference/i.test(w)),
    'a repeated bank reference is unusual enough to say so',
  );

  const drift: Row = { date: '2026-12-11', merchantRaw: 'PIZZAVILLE #118', amount: -20 };
  const driftPdf: Row = { ...drift, merchantRaw: 'PIZZAVILLE #1 18' };
  await commitStatementImport(preview(s, [drift]), null, s.householdId);
  const drifted = await commitStatementImport(preview(s, [driftPdf, driftPdf]), null, s.householdId);
  assert.equal(drifted.insertedTransactions, 1);
  assert.equal(drifted.skippedDuplicates, 1);
});

test('one pending hold absorbs one posted charge, not two', async () => {
  const s = await seed();
  await commitStatementImport(preview(s, [TAP]), null, s.householdId);
  await models.Transaction.update({ status: 'pending' }, { where: { accountId: s.accountId } });
  const settled: Row = { ...TAP, date: '2026-12-09' };
  const r = await commitStatementImport(preview(s, [settled, settled]), null, s.householdId);
  assert.equal(r.insertedTransactions, 1);
  assert.equal(r.skippedDuplicates, 1);
  assert.equal(await total(s.accountId), -6.7);
});

test('an exact match elsewhere in the file outranks a looser one that comes first', async () => {
  const s = await seed();
  const coffee: Row = { date: '2026-12-12', merchantRaw: 'BLUE BOTTLE', amount: -5 };
  await commitStatementImport(preview(s, [coffee]), null, s.householdId);
  // "Withdrawal" is a bare bookkeeping label, so on its own it would be taken
  // for the stored coffee. The coffee row itself is in the file as well.
  const label: Row = { ...coffee, merchantRaw: 'Withdrawal' };
  const r = await commitStatementImport(preview(s, [label, coffee]), null, s.householdId);
  assert.equal(r.insertedTransactions, 1);
  const texts = (await models.Transaction.findAll({ where: { accountId: s.accountId } })).map((t) => t.merchantRaw);
  assert.deepEqual(texts.sort(), ['BLUE BOTTLE', 'Withdrawal']);
});

test('a stored row whose identity hash is out of date is still recognised by its row fingerprint', async () => {
  const s = await seed();
  await commitStatementImport(preview(s, [TAP]), null, s.householdId);
  await models.Transaction.update(
    { sourceIdentityFingerprint: 'stale', date: '2026-12-20' },
    { where: { accountId: s.accountId } },
  );
  const r = await commitStatementImport(preview(s, [TAP]), null, s.householdId);
  assert.equal(r.insertedTransactions, 0);
  assert.equal(r.skippedDuplicates, 1);
});

test('the preview flags only as many repeats as are already stored', async () => {
  const s = await seed();
  await importCsv(s, csv([TAP]));
  const parsed = await parseStatementFile({
    buffer: csv([TAP, TAP, GROCERIES]),
    fileName: 'card.csv',
    accountId: s.accountId,
    householdId: s.householdId,
    profileId: 'generic_simple',
  });
  assert.ok(!('error' in parsed));
  assert.deepEqual(parsed.transactions.map((r) => r.duplicate), [true, false, false]);
  assert.equal(parsed.duplicateCounts.transactions, 1);
});

test('identical investment rows in one file are stored once, but no longer silently', async () => {
  const s = await seed();
  const p = preview(s, []);
  const activity: StatementPreview['investmentActivities'][number] = {
    activityType: 'dividend',
    tradeDate: '2026-12-15',
    settlementDate: null,
    description: 'Dividend',
    security: { symbol: 'XEQT', name: 'XEQT', assetType: null, currency: 'CAD' },
    quantity: null,
    price: null,
    amount: 12.5,
    fees: null,
    currency: 'CAD',
    sourceReference: null,
    sourceRowFingerprint: 'activity-1',
  };
  const r = await commitStatementImport(
    { ...p, investmentActivities: [activity, { ...activity }] },
    null,
    s.householdId,
  );
  assert.equal(r.insertedInvestmentActivities, 1);
  assert.ok(r.warnings.some((w) => /1 investment row\(s\).*identical/i.test(w)), r.warnings.join(' / '));
});
