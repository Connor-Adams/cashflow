import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storedTxnTypeEvidence, taggedTxnType } from './storedTxnType';
import type { Signal } from './types';

type Row = Parameters<typeof storedTxnTypeEvidence>[0];
const row = (over: Partial<Row> = {}): Row => ({
  txnType: 'purchase',
  linkedTransactionId: null,
  counterpartyRole: null,
  amount: '-400.00',
  ...over,
});
const statement = (txnType: 'purchase' | 'refund'): Signal => ({
  source: 'statement', confidence: 'high', fields: { txnType },
});

test('a loan or repayment tag vouches for transfer, whatever was guessed before', () => {
  for (const txnType of ['purchase', 'unknown', 'transfer', 'income']) {
    assert.equal(storedTxnTypeEvidence(row({ txnType, counterpartyRole: 'loan' }), []), 'transfer', txnType);
    assert.equal(
      storedTxnTypeEvidence(row({ txnType, counterpartyRole: 'repayment', amount: '400.00' }), []),
      'transfer',
      txnType,
    );
  }
});

test('a loan tag wins over what the statement printed', () => {
  assert.equal(storedTxnTypeEvidence(row({ counterpartyRole: 'loan' }), [statement('purchase')]), 'transfer');
});

test('money sent to a person for goods, rent or a gift is a purchase', () => {
  for (const counterpartyRole of ['purchase', 'rent', 'gift']) {
    assert.equal(taggedTxnType(row({ txnType: 'transfer', counterpartyRole })), 'purchase', counterpartyRole);
  }
});

test('a purchase tag says nothing about money coming in', () => {
  assert.equal(taggedTxnType(row({ txnType: 'unknown', counterpartyRole: 'purchase', amount: '400.00' })), null);
});

test('the tags that do not settle spend or transfer say nothing', () => {
  for (const counterpartyRole of [null, 'business', 'self', 'loc_interest']) {
    assert.equal(taggedTxnType(row({ txnType: 'fee', counterpartyRole })), null, String(counterpartyRole));
  }
});

test('an untagged, unlinked transfer still falls back to the statement', () => {
  assert.equal(storedTxnTypeEvidence(row({ txnType: 'transfer' }), []), null);
  assert.equal(storedTxnTypeEvidence(row({ txnType: 'transfer' }), [statement('purchase')]), 'purchase');
  assert.equal(storedTxnTypeEvidence(row({ txnType: 'transfer', linkedTransactionId: 7 }), []), 'transfer');
  assert.equal(storedTxnTypeEvidence(row({ txnType: 'refund', amount: '30.00' }), []), 'refund');
});
