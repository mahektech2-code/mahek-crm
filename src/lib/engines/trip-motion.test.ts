import test from "node:test";
import assert from "node:assert/strict";
import { compareToOla, hopMode, pointSpeeds, tripMotion, type MotionPoint } from "./trip-motion";

const OPTIONS = { speedLimitKmh: 70, speedingMinSeconds: 20, maxAccuracyM: 50 };
const T0 = new Date("2026-12-08T13:05:00+05:30").getTime();

/**
 * Fixes every `step` seconds heading north, one segment after another, each at
 * its own speed and carrying the phone's own speed — a ride that does not jump.
 */
function chain(segments: [kmh: number, seconds: number][], step = 3, activity = "in_vehicle"): MotionPoint[] {
  const out: MotionPoint[] = [];
  let t = 0;
  let lat = 16.0;
  for (const [kmh, seconds] of segments) {
    const degPerStep = (kmh / 3.6 / 111_195) * step;
    for (let s = 0; s < seconds; s += step) {
      out.push({ at: new Date(T0 + t * 1000), lat, lng: 73.68, accuracyM: 6, speedMps: kmh / 3.6, activity });
      t += step;
      lat += degPerStep;
    }
  }
  return out;
}

test("the phone's own speed is believed over the distance between fixes", () => {
  const points: MotionPoint[] = [
    { at: new Date(T0), lat: 16, lng: 73.68, accuracyM: 15, speedMps: 0 },
    /* 15 m of GPS wander in 3 s reads 18 km/h measured — the Doppler says 0. */
    { at: new Date(T0 + 3000), lat: 16.000135, lng: 73.68, accuracyM: 15, speedMps: 0 },
  ];
  assert.deepEqual(pointSpeeds(points, 50), [0, 0]);
});

test("without the phone's speed, a hop between two sure fixes is measured; an unsure one is not", () => {
  const sure: MotionPoint[] = [
    { at: new Date(T0), lat: 16, lng: 73.68, accuracyM: 8 },
    { at: new Date(T0 + 10_000), lat: 16 + 100 / 111_195, lng: 73.68, accuracyM: 8 },
  ];
  assert.ok(Math.abs((pointSpeeds(sure, 50)[1] ?? 0) - 36) < 0.5);
  const unsure = sure.map((p) => ({ ...p, accuracyM: 120 }));
  assert.equal(pointSpeeds(unsure, 50)[1], null);
});

test("a GPS jump is not a speed", () => {
  const jump: MotionPoint[] = [
    { at: new Date(T0), lat: 16, lng: 73.68, accuracyM: 5 },
    { at: new Date(T0 + 5000), lat: 16.01, lng: 73.68, accuracyM: 5 },
  ];
  assert.equal(pointSpeeds(jump, 50)[1], null);
});

test("speeding is a stretch over the limit long enough to count", () => {
  const points = chain([[50, 60], [84, 90], [50, 60]]);
  const m = tripMotion(points, OPTIONS);
  assert.equal(m.speeding.length, 1);
  assert.ok(Math.round(m.speeding[0]!.topKmh) === 84);
  assert.ok(m.speeding[0]!.seconds >= 84);
  assert.equal(m.mode, "vehicle");
  assert.ok(m.avgKmh! > 50 && m.avgKmh! < 84);
});

test("an overtake shorter than the minimum is not speeding", () => {
  const points = chain([[50, 60], [90, 9], [50, 60]]);
  assert.equal(tripMotion(points, OPTIONS).speeding.length, 0);
});

test("two runs over the limit with a brief dip between them are one stretch", () => {
  const points = chain([[80, 15], [65, 6], [80, 15]]);
  const spells = tripMotion(points, OPTIONS).speeding;
  assert.equal(spells.length, 1);
  assert.ok(spells[0]!.seconds >= 30);
});

test("the motion sensor is checked against the speed", () => {
  assert.equal(hopMode("still", 40), "vehicle");
  assert.equal(hopMode("walking", 4), "foot");
  assert.equal(hopMode("in_vehicle", 0), "vehicle");
  assert.equal(hopMode(null, 0.5), "still");
  assert.equal(hopMode(null, 5), "foot");
  assert.equal(hopMode("still", null), "still");
});

test("a walk is a walk", () => {
  const walk = chain([[4.5, 600]], 5, "walking");
  const m = tripMotion(walk, OPTIONS);
  assert.equal(m.mode, "foot");
  assert.ok(m.footMinutes > 9.5);
  assert.equal(m.vehicleMinutes, 0);
});

test("slower than Ola needs both the minutes and the per cent", () => {
  const opts = { minMinutes: 15, percent: 40 };
  /* 65 min against Ola's 38: 27 minutes and 71% over. */
  assert.equal(compareToOla({ seconds: 3900, metres: 41200 }, { seconds: 2280, metres: 28400 }, opts).slower, true);
  /* 9 min against 5: 80% over but only four minutes. */
  assert.equal(compareToOla({ seconds: 540, metres: 2000 }, { seconds: 300, metres: 2000 }, opts).slower, false);
  /* 3 h 15 min against 3 h: fifteen minutes but only 8%. */
  assert.equal(compareToOla({ seconds: 11700, metres: 1 }, { seconds: 10800, metres: 1 }, opts).slower, false);
  const c = compareToOla({ seconds: 3900, metres: 41200 }, { seconds: 2280, metres: 28400 }, opts);
  assert.equal(c.extraSeconds, 1620);
  assert.equal(c.extraMetres, 12800);
});
