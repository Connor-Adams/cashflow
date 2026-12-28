/** The ACB feed is the one place activity money becomes CAD for the tax return. */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import Decimal from 'decimal.js';
import { sequelize, Account, Household, InvestmentActivity, Security } from '../../models';
import { resetTestDb } from '../../../test/helpers/resetTestDb';
import { loadAcbFeed } from './acbFeed';

before(async () => {
  await resetTestDb(sequelize);
});

test('cash paid per share in a USD merger reaches the walk in CAD', async () => {
  const household = await Household.create({ name: 'HH' } as never);
  const account = await Account.create({
    householdId: household.id, name: 'Margin', accountType: 'investment', defaultCurrency: 'USD',
  } as never);
  const security = await Security.create({ symbol: 'OLD', name: 'Old Co', currency: 'USD' } as never);
  await InvestmentActivity.create({
    accountId: account.id, householdId: household.id, securityId: security.id,
    activityType: 'merger', tradeDate: '2026-03-02', quantity: '10', amount: null, currency: 'USD',
    cashComponent: '3', description: 'merger', importBatch: 'seed', sourceRowFingerprint: 'fp-merger',
  } as never);

  const usdToCad = async (amount: Decimal) => amount.times('1.4');
  const [{ acbInput }] = await loadAcbFeed([account.id], '2026-12-31', usdToCad);

  assert.equal(acbInput[0].currency, 'CAD');
  assert.equal(acbInput[0].cashComponent, 4.2);
});
