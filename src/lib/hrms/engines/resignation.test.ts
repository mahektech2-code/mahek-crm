import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, disputeRefusal, noticeGiven, noticeLine, proposedLastDay, resignationRefusal, seenCurrent, statementHash, statementOpenToLeaver, type FnfLineLike } from "./resignation";

const lines: FnfLineLike[] = [
  { key: "salary", label: "Salary", paise: 2000000, kind: "pay" },
  { key: "advance", label: "Advance", paise: 300000, kind: "recover" },
  { key: "notice", label: "Unserved notice", paise: 100000, kind: "shown" },
];
const ok = { today: "2026-12-22", lastDay: "2027-01-21", reason: "Moving to Pune", waiting: false, exitUnderWay: false };

test("the standard notice proposes a last day in calendar days", () => {
  assert.equal(addDays("2026-12-22", 30), "2027-01-21");
  assert.equal(proposedLastDay("2026-12-22", 30), "2027-01-21");
  assert.equal(addDays("2026-02-27", 2), "2026-03-01");
  assert.equal(noticeGiven("2026-12-22", "2027-01-21"), 30);
});

test("a resignation needs a future day and a reason, and only one waits at a time", () => {
  assert.equal(resignationRefusal(ok), null);
  assert.equal(resignationRefusal({ ...ok, lastDay: "2026-12-22" }), null, "today is allowed");
  assert.equal(resignationRefusal({ ...ok, lastDay: "2026-12-21" })?.field, "lastDay");
  assert.equal(resignationRefusal({ ...ok, lastDay: "soon" })?.field, "lastDay");
  assert.equal(resignationRefusal({ ...ok, reason: " " })?.field, "reason");
  assert.match(resignationRefusal({ ...ok, waiting: true })?.message ?? "", /already given a resignation/);
  assert.match(resignationRefusal({ ...ok, exitUnderWay: true })?.message ?? "", /already recorded your leaving/);
});

test("the notice line says where they stand against the standard and promises no deduction", () => {
  assert.match(noticeLine("2026-12-22", "2027-01-21", 30), /30 days of notice — the company’s standard is 30\./);
  assert.match(noticeLine("2026-12-22", "2027-01-05", 30), /14 days of notice — the company’s standard is 30\. HR will tell you what that means for you; nothing is deducted automatically/);
  assert.match(noticeLine("2026-12-22", "2026-12-23", 0), /^1 day of notice\.$/);
});

test("the statement is the leaver's to read only once management has approved it", () => {
  assert.equal(statementOpenToLeaver({ lines, approvedAt: null }), false);
  assert.equal(statementOpenToLeaver({ lines: null, approvedAt: new Date() }), false);
  assert.equal(statementOpenToLeaver({ lines, approvedAt: new Date() }), true);
});

test("'seen' lapses the moment a figure on the statement changes", () => {
  const h = statementHash(lines);
  assert.equal(seenCurrent({ seenHash: h, lines }), true);
  assert.equal(seenCurrent({ seenHash: h, lines: lines.map((l) => (l.key === "advance" ? { ...l, paise: 350000 } : l)) }), false);
  assert.equal(seenCurrent({ seenHash: null, lines }), false);
  assert.equal(statementHash(lines.map((l) => ({ ...l, label: "reworded", note: "x" }))), h, "wording is not a figure");
});

test("a question needs words, and one waits at a time", () => {
  assert.equal(disputeRefusal({ body: "Why is the advance ₹3,000?", open: false, settled: false }), null);
  assert.equal(disputeRefusal({ body: "hi", open: false, settled: false })?.field, "reason");
  assert.match(disputeRefusal({ body: "Why is the advance ₹3,000?", open: true, settled: false })?.message ?? "", /already have a question/);
  assert.equal(disputeRefusal({ body: "x".repeat(2001), open: false, settled: false })?.field, "reason");
});
