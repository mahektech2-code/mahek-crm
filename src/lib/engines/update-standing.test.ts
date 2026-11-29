import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseUpdateState, updateStanding, type UpdateState } from "./update-standing";

const NOW = Date.parse("2026-11-29T12:00:00+05:30");
const base = {
  release: "1.20.0",
  lastHeardAt: NOW - 60_000,
  now: NOW,
  fmtTime: () => "3:40 pm",
  fmtAgo: () => "2 days ago",
};
const state = (s: Partial<UpdateState>): UpdateState => ({ v: "1.20.0", later: 0, wait: null, remindAt: null, shownAt: null, ...s });

describe("reading the phone's update state", () => {
  it("reads what the phone sends, percent-encoded", () => {
    const h = encodeURIComponent(JSON.stringify({ v: "1.20.0", later: 2, wait: "travelling", remindAt: 5, shownAt: 4 }));
    assert.deepEqual(parseUpdateState(h), { v: "1.20.0", later: 2, wait: "travelling", remindAt: 5, shownAt: 4 });
  });

  it("refuses anything that is not the shape", () => {
    assert.equal(parseUpdateState(null), null);
    assert.equal(parseUpdateState("not json"), null);
    assert.equal(parseUpdateState(encodeURIComponent("[1,2]")), null);
    assert.equal(parseUpdateState("x".repeat(5000)), null);
  });

  it("drops an unknown wait and clamps the count", () => {
    const h = encodeURIComponent(JSON.stringify({ v: "1.20.0<script>", later: -3, wait: "dancing" }));
    assert.deepEqual(parseUpdateState(h), { v: "1.20.0script", later: 0, wait: null, remindAt: null, shownAt: null });
  });
});

describe("where a salesman stands on the release", () => {
  it("on the release or newer is updated", () => {
    assert.equal(updateStanding({ ...base, version: "1.20.0", state: null }).kind, "updated");
    assert.equal(updateStanding({ ...base, version: "1.21.0", state: null }).kind, "updated");
  });

  it("a phone quiet for a day is not seen, whatever it last said", () => {
    const s = updateStanding({ ...base, version: "1.19.0", state: state({ later: 1, remindAt: NOW + 1 }), lastHeardAt: NOW - 2 * 86_400_000 });
    assert.deepEqual(s, { kind: "not-seen", label: "Not seen", detail: "phone last synced 2 days ago", tone: "muted" });
  });

  it("said later shows when it asks again", () => {
    const s = updateStanding({ ...base, version: "1.19.1", state: state({ later: 1, remindAt: NOW + 3_600_000 }) });
    assert.deepEqual(s, { kind: "later", label: "Said later", detail: "asks again 3:40 pm", tone: "warn" });
  });

  it("four laters is a phone call", () => {
    const s = updateStanding({ ...base, version: "1.18.1", state: state({ later: 4, remindAt: NOW + 3_600_000 }) });
    assert.deepEqual(s, { kind: "later", label: "Said later 4 times", detail: "call him", tone: "danger" });
  });

  it("waiting says what on", () => {
    assert.equal(updateStanding({ ...base, version: "1.19.1", state: state({ wait: "travelling" }) }).detail, "on the road");
    assert.equal(updateStanding({ ...base, version: "1.19.1", state: state({ wait: "moving" }) }).detail, "on the road");
    assert.equal(updateStanding({ ...base, version: "1.19.1", state: state({ wait: "at-shop" }) }).detail, "at a shop");
  });

  it("a state about another version says nothing about this one", () => {
    const s = updateStanding({ ...base, version: "1.19.1", state: state({ v: "1.19.2", later: 3, remindAt: NOW + 1 }) });
    assert.equal(s.kind, "behind");
  });

  it("a phone that never reports a build is not reported", () => {
    assert.equal(updateStanding({ ...base, version: null, state: null }).kind, "unknown");
  });
});

describe("the phone and the server agree on why it waited", () => {
  it("every reason the handset can send is one the server reads", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../../mbos-app/src/engines/update-moment.ts", import.meta.url), "utf8");
    const m = /export type MomentWait =([^;]+);/.exec(src);
    assert.ok(m, "MomentWait not found in the handset engine");
    const handset = [...m[1].matchAll(/'([a-z-]+)'/g)].map((x) => x[1]).sort();
    const { UPDATE_WAITS } = await import("./update-standing");
    assert.deepEqual([...UPDATE_WAITS].sort(), handset);
  });
});
