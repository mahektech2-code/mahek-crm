import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mustUpdate } from './update-gate';

test('an older app must update', () => {
  assert.equal(mustUpdate('1.8.3', '1.9.0'), true);
  assert.equal(mustUpdate('1.9', '1.9.1'), true);
});

test('the same or a newer app goes through', () => {
  assert.equal(mustUpdate('1.9.0', '1.9.0'), false);
  assert.equal(mustUpdate('1.10.0', '1.9.0'), false);
  assert.equal(mustUpdate('2.0', '1.9.9'), false);
});

test('nothing it cannot read ever locks a phone', () => {
  assert.equal(mustUpdate('1.8.0', ''), false);
  assert.equal(mustUpdate('1.8.0', 'next release'), false);
  assert.equal(mustUpdate(null, '1.9.0'), false);
});

test('a build label reads as its leading numbers', () => {
  assert.equal(mustUpdate('1.8.0 (38) · abc12345', '1.9.0'), true);
});
