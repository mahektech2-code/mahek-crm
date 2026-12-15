import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOT_RETRIES, bootFailureAdvice, classifyBootFailure, nextBootStep } from './boot-failure';

test('SQLite damage reads as damaged, whatever the wrapper says', () => {
  assert.equal(classifyBootFailure('Call to function NativeDatabase.execAsync has been rejected. → Caused by: database disk image is malformed (code 11 SQLITE_CORRUPT)'), 'damaged');
  assert.equal(classifyBootFailure('file is not a database'), 'damaged');
  assert.equal(classifyBootFailure('SQLITE_NOTADB'), 'damaged');
});

test('a full disk is never mistaken for damage', () => {
  assert.equal(classifyBootFailure('database or disk is full (code 13 SQLITE_FULL)'), 'full');
  assert.equal(classifyBootFailure('ENOSPC: no space left on device'), 'full');
});

test('locks and refused native calls are busy, I/O errors are their own kind', () => {
  assert.equal(classifyBootFailure('database is locked'), 'busy');
  assert.equal(classifyBootFailure('Call to function NativeDatabase.prepareAsync has been rejected. java.lang.NullPointerException'), 'busy');
  assert.equal(classifyBootFailure('disk I/O error (code 10 SQLITE_IOERR)'), 'io');
  assert.equal(classifyBootFailure('no such table: tours'), 'other');
});

test('damage is moved aside straight away, and only once', () => {
  assert.deepEqual(nextBootStep('database disk image is malformed', 0, false), { action: 'quarantine' });
  assert.deepEqual(nextBootStep('database disk image is malformed', 0, true), { action: 'show', kind: 'damaged' });
});

test('a full phone is told at once: retrying or starting fresh cannot help', () => {
  assert.deepEqual(nextBootStep('SQLITE_FULL', 0, false), { action: 'show', kind: 'full' });
});

test('busy and unknown failures retry with a growing pause, then show', () => {
  assert.deepEqual(nextBootStep('database is locked', 0, false), { action: 'retry', afterMs: 1500 });
  assert.deepEqual(nextBootStep('database is locked', 1, false), { action: 'retry', afterMs: 3000 });
  assert.deepEqual(nextBootStep('database is locked', BOOT_RETRIES, false), { action: 'show', kind: 'busy' });
  assert.deepEqual(nextBootStep('no such column: x', BOOT_RETRIES, false), { action: 'show', kind: 'other' });
});

test('an unknown fault is never "repaired" by throwing away a signed-in day', () => {
  for (let a = 0; a <= BOOT_RETRIES + 2; a++) {
    assert.notEqual(nextBootStep('no such table: tours', a, false).action, 'quarantine');
  }
});

test('an I/O error that outlasts the retries is treated as damage, once', () => {
  assert.deepEqual(nextBootStep('disk I/O error', 0, false), { action: 'retry', afterMs: 1500 });
  assert.deepEqual(nextBootStep('disk I/O error', BOOT_RETRIES, false), { action: 'quarantine' });
  assert.deepEqual(nextBootStep('disk I/O error', BOOT_RETRIES, true), { action: 'show', kind: 'io' });
});

test('every kind has words for the salesman', () => {
  for (const k of ['busy', 'damaged', 'io', 'full', 'other'] as const) assert.ok(bootFailureAdvice(k).length > 20);
});
