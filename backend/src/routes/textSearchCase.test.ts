/**
 * Text searches ignore case: "costco" finds "Costco".
 *
 * The unit DB cannot show the fault: SQLite's LIKE already ignores ASCII case,
 * Postgres's does not. So besides the HTTP match, each surface is asked what
 * operator it would send when the dialect is Postgres.
 */
import { afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { inspect } from 'node:util';
import { sequelize, ExternalOrderItem, Transaction, VaultDocument } from '../models';
import { containsIgnoringCase } from '../util/containsIgnoringCase';
import { memberTransaction, seedMemberAccount, seedTwoMemberHousehold, type MemberSession } from '../../test/helpers/twoMemberHousehold';

let alice: MemberSession;

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../app')).default as Express;
  const hh = await seedTwoMemberHousehold(app);
  alice = hh.alice;
  const account = await seedMemberAccount(hh.householdId, alice.userId, { name: 'Card', visibility: 'shared' });
  await Transaction.create(
    memberTransaction({
      householdId: hh.householdId,
      accountId: account.id,
      createdByUserId: alice.userId,
      visibility: 'shared',
      merchantClean: 'Costco Wholesale',
    }) as never,
  );
  await VaultDocument.create({
    householdId: hh.householdId,
    uploadedByUserId: alice.userId,
    visibility: 'private',
    originalName: 'Passport-Scan.pdf',
    storedFilename: 'text-search-case',
    storageKind: 'local',
    encryptionAlgorithm: 'aes-256-gcm',
    encryptionKeyVersion: 1,
    mimeType: 'application/pdf',
    sizeBytes: 1,
  } as never);
});

afterEach(() => mock.restoreAll());

test('containsIgnoringCase uses ILIKE on Postgres and LIKE elsewhere', () => {
  assert.equal(inspect(containsIgnoringCase('Cost')), "{ [Symbol(like)]: '%Cost%' }");
  mock.method(sequelize, 'getDialect', () => 'postgres');
  assert.equal(inspect(containsIgnoringCase('Cost')), "{ [Symbol(iLike)]: '%Cost%' }");
});

test('a differently cased word finds the row', async () => {
  for (const q of ['costco', 'COSTCO', 'merchant:costco']) {
    const res = await alice.agent.get('/api/search').query({ q });
    assert.equal(res.body.total, 1, q);
  }
  const vault = await alice.agent.get('/api/vault/documents').query({ q: 'passport' });
  assert.deepEqual(vault.body.data.map((d: { originalName: string }) => d.originalName), ['Passport-Scan.pdf']);
});

for (const [path, model] of [
  ['/api/search?q=costco', Transaction],
  ['/api/search?q=merchant:costco', Transaction],
  ['/api/vault/documents?q=passport', VaultDocument],
  ['/api/items?q=cable', ExternalOrderItem],
] as const) {
  test(`${path} asks Postgres for ILIKE, never LIKE`, async () => {
    const sent: string[] = [];
    mock.method(model as typeof Transaction, 'findAll', async (options: unknown) => {
      sent.push(inspect(options, { depth: 12 }));
      return [];
    });
    mock.method(model as typeof Transaction, 'count', async () => 0);
    mock.method(sequelize, 'getDialect', () => 'postgres');
    const res = await alice.agent.get(path);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(sent.some((s) => s.includes('Symbol(iLike)')), sent.join('\n'));
    assert.ok(!sent.some((s) => s.includes('Symbol(like)')), sent.join('\n'));
  });
}
