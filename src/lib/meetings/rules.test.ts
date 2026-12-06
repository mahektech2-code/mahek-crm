import test from "node:test";
import assert from "node:assert/strict";
import {
  addDaysIso,
  addProblems,
  canDecide,
  dueFor,
  durationLabel,
  endTime,
  fileKind,
  flowStep,
  initials,
  looksLikeText,
  meetingState,
  normaliseTime,
  parseLines,
  plainFrom,
  taskNote,
} from "./rules";

test("bracketed timestamps keep the time and the speaker", () => {
  const lines = parseLines("[00:14:32] Deepa: Send the statements first.\n[00:15:01] Vikram: Agreed.");
  assert.deepEqual(lines, [
    { seq: 1, at: "00:14:32", speaker: "Deepa", body: "Send the statements first." },
    { seq: 2, at: "00:15:01", speaker: "Vikram", body: "Agreed." },
  ]);
});

test("a speaker then a time, and a time then a speaker, both read", () => {
  assert.deepEqual(parseLines("Priya (02:10): Price list goes today."), [{ seq: 1, at: "02:10", speaker: "Priya", body: "Price list goes today." }]);
  assert.deepEqual(parseLines("6:45 - Mahesh: samples by Wednesday"), [{ seq: 1, at: "06:45", speaker: "Mahesh", body: "samples by Wednesday" }]);
});

test("plain notes become one line each, and headings are not speakers", () => {
  const lines = parseLines("Call with Nashik Lubes\n\nAgenda: price and credit\n- Mahesh to take samples\nDeepa: open the account");
  assert.equal(lines.length, 4);
  assert.equal(lines[1].speaker, null);
  assert.equal(lines[1].body, "Agenda: price and credit");
  assert.equal(lines[2].body, "Mahesh to take samples");
  assert.equal(lines[3].speaker, "Deepa");
});

test("WebVTT cues carry their start time and voice", () => {
  const vtt = "WEBVTT\n\n1\n00:00:02.000 --> 00:00:05.000\n<v Sunil>We can take 300 L a month.</v>\n\n00:00:06.500 --> 00:00:09.000\nVikram: Mahesh, samples by Wednesday.";
  assert.deepEqual(parseLines(vtt), [
    { seq: 1, at: "00:00:02", speaker: "Sunil", body: "We can take 300 L a month." },
    { seq: 2, at: "00:00:06", speaker: "Vikram", body: "Mahesh, samples by Wednesday." },
  ]);
});

test("SRT continuation lines join their turn", () => {
  const srt = "1\n00:00:01,000 --> 00:00:04,000\nDeepa: we need the GST papers\nbefore the account opens.\n";
  assert.deepEqual(parseLines(srt), [{ seq: 1, at: "00:00:01", speaker: "Deepa", body: "we need the GST papers before the account opens." }]);
});

test("Devanagari speaker names read", () => {
  assert.equal(parseLines("दीपा: कल स्टेटमेंट भेजो")[0].speaker, "दीपा");
});

test("state is derived from the reading and what is undecided", () => {
  assert.equal(meetingState("reading", 3), "reading");
  assert.equal(meetingState("failed", 0), "failed");
  assert.equal(meetingState("read", 2), "needs_review");
  assert.equal(meetingState("read", 0), "reviewed");
  assert.equal(flowStep("needs_review", 0), 2);
  assert.equal(flowStep("reviewed", 2), 4);
  assert.equal(flowStep("reviewed", 0), 3);
});

test("only the owner, a Meetings admin or a platform admin decides", () => {
  assert.equal(canDecide({ userId: "u1", meetingsLevel: "associate", platformAdmin: false }, "u1"), true);
  assert.equal(canDecide({ userId: "u2", meetingsLevel: "manager", platformAdmin: false }, "u1"), false);
  assert.equal(canDecide({ userId: "u2", meetingsLevel: "admin", platformAdmin: false }, "u1"), true);
  assert.equal(canDecide({ userId: "u2", meetingsLevel: null, platformAdmin: true }, "u1"), true);
});

test("times are normalised or refused", () => {
  assert.equal(normaliseTime("3pm"), "15:00");
  assert.equal(normaliseTime("3:30 PM"), "15:30");
  assert.equal(normaliseTime("12am"), "00:00");
  assert.equal(normaliseTime("10.30"), "10:30");
  assert.equal(normaliseTime("15:00"), "15:00");
  assert.equal(normaliseTime("3"), null);
  assert.equal(normaliseTime("25:00"), null);
  assert.equal(normaliseTime(""), null);
});

test("a due date before the meeting is a misreading, and falls back to the default", () => {
  assert.equal(dueFor("2026-12-08", "2026-12-05", 2), "2026-12-08");
  assert.equal(dueFor("2026-12-01", "2026-12-05", 2), "2026-12-07");
  assert.equal(dueFor("", "2026-12-31", 2), "2027-01-02");
  assert.equal(addDaysIso("2026-02-28", 1), "2026-03-01");
});

test("durations and end times", () => {
  assert.equal(durationLabel(70), "1 h 10 min");
  assert.equal(durationLabel(60), "1 h");
  assert.equal(durationLabel(40), "40 min");
  assert.equal(durationLabel(null), "—");
  assert.equal(endTime("11:00", 70), "12:10");
});

test("file kinds and text sniffing", () => {
  assert.equal(fileKind("a.pdf", "application/pdf"), "PDF");
  assert.equal(fileKind("call.vtt", "text/plain"), "VTT");
  assert.equal(fileKind("notes.md", ""), "MD");
  assert.equal(fileKind("board.jpg", "image/jpeg"), "IMG");
  assert.equal(looksLikeText(new TextEncoder().encode("Hello — नमस्ते")), true);
  assert.equal(looksLikeText(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x01])), false);
  assert.equal(plainFrom("a.html", "<p>One</p><p>Two &amp; three</p>"), "One\nTwo & three");
});

test("the note carries the meeting and the line", () => {
  assert.equal(
    taskNote({ ref: "MTG-0148", title: "West region sales review", at: "00:14:32", speaker: "Vikram", quote: "Deepa, call them Monday." }),
    "From meeting MTG-0148 · West region sales review.\n“Deepa, call them Monday.” — 00:14:32, Vikram",
  );
});

test("a suggestion with nobody to give it to cannot be added", () => {
  const p = addProblems({ title: "Call Patil Auto", assigneeId: null, dueDate: "2026-12-08", priority: "high", app: "tasks" }, ["tasks", "crm"]);
  assert.equal(p.length, 1);
  assert.match(p[0], /who it is for/);
  assert.equal(initials("Deepa Kulkarni"), "DK");
  assert.equal(initials("Priya"), "PR");
});

test("a link may only reach the open internet", async () => {
  const { privateAddress } = await import("./rules");
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:172.16.0.1", "64:ff9b::a9fe:a9fe", "[::1]", "not-an-ip"]) {
    assert.equal(privateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "142.250.183.14", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(privateAddress(ip), false, ip);
  }
});

test("a date that does not exist is not a date", async () => {
  const { isIsoDate } = await import("./rules");
  assert.equal(isIsoDate("2026-02-28"), true);
  assert.equal(isIsoDate("2028-02-29"), true);
  for (const d of ["2026-02-29", "2026-02-30", "2026-04-31", "2026-13-01", "2026-12-5", "", null]) assert.equal(isIsoDate(d), false, String(d));
});

test("reading again never brings back a suggestion somebody already decided", async () => {
  const { alreadyDecided } = await import("./rules");
  const decided = [
    { title: "Send the new price list to Shree Ganesh Traders", assigneeId: "u_priya", lineSeq: 6 },
    { title: "Hold new orders for Patil Auto", assigneeId: "u_deepa", lineSeq: 9 },
  ];
  assert.equal(alreadyDecided({ title: "Send the new price list to Shree Ganesh Traders.", assigneeId: "u_priya", lineSeq: 7 }, decided), true, "same words, punctuation aside");
  assert.equal(alreadyDecided({ title: "Put Patil Auto's new orders on hold", assigneeId: "u_deepa", lineSeq: 9 }, decided), true, "same line, same person");
  assert.equal(alreadyDecided({ title: "Call Patil Auto on Monday", assigneeId: "u_deepa", lineSeq: 10 }, decided), false);
  assert.equal(alreadyDecided({ title: "Hold it", assigneeId: "u_rakesh", lineSeq: 9 }, decided), false, "same line, somebody else");
});
