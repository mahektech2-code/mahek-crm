import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { homeTime, nearHomeVerdict, placeOf, readingFacts, type HomeFix, type HomeSettings } from "./home-time";

const HOME = { lat: 21.1, lng: 79.0 };
const M_PER_DEG_LAT = 111_195;
const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 29, 3, 30); // 09:00 IST

const S: HomeSettings = {
  radiusM: 150,
  graceMs: 15 * MIN,
  autoCloseMs: 60 * MIN,
  maxGapMs: 15 * MIN,
  leaveConfirm: 2,
  maxAccuracyM: 100,
  nearHomeM: 3000,
};

/** A reading `northM` metres north of home, `minute` minutes after 09:00. */
function fix(minute: number, northM: number, accuracyM: number | null = 10): HomeFix {
  return { at: T0 + minute * MIN, lat: HOME.lat + northM / M_PER_DEG_LAT, lng: HOME.lng, accuracyM };
}

/** One reading a minute from `from` to `to` inclusive at `northM`. */
function stay(from: number, to: number, northM: number): HomeFix[] {
  const out: HomeFix[] = [];
  for (let m = from; m <= to; m++) out.push(fix(m, northM));
  return out;
}

const at = (minute: number) => T0 + minute * MIN;

describe("placeOf", () => {
  it("a reading inside the circle is home", () => {
    assert.equal(placeOf(fix(0, 100), HOME, S)?.place, "home");
  });
  it("a reading outside even after its accuracy is away", () => {
    assert.equal(placeOf(fix(0, 400, 50), HOME, S)?.place, "away");
  });
  it("a wide reading that straddles the circle proves nothing", () => {
    assert.equal(placeOf(fix(0, 200, 80), HOME, S)?.place, null);
  });
  it("no stated accuracy, or one past the threshold, is ignored outright", () => {
    assert.equal(placeOf(fix(0, 5000, null), HOME, S), null);
    assert.equal(placeOf(fix(0, 5000, 300), HOME, S), null);
  });
});

describe("homeTime — the morning", () => {
  it("punch in at home, leave after 102 minutes: 87 come off", () => {
    const r = homeTime({
      sessions: [{ inAt: at(0), outAt: at(540) }],
      fixes: [...stay(0, 101, 20), ...stay(102, 540, 8000)],
      home: HOME,
      nowMs: at(600),
      settings: S,
    });
    assert.equal(r.leftAt, at(102));
    assert.equal(r.startMs, 102 * MIN);
    assert.equal(r.deductMs, 87 * MIN);
    assert.equal(r.backAt, null);
  });

  it("leaving inside the grace costs nothing", () => {
    const r = homeTime({
      sessions: [{ inAt: at(0), outAt: at(300) }],
      fixes: [...stay(0, 9, 20), ...stay(10, 300, 8000)],
      home: HOME,
      nowMs: at(400),
      settings: S,
    });
    assert.equal(r.deductMs, 0);
    assert.equal(r.leftAt, at(10));
  });

  it("one stray reading outside does not count as leaving", () => {
    const fixes = [...stay(0, 30, 20), fix(31, 600), ...stay(32, 60, 20), ...stay(61, 200, 8000)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: at(200) }], fixes, home: HOME, nowMs: at(300), settings: S });
    assert.equal(r.leftAt, at(61));
    assert.equal(r.deductMs, (61 - 15) * MIN);
  });

  it("a punch-in away from home deducts nothing at the start", () => {
    const r = homeTime({
      sessions: [{ inAt: at(0), outAt: at(200) }],
      fixes: stay(0, 200, 8000),
      home: HOME,
      nowMs: at(300),
      settings: S,
    });
    assert.equal(r.deductMs, 0);
    assert.equal(r.leftAt, null);
  });

  it("silence is never counted as home", () => {
    /* At home 09:00–09:10, phone silent 40 min, then out. */
    const fixes = [...stay(0, 10, 20), ...stay(50, 200, 8000)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: at(200) }], fixes, home: HOME, nowMs: at(300), settings: S });
    assert.equal(r.startMs, 10 * MIN);
    assert.equal(r.deductMs, 0);
    assert.equal(r.gapMs, 40 * MIN);
  });

  it("a stretch that never left home gets one grace and is never closed", () => {
    const r = homeTime({
      sessions: [{ inAt: at(0), outAt: null }],
      fixes: stay(0, 120, 20),
      home: HOME,
      nowMs: at(120),
      settings: S,
    });
    assert.equal(r.deductMs, (120 - 15) * MIN);
    assert.equal(r.closedAt, null);
  });
});

describe("homeTime — the evening", () => {
  it("back home 30 min before punching out: 15 come off", () => {
    const fixes = [...stay(0, 5, 20), ...stay(6, 500, 8000), ...stay(501, 530, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: at(530) }], fixes, home: HOME, nowMs: at(600), settings: S });
    assert.equal(r.backAt, at(501));
    assert.equal(r.endMs, 29 * MIN);
    assert.equal(r.deductMs, 14 * MIN);
    assert.equal(r.closedAt, null);
  });

  it("home for an hour and still punched in: closed at the minute he got back", () => {
    const fixes = [...stay(0, 5, 20), ...stay(6, 500, 8000), ...stay(501, 570, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: null }], fixes, home: HOME, nowMs: at(570), settings: S });
    assert.equal(r.backAt, at(501));
    assert.equal(r.closedAt, at(501));
    assert.equal(r.endMs, 0);
    assert.equal(r.deductMs, 0);
  });

  it("the phone dying at home still closes the day once the hour has passed", () => {
    const fixes = [...stay(0, 5, 20), ...stay(6, 500, 8000), ...stay(501, 510, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: null }], fixes, home: HOME, nowMs: at(600), settings: S });
    assert.equal(r.closedAt, at(501));
  });

  it("home for less than the hour is not closed yet", () => {
    const fixes = [...stay(0, 5, 20), ...stay(6, 500, 8000), ...stay(501, 540, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: null }], fixes, home: HOME, nowMs: at(540), settings: S });
    assert.equal(r.closedAt, null);
    assert.equal(r.endMs, 39 * MIN);
  });

  it("a night traveller on the road is never closed", () => {
    const fixes = stay(0, 900, 50_000);
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: null }], fixes, home: HOME, nowMs: at(900), settings: S });
    assert.equal(r.closedAt, null);
    assert.equal(r.deductMs, 0);
  });

  it("punched in at a customer, went home, stayed: that is a return too", () => {
    const fixes = [...stay(0, 300, 8000), ...stay(301, 400, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: null }], fixes, home: HOME, nowMs: at(400), settings: S });
    assert.equal(r.backAt, at(301));
    assert.equal(r.closedAt, at(301));
  });
});

describe("homeTime — distance", () => {
  it("measures the furthest point and the time past the near-home distance", () => {
    const fixes = [...stay(0, 5, 20), ...stay(6, 100, 8000), ...stay(101, 120, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: at(120) }], fixes, home: HOME, nowMs: at(200), settings: S });
    assert.ok(r.furthestM >= 7980 && r.furthestM <= 8000);
    assert.equal(r.beyondNearMs, 94 * MIN);
  });

  it("riding round the neighbourhood never reaches the ring", () => {
    const fixes = [...stay(0, 5, 20), ...stay(6, 400, 1800), ...stay(401, 410, 20)];
    const r = homeTime({ sessions: [{ inAt: at(0), outAt: at(410) }], fixes, home: HOME, nowMs: at(500), settings: S });
    assert.ok(r.furthestM < 3000);
    assert.equal(r.beyondNearMs, 0);
  });
});

describe("homeTime — two stretches", () => {
  it("each stretch is measured on its own and the deductions add", () => {
    const fixes = [
      ...stay(0, 40, 20), ...stay(41, 200, 8000), ...stay(201, 240, 20), // morning: 40 at start, 39 at end
      ...stay(300, 330, 20), ...stay(331, 500, 8000), // afternoon: 30 at start
    ];
    const r = homeTime({
      sessions: [{ inAt: at(0), outAt: at(240) }, { inAt: at(300), outAt: at(500) }],
      fixes,
      home: HOME,
      nowMs: at(600),
      settings: S,
    });
    assert.equal(r.sessions.length, 2);
    assert.equal(r.deductMs, (41 - 15) * MIN + (39 - 15) * MIN + (31 - 15) * MIN);
    assert.equal(r.leftAt, at(41));
  });

  it("a stretch with no usable reading is unmeasured, not home", () => {
    const r = homeTime({
      sessions: [{ inAt: at(0), outAt: at(100) }],
      fixes: [fix(10, 20, null), fix(20, 20, 500)],
      home: HOME,
      nowMs: at(200),
      settings: S,
    });
    assert.equal(r.measured, false);
    assert.equal(r.deductMs, 0);
    assert.equal(r.gapMs, 100 * MIN);
  });
});

describe("nearHomeVerdict", () => {
  const base = {
    measured: true,
    nearHomeM: 3000,
    furthestM: 8000,
    beyondNearMs: 120 * MIN,
    minBeyondMs: 60 * MIN,
    plannedStops: 0,
    plannedStopsNear: 0,
    beatShare: 0.5,
  };
  it("went out", () => assert.equal(nearHomeVerdict(base), "went_out"));
  it("never reached the ring", () => assert.equal(nearHomeVerdict({ ...base, furthestM: 1800 }), "stayed_near"));
  it("touched the ring and came straight back", () =>
    assert.equal(nearHomeVerdict({ ...base, beyondNearMs: 10 * MIN }), "stayed_near"));
  it("a beat near home excuses it", () =>
    assert.equal(nearHomeVerdict({ ...base, furthestM: 1800, plannedStops: 6, plannedStopsNear: 4 }), "exempt_beat"));
  it("a person set to 0 is exempt", () => assert.equal(nearHomeVerdict({ ...base, nearHomeM: 0 }), "exempt_person"));
  it("an unmeasured day has no verdict", () => assert.equal(nearHomeVerdict({ ...base, measured: false }), null));
});

describe("readingFacts", () => {
  const MINUTE = 60_000;
  it("counts the fake readings and finds the first", () => {
    const f = readingFacts(
      [
        { at: 1 * MINUTE, mocked: false, activity: null },
        { at: 2 * MINUTE, mocked: true, activity: null },
        { at: 3 * MINUTE, mocked: true, activity: null },
      ],
      15 * MINUTE,
    );
    assert.equal(f.mockFixes, 2);
    assert.equal(f.mockAt, 2 * MINUTE);
  });
  it("a phone that never said is null, not zero", () => {
    const f = readingFacts([{ at: 0, mocked: null, activity: null }], 15 * MINUTE);
    assert.equal(f.mockFixes, null);
    assert.equal(f.stillMs, null);
  });
  it("adds still and vehicle time, never across a gap", () => {
    const f = readingFacts(
      [
        { at: 0, mocked: false, activity: "still" },
        { at: 10 * MINUTE, mocked: false, activity: "in_vehicle" },
        { at: 20 * MINUTE, mocked: false, activity: "in_vehicle" },
        { at: 120 * MINUTE, mocked: false, activity: "still" },
      ],
      15 * MINUTE,
    );
    assert.equal(f.stillMs, 10 * MINUTE);
    assert.equal(f.vehicleMs, 10 * MINUTE);
  });
});
