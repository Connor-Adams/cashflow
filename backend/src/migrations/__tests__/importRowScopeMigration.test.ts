/**
 * Round-trip test for migration 20261229000002-import-row-scope: up() marks the
 * imports whose rows name them and leaves older ones unknown, down() removes
 * the column and keeps the rows.
 */
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryTypes, Sequelize } from 'sequelize';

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
  await qi.createTable('transactions', {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    import_history_id: { type: 'INTEGER', allowNull: true },
  });
  await qi.bulkInsert('import_histories', [
    { id: 1, batch_label: 'old' },
    { id: 2, batch_label: 'new' },
  ]);
  await qi.bulkInsert('transactions', [
    { id: 1, import_history_id: null },
    { id: 2, import_history_id: 2 },
  ]);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  migration = require('../20261229000002-import-row-scope.js');
  await migration.up(qi, Sequelize);
});

after(async () => {
  await sequelize.close();
});

test('up() marks only the imports that put their id on their rows', async () => {
  const rows = await sequelize.query<{ row_scope: string | null }>(
    'SELECT row_scope FROM import_histories ORDER BY id',
    { type: QueryTypes.SELECT },
  );
  assert.deepEqual(rows.map((r) => r.row_scope), [null, 'all']);
});

test('down() removes the column and keeps the rows', async () => {
  const qi = sequelize.getQueryInterface();
  await migration.down(qi, Sequelize);
  assert.equal((await qi.describeTable('import_histories')).row_scope, undefined);
  const rows = await sequelize.query('SELECT id FROM import_histories', { type: QueryTypes.SELECT });
  assert.equal(rows.length, 2);
});
