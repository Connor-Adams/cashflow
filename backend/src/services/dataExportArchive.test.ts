/**
 * The full data export, built for real against the per-PID SQLite DB and read
 * back out of the ZIP. Three promises are held here:
 *
 *  1. Privacy: a member's archive holds nothing that belongs to another
 *     member's private accounts or transactions.
 *  2. Completeness: every table is either exported or named in the README as
 *     left out. A new model fails this file until someone decides which.
 *  3. No secrets: no credential column can slip into a section.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as models from '../models';
import { buildDataExportArchive } from './dataExportArchive';
import { EXPORT_SECTIONS, LEFT_OUT, exportedColumns } from './dataExportManifest';
import { readZipEntry } from '../../test/integration/_setup/readZipEntry';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

const SECRET = 'BOBSECRET';
const { sequelize } = models;

let hh: TwoMemberHousehold;
let alicesZip = '';
let bobsZip = '';
/** Ids Alice's archive must contain, by file. */
const expected: Record<string, number[]> = {};

const read = (zip: string, name: string) => readZipEntry(zip, name).toString('utf8');
const rowsOf = (zip: string, name: string) =>
  JSON.parse(read(zip, name)) as Array<Record<string, unknown>>;

async function create(
  model: { create: (values: never) => Promise<unknown> },
  values: object,
): Promise<number> {
  return ((await model.create(values as never)) as { id: number }).id;
}

/**
 * One account with a transaction and one of everything that can hang off them.
 * `tag` lands in the free-text columns, so a leak shows up as a plain string.
 * Returns the created ids by the file they are exported to.
 */
async function seedMemberData(
  userId: number,
  visibility: 'shared' | 'private',
  tag: string,
): Promise<Record<string, number>> {
  const { householdId } = hh;
  const accountId = await seedMemberAccount({ householdId, ownerUserId: userId, visibility, name: tag });
  const transactionId = await seedMemberTxn({
    householdId,
    accountId,
    createdByUserId: userId,
    visibility,
    date: '2026-05-10',
    amount: -50,
    merchant: tag,
    overrides: { notes: tag, isRecurring: true },
  });
  const orderId = await create(models.ExternalOrder, {
    householdId, createdByUserId: userId, vendor: 'amazon', vendorOrderId: tag, dedupeKey: tag,
    currency: 'CAD', source: 'manual',
  });
  const securityId = await create(models.Security, {
    householdId, symbol: tag, name: tag, assetType: 'etf', currency: 'CAD',
  });
  const labelId = await create(models.Label, { householdId, name: `label of txn ${transactionId}`, color: '#fff' });
  await models.TransactionLabel.create({ transactionId, labelId } as never);
  await models.TransactionOrderLink.create({
    transactionId, externalOrderId: orderId, status: 'confirmed', matchReason: tag, confidence: 1,
  } as never);

  return {
    'accounts.json': accountId,
    'transactions.json': transactionId,
    'external_orders.json': orderId,
    'securities.json': securityId,
    'external_order_items.json': await create(models.ExternalOrderItem, {
      externalOrderId: orderId, title: tag,
    }),
    'receipts.json': await create(models.Receipt, {
      transactionId, storedFilename: `${tag}.pdf`, originalName: `${tag}.pdf`,
      mimeType: 'application/pdf', sizeBytes: 1,
    }),
    'transaction_revisions.json': await create(models.TransactionRevision, {
      transactionId, householdId, changedByUserId: userId, source: 'user', changes: JSON.stringify({ notes: tag }),
    }),
    'trades.json': await create(models.InvestmentActivity, {
      householdId, accountId, securityId, activityType: 'buy', tradeDate: '2026-05-01',
      description: tag, currency: 'CAD', sourceRowFingerprint: `${tag}-trade`, importBatch: tag,
    }),
    'holdings.json': await create(models.HoldingSnapshot, {
      householdId, accountId, securityId, statementDate: '2026-05-31', quantity: '1',
      currency: 'CAD', sourceRowFingerprint: `${tag}-holding`, importBatch: tag,
    }),
    'account_statements.json': await create(models.AccountStatement, {
      householdId, accountId, createdByUserId: userId, visibility, periodStart: '2026-05-01',
      periodEnd: '2026-05-31', openingBalance: '0', closingBalance: '0', currency: 'CAD', notes: tag,
    }),
    'imports.json': await create(models.ImportHistory, {
      householdId, createdByUserId: userId, accountId, fileName: `${tag}.csv`, batchLabel: tag,
      status: 'completed', filePathSafe: `${tag}.csv`, contentHash: tag, startedAt: new Date(),
    }),
    'planned_events.json': await create(models.PlannedEvent, {
      userId, householdId, type: 'expense', name: tag, amount: '-10', currency: 'CAD',
      expectedDate: '2026-06-01', accountId, linkedTransactionId: transactionId,
    }),
    'goals.json': await create(models.FinancialGoal, {
      userId, householdId, name: tag, targetAmount: '100', currency: 'CAD', linkedAccountId: accountId,
    }),
    'income.json': await create(models.IncomeEntry, {
      userId, householdId, occurredOn: '2026-05-01', grossAmountCents: 100, netAmountCents: 100,
      currency: 'CAD', source: 'other', notes: tag, accountId, linkedTransactionId: transactionId,
    }),
    'reimbursements.json': await create(models.Reimbursement, {
      householdId, transactionId, createdByUserId: userId, partyName: tag, amount: '5',
      currency: 'CAD', status: 'expected',
    }),
    'vault_documents.json': await create(models.VaultDocument, {
      householdId, uploadedByUserId: userId, visibility, originalName: tag, mimeType: 'text/plain',
      sizeBytes: 1, storedFilename: `${tag}.txt`, storageKind: 'local', encryptionAlgorithm: 'none',
      description: tag,
    }),
  };
}

before(async () => {
  // Left for the OS to clear: a few KB of ZIP in the system temp directory.
  process.env.EXPORTS_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'cashflow-export-test-'));
  await sequelize.sync({ force: true });
  hh = await seedTwoMemberHousehold();
  const { householdId, alice, bob } = hh;

  const own = await seedMemberData(alice.userId, 'private', 'alice-own');
  const shared = await seedMemberData(bob.userId, 'shared', 'bob-shared');
  await seedMemberData(bob.userId, 'private', SECRET);
  for (const file of Object.keys(own)) expected[file] = [own[file], shared[file]];

  // Household-level records with no private side.
  const contactId = await create(models.Contact, { householdId, name: 'Sam', notes: null });
  await create(models.PartnerSettlement, {
    householdId, contactId, direction: 'i_paid_partner', currency: 'CAD', amount: '5',
    settledDate: '2026-05-01', notes: null,
  });
  const entityId = await create(models.Entity, {
    householdId, kind: 'personal', legalName: 'Alice', jurisdiction: 'BC',
  });
  await create(models.TaxSlip, { entityId, year: 2025, slipType: 'T4', issuer: 'Acme', boxValues: {} });

  // Rows that carry credentials.
  await create(models.UserToken, {
    userId: alice.userId, scope: 'reporting', tokenHash: 'CREDENTIAL-token', label: 'x',
  });
  await create(models.PushSubscription, {
    userId: alice.userId, endpoint: 'https://push.example/CREDENTIAL', p256dh: 'CREDENTIAL',
    auth: 'CREDENTIAL',
  });
  await create(models.UserSimplefinIntegration, {
    userId: alice.userId, accessUrlEncrypted: 'CREDENTIAL-url', status: 'active',
  });
  await models.User.update({ passwordHash: 'CREDENTIAL-pw' } as never, { where: { id: alice.userId } });
  // Raw SQL: the model would try to decrypt the placeholder.
  await sequelize.query(
    `UPDATE accounts SET bank_account_number_encrypted = 'CREDENTIAL-acct',
       bank_account_number_hash = 'CREDENTIAL-hash' WHERE id = :id`,
    { replacements: { id: own['accounts.json'] } },
  );

  alicesZip = (await buildDataExportArchive(alice.userId, householdId, 1)).absolutePath;
  bobsZip = (await buildDataExportArchive(bob.userId, householdId, 2)).absolutePath;
});

const allFiles = () => [
  ...EXPORT_SECTIONS.map((s) => s.file),
  'notes.json',
  'transactions.csv',
  'meta.json',
  'README.txt',
];

test("no file in a member's archive mentions another member's private data", () => {
  for (const file of allFiles()) {
    assert.doesNotMatch(read(alicesZip, file), new RegExp(SECRET), `${file} leaks a private row`);
  }
  // Fixture guard: the marker really is in the data, and its owner does get it.
  for (const file of ['accounts.json', 'transactions.json', 'trades.json', 'goals.json', 'notes.json']) {
    assert.match(read(bobsZip, file), new RegExp(SECRET), `${file} should hold Bob's own row`);
  }
});

test("the archive holds the member's own rows and the shared ones", () => {
  for (const [file, ids] of Object.entries(expected)) {
    assert.deepEqual(
      rowsOf(alicesZip, file).map((r) => Number(r.id)).sort((a, b) => a - b),
      [...ids].sort((a, b) => a - b),
      file,
    );
  }
  assert.equal(rowsOf(alicesZip, 'contacts.json').length, 1);
  assert.equal(rowsOf(alicesZip, 'settlements.json').length, 1);
  assert.equal(rowsOf(alicesZip, 'tax_slips.json').length, 1);
  assert.equal(rowsOf(alicesZip, 'transaction_labels.json').length, 2);
  assert.equal(rowsOf(alicesZip, 'recurring.json').length, 2);
  assert.equal(rowsOf(alicesZip, 'notes.json').length, 2);
  assert.equal(read(alicesZip, 'transactions.csv').split('\n').length, 3, 'header + 2 rows');
});

test('meta.json counts what the archive holds', () => {
  const meta = JSON.parse(read(alicesZip, 'meta.json'));
  for (const section of EXPORT_SECTIONS) {
    assert.equal(
      meta.modelCounts[section.countKey],
      rowsOf(alicesZip, section.file).length,
      section.file,
    );
  }
});

test('every table is either exported or listed as left out, never both', () => {
  const exported = new Set(EXPORT_SECTIONS.map((s) => s.table));
  const leftOut = LEFT_OUT.flatMap((l) => l.tables ?? []);
  const all = Object.values(sequelize.models).map((m) => String(m.getTableName()));

  assert.deepEqual(
    all.filter((t) => !exported.has(t) && !leftOut.includes(t)).sort(),
    [],
    'add these tables to EXPORT_SECTIONS or LEFT_OUT in dataExportManifest.ts',
  );
  assert.deepEqual(leftOut.filter((t) => exported.has(t)), []);
  assert.deepEqual([...exported, ...leftOut].filter((t) => !all.includes(t)), [], 'unknown table');
});

test('the README names every file and everything left out', () => {
  const readme = read(alicesZip, 'README.txt').replace(/\s+/g, ' ');
  for (const file of allFiles()) assert.ok(readme.includes(file), `README must list ${file}`);
  for (const { what } of LEFT_OUT) assert.ok(readme.includes(what), `README must mention: ${what}`);
  assert.doesNotMatch(readme, /all data Cashflow stores/);
});

test('no credential reaches the archive', () => {
  for (const file of allFiles()) assert.doesNotMatch(read(alicesZip, file), /CREDENTIAL/, file);

  // By name as well, so a credential column added later fails here even though
  // no fixture above knows about it.
  const secretLike =
    /password|token|secret|hash|encrypt|access_url|p256dh|endpoint|^auth$|stored_filename|storage_|_path_/;
  const harmless = new Set([
    'import_histories.content_hash', // fingerprint of an imported file
    'tax_return_snapshots.facts_hash', // cache keys
    'scenario_returns.facts_hash',
    'chat_messages.prompt_tokens', // LLM usage counters
    'chat_messages.completion_tokens',
  ]);
  const suspicious = EXPORT_SECTIONS.flatMap((s) =>
    exportedColumns(s.table).map((column) => ({ column, name: `${s.table}.${column}` })),
  )
    .filter(({ column, name }) => secretLike.test(column) && !harmless.has(name))
    .map(({ name }) => name);
  assert.deepEqual(suspicious, []);
});
