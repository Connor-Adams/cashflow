'use strict';

/**
 * Record which import created each row, and which import confirmed it.
 *
 * Until now the only link from a row to its import was `import_batch`, the
 * display label. The default label is "<YYYY-MM> <account>", built from the
 * month the upload happened in, so two statements uploaded in one month share
 * it. Rolling back either one deleted the rows of both.
 *
 * Columns:
 *   import_history_id              on transactions, investment_activities and
 *                                  holdings_snapshots: the import that inserted
 *                                  the row. Never changed afterwards.
 *   promoted_by_import_history_id  on transactions: the statement import that
 *                                  recognised this SimpleFIN row as one of its
 *                                  own charges and took it over in place.
 *   provisional_snapshot           on transactions: JSON of what the feed said
 *                                  (id, date, merchant text, fingerprints)
 *                                  before that happened. It lets the feed find
 *                                  its row again on the next sync, and lets a
 *                                  rollback of the statement hand the row back.
 *
 * All are NULLABLE and there is deliberately no backfill. For existing rows the
 * label is the only evidence, and where two imports share one it cannot say
 * which import a row came from. NULL records that; the rollback service falls
 * back to the label only when a single import carries it.
 *
 * ON DELETE SET NULL: losing an audit row must never take ledger rows with it.
 *
 * Spine note: provenance fields on the existing Transaction and Holding
 * primitives. No new table and no new status machine; `source_tier` already
 * holds the provisional/authoritative state these explain.
 */

const { dropColumn } = require('./helpers/sqliteDropColumn');

const ROW_TABLES = ['transactions', 'investment_activities', 'holdings_snapshots'];

function importReference(Sequelize) {
  return {
    type: Sequelize.INTEGER,
    allowNull: true,
    references: { model: 'import_histories', key: 'id' },
    onUpdate: 'CASCADE',
    onDelete: 'SET NULL',
  };
}

module.exports = {
  async up(queryInterface, Sequelize) {
    for (const table of ROW_TABLES) {
      await queryInterface.addColumn(table, 'import_history_id', importReference(Sequelize));
      await queryInterface.addIndex(table, ['import_history_id'], {
        name: `${table}_import_history_id`,
      });
    }
    await queryInterface.addColumn(
      'transactions',
      'promoted_by_import_history_id',
      importReference(Sequelize),
    );
    await queryInterface.addIndex('transactions', ['promoted_by_import_history_id'], {
      name: 'transactions_promoted_by_import_history_id',
    });
    await queryInterface.addColumn('transactions', 'provisional_snapshot', {
      type: Sequelize.TEXT,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await dropColumn(queryInterface, 'transactions', 'provisional_snapshot');
    await queryInterface.removeIndex('transactions', 'transactions_promoted_by_import_history_id');
    await dropColumn(queryInterface, 'transactions', 'promoted_by_import_history_id');
    for (const table of [...ROW_TABLES].reverse()) {
      await queryInterface.removeIndex(table, `${table}_import_history_id`);
      await dropColumn(queryInterface, table, 'import_history_id');
    }
  },
};
