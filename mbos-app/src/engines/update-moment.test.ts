import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inRollout, releasePlan, remindAtFrom, speedKmh, updateMoment, type Fix, type MomentInput } from './update-moment';

const NOW = Date.parse('2026-11-29T09:40:00+05:30');
const install = { kind: 'install' as const, version: '1.20.0', url: 'https://x/mbos.apk' };

const calm: MomentInput = {
  offer: install,
  now: NOW,
  remindAt: null,
  announceAt: null,
  inRollout: true,
  atShop: false,
  journeyOpen: false,
  screenSafe: true,
  fixes: [],
  movingKmh: 10,
};

/** Fixes heading north at a steady pace, one every 30 s for five minutes. */
function moving(kmh: number): Fix[] {
  const out: Fix[] = [];
  const metresPerFix = (kmh * 1000) / 120;
  for (let i = 0; i <= 10; i++) {
    out.push({ at: NOW - (10 - i) * 30_000, lat: 19.2 + (i * metresPerFix) / 111_195, lng: 73.1 });
  }
  return out;
}

describe('when the update prompt may appear', () => {
  it('shows at a calm moment on Home', () => {
    assert.deepEqual(updateMoment(calm), { show: true });
  });

  it('has nothing to show without an offer', () => {
    assert.deepEqual(updateMoment({ ...calm, offer: null }), { show: false, why: 'nothing' });
  });

  it('holds for the whole of "Remind me later", and comes back after it', () => {
    const remindAt = remindAtFrom(NOW, 6);
    assert.deepEqual(updateMoment({ ...calm, remindAt }), { show: false, why: 'reminded' });
    assert.deepEqual(updateMoment({ ...calm, remindAt, now: remindAt - 1 }), { show: false, why: 'reminded' });
    assert.deepEqual(updateMoment({ ...calm, remindAt, now: remindAt }), { show: true });
  });

  it('waits for the time the office set', () => {
    assert.deepEqual(updateMoment({ ...calm, announceAt: NOW + 60_000 }), { show: false, why: 'not-yet' });
    assert.deepEqual(updateMoment({ ...calm, announceAt: NOW - 60_000 }), { show: true });
  });

  it('never lands while he is at a shop', () => {
    assert.deepEqual(updateMoment({ ...calm, atShop: true }), { show: false, why: 'at-shop' });
  });

  it('never lands on a journey', () => {
    assert.deepEqual(updateMoment({ ...calm, journeyOpen: true }), { show: false, why: 'travelling' });
  });

  it('never lands while the fixes say he is in a vehicle, even with no journey open', () => {
    assert.deepEqual(updateMoment({ ...calm, fixes: moving(30) }), { show: false, why: 'moving' });
  });

  it('walking pace is not a vehicle', () => {
    assert.deepEqual(updateMoment({ ...calm, fixes: moving(4) }), { show: true });
  });

  it('never lands on a half-filled screen', () => {
    assert.deepEqual(updateMoment({ ...calm, screenSafe: false }), { show: false, why: 'busy' });
  });

  it('holds a phone outside the first share', () => {
    assert.deepEqual(updateMoment({ ...calm, inRollout: false }), { show: false, why: 'not-in-rollout' });
  });

  it('a downloaded over-the-air update follows the same rules', () => {
    assert.deepEqual(updateMoment({ ...calm, offer: { kind: 'restart' }, journeyOpen: true }), { show: false, why: 'travelling' });
    assert.deepEqual(updateMoment({ ...calm, offer: { kind: 'restart' } }), { show: true });
  });
});

describe('speed from recent fixes', () => {
  it('reads a steady 30 km/h as about 30', () => {
    const v = speedKmh(moving(30), NOW);
    assert.ok(v != null && Math.abs(v - 30) < 0.5, String(v));
  });

  it('says nothing from one fix, from fixes bunched under a minute, or from old fixes', () => {
    assert.equal(speedKmh([{ at: NOW, lat: 19, lng: 73 }], NOW), null);
    assert.equal(
      speedKmh([{ at: NOW - 20_000, lat: 19, lng: 73 }, { at: NOW, lat: 19.01, lng: 73 }], NOW),
      null,
    );
    assert.equal(speedKmh(moving(30).map((f) => ({ ...f, at: f.at - 3_600_000 })), NOW), null);
  });
});

describe('remind me later', () => {
  it('is six hours when asked for six, and never under an hour', () => {
    assert.equal(remindAtFrom(NOW, 6) - NOW, 6 * 3_600_000);
    assert.equal(remindAtFrom(NOW, 0) - NOW, 3_600_000);
    assert.equal(remindAtFrom(NOW, Number.NaN) - NOW, 6 * 3_600_000);
  });
});

describe('rollout share', () => {
  it('everyone at 100, nobody at 0', () => {
    assert.equal(inRollout('u1', 100), true);
    assert.equal(inRollout('u1', 0), false);
  });

  it('raising the share only ever adds people', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `user-${i}`);
    const at10 = ids.filter((id) => inRollout(id, 10));
    const at50 = new Set(ids.filter((id) => inRollout(id, 50)));
    assert.ok(at10.length > 5 && at10.length < 40, String(at10.length));
    for (const id of at10) assert.ok(at50.has(id));
  });
});

describe('the office plan for a release', () => {
  const config = {
    forVersion: '1.20.0',
    notes: '• Orders save faster\n\n- Photos upload behind\n  Map fix  ',
    announceAt: '2026-11-29T19:00:00+05:30',
    rolloutPct: 10,
  };

  it('applies to the version it was written for', () => {
    const p = releasePlan(install, config);
    assert.deepEqual(p.notes, ['Orders save faster', 'Photos upload behind', 'Map fix']);
    assert.equal(p.announceAt, Date.parse('2026-11-29T19:00:00+05:30'));
    assert.equal(p.rolloutPct, 10);
  });

  it('never dresses another version in its notes or holds it to its time', () => {
    const p = releasePlan({ ...install, version: '1.21.0' }, config);
    assert.deepEqual(p, { notes: [], announceAt: null, rolloutPct: 100 });
  });

  it('an over-the-air restart carries none', () => {
    assert.deepEqual(releasePlan({ kind: 'restart' }, config), { notes: [], announceAt: null, rolloutPct: 100 });
  });

  it('a blank or unreadable time means already', () => {
    assert.equal(releasePlan(install, { ...config, announceAt: '' }).announceAt, null);
    assert.equal(releasePlan(install, { ...config, announceAt: 'soon' }).announceAt, null);
  });
});
