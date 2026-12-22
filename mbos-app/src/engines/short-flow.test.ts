import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flowForLead, returnedNote, SHORT_STEPS, shortFlow } from './short-flow';

const base = { salesType: 'direct', verifiedAt: null } as const;

test('the six steps read in the prototype order', () => {
  assert.equal(shortFlow({ ...base, stage: 'suspect' })?.step, 0);
  assert.equal(shortFlow({ ...base, stage: 'new' })?.label, 'Suspect');
  assert.equal(shortFlow({ ...base, stage: 'prospect' })?.phase, 'pending');
  assert.equal(shortFlow({ ...base, stage: 'prospect', returnedNote: 'Wrong brand' })?.phase, 'returned');
  assert.equal(shortFlow({ ...base, stage: 'prospect', verifiedAt: 1 })?.label, 'Qualified');
  assert.equal(shortFlow({ ...base, stage: 'qualification', verifiedAt: 1 })?.label, 'Qualified');
  assert.equal(shortFlow({ ...base, stage: 'qualification', verifiedAt: 1, orderOpen: true })?.phase, 'ordered');
  assert.equal(shortFlow({ ...base, stage: 'qualification', isCustomer: true })?.step, SHORT_STEPS.length);
});

test('sample and negotiation are activities, not steps', () => {
  for (const stage of ['sample_trial', 'sample_review', 'negotiation'] as const) {
    assert.equal(shortFlow({ ...base, stage })?.label, 'Qualified');
  }
});

test('an unverified Qualification still waits on the manager, one already reviewed does not', () => {
  assert.equal(shortFlow({ ...base, stage: 'qualification' })?.phase, 'pending');
  assert.equal(shortFlow({ ...base, stage: 'qualification', qualificationReview: 'verified' })?.phase, 'qualified');
});

test('a distributor, a lost lead and a parked lead keep their own screens', () => {
  assert.equal(shortFlow({ ...base, salesType: 'distributor', stage: 'prospect' }), null);
  assert.equal(shortFlow({ ...base, stage: 'lost' }), null);
  assert.equal(shortFlow({ ...base, stage: 'on_hold' }), null);
});

test('an order the office counts makes the lead a customer', () => {
  assert.equal(flowForLead({ salesType: 'direct', hasOrder: 1 }, 'qualification')?.phase, 'customer');
});

test('a converted lead waits for Submit, and a returned one for Resubmit', () => {
  assert.equal(shortFlow({ ...base, stage: 'prospect', submitHeld: true })?.phase, 'draft');
  assert.equal(shortFlow({ ...base, stage: 'prospect', submitHeld: true, returned: true })?.phase, 'returned');
  assert.equal(shortFlow({ ...base, stage: 'prospect', submitHeld: true, verifiedAt: 1 })?.phase, 'qualified');
  assert.equal(shortFlow({ ...base, salesType: 'distributor', stage: 'prospect', submitHeld: true }), null);
});

test('a returned note stands until the lead is resubmitted', () => {
  const calls = [{ calledAt: 10, verdict: 'pending', verdictReason: 'Wrong brand' }];
  assert.equal(returnedNote(calls, null), 'Wrong brand');
  assert.equal(returnedNote(calls, 11), null);
  assert.equal(returnedNote([...calls, { calledAt: 12, verdict: 'confirmed', verdictReason: null }], null), null);
});
