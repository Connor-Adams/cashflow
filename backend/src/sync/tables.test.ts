/**
 * The backup spec must account for every column of every table it carries.
 *
 * Columns are listed by hand in tables.ts, so a migration that adds one used to
 * leave it out of the backup without anything failing: categories lost their
 * parent, tax treatment and the NOT NULL `name_key`, which made any backup with
 * two or more categories impossible to restore. A new column now has to be
 * either carried (`columns`) or left out on purpose (`omitted`, with a reason).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_PATH = ':memory:';

let sequelize: import('sequelize').Sequelize;
let TABLES: typeof import('./tables').TABLES;

before(async () => {
  ({ sequelize } = await import('../models'));
  ({ TABLES } = await import('./tables'));
});
after(async () => {
  await sequelize.close();
});

/** Physical (non-VIRTUAL) column names of the model behind `table`. */
function modelColumns(table: string): string[] {
  const model = Object.values(sequelize.models).find((m) => m.getTableName() === table);
  assert.ok(model, `no model maps to table "${table}"`);
  const fields = Object.values(model.getAttributes())
    .filter((a) => (a.type as { key?: string }).key !== 'VIRTUAL')
    .map((a) => a.field as string);
  // An association adds its foreign key as a second attribute for the column.
  return [...new Set(fields)];
}

test('every model column is either carried by the backup or omitted with a reason', () => {
  for (const spec of TABLES) {
    const omitted = Object.keys(spec.omitted ?? {});
    assert.deepEqual(
      [...spec.columns, ...omitted].sort(),
      modelColumns(spec.table).sort(),
      `${spec.table}: add new columns to "columns" in sync/tables.ts, or to "omitted" with a reason`,
    );
    for (const [column, reason] of Object.entries(spec.omitted ?? {})) {
      assert.ok(reason.trim().length > 0, `${spec.table}.${column} needs a reason`);
    }
  }
});

test('every carried id column has a declared restore treatment', () => {
  // A raw source id copied into the target database points at an unrelated row.
  const handledElsewhere = new Set(['household_id', 'entity_id']);
  const seen = new Set<string>();
  for (const spec of TABLES) {
    seen.add(spec.table);
    const declared = new Set([
      ...Object.keys(spec.references ?? {}),
      ...(spec.userIdColumns ?? []),
      ...handledElsewhere,
    ]);
    const undeclared = spec.columns.filter((c) => c.endsWith('_id') && !declared.has(c));
    assert.deepEqual(undeclared, [], `${spec.table}: declare these in "references" or "userIdColumns"`);
    for (const [column, table] of Object.entries(spec.references ?? {})) {
      assert.ok(spec.columns.includes(column), `${spec.table}.${column} is remapped but not carried`);
      assert.ok(seen.has(table), `${spec.table}.${column} points at "${table}", which restores later`);
    }
  }
});

test('the encrypted bank account number stays out of the backup', () => {
  const accounts = TABLES.find((t) => t.table === 'accounts');
  assert.ok(accounts);
  for (const column of ['bank_account_number_encrypted', 'bank_account_number_hash']) {
    assert.ok(!accounts.columns.includes(column), `${column} must not enter the bundle`);
  }
});
