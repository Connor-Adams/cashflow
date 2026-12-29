import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { sequelize } from '../models';
import {
  seedMemberAccount,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let home: TwoMemberHousehold;
let bobsPrivate: number;
let bobsShared: number;
let ids: Record<'privateAccount' | 'sharedAccount' | 'noAccount' | 'alices', number>;

async function seedImport(createdByUserId: number, accountId: number | null, fileName: string) {
  const { ImportHistory } = await import('../models');
  const row = await ImportHistory.create({
    householdId: home.householdId,
    createdByUserId,
    accountId,
    fileName,
    filePathSafe: fileName,
    batchLabel: fileName,
    contentHash: crypto.randomUUID(),
    status: 'success',
    rowCount: 1,
    startedAt: new Date(),
  } as never);
  return row.id;
}

before(async () => {
  await sequelize.sync({ force: true });
  home = await seedTwoMemberHousehold((await import('../app')).default as Express);
  const bob = home.bob.userId;
  bobsPrivate = (await seedMemberAccount(home.householdId, bob, { name: 'Bob Secret Visa', visibility: 'private' })).id;
  bobsShared = (await seedMemberAccount(home.householdId, bob, { name: 'Joint Visa', visibility: 'shared' })).id;
  ids = {
    privateAccount: await seedImport(bob, bobsPrivate, 'bob-secret.csv'),
    sharedAccount: await seedImport(bob, bobsShared, 'joint.csv'),
    noAccount: await seedImport(bob, null, 'bob-holdings.csv'),
    alices: await seedImport(home.alice.userId, null, 'alice-holdings.csv'),
  };
});

test('import history lists the caller\'s own imports and those into accounts they can see', async () => {
  const history = await home.alice.agent.get('/api/import/history').expect(200);
  const batches = await home.alice.agent.get('/api/import/batches').expect(200);
  const expected = ['alice-holdings.csv', 'joint.csv'];
  assert.deepEqual(history.body.map((r: { fileName: string }) => r.fileName).sort(), expected);
  assert.deepEqual(batches.body.batches.map((r: { fileName: string }) => r.fileName).sort(), expected);
  assert.equal(batches.body.total, 2);

  const root = await home.root.agent.get('/api/import/batches').expect(200);
  assert.ok(root.body.total >= 4, 'a superadmin sees every import');
});

test('another member\'s private import cannot be opened or rolled back by id', async () => {
  const { alice, bob } = home;
  await alice.agent.get(`/api/import/batches/${ids.privateAccount}`).expect(404);
  await alice.agent.get(`/api/import/batches/${ids.sharedAccount}`).expect(200);
  await bob.agent.get(`/api/import/batches/${ids.privateAccount}`).expect(200);

  const url = `/api/import/batches/${ids.privateAccount}`;
  const preview = await alice.agent.get(`${url}/rollback-preview`).expect(200);
  assert.deepEqual(preview.body.blockers.map((b: { code: string }) => b.code), ['not_found']);
  assert.equal(preview.body.batchLabel, null);
  const rollback = await alice.agent.post(`${url}/rollback`).expect(409);
  assert.equal(rollback.body.batchLabel, null);
});

test('a file cannot be previewed or imported into another member\'s private account', async () => {
  const csv = Buffer.from('Date,Description,Amount\n2026-11-02,Coffee,-4.50\n');
  const send = (path: string, field: string, accountId: number) =>
    home.alice.agent
      .post(`/api/import/${path}`)
      .field('accountId', String(accountId))
      .attach(field, csv, 'coffee.csv');

  for (const [path, field] of [['preview', 'file'], ['upload', 'file'], ['upload-many', 'files']]) {
    const refused = await send(path, field, bobsPrivate);
    const missing = await send(path, field, 999_999);
    assert.equal(refused.status, 400, path);
    assert.deepEqual(refused.body, missing.body, `${path} answers as if the account did not exist`);
    assert.equal((await send(path, field, bobsShared)).status, 200, path);
  }
  const { Transaction } = await import('../models');
  assert.equal(await Transaction.count({ where: { accountId: bobsPrivate } }), 0);
});

test('a PDF batch is visible to the member who uploaded it', async () => {
  const { PdfImportBatch } = await import('../models');
  const id = crypto.randomUUID();
  await PdfImportBatch.create({
    id, householdId: home.householdId, userId: home.bob.userId, status: 'done', total: 1,
  } as never);
  const { alice, bob, root } = home;
  assert.deepEqual((await alice.agent.get('/api/import/pdf-batches').expect(200)).body, []);
  await alice.agent.get(`/api/import/pdf-batch/${id}`).expect(404);
  await alice.agent.post(`/api/import/pdf-batch/${id}/retry`).expect(404);
  await bob.agent.get(`/api/import/pdf-batch/${id}`).expect(200);
  await root.agent.get(`/api/import/pdf-batch/${id}`).expect(200);
});

test('the audit log shows an import to the member who ran it', async () => {
  const { AuditLog } = await import('../models/AuditLog');
  await AuditLog.create({
    householdId: home.householdId,
    actorUserId: home.bob.userId,
    action: 'import.committed',
    entityType: 'import',
    entityId: null,
    summary: 'Imported 1 row(s) from bob-secret.csv',
    metadata: { file: 'bob-secret.csv' },
  } as never);
  const seen = async (member: 'alice' | 'bob') =>
    JSON.stringify((await home[member].agent.get('/api/audit-log').expect(200)).body).includes('bob-secret.csv');
  assert.equal(await seen('alice'), false);
  assert.equal(await seen('bob'), true);
});
