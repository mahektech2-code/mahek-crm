import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readDeviceState, readOutboxState } from "@/lib/mbos/device-state";

describe("a partial report is a partial update, never a reset", () => {
  test("omits every key the handset did not send", () => {
    /* THE REASON THIS MATTERS: an APK cannot be recalled, so a handset still
       running the old build posts `backgroundGranted` and nothing else. If a
       missing field came back as null, that phone's every report would wipe
       the richer answers a newer build had already given for the same device
       — and the columns would flap depending on which build spoke last. */
    assert.deepEqual(readDeviceState({ backgroundGranted: true }), {});
  });

  test("stamps nothing where nothing was reported", () => {
    /* "We heard, and it was nothing" must not come to look like "we heard
       nothing" — an undated row is what says the second. */
    assert.equal(readDeviceState({}).deviceStateAt, undefined);
  });
});

describe("what is stored is what the OS actually answers", () => {
  test("takes the four location answers", () => {
    for (const p of ["always", "while_using", "denied", "undetermined"]) {
      assert.equal(readDeviceState({ locationPermission: p }).locationPermission, p);
    }
  });

  test("drops a spelling nothing recognises rather than storing it", () => {
    /* A value the screens cannot read is worse stored than absent: it looks
       like an answer and renders as nothing. The check constraint behind the
       column would refuse it anyway. */
    assert.equal(readDeviceState({ locationPermission: "granted" }).locationPermission, undefined);
    assert.equal(readDeviceState({ connectionType: "5g" }).connectionType, undefined);
  });

  test("keeps the good fields beside a bad one", () => {
    /* Refusing the whole report over one field would lose the readings that
       were fine — the same trade the position batch makes when it drops one
       malformed fix out of two hundred. */
    const state = readDeviceState({ locationPermission: "nonsense", batteryPercent: 44 });
    assert.equal(state.locationPermission, undefined);
    assert.equal(state.batteryPercent, 44);
  });
});

describe("a battery percentage is a percentage", () => {
  test("rounds what the handset sends", () => {
    assert.equal(readDeviceState({ batteryPercent: 43.6 }).batteryPercent, 44);
  });

  test("refuses a figure outside 0–100", () => {
    /* A handset is free to post whatever it likes to a URL, and "137%" on a
       manager's screen destroys the credibility of every figure beside it. */
    assert.equal(readDeviceState({ batteryPercent: 137 }).batteryPercent, undefined);
    assert.equal(readDeviceState({ batteryPercent: -4 }).batteryPercent, undefined);
    assert.equal(readDeviceState({ batteryPercent: Number.NaN }).batteryPercent, undefined);
  });

  test("keeps a genuine zero", () => {
    /* 0% is a real and useful reading, and a falsy check would drop it on the
       one row where somebody most needs to see it. */
    assert.equal(readDeviceState({ batteryPercent: 0 }).batteryPercent, 0);
  });
});

describe("the timestamp is the server's", () => {
  test("stamps a report that carried anything at all", () => {
    const before = Date.now();
    const at = readDeviceState({ batteryPercent: 50 }).deviceStateAt;
    assert.ok(at instanceof Date);
    assert.ok(at.getTime() >= before);
  });

  test("ignores a time the handset supplies for itself", () => {
    /* A phone's clock is its owner's to set, and the whole point of this
       column is that a screen can say how old a figure is. */
    const state = readDeviceState({ batteryPercent: 50, deviceStateAt: "2019-01-01T00:00:00Z" });
    assert.ok(state.deviceStateAt!.getFullYear() > 2020);
  });
});

describe("a condition ending is a thing a handset can say", () => {
  /* ABSENT IS NOT NULL is the rule that lets an old build post its one boolean
     without wiping a newer build's answers. What it could not express is a mark
     going away: a recovered — or reinstalled — handset simply stopped sending
     the field, so a stall mark once written could never be cleared, and a phone
     fixing to three metres every three seconds went on reading "his phone
     stopped the tracker" off a timestamp from a previous installation. */

  test("an explicit null clears the mark", () => {
    const state = readDeviceState({ trackerStalledAgoSeconds: null });
    assert.ok("trackerStalledAt" in state, "the key must be written for the clear to reach the column");
    assert.equal(state.trackerStalledAt, null);

    const sync = readDeviceState({ backgroundSyncLastRunAgoSeconds: null });
    assert.equal(sync.backgroundSyncLastRunAt, null);
  });

  test("an absent key still leaves the column exactly as it was", () => {
    /* The protection this whole function is built on, and the half that must
       not move: an old build sends neither field and must clear neither. */
    const state = readDeviceState({ batteryPercent: 50 });
    assert.ok(!("trackerStalledAt" in state));
    assert.ok(!("backgroundSyncLastRunAt" in state));
  });

  test("a real duration still sets it", () => {
    const state = readDeviceState({ trackerStalledAgoSeconds: 600 });
    assert.ok(state.trackerStalledAt instanceof Date);
    assert.ok(Date.now() - state.trackerStalledAt.getTime() >= 600_000 - 5_000);
  });

  test("a nonsense value is neither stored nor read as a clear", () => {
    /* A string, a negative, a fortnight — all dropped by `instantFromAgo`, and
       none of them is somebody saying the condition is over. */
    for (const v of ["soon", -5, 60 * 60 * 24 * 30]) {
      const state = readDeviceState({ trackerStalledAgoSeconds: v });
      assert.ok(!("trackerStalledAt" in state), `${String(v)} must not touch the column`);
    }
  });
});

describe("how far behind the phone is", () => {
  test("zero is a real answer and is stored", () => {
    /* Unlike the two marks above, a handset reporting an empty queue is
       telling us something — it is caught up. Absence is what means "cannot
       say", and the two must not collapse. */
    const state = readDeviceState({ queuedPositions: 0 });
    assert.equal(state.queuedPositions, 0);
    assert.ok(state.queuedPositionsAt instanceof Date);
  });

  test("a backlog is stored with its own timestamp", () => {
    const state = readDeviceState({ queuedPositions: 12_412 });
    assert.equal(state.queuedPositions, 12_412);
    assert.ok(state.queuedPositionsAt instanceof Date, "a count with no age reads as now");
  });

  test("an absent count is not a clear queue", () => {
    const state = readDeviceState({ batteryPercent: 50 });
    assert.ok(!("queuedPositions" in state));
    assert.ok(!("queuedPositionsAt" in state));
  });

  test("nonsense is dropped rather than rounded into something plausible", () => {
    for (const v of ["lots", -1, Number.NaN, null]) {
      const state = readDeviceState({ queuedPositions: v });
      assert.ok(!("queuedPositions" in state), `${String(v)} must not reach the column`);
    }
  });
});

describe("whether the phone let the app run", () => {
  test("both words are stored", () => {
    assert.equal(readDeviceState({ batteryExemption: "exempt" }).batteryExemption, "exempt");
    assert.equal(readDeviceState({ batteryExemption: "optimised" }).batteryExemption, "optimised");
  });

  test("an unchecked phone leaves the column alone rather than erasing it", () => {
    /* iOS, an APK built before the native module, a ROM that would not answer:
       the handset omits the field in all three, and absent-is-not-null is what
       keeps a real earlier answer standing. A third word meaning "could not
       check" would overwrite it with the absence of one. */
    const state = readDeviceState({ batteryPercent: 44 });
    assert.ok(!("batteryExemption" in state));
  });

  test("a word nobody recognises is dropped, not stored for a screen to draw", () => {
    for (const v of ["unknown", "EXEMPT", "", 1, null]) {
      const state = readDeviceState({ batteryExemption: v });
      assert.ok(!("batteryExemption" in state), `${String(v)} must not reach the column`);
    }
  });

  test("it dates itself like every other reading", () => {
    assert.ok(readDeviceState({ batteryExemption: "optimised" }).deviceStateAt instanceof Date);
  });
});

describe("MBOS's own location service", () => {
  test("a build that predates it reports nothing, and nothing is read as off", () => {
    const state = readDeviceState({ batteryPercent: 50 });
    assert.ok(!("locationServiceRunning" in state));
    assert.ok(!("locationServiceLastFixAt" in state));
    assert.ok(!("locationServiceBuffered" in state));
    assert.ok(!("locationServiceStartsToday" in state));
    assert.ok(!("locationServiceLastUploadAt" in state));
  });

  test("when a batch was last ACCEPTED is its own fact", () => {
    /* `uploads()` on the handset says whether the recorder believes it is
       posting, from five things that are all true of an uploader wedged
       against a captive portal. This is the only reading taken at our end, and
       the only one that can tell the two apart. */
    const state = readDeviceState({
      locationServiceRunning: true,
      locationServiceLastFixAgoSeconds: 3,
      locationServiceLastUploadAgoSeconds: 2 * 60 * 60,
    });
    const at = state.locationServiceLastUploadAt as Date;
    assert.ok(at instanceof Date);
    assert.ok(Date.now() - at.getTime() > 90 * 60 * 1000);
  });

  test("an explicit null clears the upload mark, and an absent key does not", () => {
    /* A handset reinstalled, or handed to somebody else, starts with a
       recorder that has never had a batch taken — and a mark nobody can clear
       is a standing figure on a panel built on a healthy phone saying nothing.
       An older build that has never heard of the key still leaves it alone. */
    assert.equal(
      readDeviceState({ locationServiceLastUploadAgoSeconds: null }).locationServiceLastUploadAt,
      null,
    );
    assert.ok(!("locationServiceLastUploadAt" in readDeviceState({ batteryPercent: 50 })));
  });

  test("running, and when it last actually took a fix", () => {
    const state = readDeviceState({
      locationServiceRunning: true,
      locationServiceLastFixAgoSeconds: 12,
    });
    assert.equal(state.locationServiceRunning, true);
    assert.ok(state.locationServiceLastFixAt instanceof Date);
  });

  test("running and silent is expressible, which is the whole point of two fields", () => {
    /* A service can hold its notification and have a provider that has quietly
       stopped delivering. That is invisible in every other column. */
    const state = readDeviceState({
      locationServiceRunning: true,
      locationServiceLastFixAgoSeconds: 4 * 60 * 60,
    });
    assert.equal(state.locationServiceRunning, true);
    const at = state.locationServiceLastFixAt as Date;
    assert.ok(Date.now() - at.getTime() > 3 * 60 * 60 * 1000);
  });

  test("an explicit null clears, and an absent key leaves the column alone", () => {
    /* The same rule as the stall mark: a phone that has been given the battery
       exemption stops being refused, and a refusal nobody can clear is a
       standing false alarm. */
    assert.equal(
      readDeviceState({ locationServiceRefusedAgoSeconds: null }).locationServiceRefusedAt,
      null,
    );
    assert.ok(!("locationServiceRefusedAt" in readDeviceState({ batteryPercent: 50 })));
  });

  test("zero starts and an empty buffer are real answers", () => {
    const state = readDeviceState({
      locationServiceBuffered: 0,
      locationServiceStartsToday: 0,
    });
    assert.equal(state.locationServiceBuffered, 0);
    assert.equal(state.locationServiceStartsToday, 0);
  });

  test("a negative count is dropped rather than clamped", () => {
    /* `-1` is the native side's own word for "nothing to say", and the handset
       wrapper turns it into an omitted key. Anything that reaches here as a
       negative came from somewhere else entirely. */
    const state = readDeviceState({
      locationServiceBuffered: -1,
      locationServiceStartsToday: -1,
    });
    assert.ok(!("locationServiceBuffered" in state));
    assert.ok(!("locationServiceStartsToday" in state));
  });

  test("the refusal is the platform's own word, trimmed and capped", () => {
    assert.equal(
      readDeviceState({ locationServiceRefusal: " watchdog:ForegroundServiceStartNotAllowedException " })
        .locationServiceRefusal,
      "watchdog:ForegroundServiceStartNotAllowedException",
    );
    const long = readDeviceState({ locationServiceRefusal: "x".repeat(400) });
    assert.equal(long.locationServiceRefusal?.length, 120);
    assert.ok(!("locationServiceRefusal" in readDeviceState({ locationServiceRefusal: "   " })));
  });
});

test("the phone's sound and network are read, and an older build's silence is left out", async () => {
  const { readDeviceState, readPhoneReading } = await import("./device-state");
  const s = readDeviceState({ ringerMode: "silent", dnd: true, network: "cellular", cellGen: "4G", signalLevel: 3, carrier: "Jio" });
  assert.equal(s.ringerMode, "silent");
  assert.equal(s.dnd, true);
  assert.equal(s.network, "cellular");
  assert.equal(s.cellGen, "4G");
  assert.equal(s.signalLevel, 3);
  assert.equal(s.carrier, "Jio");
  const old = readDeviceState({ batteryPercent: 50 });
  assert.equal("ringerMode" in old, false);
  assert.equal("network" in old, false);
  assert.equal(readDeviceState({ ringerMode: "loud", signalLevel: 9, network: "carrier-pigeon" }).ringerMode, undefined);

  const now = Date.parse("2026-12-08T10:00:00Z");
  assert.equal(readPhoneReading({ at: now }, now), null, "a reading with nothing in it is not a reading");
  assert.equal(readPhoneReading({ at: now + 3_600_000, batteryPercent: 40 }, now), null, "an hour in the future is a wrong clock");
  const r = readPhoneReading({ at: now - 60_000, batteryPercent: 40, ringer: "vibrate", dnd: false }, now);
  assert.equal(r?.batteryPercent, 40);
  assert.equal(r?.ringer, "vibrate");
});

describe("the record outbox on the phone", () => {
  test("absent count, nothing stored — this build cannot say", () => {
    assert.deepEqual(readOutboxState({ outboxOldestAgoSeconds: 60 }), {});
    assert.equal("outboxUnsent" in readDeviceState({ batteryPercent: 50 }), false);
  });

  test("a count is stored with its own date and the oldest on our clock", () => {
    const before = Date.now();
    const s = readOutboxState({ outboxUnsent: 3, outboxOldestAgoSeconds: 3600, outboxStuck: 1 });
    assert.equal(s.outboxUnsent, 3);
    assert.equal(s.outboxStuck, 1);
    assert.ok(s.outboxAt && s.outboxAt.getTime() >= before);
    const age = before - (s.outboxOldestAt as Date).getTime();
    assert.ok(age >= 3_599_000 && age <= 3_601_000, `oldest is an hour old, was ${age}`);
  });

  test("what this very request delivered comes off the count, and an empty outbox has no oldest", () => {
    const s = readOutboxState({ outboxUnsent: 2, outboxOldestAgoSeconds: 60 }, 2);
    assert.equal(s.outboxUnsent, 0);
    assert.equal(s.outboxOldestAt, null);
    assert.equal(readOutboxState({ outboxUnsent: 2 }, 5).outboxUnsent, 0, "never below zero");
  });

  test("zero is a real answer and clears the oldest", () => {
    const s = readDeviceState({ outboxUnsent: 0 });
    assert.equal(s.outboxUnsent, 0);
    assert.equal(s.outboxOldestAt, null);
  });

  test("nonsense is dropped, not stored", () => {
    assert.deepEqual(readOutboxState({ outboxUnsent: -1 }), {});
    assert.deepEqual(readOutboxState({ outboxUnsent: "3" }), {});
    assert.equal(readOutboxState({ outboxUnsent: 2, outboxOldestAgoSeconds: -5 }).outboxOldestAt, null);
    assert.equal(readOutboxState({ outboxUnsent: 2, outboxStuck: 9 }).outboxStuck, 2, "never more stuck than unsent");
  });
});
