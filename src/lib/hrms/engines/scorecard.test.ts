import { test } from "node:test";
import assert from "node:assert/strict";
import { WEIGHTS, appealRefusal, attendanceScore, componentsFor, decisionRefusal, effectiveScore, roleOf, taskOutcome, tasksScore, totalOf, type TaskLine } from "./scorecard";

/* The scorecard (HRMS PRD §7): the PRD's weights, tasks 100/50/0, a part nothing can
   score is dropped and its weight shared out. Synthetic figures only. */

test("the PRD's weights, each role totalling 100", () => {
  for (const [role, w] of Object.entries(WEIGHTS)) assert.equal(Object.values(w).reduce((a, b) => a + (b ?? 0), 0), 100, role);
  assert.deepEqual(WEIGHTS.office, { attendance: 34, tasks: 33, accuracy: 33 });
  assert.deepEqual(WEIGHTS.sales, { salesTarget: 60, attendance: 25, tasks: 15 });
  assert.deepEqual(WEIGHTS.production_head, { attendance: 34, tasks: 33, production: 33 });
  assert.deepEqual(WEIGHTS.attendance_only, { attendance: 100 });
});

test("who is on which card, and the telecaller on none", () => {
  assert.equal(roleOf({ department: "Office Staff", position: "Accountant" }), "office");
  assert.equal(roleOf({ department: "Sales", position: "Sales Executive" }), "sales");
  assert.equal(roleOf({ department: "Other", position: "Production Head" }), "production_head");
  assert.equal(roleOf({ department: "Other", position: "Packing Helper" }), "attendance_only");
  assert.equal(roleOf({ department: "Office Staff", position: "Dispatch Loader" }), "attendance_only");
  assert.equal(roleOf({ department: "Office Staff", position: "Telecaller" }), "telecaller", "the PRD leaves its weights open");
  assert.equal(roleOf({ department: null, position: null }), "office");
});

const T = 1_700_000_000_000;
test("a task is on time, late or not done", () => {
  assert.deepEqual(taskOutcome({ status: "done", dueEnd: T, closedAt: T - 1, now: T + 5 }), { score: 100, label: "On time" });
  assert.deepEqual(taskOutcome({ status: "done", dueEnd: T, closedAt: T, now: T + 5 }), { score: 100, label: "On time" });
  assert.deepEqual(taskOutcome({ status: "done", dueEnd: T, closedAt: T + 1, now: T + 5 }), { score: 50, label: "Late" });
  assert.deepEqual(taskOutcome({ status: "missed", dueEnd: T, closedAt: null, now: T + 5 }), { score: 0, label: "Not done" });
  assert.deepEqual(taskOutcome({ status: "doing", dueEnd: T, closedAt: null, now: T + 5 }), { score: 0, label: "Not done" }, "still open past its due");
  assert.equal(taskOutcome({ status: "todo", dueEnd: T, closedAt: null, now: T - 5 }), null, "not due yet: not counted");
});

const task = (id: string, score: 100 | 50 | 0 | null): TaskLine => ({ id, title: id, due: "2026-11-01", outcome: score == null ? null : { score, label: score === 100 ? "On time" : score === 50 ? "Late" : "Not done" } });
test("the tasks component is the mean outcome, less a delay that was not theirs", () => {
  assert.deepEqual(tasksScore([task("a", 100), task("b", 50), task("c", 0)], new Set()), { score: 50, counted: 3, excluded: 0 });
  assert.deepEqual(tasksScore([task("a", 100), task("b", 50), task("c", 0)], new Set(["c"])), { score: 75, counted: 2, excluded: 1 });
  assert.deepEqual(tasksScore([task("a", null)], new Set()), { score: null, counted: 0, excluded: 0 }, "nothing was due");
  assert.equal(tasksScore([], new Set()).score, null);
});

test("a part nothing can score is dropped and its weight shared out, and the card says so", () => {
  const full = componentsFor("office", { attendance: { score: 90, source: "a", evidence: "" }, tasks: { score: 80, source: "t", evidence: "" }, accuracy: { score: 70, source: "m", evidence: "" } });
  assert.equal(totalOf(full).total, Math.round((90 * 34 + 80 * 33 + 70 * 33) / 100 * 10) / 10);
  const noAccuracy = componentsFor("office", { attendance: { score: 90, source: "a", evidence: "" }, tasks: { score: 80, source: "t", evidence: "" } });
  const t = totalOf(noAccuracy);
  assert.deepEqual(t.dropped, ["accuracy"]);
  assert.equal(t.total, Math.round(((90 * 34 + 80 * 33) / 67) * 10) / 10, "34 and 33 restated out of 100");
  assert.equal(t.share.attendance, 50.7);
  assert.equal(totalOf(componentsFor("office", {})).total, null, "nothing scored: no total, not a zero");
});

test("an upheld appeal replaces a figure and the total follows; the original stays on the card", () => {
  const c = componentsFor("attendance_only", { attendance: { score: 80, source: "a", evidence: "" } });
  assert.equal(totalOf(c).total, 80);
  c[0].corrected = { score: 95, reason: "Two flood days were authorised", by: "HR", at: "2026-12-01T00:00:00Z" };
  assert.equal(effectiveScore(c[0]), 95);
  assert.equal(c[0].score, 80);
  assert.equal(totalOf(c).total, 95);
});

test("attendance is paid days over the days there were, held at 100", () => {
  assert.equal(attendanceScore({ paidDays: 27, days: 30 }), 90);
  assert.equal(attendanceScore({ paidDays: 32, days: 30 }), 100);
  assert.equal(attendanceScore({ paidDays: 0, days: 0 }), null);
});

test("an appeal needs a published card, a part, words, and only one open at a time", () => {
  const ok = { published: true, hasOpen: false, body: "Two of those days were authorised", component: "attendance" };
  assert.equal(appealRefusal(ok), null);
  assert.equal(appealRefusal({ ...ok, published: false })?.field, "state");
  assert.match(appealRefusal({ ...ok, hasOpen: true })?.message ?? "", /already have an appeal/);
  assert.equal(appealRefusal({ ...ok, component: "" })?.field, "component");
  assert.equal(appealRefusal({ ...ok, body: "no" })?.field, "body");
});

test("a decision explains itself, and an upheld one names the corrected figure", () => {
  assert.equal(decisionRefusal({ uphold: false, score: "", note: "The days were not authorised" }), null);
  assert.equal(decisionRefusal({ uphold: false, score: "", note: " " })?.field, "note");
  assert.equal(decisionRefusal({ uphold: true, score: "", note: "Right" })?.field, "score");
  assert.equal(decisionRefusal({ uphold: true, score: "101", note: "Right" })?.field, "score");
  assert.equal(decisionRefusal({ uphold: true, score: "95", note: "Right" }), null);
});
