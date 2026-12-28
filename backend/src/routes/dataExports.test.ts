/**
 * Unit-level HTTP tests for the export routes: failures must become responses,
 * and an export that died with its process must not block the next one. The
 * full lifecycle is covered on Postgres in test/integration/dataExports.test.ts.
 */
import { afterEach, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { sequelize, DataExport, Household, HouseholdMember } from '../models';
import { runUserDataExport } from '../jobs/definitions/userDataExport';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import { readZipEntry } from '../../test/integration/_setup/readZipEntry';
import { seedTwoMemberHousehold, type TwoMemberHousehold } from '../../test/helpers/twoMemberHousehold';

let app: Express;
let hh: TwoMemberHousehold;

before(async () => {
  // Left for the OS to clear: a few KB of ZIP in the system temp directory.
  process.env.EXPORTS_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'cashflow-export-routes-'));
  app = (await import('../app')).default;
});

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = await seedTwoMemberHousehold(app);
});

afterEach(() => mock.restoreAll());

const send = (method: 'get' | 'post', url: string) =>
  hh.alice.agent[method](`/api/me${url}`);

async function seedExport(status: 'queued' | 'running', minutesAgo: number): Promise<number> {
  const row = await DataExport.create({ userId: hh.alice.userId, status } as never);
  const at = new Date(Date.now() - minutesAgo * 60_000);
  await DataExport.update(
    { updatedAt: at, requestedAt: at } as never,
    { where: { id: row.id }, silent: true },
  );
  return row.id;
}

/** Wait for a background export, so it cannot run on into the next test. */
async function finalStatus(id: number): Promise<string> {
  for (let i = 0; i < 200; i += 1) {
    const row = await DataExport.findByPk(id);
    if (row && ['ready', 'failed'].includes(row.status)) return row.status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return 'timed out';
}

for (const [method, url] of [
  ['get', '/exports'],
  ['post', '/export'],
  ['get', '/export/1'],
  ['get', '/export/1/download'],
] as const) {
  test(`${method.toUpperCase()} /api/me${url} answers 500 when the database fails`, async () => {
    const down = async () => {
      throw new Error('connection terminated');
    };
    mock.method(DataExport, 'findAll', down);
    mock.method(DataExport, 'findOne', down);
    const res = await send(method, url);
    assert.equal(res.status, 500);
  });
}

test('an export id that is not a positive whole number is rejected', async () => {
  for (const id of ['abc', '0', '-1', '1.5', '1e3', '99999999999999999999999']) {
    assert.equal((await send('get', `/export/${id}`)).status, 400, id);
    assert.equal((await send('get', `/export/${id}/download`)).status, 400, id);
  }
  assert.equal((await send('get', '/export/99999999999')).status, 404);
});

for (const status of ['queued', 'running'] as const) {
  test(`an export left ${status} by a restart is reported as failed and can be retried`, async () => {
    const dead = await seedExport(status, 60);

    // The settings page disables its button while any row is in flight, so the
    // list has to report the truth before the user can even retry.
    const list = await send('get', '/exports');
    assert.equal(list.body.data[0].status, 'failed');
    assert.match(list.body.data[0].errorMessage, /interrupted/);

    const retry = await send('post', '/export');
    assert.equal(retry.status, 201);
    assert.notEqual(retry.body.exportId, dead);
    assert.equal(await finalStatus(retry.body.exportId), 'ready');
  });
}

test('an export that is still being prepared blocks a second one', async () => {
  const running = await seedExport('running', 1);
  const res = await send('post', '/export');
  assert.equal(res.status, 409);
  assert.equal(res.body.exportId, running);
});

test('two requests at once start one export', async () => {
  const answers = await Promise.all([send('post', '/export'), send('post', '/export')]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409], JSON.stringify(answers.map((r) => r.body)));
  assert.equal(await DataExport.count(), 1);
  const started = answers.find((r) => r.status === 201)!;
  assert.equal(await finalStatus(started.body.exportId), 'ready');
});

test('a member of two households exports the one the app signs them in to', async () => {
  const other = await Household.create({ name: 'Second household' } as never);
  await HouseholdMember.create({
    householdId: other.id,
    userId: hh.alice.userId,
    role: 'owner',
  } as never);
  let order: unknown;
  const findOne = HouseholdMember.findOne.bind(HouseholdMember);
  mock.method(HouseholdMember, 'findOne', (options: { order?: unknown }) => {
    order = options.order;
    return findOne(options as never);
  });

  const row = await DataExport.create({ userId: hh.alice.userId, status: 'queued' } as never);
  await runUserDataExport(row.id);
  await row.reload();

  assert.equal(row.status, 'ready', String(row.errorMessage));
  // Without an explicit order Postgres may return either row.
  assert.deepEqual(order, [['id', 'ASC']]);
  const zip = path.join(process.env.EXPORTS_DIR!, row.storageKey!);
  const [household] = JSON.parse(readZipEntry(zip, 'household.json').toString('utf8'));
  assert.equal(household.id, hh.householdId);
});
