// backend/src/summary/periodInsight.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeOwedBack, realCostOf, type OwedBackRow } from './periodInsight';

function row(o: Partial<OwedBackRow>): OwedBackRow {
  return { id: 1, currency: 'CAD', amount: '-100.00', partnerShareAmount: null, ...o };
}

test('computeOwedBack sums partner share for shared spend', () => {
  const out = computeOwedBack(
    [row({ id: 1, amount: '-100.00', partnerShareAmount: '-40.00' })],
    new Map(),
  );
  assert.equal(out.get('CAD')?.partnerShare, 40);
  assert.equal(out.get('CAD')?.reimbursable, 0);
  assert.equal(out.get('CAD')?.owedBack, 40);
});

test('computeOwedBack sums reimbursable claims', () => {
  const out = computeOwedBack(
    [row({ id: 7, amount: '-100.00' })],
    new Map([[7, 60]]),
  );
  assert.equal(out.get('CAD')?.reimbursable, 60);
  assert.equal(out.get('CAD')?.owedBack, 60);
});

test('computeOwedBack dedups: reimbursable wins, partner share ignored on same txn', () => {
  const out = computeOwedBack(
    [row({ id: 9, amount: '-100.00', partnerShareAmount: '-40.00' })],
    new Map([[9, 70]]),
  );
  assert.equal(out.get('CAD')?.reimbursable, 70);
  assert.equal(out.get('CAD')?.partnerShare, 0);
  assert.equal(out.get('CAD')?.owedBack, 70);
});

test('computeOwedBack splits by currency', () => {
  const out = computeOwedBack(
    [
      row({ id: 1, currency: 'CAD', partnerShareAmount: '-10.00' }),
      row({ id: 2, currency: 'USD', partnerShareAmount: '-5.00' }),
    ],
    new Map(),
  );
  assert.equal(out.get('CAD')?.owedBack, 10);
  assert.equal(out.get('USD')?.owedBack, 5);
});

test('realCostOf satisfies the identity netSpend = realCost + owedBack', () => {
  assert.equal(realCostOf(10_000, 4_000), 6_000);
  assert.equal(realCostOf(10_000, 4_000) + 4_000, 10_000);
});

import { computePeerLending } from './periodInsight';

const lender = { isPartner: false, loanDefault: false };
const lent = (over: Partial<Parameters<typeof computePeerLending>[0][number]>) => ({
  id: 1, currency: 'CAD', amount: '-500.0000', counterpartyContactId: 1, counterpartyRole: null, merchantRaw: 'E-TRANSFER SENT PAT', ...over,
});

test('computePeerLending splits tagged loans and repayments per currency', () => {
  const out = computePeerLending(
    [
      lent({ id: 1, counterpartyRole: 'loan' }),
      lent({ id: 2, amount: '200.0000', counterpartyRole: 'repayment' }),
      lent({ id: 3, amount: '-50.0000', currency: 'USD', counterpartyContactId: 2, counterpartyRole: 'loan' }),
    ],
    new Map([[1, lender], [2, lender]]),
  );
  assert.deepEqual(out.get('CAD'), { lent: 500, received: 200 });
  assert.deepEqual(out.get('USD'), { lent: 50, received: 0 });
});

// The owner's company and a client are contacts too: moving money to the one and
// being paid by the other read as "Lent out" and "Received back".
test('computePeerLending ignores contact rows nobody tagged as lending', () => {
  const out = computePeerLending(
    [
      lent({ id: 1, amount: '-9000.0000' }),
      lent({ id: 2, amount: '7000.0000' }),
      lent({ id: 3, counterpartyRole: 'purchase' }),
      lent({ id: 4, counterpartyRole: 'rent' }),
      lent({ id: 5, counterpartyContactId: null, counterpartyRole: 'loan' }),
      lent({ id: 6, amount: '0', counterpartyRole: 'loan' }),
    ],
    new Map([[1, lender]]),
  );
  assert.equal(out.size, 0);
});

test('computePeerLending reads untagged rows as lending for a contact marked so, as the People ledger does', () => {
  const out = computePeerLending(
    [lent({ id: 1 }), lent({ id: 2, amount: '120.0000' }), lent({ id: 3, counterpartyRole: 'gift' })],
    new Map([[1, { isPartner: false, loanDefault: true }]]),
  );
  assert.deepEqual(out.get('CAD'), { lent: 500, received: 120 });
});

test('computePeerLending excludes partner contacts', () => {
  const out = computePeerLending(
    [lent({ counterpartyContactId: 7, counterpartyRole: 'loan' })],
    new Map([[7, { isPartner: true, loanDefault: true }]]),
  );
  assert.equal(out.size, 0);
});

test('computePeerLending drops both legs of a cancelled e-transfer', () => {
  const out = computePeerLending(
    [
      lent({ id: 1, counterpartyRole: 'loan', merchantRaw: 'E-TRANSFER SENT PAT ABC123' }),
      lent({ id: 2, amount: '500.0000', counterpartyRole: 'loan', merchantRaw: 'E-TRANSFER CANCEL PAT ABC123' }),
    ],
    new Map([[1, lender]]),
  );
  assert.equal(out.size, 0);
});

test('computeOwedBack ignores a partner share left on a row tagged as a loan', () => {
  const out = computeOwedBack(
    [row({ id: 1, amount: '-100.00', partnerShareAmount: '-50.00', txnType: 'purchase', counterpartyRole: 'loan' })],
    new Map(),
  );
  assert.equal(out.get('CAD')?.owedBack, 0);
});

test('computeOwedBack: a fully refunded shared purchase nets owedBack to 0 (sign kept)', () => {
  // −100 shared purchase (partner owes 50), then the full +100 refund carrying
  // a +50 partner share. netSpend for the window is 0, so realCost must be 0.
  const out = computeOwedBack(
    [
      row({ id: 1, amount: '-100.00', partnerShareAmount: '-50.00', txnType: 'purchase' }),
      row({ id: 2, amount: '100.00', partnerShareAmount: '50.00', txnType: 'refund' }),
    ],
    new Map(),
  );
  assert.equal(out.get('CAD')?.partnerShare, 0);
  assert.equal(out.get('CAD')?.owedBack, 0);
  assert.equal(realCostOf(0, out.get('CAD')?.owedBack ?? 0), 0);
});

test('computeOwedBack: partner shares on rows outside netSpend (transfer/payment/skip) are ignored', () => {
  const out = computeOwedBack(
    [
      row({ id: 1, amount: '-100.00', partnerShareAmount: '-50.00', txnType: 'purchase' }),
      row({ id: 2, amount: '-400.00', partnerShareAmount: '-200.00', txnType: 'transfer' }),
      row({ id: 3, amount: '-300.00', partnerShareAmount: '-150.00', txnType: 'payment' }),
      row({
        id: 4,
        amount: '80.00',
        partnerShareAmount: '40.00',
        txnType: 'unknown',
        merchantRaw: 'DEPOSIT FROM MOM',
      }),
    ],
    new Map(),
  );
  assert.equal(out.get('CAD')?.partnerShare, 50);
  assert.equal(out.get('CAD')?.owedBack, 50);
});
