/**
 * Round-trip test for migration 20261229000001-carryforward-source: up() marks
 * only opening balances entered by hand, down() removes the column and keeps
 * the rows.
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
  await qi.createTable('carryforwards', {
    id: { type: 'INTEGER', primaryKey: true, autoIncrement: true },
    entity_id: { type: 'INTEGER', allowNull: false },
    kind: { type: 'VARCHAR(24)', allowNull: false },
    as_of_year: { type: 'INTEGER', allowNull: false },
    amount: { type: 'DECIMAL(14,4)', allowNull: false },
    notes: { type: 'TEXT', allowNull: true },
  });
  await qi.bulkInsert('carryforwards', [
    { id: 1, entity_id: 1, kind: 'rrsp_room', as_of_year: 2023, amount: 5000, notes: 'From the notice' },
    // A note on a later year is a remark on a rolled balance, not an opening one.
    { id: 2, entity_id: 1, kind: 'rrsp_room', as_of_year: 2024, amount: 6000, notes: 'Corrected' },
    { id: 3, entity_id: 1, kind: 'fhsa_room', as_of_year: 2023, amount: 8000, notes: null },
    // Another entity's and another kind's rows do not count as earlier ones.
    { id: 4, entity_id: 2, kind: 'rrsp_room', as_of_year: 2024, amount: 7000, notes: 'From the notice' },
  ]);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  migration = require('../20261229000001-carryforward-source.js');
  await migration.up(qi, Sequelize);
});

after(async () => {
  await sequelize.close();
});

test('up() marks a noted first balance as entered and everything else as rolled', async () => {
  const rows = await sequelize.query<{ id: number; source: string }>(
    'SELECT id, source FROM carryforwards ORDER BY id',
    { type: QueryTypes.SELECT },
  );
  assert.deepEqual(rows.map((r) => r.source), ['entered', 'rolled', 'rolled', 'entered']);
});

test('down() removes the column and keeps the rows', async () => {
  const qi = sequelize.getQueryInterface();
  await migration.down(qi, Sequelize);
  assert.equal((await qi.describeTable('carryforwards')).source, undefined);
  const rows = await sequelize.query('SELECT id FROM carryforwards', { type: QueryTypes.SELECT });
  assert.equal(rows.length, 4);
});
