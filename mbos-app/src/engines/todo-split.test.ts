import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedBy, doFirst, dueText, isTask, tabFor, todoCategory, closedMessage } from './todo-split';

const t = (sourceType: string | null, dueDate = '2026-12-25', extra: object = {}) => ({
  sourceType,
  sourceId: null as string | null,
  dueDate,
  ...extra,
});

test('what a person gave him, and anything unrecorded or unknown, stays a task', () => {
  assert.equal(isTask(t(null)), true);
  assert.equal(isTask(t('campaign')), true);
  assert.equal(isTask(t('manual')), true);
  assert.equal(isTask(t('something_new')), true);
  assert.equal(isTask(t('constructor')), true);
  assert.equal(isTask(t('reorder', '2026-12-25', { campaignId: 'c1' })), true);
});

test('automatic work is sorted by kind', () => {
  assert.equal(todoCategory(t('reorder')), 'order');
  assert.equal(todoCategory(t('cheque_bounced')), 'payment');
  assert.equal(todoCategory(t('visit_follow_up')), 'visit');
  assert.equal(todoCategory(t('lead_validation')), 'call');
  assert.equal(todoCategory({ sourceType: 'lead_nurture', sourceId: 'sample_late:s1' }), 'sample');
  assert.equal(todoCategory({ sourceType: 'lead_nurture', sourceId: 'lead_won:x' }), 'call');
});

test('a customer has no sample tab and a lead has no payment or order tab', () => {
  assert.equal(tabFor('sample', 'customer'), 'call');
  assert.equal(tabFor('sample', 'lead'), 'sample');
  assert.equal(tabFor('order', 'lead'), 'call');
  assert.equal(tabFor('payment', 'customer'), 'payment');
});

test('do these first: longest late first, money before the rest, nothing ahead', () => {
  const picked = doFirst(
    [
      t('visit_follow_up', '2026-12-25'),
      t('cheque_bounced', '2026-12-25'),
      t('lead_validation', '2026-12-23'),
      t('reorder', '2026-12-30'),
      t(null, '2026-12-01'),
    ],
    '2026-12-25',
  );
  assert.deepEqual(picked.map((p) => p.sourceType), ['lead_validation', 'cheque_bounced', 'visit_follow_up']);
});

test('saved work closes only what it answers', () => {
  const today = '2026-12-25';
  assert.equal(closedBy('order', t('reorder', '2027-01-10'), today), true);
  assert.equal(closedBy('order', t('cheque_bounced'), today), false);
  assert.equal(closedBy('payment', t('cheque_bounced'), today), true);
  assert.equal(closedBy('visit', t('visit_follow_up', today), today), true);
  assert.equal(closedBy('visit', t('visit_follow_up', '2026-12-30'), today), false);
  assert.equal(closedBy('order', t(null), today), false);
  assert.equal(closedBy('order', t('reorder', today, { campaignId: 'c' }), today), false);
});

test('due is said in words', () => {
  assert.equal(dueText('2026-12-23', '2026-12-25').text, '2 days late');
  assert.equal(dueText('2026-12-25', '2026-12-25').text, 'Today');
  assert.equal(dueText('2026-12-26', '2026-12-25').text, 'Tomorrow');
});

test('a save says how many follow-ups it closed, and nothing when none', () => {
  assert.equal(closedMessage(0), null);
  assert.equal(closedMessage(1), 'Follow-up closed');
  assert.equal(closedMessage(3), '3 follow-ups closed');
});
