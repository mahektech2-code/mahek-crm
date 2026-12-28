import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { watchTrip, type TripWatchState } from './trip-home';

const home = { lat: 20.2961, lng: 85.8245 };
const far = { lat: 21.4669, lng: 83.9812 };
const base = { tourId: 't1', startedAt: 1000, home, homeRadiusM: 150, awayM: 25_000, maxAccuracyM: 100 };
const read = (p: { lat: number; lng: number }, at: number, accuracyM = 20) => ({ ...p, at, accuracyM });

describe('a started tour coming home', () => {
  it('does not end at the door he started from', () => {
    assert.equal(watchTrip({ ...base, state: null, reading: read(home, 2000) }).backAt, null);
  });

  it('ends at the reading that finds him home after being out of town', () => {
    const out = watchTrip({ ...base, state: null, reading: read(far, 2000) });
    assert.equal(out.state.wentAway, true);
    assert.equal(watchTrip({ ...base, state: out.state, reading: read(home, 9000) }).backAt, 9000);
  });

  it('ignores a wide reading, a fake one and another tour’s state', () => {
    const away: TripWatchState = { tourId: 't1', wentAway: true };
    assert.equal(watchTrip({ ...base, state: away, reading: read(home, 3000, 900) }).backAt, null);
    assert.equal(watchTrip({ ...base, state: away, reading: { ...read(home, 3000), mocked: true } }).backAt, null);
    assert.equal(watchTrip({ ...base, tourId: 't2', state: away, reading: read(home, 3000) }).backAt, null);
  });
});
