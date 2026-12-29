/**
 * The coverage figures count spend rows in SQL, apart from `classifyFlow`, so
 * they need the same rule for money lent to a person: no receipt is missing.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { memberTransaction, seedMemberAccount } from '../../test/helpers/twoMemberHousehold';
import { Household, Transaction, User, sequelize } from '../models';
import { aggregateDataQuality } from './dataQuality';
import { aggregateReceiptCompleteness, listMissingReceipts } from './receiptCompleteness';

let scope: { householdId: number };

before(async () => {
  await sequelize.sync({ force: true });
  const household = await Household.create({ name: 'Home' } as never);
  scope = { householdId: household.id };
  const user = await User.create({ email: 'owner@example.test', displayName: 'Owner', passwordHash: 'unused', passwordSalt: 'unused', passwordParams: '{}' } as never);
  const { id: accountId } = await seedMemberAccount(household.id, user.id, { name: 'Chequing', visibility: 'shared' });
  const row = (merchantClean: string, amount: string, counterpartyRole: string | null) =>
    memberTransaction({ ...scope, accountId, visibility: 'shared', merchantClean, amount, counterpartyRole });
  await Transaction.bulkCreate([
    row('Corner', '-20.00', null),
    row('Pat rent', '-900.00', 'rent'),
    row('Lent to Sam', '-500.00', 'loan'),
  ] as never);
});

test('receipt coverage leaves money lent out and keeps every other row', async () => {
  const coverage = await aggregateReceiptCompleteness({ householdScope: scope, filter: 'all', currency: null });
  assert.deepEqual([coverage.totalCount, coverage.totalAmount], [2, 920]);
  const missing = await listMissingReceipts({ householdScope: scope, filter: 'all', currency: null, limit: 10 } as never);
  assert.deepEqual(missing.map((m) => Number(m.amount)).map(Math.abs).sort((a, b) => a - b), [20, 900]);
});

test('data quality counts the same rows', async () => {
  const quality = await aggregateDataQuality({ transactionScope: scope, subscriptionScope: scope });
  assert.equal(quality.totals.spendTransactions, 2);
});
