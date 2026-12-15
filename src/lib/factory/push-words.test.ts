import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionRing, hearers, RING } from "./push-words";

test("nobody is rung about their own press, and nobody twice", () => {
  assert.deepEqual(hearers(["a", null, "b", "a", undefined, "c"], "c"), ["a", "b"]);
  assert.deepEqual(hearers(["a"], "a"), []);
});

test("a due time is said on the clock the floor reads", () => {
  assert.equal(RING.given("T-1", "mixing", "NC Thinner base", "15:00").body, "NC Thinner base · do by 3 PM");
});

test("work the supervisor put in the ERP needs nothing; work refused has to be done again", () => {
  const it = { kind: "unposted", taskId: "T-9" };
  assert.deepEqual(decisionRing(it, true, "Put it in the ERP", "ok")?.open, { page: "sync" });
  assert.deepEqual(decisionRing(it, false, "Do it again", "Wrong lot")?.open, { task: "T-9" });
  assert.match(decisionRing(it, false, "Do it again", "Wrong lot")!.body, /Wrong lot/);
});

test("items the app raised by itself ring nobody", () => {
  for (const kind of ["tolerance", "manual", "attribution"]) assert.equal(decisionRing({ kind, taskId: "T-1" }, true, "OK", "fine"), null);
});
