import test from 'node:test';
import assert from 'node:assert/strict';
import { D } from '../util/decimal';
import { ratesFor } from './brackets';
import { fhsaRoomAvailable } from './fhsa';

const opening = (fhsaRoom: string, lifetime: string, fhsaRoomKnown?: boolean) => ({
  netCapitalLoss: D('0'), rrspRoom: D('0'), nonCapLoss: D('0'), instalmentsPaid: D('0'),
  fhsaLifetimeContributions: D(lifetime), fhsaRoom: D(fhsaRoom), fhsaRoomKnown,
});
const room = (...args: Parameters<typeof opening>) =>
  fhsaRoomAvailable(opening(...args), ratesFor(2026)).toNumber();

test('room on record is used, including a zero', () => {
  assert.equal(room('16000', '8000', true), 16000);
  assert.equal(room('0', '16000', true), 0);
});

test('with none on record the year gets the annual limit, within the lifetime cap', () => {
  assert.equal(room('0', '0'), 8000);
  assert.equal(room('0', '35000'), 5000);
  assert.equal(room('0', '40000'), 0);
});
