'use strict';
/**
 * Whether a subscription's cadence was picked by the user. Detection runs every
 * time the subscriptions page loads and wrote its own guess over a correction.
 *
 * Detection only ever answers weekly or monthly, so a row that holds anything
 * else was corrected by hand.
 */
const { dropColumn } = require('./helpers/sqliteDropColumn');

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('planned_events', 'cadence_set_by_user', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    });
    await queryInterface.sequelize.query(`
      UPDATE planned_events SET cadence_set_by_user = true
      WHERE kind = 'subscription' AND cadence NOT IN ('weekly', 'monthly')
    `);
  },
  async down(queryInterface) {
    await dropColumn(queryInterface, 'planned_events', 'cadence_set_by_user');
  },
};
