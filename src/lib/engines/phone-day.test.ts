import test from "node:test";
import assert from "node:assert/strict";
import {
  batteryEmptyAt,
  changedReadings,
  phoneEvents,
  signalClass,
  soundClass,
  summarisePhoneDay,
  type PhoneReading,
} from "./phone-day";

const at = (hhmm: string) => new Date(`2026-12-08T${hhmm}:00+05:30`);
const HOLD = 5 * 60_000;

function r(hhmm: string, over: Partial<PhoneReading> = {}): PhoneReading {
  return {
    at: at(hhmm),
    receivedAt: at(hhmm),
    batteryPercent: 80,
    batteryCharging: false,
    network: "cellular",
    cellGen: "4G",
    signalLevel: 3,
    carrier: "Jio",
    ringer: "normal",
    dnd: false,
    ...over,
  };
}

/** A reading every minute from `from` to `to` (inclusive), each built by `make`. */
function minutes(from: string, to: string, make: (hhmm: string, i: number) => PhoneReading): PhoneReading[] {
  const out: PhoneReading[] = [];
  for (let t = at(from).getTime(), i = 0; t <= at(to).getTime(); t += 60_000, i++) {
    const d = new Date(t);
    const hhmm = d.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
    out.push(make(hhmm, i));
  }
  return out;
}

test("signal and sound are classed the way the strip draws them", () => {
  assert.equal(signalClass(r("09:00", { network: "none" })), "none");
  assert.equal(signalClass(r("09:00", { cellGen: "2G" })), "weak");
  assert.equal(signalClass(r("09:00", { signalLevel: 1 })), "weak");
  assert.equal(signalClass(r("09:00", { network: "wifi", cellGen: null })), "good");
  assert.equal(signalClass(r("09:00", { network: null, cellGen: null, signalLevel: null })), "unknown");
  assert.equal(soundClass(r("09:00", { ringer: "vibrate" })), "silent");
  assert.equal(soundClass(r("09:00", { ringer: "normal", dnd: true })), "dnd");
  assert.equal(soundClass(r("09:00", { ringer: null, dnd: null })), "unknown");
});

test("a stretch with no signal is measured from the readings the phone kept offline", () => {
  const day = minutes("14:00", "15:00", (hhmm, i) =>
    r(hhmm, i >= 2 && i < 48 ? { network: "none", cellGen: null, signalLevel: 0, receivedAt: at("14:48") } : {}),
  );
  const s = summarisePhoneDay(day, at("15:00").getTime(), HOLD);
  assert.equal(s.noSignalMinutes, 46);
  assert.equal(s.signal.find((x) => x.value === "none")!.startAt.getTime(), at("14:02").getTime());
  /* Read at 14:02–14:45, received at 14:48: more than two minutes late. */
  assert.ok(s.late >= 40);
});

test("a reading is not believed past the hold — a gap in readings is a gap, not a stretch", () => {
  const day = [r("09:00", { ringer: "silent" }), r("11:00", { ringer: "normal" })];
  const s = summarisePhoneDay(day, at("11:01").getTime(), HOLD);
  assert.equal(s.silentMinutes, 5);
});

test("charging sessions run from the first charging reading to the first off it", () => {
  const day = [
    r("13:05", { batteryPercent: 33 }),
    r("13:10", { batteryPercent: 31, batteryCharging: true }),
    r("13:25", { batteryPercent: 45, batteryCharging: true }),
    r("13:40", { batteryPercent: 58, batteryCharging: false }),
  ];
  const s = summarisePhoneDay(day, at("13:41").getTime(), 30 * 60_000);
  assert.equal(s.charges.length, 1);
  assert.deepEqual(
    { from: s.charges[0]!.fromPercent, to: s.charges[0]!.toPercent, end: s.charges[0]!.endAt?.getTime() },
    { from: 31, to: 58, end: at("13:40").getTime() },
  );
  assert.deepEqual(s.lowest, { percent: 31, at: at("13:10") });
});

test("the battery forecast uses the last hour off charge, and only with enough of it", () => {
  /* 58% at 13:40 down to 44% at 15:29 → about 7.7% an hour → empty around 21:12. */
  const day = minutes("13:40", "15:29", (hhmm, i) => r(hhmm, { batteryPercent: Math.round(58 - (14 * i) / 109) }));
  const empty = batteryEmptyAt(day)!;
  assert.ok(empty.getTime() > at("20:00").getTime() && empty.getTime() < at("22:30").getTime());
  /* Charging now: no forecast. */
  assert.equal(batteryEmptyAt([...day.slice(0, -1), r("15:29", { batteryPercent: 44, batteryCharging: true })]), null);
  /* Ten minutes of readings: too little to say. */
  assert.equal(batteryEmptyAt(day.slice(-10)), null);
});

test("only changes: a row when something changed, plus the first and the last", () => {
  const day = [
    r("09:12"),
    r("09:13"),
    r("11:05", { cellGen: "2G", signalLevel: 1 }),
    r("11:06", { cellGen: "2G", signalLevel: 1 }),
    r("11:40", { cellGen: "2G", signalLevel: 1, ringer: "silent" }),
    r("12:00", { cellGen: "2G", signalLevel: 1, ringer: "silent", batteryPercent: 19 }),
    r("15:29", { cellGen: "2G", signalLevel: 1, ringer: "silent", batteryPercent: 18 }),
  ];
  const rows = changedReadings(day, 20);
  assert.deepEqual(
    rows.map((x) => [x.reading.at.getTime(), x.changed]),
    [
      [at("09:12").getTime(), []],
      [at("11:05").getTime(), ["cellGen", "signalLevel"]],
      [at("11:40").getTime(), ["ringer"]],
      [at("12:00").getTime(), ["batteryPercent"]],
      [at("15:29").getTime(), []],
    ],
  );
});

test("phone events: silent and DND with their ends, a stretch still going on an open day, short ones left out", () => {
  const day = [
    ...minutes("11:38", "13:06", (hhmm, i) => r(hhmm, i >= 2 && i < 87 ? { ringer: "silent" } : {})),
    ...minutes("14:55", "15:29", (hhmm, i) => r(hhmm, i >= 5 ? { dnd: true } : {})),
    r("15:30"),
  ].slice(0, -1);
  const s = summarisePhoneDay(day, at("15:29").getTime(), HOLD);
  const events = phoneEvents(s, { lowPercent: 20, minMinutes: 5, dayOpen: true }, day);
  const silent = events.find((e) => e.kind === "silent")!;
  assert.equal(silent.at.getTime(), at("11:40").getTime());
  assert.equal((silent as { endAt: Date | null }).endAt?.getTime(), at("13:05").getTime());
  const dnd = events.find((e) => e.kind === "dnd")!;
  assert.equal((dnd as { endAt: Date | null }).endAt, null, "still on at the last reading of an open day");
  const blip = [r("10:00"), r("10:01", { ringer: "silent" }), r("10:02")];
  const quiet = phoneEvents(summarisePhoneDay(blip, at("10:03").getTime(), HOLD), { lowPercent: 20, minMinutes: 5, dayOpen: false }, blip);
  assert.equal(quiet.length, 0);
});

test("the battery crossing the low line is an event; charging past it is not", () => {
  const day = [r("12:00", { batteryPercent: 22 }), r("12:30", { batteryPercent: 20 }), r("12:40", { batteryPercent: 25, batteryCharging: true })];
  const events = phoneEvents(summarisePhoneDay(day, at("12:41").getTime(), HOLD), { lowPercent: 20, minMinutes: 5, dayOpen: true }, day);
  assert.deepEqual(
    events.filter((e) => e.kind === "battery_low").map((e) => e.at.getTime()),
    [at("12:30").getTime()],
  );
});
