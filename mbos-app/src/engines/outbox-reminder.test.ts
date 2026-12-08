import test from 'node:test';
import assert from 'node:assert/strict';
import { nextReminderAt } from './outbox-reminder';

const H = 3_600_000;
const T = 1_800_000_000_000;

test('the first reminder is the step after the oldest record was saved', () => {
  assert.equal(nextReminderAt(T, T + 10 * 60_000, 4 * H), T + 4 * H);
});

test('past the first, it lands on the next whole step, never pushed out by a reschedule', () => {
  assert.equal(nextReminderAt(T, T + 4 * H, 4 * H), T + 8 * H);
  assert.equal(nextReminderAt(T, T + 7 * H + 59 * 60_000, 4 * H), T + 8 * H);
  assert.equal(nextReminderAt(T, T + 9 * H, 4 * H), T + 12 * H);
});

test('it is always in the future', () => {
  for (const ago of [0, 1, 4 * H - 1, 4 * H, 100 * H]) assert.ok(nextReminderAt(T - ago, T, 4 * H) > T);
});
