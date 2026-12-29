import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { DataTypes, QueryTypes, Sequelize } from 'sequelize';

let sequelize: Sequelize;
let migration: {
  up: (qi: ReturnType<Sequelize['getQueryInterface']>, S: typeof Sequelize) => Promise<void>;
  down: (qi: ReturnType<Sequelize['getQueryInterface']>) => Promise<void>;
};

before(async () => {
  sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
  await sequelize.getQueryInterface().createTable('planned_events', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    kind: { type: DataTypes.STRING(16), allowNull: false },
    cadence: { type: DataTypes.STRING(16), allowNull: true },
  });
  migration = require('../20261229000003-subscription-cadence-set-by-user.js');
});

after(async () => {
  await sequelize.close();
});

test('only a cadence the detector never answers is marked as picked by the user', async () => {
  await sequelize.getQueryInterface().bulkInsert('planned_events', [
    { kind: 'subscription', cadence: 'monthly' },
    { kind: 'subscription', cadence: 'weekly' },
    { kind: 'subscription', cadence: 'annual' },
    { kind: 'subscription', cadence: null },
    { kind: 'planned', cadence: null },
  ]);
  await migration.up(sequelize.getQueryInterface(), Sequelize);
  const rows = await sequelize.query<{ cadence_set_by_user: number }>(
    'SELECT cadence_set_by_user FROM planned_events ORDER BY id',
    { type: QueryTypes.SELECT },
  );
  assert.deepEqual(rows.map((r) => Boolean(r.cadence_set_by_user)), [false, false, true, false, false]);
});

test('down removes the column', async () => {
  await migration.down(sequelize.getQueryInterface());
  const table = await sequelize.getQueryInterface().describeTable('planned_events');
  assert.ok(!('cadence_set_by_user' in table));
});
