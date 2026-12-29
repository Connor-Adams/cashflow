'use strict';
/**
 * Whether a stored year-end balance was typed in from a tax document or worked
 * out by the yearly roll. The roll used to replace either, so a deduction limit
 * copied off a notice of assessment lasted until the next roll.
 *
 * Existing rows: one with a note and nothing before it for the same balance was
 * put there by hand, because the roll writes no notes and an opening balance is
 * the first of its kind. Everything else counts as rolled.
 */
const { dropColumn } = require('./helpers/sqliteDropColumn');

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('carryforwards', 'source', {
      type: Sequelize.STRING(8),
      allowNull: false,
      defaultValue: 'rolled',
    });
    await queryInterface.sequelize.query(`
      UPDATE carryforwards SET source = 'entered'
      WHERE notes IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM carryforwards earlier
          WHERE earlier.entity_id = carryforwards.entity_id
            AND earlier.kind = carryforwards.kind
            AND earlier.as_of_year < carryforwards.as_of_year
        )
    `);
  },
  async down(queryInterface) {
    await dropColumn(queryInterface, 'carryforwards', 'source');
  },
};
