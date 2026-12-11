import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  dayHoursLimit,
  defaultNights,
  settle,
  tourOn,
  tourRouteLabel,
  type TourRowFacts,
} from './tour';

const row = (over: Partial<TourRowFacts> = {}): TourRowFacts => ({
  id: 'tour_1',
  startDate: '2026-12-12',
  endDate: '2026-12-14',
  endedOn: null,
  state: 'Approved',
  cities: JSON.stringify(['Wardha', 'Amravati', 'Akola']),
  nights: JSON.stringify([
    { date: '2026-12-12', city: 'Wardha' },
    { date: '2026-12-13', city: 'Amravati' },
  ]),
  advancePaise: 500_000,
  estimatedCostPaise: 600_000,
  travelMode: 'public_transport',
  ...over,
});

test('an approved tour covers its dates, with the day counted', () => {
  const t = tourOn([row()], '2026-12-13');
  assert.ok(t);
  assert.equal(t.dayIndex, 2);
  assert.equal(t.dayCount, 3);
  assert.equal(t.cityToday, 'Amravati');
  assert.equal(t.lastNight, 'Wardha');
  assert.equal(t.tonight, 'Amravati');
  assert.equal(t.nextCity, 'Akola');
  assert.equal(t.isLastDay, false);
  assert.equal(t.advancePaise, 500_000);
});

test('outside the dates there is no tour', () => {
  assert.equal(tourOn([row()], '2026-12-11'), null);
  assert.equal(tourOn([row()], '2026-12-15'), null);
});

test('a tour that is only asked for is not a tour', () => {
  assert.equal(tourOn([row({ state: 'Pending' })], '2026-12-13'), null);
  assert.equal(tourOn([row({ state: 'Rejected' })], '2026-12-13'), null);
});

test('back home early: the tour stops covering the day after', () => {
  const r = row({ endedOn: '2026-12-13' });
  const t = tourOn([r], '2026-12-13');
  assert.ok(t);
  assert.equal(t.isLastDay, true);
  assert.equal(t.tonight, null);
  assert.equal(tourOn([r], '2026-12-14'), null);
});

test('on the last day tonight is home', () => {
  const t = tourOn([row()], '2026-12-14');
  assert.ok(t);
  assert.equal(t.isLastDay, true);
  assert.equal(t.tonight, null);
  assert.equal(t.nextCity, null);
});

test('two overlapping tours: the later start is the newer plan', () => {
  const t = tourOn([row(), row({ id: 'tour_2', startDate: '2026-12-13', endDate: '2026-12-20' })], '2026-12-13');
  assert.equal(t?.id, 'tour_2');
});

test('nights default to the next day’s town, every night but the last', () => {
  assert.deepEqual(defaultNights('2026-12-12', '2026-12-14', ['Wardha', 'Amravati', 'Akola']), [
    { date: '2026-12-12', city: 'Amravati' },
    { date: '2026-12-13', city: 'Akola' },
  ]);
  assert.deepEqual(defaultNights('2026-12-12', '2026-12-12', ['Wardha']), []);
  /* Two towns over four days: two and two. */
  assert.deepEqual(
    defaultNights('2026-12-12', '2026-12-15', ['Wardha', 'Amravati']).map((n) => n.city),
    ['Wardha', 'Amravati', 'Amravati'],
  );
});

test('a broken nights column falls back to the towns rather than throwing', () => {
  const t = tourOn([row({ nights: 'not json' })], '2026-12-13');
  assert.equal(t?.tonight, 'Akola');
});

test('the hour limit: 30 on a tour day, 16 otherwise, never below the ordinary one', () => {
  assert.equal(dayHoursLimit({ onTour: false, serviceHours: 16, tourHours: 30 }), 16);
  assert.equal(dayHoursLimit({ onTour: true, serviceHours: 16, tourHours: 30 }), 30);
  assert.equal(dayHoursLimit({ onTour: true, serviceHours: 16, tourHours: 8 }), 16);
  assert.equal(dayHoursLimit({ onTour: false, serviceHours: 0, tourHours: 30 }), 1);
});

test('the route label and the date arithmetic', () => {
  const t = tourOn([row()], '2026-12-13')!;
  assert.equal(tourRouteLabel(t), 'Amravati');
  /* With no nights said, tonight is tomorrow's town. */
  const first = tourOn([row({ nights: '[]' })], '2026-12-12')!;
  assert.equal(tourRouteLabel(first), 'Wardha → Amravati');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('settling the advance, in paise', () => {
  assert.deepEqual(settle(639_000, 500_000), { kind: 'company_owes', paise: 139_000 });
  assert.deepEqual(settle(300_000, 500_000), { kind: 'return', paise: 200_000 });
  assert.deepEqual(settle(0, null), { kind: 'square', paise: 0 });
});
