import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchHome, type WatchSettings, type WatchState } from './home-watch';

const HOME = { lat: 21.1, lng: 79.0 };
const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 29, 3, 30);
const S: WatchSettings = {
  radiusM: 150,
  maxAccuracyM: 100,
  leaveConfirm: 2,
  notLeftMs: 30 * MIN,
  backMs: 15 * MIN,
  autoCloseMs: 60 * MIN,
};
const at = (m: number) => T0 + m * MIN;
const reading = (m: number, northM: number, extra: { mocked?: boolean; accuracyM?: number | null } = {}) => ({
  lat: HOME.lat + northM / 111_195,
  lng: HOME.lng,
  accuracyM: extra.accuracyM === undefined ? 10 : extra.accuracyM,
  at: at(m),
  mocked: extra.mocked ?? false,
});

/** Feed readings minute by minute and collect every action. */
function run(points: [number, number][], opts: { visitOpen?: boolean; settings?: Partial<WatchSettings> } = {}) {
  let state: WatchState | null = null;
  const actions: { m: number; kind: string; closeAt?: number }[] = [];
  for (const [m, north] of points) {
    const out = watchHome({
      state,
      sessionInAt: at(0),
      home: HOME,
      reading: reading(m, north),
      nowMs: at(m),
      visitOpen: opts.visitOpen ?? false,
      settings: { ...S, ...opts.settings },
    });
    state = out.state;
    for (const a of out.actions) actions.push({ m, kind: a.kind, closeAt: a.kind === 'close' ? a.closeAt : undefined });
  }
  return { state, actions };
}

const range = (from: number, to: number, north: number): [number, number][] =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, north] as [number, number]);

test('still at home 30 minutes after punching in: asked once', () => {
  const { actions } = run(range(0, 60, 20));
  assert.deepEqual(actions.map((a) => [a.m, a.kind]), [[30, 'not-left']]);
});

test('never closed before he has left, however long', () => {
  const { actions } = run(range(0, 300, 20));
  assert.ok(!actions.some((a) => a.kind === 'close'));
});

test('back home: reminded at 15 minutes, closed at 60, at the minute he got back', () => {
  const { actions } = run([...range(0, 5, 20), ...range(6, 200, 8000), ...range(201, 270, 20)]);
  assert.deepEqual(
    actions.map((a) => [a.m, a.kind]),
    [[216, 'back-home'], [261, 'close']],
  );
  assert.equal(actions.find((a) => a.kind === 'close')?.closeAt, at(201));
});

test('a visit open next door to home is never closed', () => {
  const { actions } = run([...range(0, 5, 20), ...range(6, 200, 8000), ...range(201, 300, 20)], { visitOpen: true });
  assert.ok(!actions.some((a) => a.kind === 'close'));
});

test('one stray reading out is not leaving', () => {
  const { state } = run([...range(0, 10, 20), [11, 600], ...range(12, 20, 20)]);
  assert.equal(state?.left, false);
});

test('fake and wide readings prove nothing', () => {
  let state: WatchState | null = null;
  for (let m = 0; m < 10; m++) {
    const fake = watchHome({ state, sessionInAt: at(0), home: HOME, reading: reading(m, 9000, { mocked: true }), nowMs: at(m), visitOpen: false, settings: S });
    state = fake.state;
    const wide = watchHome({ state, sessionInAt: at(0), home: HOME, reading: reading(m, 9000, { accuracyM: 500 }), nowMs: at(m), visitOpen: false, settings: S });
    state = wide.state;
  }
  assert.equal(state?.left, false);
});

test('a man on the road is never closed', () => {
  const { actions } = run(range(0, 900, 50_000));
  assert.ok(!actions.some((a) => a.kind === 'close' || a.kind === 'back-home'));
});

test('a new punched-in stretch starts afresh', () => {
  const first = run([...range(0, 5, 20), ...range(6, 100, 8000), ...range(101, 170, 20)]);
  assert.equal(first.state?.closed, true);
  const second = watchHome({ state: first.state, sessionInAt: at(200), home: HOME, reading: reading(200, 20), nowMs: at(200), visitOpen: false, settings: S });
  assert.equal(second.state.closed, false);
  assert.equal(second.state.sessionInAt, at(200));
});
