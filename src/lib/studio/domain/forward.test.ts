import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bucketOf, pickable, sendStatusOf, alreadyForwarded, canMove, captionProblem, checkRecipientIds, FORWARD_MAX, tally, titleProblem, uniqueIds } from "./forward";

describe("forward rules", () => {
  it("refuses an empty recipient list", () => {
    assert.equal(checkRecipientIds([]).ok, false);
    assert.equal(checkRecipientIds(["", "  "]).ok, false);
  });
  it("counts a repeated recipient once, keeping order", () => {
    assert.deepEqual(uniqueIds(["a", "b", "a", " b ", "c"]), ["a", "b", "c"]);
    const r = checkRecipientIds(["a", "a", "b"]);
    assert.ok(r.ok && r.ids.length === 2);
  });
  it("caps the list", () => {
    const ids = Array.from({ length: FORWARD_MAX + 1 }, (_, i) => `c${i}`);
    assert.equal(checkRecipientIds(ids).ok, false);
    assert.equal(checkRecipientIds(ids.slice(0, FORWARD_MAX)).ok, true);
  });
  it("separates repeats from fresh recipients", () => {
    assert.deepEqual(alreadyForwarded(["a", "b", "c"], new Set(["b"])), { fresh: ["a", "c"], repeats: ["b"] });
  });
  it("validates title and caption", () => {
    assert.ok(titleProblem(" "));
    assert.equal(titleProblem("Diwali offer"), null);
    assert.ok(captionProblem("x".repeat(1001)));
    assert.equal(captionProblem("hello"), null);
  });
  it("allows moving status but not to itself", () => {
    assert.equal(canMove("pending", "sent"), true);
    assert.equal(canMove("sent", "sent"), false);
  });
  it("tallies", () => {
    assert.deepEqual(tally(["sent", "sent", "pending", "skipped"]), { pending: 1, opened: 0, sent: 2, skipped: 1, total: 4 });
  });
});

describe("which tab somebody is under", () => {
  it("sent needs the person or Kapso to say so; an opened chat and an unanswered send are not sent", () => {
    assert.equal(bucketOf("pending", null), "left");
    assert.equal(bucketOf("opened", null), "incomplete");
    assert.equal(bucketOf("pending", "unknown"), "incomplete");
    assert.equal(bucketOf("sent", null), "sent");
    assert.equal(bucketOf("pending", "delivered"), "sent");
    assert.equal(bucketOf("pending", "failed"), "failed");
    assert.equal(bucketOf("skipped", null), "skipped");
  });
  it("select all takes only the safe ones; an opened chat is by hand; a live or finished one never", () => {
    assert.equal(pickable("pending", null), "yes");
    assert.equal(pickable("pending", "failed"), "yes");
    assert.equal(pickable("opened", null), "warn");
    assert.equal(pickable("pending", "unknown"), "no");
    assert.equal(pickable("pending", "sent"), "no");
    assert.equal(pickable("sent", null), "no");
  });
  it("a failure nobody answered is unknown, a refusal is failed", () => {
    assert.equal(sendStatusOf("failed", "unreachable", false), "unknown");
    assert.equal(sendStatusOf("failed", "131047", false), "failed");
    assert.equal(sendStatusOf("pending", null, false), "pending");
    assert.equal(sendStatusOf("pending", null, true), "unknown");
  });
});
