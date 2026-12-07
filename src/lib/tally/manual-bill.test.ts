import { test } from "node:test";
import assert from "node:assert/strict";
import { handDateRefusal, handNumberRefusal, handWhileOnlineRefusal, openingTab, readHandReason, spellTypedNumber, tallyReach, type OpenSend } from "./manual-bill";

test("a reason is asked only where Create in Tally was possible, and Other says what", () => {
  assert.deepEqual(readHandReason("", null, false), { text: null });
  assert.ok("error" in readHandReason("", null, true));
  assert.deepEqual(readHandReason("offline", null, true), { text: "Tally not reachable" });
  assert.ok("error" in readHandReason("other", "  ", true));
  assert.deepEqual(readHandReason("other", "urgent dispatch", true), { text: "Other: urgent dispatch" });
  assert.ok("error" in readHandReason("whatever", null, true));
});

test("a bare typed number joins the series without its padding; anything else is kept as typed", () => {
  assert.equal(spellTypedNumber("2204", "MMI/26-27/"), "MMI/26-27/2204");
  assert.equal(spellTypedNumber(" 002204 ", "MMI/26-27/"), "MMI/26-27/2204");
  assert.equal(spellTypedNumber("MMI/26-27/2204", "MMI/26-27/"), "MMI/26-27/2204");
  assert.equal(spellTypedNumber("ML/118", "MMI/26-27/"), "ML/118");
});

const send = (over: Partial<OpenSend>): OpenSend => ({ number: "MMI/26-27/2205", status: "unknown", requestIds: ["brq_a"], orderNos: [4412], at: new Date(0), ...over });

test("an unfinished send for this bill blocks typing any number: it may have made this very bill", () => {
  assert.match(handNumberRefusal("MMI/26-27/2300", ["brq_a"], [send({})])!, /no answer came back.*Check Tally first/);
  assert.match(handNumberRefusal("MMI/26-27/2300", ["brq_a"], [send({ status: "unrecorded" })])!, /already in Tally for this bill/);
});

test("a number another bill's unfinished send holds is refused, spacing and case aside", () => {
  assert.match(handNumberRefusal("mmi/26-27/ 2205", ["brq_b"], [send({})])!, /held by a bill being made in Tally for order 4412/);
  assert.equal(handNumberRefusal("MMI/26-27/2206", ["brq_b"], [send({})]), null);
  assert.equal(handNumberRefusal("MMI/26-27/2206", ["brq_b"], []), null);
});

test("an invoice dated after today is refused; today and earlier go ahead", () => {
  assert.ok(handDateRefusal("2026-12-08", "2026-12-07"));
  assert.equal(handDateRefusal("2026-12-07", "2026-12-07"), null);
  assert.equal(handDateRefusal("2026-12-01", "2026-12-07"), null);
});

test("Tally's reach from its last read: fresh and good is online, all PCs off is offline, the rest stale", () => {
  const now = Date.parse("2026-12-07T06:00:00Z");
  const at = (minAgo: number) => new Date(now - minAgo * 60_000);
  assert.equal(tallyReach(null, now, 45).state, "never");
  assert.equal(tallyReach({ startedAt: at(10), ok: true, offline: false, error: null }, now, 45).state, "online");
  assert.equal(tallyReach({ startedAt: at(90), ok: true, offline: false, error: null }, now, 45).state, "stale");
  assert.equal(tallyReach({ startedAt: at(10), ok: false, offline: true, error: "every PC off" }, now, 45).state, "offline");
  assert.equal(tallyReach({ startedAt: at(10), ok: false, offline: false, error: "timeout" }, now, 45).state, "stale");
});

test("the tab Confirm opens on", () => {
  const base = { createDefault: true, mylac: false, reach: "online" as const, missingLinks: 0, unfinishedSend: false };
  assert.deepEqual(openingTab(base), { tab: "tally", reason: null });
  assert.deepEqual(openingTab({ ...base, unfinishedSend: true }), { tab: "settle", reason: null });
  assert.deepEqual(openingTab({ ...base, mylac: true }), { tab: "hand", reason: "mylac" });
  assert.deepEqual(openingTab({ ...base, createDefault: false }), { tab: "hand", reason: null });
  assert.deepEqual(openingTab({ ...base, reach: "offline" }), { tab: "hand", reason: "offline" });
  assert.deepEqual(openingTab({ ...base, missingLinks: 2 }), { tab: "hand", reason: "unlinked" });
  /* Stale is worth trying: Create asks Tally again and says so if it cannot. */
  assert.deepEqual(openingTab({ ...base, reach: "stale" }), { tab: "tally", reason: null });
});

test("managers-only: a clerk is refused only while Tally answers and Create could have made it", () => {
  const base = { policy: "managers", isManager: false, mylac: false, missingLinks: 0, reason: "offline", tallyAnswersNow: true as boolean | null };
  assert.ok(handWhileOnlineRefusal(base).refusal);
  assert.deepEqual(handWhileOnlineRefusal({ ...base, tallyAnswersNow: null }), { refusal: null, needsProbe: true });
  assert.equal(handWhileOnlineRefusal({ ...base, tallyAnswersNow: false }).refusal, null);
  for (const open of [{ policy: "everyone" }, { isManager: true }, { mylac: true }, { missingLinks: 1 }, { reason: "already" }])
    assert.deepEqual(handWhileOnlineRefusal({ ...base, ...open }), { refusal: null, needsProbe: false }, JSON.stringify(open));
});
