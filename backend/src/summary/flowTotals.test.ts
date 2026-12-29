import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowTotalsByCurrency, type FlowTotalsRow } from './flowTotals';

const row = (over: Partial<FlowTotalsRow>): FlowTotalsRow => ({
  currency: 'CAD',
  amount: '-100.00',
  businessAmount: '-100.00',
  txnType: 'purchase',
  counterpartyRole: null,
  merchantRaw: 'CORNER STORE',
  merchantClean: 'Corner Store',
  finalCategory: null,
  'account.accountType': 'checking',
  ...over,
});

test('only real spend and money back count, for the business part too', () => {
  const totals = flowTotalsByCurrency([
    row({}),
    row({ amount: '-30.00', businessAmount: '-15.00', txnType: 'fee' }),
    row({ amount: '20.00', businessAmount: '20.00', txnType: 'refund' }),
    // None of these is consumption.
    row({ amount: '-900.00', businessAmount: '-900.00', txnType: 'transfer' }),
    row({ amount: '-800.00', businessAmount: '-800.00', txnType: 'payment' }),
    row({ amount: '-700.00', businessAmount: '-700.00', 'account.accountType': 'investment' }),
    row({ amount: '-600.00', businessAmount: '-600.00', counterpartyRole: 'loan' }),
    row({ amount: '5000.00', businessAmount: '5000.00', txnType: 'income' }),
    row({ amount: '400.00', businessAmount: '400.00', txnType: 'unknown' }),
  ]);
  assert.deepEqual(totals.get('CAD'), { spend: 130, credits: 20, business: -95 });
});

test('currencies stay apart, and one with no spend is still listed', () => {
  const totals = flowTotalsByCurrency([
    row({}),
    row({ currency: 'usd ', amount: '-10.00', businessAmount: '0' }),
    row({ currency: 'EUR', txnType: 'transfer' }),
    row({ currency: '' }),
  ]);
  assert.deepEqual([...totals.keys()].sort(), ['CAD', 'EUR', 'USD']);
  assert.deepEqual(totals.get('USD'), { spend: 10, credits: 0, business: 0 });
  assert.deepEqual(totals.get('EUR'), { spend: 0, credits: 0, business: 0 });
});

test('thousands of small rows do not drift', () => {
  const totals = flowTotalsByCurrency(Array.from({ length: 3000 }, () => row({ amount: '-0.10', businessAmount: '-0.10' })));
  assert.deepEqual(totals.get('CAD'), { spend: 300, credits: 0, business: -300 });
});
