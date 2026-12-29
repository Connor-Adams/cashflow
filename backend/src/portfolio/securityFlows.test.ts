/** Trades as money in or out of the measured portfolio. Pure: no database. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { InvestmentActivity } from '../models/InvestmentActivity';
import { securityFlowCad } from './securityFlows';

function flow(activityType: string, amount: string | null, fees: string | null, unitsMoved = 0): number {
  const activity = { activityType, amount, fees, currency: 'CAD' } as unknown as InvestmentActivity;
  return securityFlowCad(activity, {
    unitsMoved,
    toCad: (value) => value,
    marketValueCad: (units) => units * 100,
    dividendRecorded: false,
  });
}

test('buy: the flow is the cash paid, with the commission counted once', () => {
  assert.equal(flow('buy', '-1005.0000', '5.0000', 10), 1005);
  assert.equal(flow('buy', '-1000.0000', null, 10), 1000);
});

test('sell: the flow is the cash received, with the commission counted once', () => {
  assert.equal(flow('sell', '1295.0000', '5.0000', -10), -1295);
  assert.equal(flow('sell', '1300.0000', null, -10), -1300);
});

test('a sale stored gross with its fee as a separate row nets to the cash received', () => {
  assert.equal(flow('sell', '120.0000', null, -2) + flow('fee', '-1.0000', null), -119);
});

test('a trade with no amount falls back to the market value of its units', () => {
  assert.equal(flow('buy', null, null, 10), 1000);
  assert.equal(flow('sell', null, null, -10), -1000);
});
