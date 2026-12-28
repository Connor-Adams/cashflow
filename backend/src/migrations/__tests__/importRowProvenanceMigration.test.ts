/**
 * Round-trip test for migration 20261228000001-import-row-provenance.
 *
 * Seeds the four tables with the columns the migration touches, runs up() and
 * asserts the new columns exist, are indexed, and are NULL on every existing
 * row: the label cannot say which of two same-label imports made a row, so the
 * migration must not guess. Then runs down() and confirms nothing is left and
 * the rows survived.
 */
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Sequelize } from 'sequelize';

const ROW_TABLES = ['transactions', 'investment_activities', 'holdings_snapshots'];

let sequelize: Sequelize;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let migration: { up: (...a: any[]) => Promise<void>; down: (...a: any[]) => Promise<void> };

before(async () => {
  sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
  const qi = sequelize.getQueryInterface();
  await qi.createTable('import_histories', {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    batch_label: { type: 'VARCHAR(256)', allowNull: false },
  });
  await qi.bulkInsert('import_histories', [
    { id: 1, batch_label: '2026-10 VISA' },
    { id: 2, batch_label: '2026-10 VISA' },
  ]);
  for (const table of ROW_TABLES) {
    await qi.createTable(table, {
      id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
      import_batch: { type: 'VARCHAR(128)', allowNull: false },
    });
    await qi.bulkInsert(table, [{ id: 1, import_batch: '2026-10 VISA' }]);
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  migration = require('../20261228000001-import-row-provenance.js');
  await migration.up(qi, Sequelize);
});

after(async () => {
  await sequelize.close();
});

test('up() adds an indexed import id to every row table and leaves existing rows unattributed', async () => {
  const qi = sequelize.getQueryInterface();
  for (const table of ROW_TABLES) {
    const columns = await qi.describeTable(table);
    assert.equal(columns.import_history_id?.allowNull, true, table);
    const indexes = (await qi.showIndex(table)) as Array<{ name: string }>;
    assert.ok(indexes.some((i) => i.name === `${table}_import_history_id`), table);
    const [rows] = await sequelize.query(`SELECT import_history_id FROM ${table}`);
    assert.deepEqual(rows, [{ import_history_id: null }], table);
  }
});

test('up() adds the promotion columns to transactions only', async () => {
  const qi = sequelize.getQueryInterface();
  const columns = await qi.describeTable('transactions');
  assert.equal(columns.promoted_by_import_history_id?.allowNull, true);
  assert.equal(columns.provisional_snapshot?.allowNull, true);
  assert.equal('provisional_snapshot' in (await qi.describeTable('investment_activities')), false);
});

test('down() removes the columns and indexes and keeps the rows', async () => {
  const qi = sequelize.getQueryInterface();
  await migration.down(qi, Sequelize);
  for (const table of ROW_TABLES) {
    const columns = await qi.describeTable(table);
    for (const gone of ['import_history_id', 'promoted_by_import_history_id', 'provisional_snapshot']) {
      assert.equal(gone in columns, false, `${table}.${gone}`);
    }
    const indexes = (await qi.showIndex(table)) as Array<{ name: string }>;
    assert.equal(indexes.some((i) => /import_history_id/.test(i.name)), false, table);
    const [rows] = await sequelize.query(`SELECT id, import_batch FROM ${table}`);
    assert.deepEqual(rows, [{ id: 1, import_batch: '2026-10 VISA' }], table);
  }
});
