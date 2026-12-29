import type { Sequelize } from 'sequelize';

/**
 * Add the unique (account_id, source_row_fingerprint) indexes the migrations
 * create in production. The models do not declare them, so a schema built by
 * `sequelize.sync` accepts rows Postgres would refuse, and an importer test that
 * stores two rows under one fingerprint passes here and fails there.
 *
 * Call once, after the first `resetTestDb`; later resets only delete rows.
 */
export async function addImportFingerprintIndexes(sequelize: Sequelize): Promise<void> {
  const qi = sequelize.getQueryInterface();
  for (const table of ['transactions', 'investment_activities', 'holdings_snapshots']) {
    await qi.addIndex(table, ['account_id', 'source_row_fingerprint'], {
      unique: true,
      name: `${table}_account_fingerprint_unique`,
    });
  }
}
