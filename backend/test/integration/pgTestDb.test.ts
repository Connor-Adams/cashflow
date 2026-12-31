/**
 * Guards the integration-test bootstrap itself: a database created by
 * `setupPgTestDb()` must not outlive a failed setup. The caller never receives
 * the database name when setup throws, so its `after()` hook cannot drop it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import pg from 'pg';
import { setupPgTestDb } from './_setup/pgTestDb.js';

const ADMIN_URL =
  process.env.TEST_DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/postgres';

async function databasesStartingWith(prefix: string): Promise<string[]> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
      [prefix],
    );
    return rows.map((r) => r.datname);
  } finally {
    await admin.end();
  }
}

test('drops the database when migrations fail during setup', async () => {
  const name = `failed_setup_${crypto.randomBytes(4).toString('hex')}`;
  const originalPath = process.env.PATH;

  // Without `yarn` on PATH the migration step fails right after CREATE DATABASE.
  process.env.PATH = '/nonexistent';
  try {
    await assert.rejects(setupPgTestDb(name), /yarn/);
  } finally {
    process.env.PATH = originalPath;
  }

  assert.deepEqual(await databasesStartingWith(`test_${name}`), []);
});
