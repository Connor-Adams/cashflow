import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseOptionContract } from './optionContract';

test('reads type, underlying, expiry and strike from a broker description', () => {
  assert.deepEqual(parseOptionContract('CALL .ABC 01/17/25 12.50 ABC MINING INC WE ACTED AS AGENT'), {
    key: 'CALL|ABC|2025-01-17|12.5',
    label: 'CALL ABC 2025-01-17 12.5',
  });
});

test('the same contract gets the same key however the numbers are written', () => {
  const key = parseOptionContract('PUT XYZ 1/17/2025 40')?.key;
  assert.equal(key, 'PUT|XYZ|2025-01-17|40');
  assert.equal(parseOptionContract('put  XYZ 01/17/25 40.00 XYZ CORP')?.key, key);
});

test('type, expiry and strike each make a different contract', () => {
  const keys = ['CALL ABC 01/17/25 10', 'PUT ABC 01/17/25 10', 'CALL ABC 02/21/25 10', 'CALL ABC 01/17/25 12']
    .map((d) => parseOptionContract(d)?.key);
  assert.equal(new Set(keys).size, 4);
});

test('anything that does not name a full contract is not one', () => {
  for (const d of [null, '', 'ABC MINING INC', 'CALL ABC 01/17/25', 'CALL ABC 13/45/25 10', 'CALLISTO INC 01/17/25 10']) {
    assert.equal(parseOptionContract(d), null, String(d));
  }
});
