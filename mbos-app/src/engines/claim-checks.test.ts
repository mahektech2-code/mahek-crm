import test from 'node:test';
import assert from 'node:assert/strict';

import { chipFromRead, claimChecks, claimRemarks, dayRefusal, routeLine, travelOnDay, type LegDistance } from './claim-checks';
import type { ClaimPreview } from './claim-preview';

const leg = (p: Partial<LegDistance>): LegDistance => ({
  startedAt: null,
  endedAt: null,
  manualMetres: null,
  odometerStartKm: null,
  odometerEndKm: null,
  claimExcluded: 0,
  ...p,
});

const within: ClaimPreview = {
  eligiblePaise: 124000,
  excessPaise: 0,
  unpriced: false,
  line: '',
  proofRequired: false,
  remainingBeforePaise: null,
  remainingAfterPaise: null,
  tripStandsAsProof: false,
};

test('no amount, no policy, no trip: nothing is ticked', () => {
  const c = claimChecks({ chip: 'fuel', amountPaise: 0, day: '2026-12-15', billNumber: null, standing: [], travel: { trip: false, km: null }, preview: null, refusal: null });
  assert.deepEqual(c, []);
});

test('the three lines the design draws, all passing', () => {
  const c = claimChecks({
    chip: 'fuel',
    amountPaise: 124000,
    day: '2026-12-15',
    billNumber: null,
    standing: [{ id: 'a', spentOn: '2026-12-14', amountPaise: 124000, billNumber: null }],
    travel: { trip: true, km: 62 },
    preview: within,
    refusal: null,
  });
  assert.deepEqual(
    c.map((x) => [x.tone, x.text]),
    [
      ['ok', 'Not claimed before'],
      ['ok', 'Matches your travel on 15 Dec · 62 km'],
      ['ok', 'Within your fuel allowance'],
    ],
  );
});

test('the same amount on the same day, or the same bill number, is a warning', () => {
  const same = claimChecks({ chip: 'food', amountPaise: 30000, day: '2026-12-15', billNumber: null, standing: [{ id: 'a', spentOn: '2026-12-15', amountPaise: 30000, billNumber: null }], travel: null, preview: null, refusal: null });
  assert.equal(same[0]!.tone, 'warn');
  assert.match(same[0]!.text, /already claimed ₹300 on 15 Dec/);
  const bill = claimChecks({ chip: 'food', amountPaise: 1, day: '2026-12-16', billNumber: 'B-77', standing: [{ id: 'a', spentOn: '2026-12-01', amountPaise: 999, billNumber: 'b-77 ' }], travel: null, preview: null, refusal: null });
  assert.equal(bill[0]!.tone, 'warn');
});

test('travel is drawn only for fuel and travel, and only on a day with a trip', () => {
  const base = { amountPaise: 100, day: '2026-12-15', billNumber: null, standing: [], preview: null, refusal: null };
  assert.ok(!claimChecks({ ...base, chip: 'food', travel: { trip: true, km: 10 } }).some((c) => c.key === 'travel'));
  assert.ok(!claimChecks({ ...base, chip: 'fuel', travel: { trip: false, km: null } }).some((c) => c.key === 'travel'));
  const noKm = claimChecks({ ...base, chip: 'travel', travel: { trip: true, km: null } }).find((c) => c.key === 'travel');
  assert.equal(noKm?.text, 'Matches your travel on 15 Dec');
});

test('over the allowance says by how much; an unpriced hotel night is not drawn', () => {
  const over = claimChecks({ chip: 'local', amountPaise: 50000, day: '2026-12-15', billNumber: null, standing: [], travel: null, preview: { ...within, eligiblePaise: 30000, excessPaise: 20000 }, refusal: null });
  assert.deepEqual(over.find((c) => c.key === 'allowance'), { key: 'allowance', tone: 'warn', text: '₹200 over your local travel allowance. Your manager decides' });
  const hotel = claimChecks({ chip: 'hotel', amountPaise: 150000, day: '2026-12-15', billNumber: null, standing: [], travel: null, preview: { ...within, eligiblePaise: 0, excessPaise: 150000 }, refusal: null });
  assert.ok(!hotel.some((c) => c.key === 'allowance'));
});

test('a refused day is a danger line', () => {
  assert.equal(dayRefusal('2026-10-01', '2026-12-17', '2026-11-17', 30), 'Older than 30 days. You cannot claim it');
  assert.equal(dayRefusal('2026-12-18', '2026-12-17', '2026-11-17', 30), 'That day has not come yet');
  assert.equal(dayRefusal('2026-12-15', '2026-12-17', '2026-11-17', 30), null);
});

test('travel km: the engine first, else meters and typed distance, skipping covered legs', () => {
  assert.deepEqual(travelOnDay([], 5000), { trip: false, km: null });
  assert.deepEqual(travelOnDay([leg({ odometerStartKm: 100, odometerEndKm: 162 })], 62400), { trip: true, km: 62 });
  assert.deepEqual(
    travelOnDay([leg({ odometerStartKm: 100, odometerEndKm: 140 }), leg({ manualMetres: 5000 }), leg({ manualMetres: 9000, claimExcluded: 1 })], null),
    { trip: true, km: 45 },
  );
  assert.deepEqual(travelOnDay([leg({ startedAt: 1, endedAt: 2 })], null), { trip: true, km: null });
});

test('words', () => {
  assert.equal(routeLine('Santosh Patil'), 'Santosh checks, then HR. Paid back with your salary.');
  assert.equal(routeLine(null), 'Your manager checks, then HR. Paid back with your salary.');
  assert.equal(claimRemarks('fuel', { merchant: 'HP petrol pump', place: 'Bhiwandi' }), 'Fuel · HP petrol pump · Bhiwandi');
  assert.equal(chipFromRead('hotel'), 'hotel');
  assert.equal(chipFromRead('lodging'), null);
});
