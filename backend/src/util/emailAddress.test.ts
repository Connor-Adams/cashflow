import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEmailAddress } from './emailAddress';

test('isEmailAddress accepts an address and refuses what is not one', () => {
  assert.equal(isEmailAddress('sam@example.com'), true);
  assert.equal(isEmailAddress('sam.lee+tag@mail.example.co.uk'), true);
  for (const bad of ['', 'sam', 'sam@example', 'sam@@example.com', 'sam lee@example.com']) {
    assert.equal(isEmailAddress(bad), false, bad);
  }
});

test('isEmailAddress refuses an overlong value without scanning it', () => {
  const started = performance.now();
  assert.equal(isEmailAddress(`a@${'a.'.repeat(200_000)}@`), false);
  assert.ok(performance.now() - started < 100);
});
