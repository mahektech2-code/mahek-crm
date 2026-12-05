import { test } from "node:test";
import assert from "node:assert/strict";
import { coverProblems, coverStep, coverTarget, dayOfCover, daysInclusive, endPlan, inCoverWindow, overlaps, quickEnd, spanDays, type CoverRouting, type CoverTaskFacts } from "./covers";

const task = (over: Partial<CoverTaskFacts> = {}): CoverTaskFacts => ({ id: "t1", app: "crm", customerId: null, routineId: null, kind: "assigned", dueDate: "2026-12-05", ...over });
const routing: CoverRouting = {
  mainCoverId: "anjali",
  rules: [
    { kind: "app", value: "accounts", toId: "neha" },
    { kind: "customer", value: "patil", toId: "priya" },
  ],
  picks: [
    { refKind: "task", refId: "t9", toId: null },
    { refKind: "routine", refId: "r1", toId: "suresh" },
  ],
};

test("a task goes to the main cover unless a rule or a pick says otherwise", () => {
  assert.deepEqual(coverTarget(routing, task()), { toId: "anjali", why: "main" });
  assert.deepEqual(coverTarget(routing, task({ app: "accounts" })), { toId: "neha", why: "rule" });
  assert.deepEqual(coverTarget(routing, task({ customerId: "patil" })), { toId: "priya", why: "rule" });
});

test("a pick beats every rule, and can keep a task with the person who is away", () => {
  assert.deepEqual(coverTarget(routing, task({ id: "t9", app: "accounts" })), { toId: null, why: "pick" });
  assert.deepEqual(coverTarget(routing, task({ routineId: "r1", kind: "routine" })), { toId: "suresh", why: "pick" });
});

test("rules apply in the order they were written", () => {
  const r: CoverRouting = { mainCoverId: "a", rules: [{ kind: "kind", value: "auto", toId: "b" }, { kind: "app", value: "crm", toId: "c" }], picks: [] };
  assert.equal(coverTarget(r, task({ kind: "auto" })).toId, "b");
  assert.equal(coverTarget(r, task()).toId, "c");
});

test("the window is the days it runs, plus late work when late work moves", () => {
  const w = { startsOn: "2026-12-01", endsOn: "2026-12-15", moveLate: true };
  assert.equal(inCoverWindow(w, "2026-12-01"), true);
  assert.equal(inCoverWindow(w, "2026-12-15"), true);
  assert.equal(inCoverWindow(w, "2026-12-16"), false);
  assert.equal(inCoverWindow(w, "2026-11-20"), true);
  assert.equal(inCoverWindow({ ...w, moveLate: false }, "2026-11-20"), false);
  assert.equal(inCoverWindow({ ...w, endsOn: null }, "2027-06-01"), true);
});

test("overlapping spans, an open end included", () => {
  assert.equal(overlaps({ startsOn: "2026-12-01", endsOn: "2026-12-15" }, { startsOn: "2026-12-15", endsOn: "2026-12-20" }), true);
  assert.equal(overlaps({ startsOn: "2026-12-01", endsOn: "2026-12-15" }, { startsOn: "2026-12-16", endsOn: null }), false);
  assert.equal(overlaps({ startsOn: "2026-12-01", endsOn: null }, { startsOn: "2027-03-01", endsOn: "2027-03-02" }), true);
});

test("the sweep starts a cover on its first day and ends it the day after its last", () => {
  assert.deepEqual(coverStep({ status: "scheduled", startsOn: "2026-12-06", endsOn: "2026-12-10" }, "2026-12-05"), { start: false, end: false });
  assert.deepEqual(coverStep({ status: "scheduled", startsOn: "2026-12-05", endsOn: "2026-12-10" }, "2026-12-05"), { start: true, end: false });
  assert.deepEqual(coverStep({ status: "active", startsOn: "2026-12-01", endsOn: "2026-12-05" }, "2026-12-05"), { start: false, end: false });
  assert.deepEqual(coverStep({ status: "active", startsOn: "2026-12-01", endsOn: "2026-12-05" }, "2026-12-06"), { start: false, end: true });
  assert.deepEqual(coverStep({ status: "scheduled", startsOn: "2026-11-01", endsOn: "2026-11-05" }, "2026-12-06"), { start: true, end: true });
  assert.deepEqual(coverStep({ status: "active", startsOn: "2026-12-01", endsOn: null }, "2030-01-01"), { start: false, end: false });
});

test("days are counted both ends in", () => {
  assert.equal(daysInclusive("2026-12-01", "2026-12-15"), 15);
  assert.deepEqual(dayOfCover({ startsOn: "2026-12-01", endsOn: "2026-12-15" }, "2026-12-05"), { n: 5, of: 15 });
  assert.equal(dayOfCover({ startsOn: "2026-12-01", endsOn: "2026-12-15" }, "2026-11-30"), null);
  assert.deepEqual(dayOfCover({ startsOn: "2026-12-01", endsOn: null }, "2026-12-08"), { n: 8, of: null });
  assert.equal(spanDays("2026-12-30", "2027-01-02").join(","), "2026-12-30,2026-12-31,2027-01-01,2027-01-02");
});

test("the quick spans end on the right day", () => {
  assert.equal(quickEnd("2026-12-01", "7d"), "2026-12-07");
  assert.equal(quickEnd("2026-12-01", "15d"), "2026-12-15");
  assert.equal(quickEnd("2026-12-01", "1m"), "2026-12-31");
  assert.equal(quickEnd("2026-12-01", "6m"), "2027-05-31");
});

test("a cover is refused when it is for the same person, ends before it starts, or starts in the past", () => {
  const base = { awayId: "r", reason: "leave", startsOn: "2026-12-05", endsOn: "2026-12-10", mainCoverId: "a", onEnd: "back", rules: [], picks: [] };
  assert.equal(coverProblems(base, "2026-12-05").length, 0);
  assert.equal(coverProblems({ ...base, mainCoverId: "r" }, "2026-12-05")[0].field, "mainCoverId");
  assert.equal(coverProblems({ ...base, endsOn: "2026-12-01" }, "2026-12-05")[0].field, "endsOn");
  assert.equal(coverProblems({ ...base, startsOn: "2026-12-01" }, "2026-12-05")[0].field, "startsOn");
  assert.equal(coverProblems({ ...base, startsOn: "2026-12-01" }, "2026-12-05", { editing: true }).length, 0);
  assert.equal(coverProblems({ ...base, reason: "other" }, "2026-12-05")[0].field, "reasonNote");
  assert.equal(coverProblems({ ...base, picks: [{ refKind: "task", refId: "x", toId: "r" }] }, "2026-12-05")[0].field, "picks");
});

test("ending sends back what is open, keeps what was done, and leaves what was handed on", () => {
  const m = (over: Partial<Parameters<typeof endPlan>[0][number]>) => ({ moveId: "m", taskId: "t", fromId: "r", toId: "a", status: "todo", assigneeId: "a", fromActive: true, ...over });
  const plan = endPlan([m({ taskId: "open" }), m({ taskId: "done", status: "done" }), m({ taskId: "on", assigneeId: "x" }), m({ taskId: "left", fromActive: false })], "back");
  assert.deepEqual(
    plan.map((p) => [p.taskId, p.outcome, p.assignTo]),
    [
      ["open", "returned", "r"],
      ["done", "done", null],
      ["on", "moved_on", null],
      ["left", "kept", null],
    ],
  );
  assert.equal(endPlan([m({})], "keep")[0].outcome, "kept");
});
