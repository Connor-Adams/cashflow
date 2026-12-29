'use strict';
/**
 * Which of a file's rows an import looked at: 'all' of them, or only the
 * 'repeats' an earlier import of the same file had dropped. NULL is an import
 * from before repeated charges were kept, so it may have dropped some.
 *
 * Without it an old import cannot be told from a new one, and uploading a file
 * again could bring back a repeat the user had deleted. Only imports that keep
 * repeats put their id on their rows, so the ones that did are marked 'all'.
 */
const { dropColumn } = require('./helpers/sqliteDropColumn');

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('import_histories', 'row_scope', {
      type: Sequelize.STRING(8),
      allowNull: true,
    });
    await queryInterface.sequelize.query(`
      UPDATE import_histories SET row_scope = 'all'
      WHERE EXISTS (
        SELECT 1 FROM transactions
        WHERE transactions.import_history_id = import_histories.id
      )
    `);
  },
  async down(queryInterface) {
    await dropColumn(queryInterface, 'import_histories', 'row_scope');
  },
};
