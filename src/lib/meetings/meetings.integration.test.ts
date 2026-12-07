/**
 * MEETINGS, end to end against a real database: what happens to a suggestion
 * once AI has written it. Nothing here calls a model — the meeting is written
 * as if it had been read, and everything after that is the real thing.
 *
 * AI suggests, a person adds: only the meeting's owner or a Meetings admin
 * decides; two Adds make one task; a task nobody could see is refused and the
 * suggestion goes back; Undo takes back only an untouched task; a meeting
 * whose re-read failed keeps its pending suggestions in the queue.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, meetingSuggestions, meetings, taskEvents, tasks, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { today } from "@/lib/recompute";
import { addSuggestion, addSuggestions, dismissSuggestion, saveMeetingDetails, undoSuggestion } from "@/lib/actions/meetings";
import { decidableSuggestions, suggestionCounts, viewerFor } from "@/lib/meetings/service";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type U = typeof users.$inferSelect;

async function makeUser(name: string, grants: Array<[string, "associate" | "manager" | "admin"]>, reportsToId: string | null = null) {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, reportsToId, email: `${name.toLowerCase().replace(/\W+/g, "")}-${randomUUID().slice(0, 4)}@test.local`, passwordHash: "x", role: "associate", initials: name.slice(0, 2).toUpperCase() })
    .returning();
  for (const [app, role] of grants) await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: app as never, role });
  return row;
}

let admin: U; // Meetings admin, Tasks admin (gives to anyone)
let meetingsOnlyAdmin: U; // Meetings admin, ordinary in Tasks
let owner: U; // logged the meeting, associate; Priya reports to them
let other: U; // Meetings associate who did not log it
let priya: U; // has Tasks
let rakesh: U; // no Tasks
let day = "";

async function meeting(by: U, state: "read" | "failed" | "reading" = "read") {
  const mid = id("mtg");
  await db.insert(meetings).values({ id: mid, ref: `MTG-${randomUUID().slice(0, 6)}`, title: "West region sales review", titleGiven: false, heldOn: day, dateGiven: false, sourceKind: "paste", rawText: "notes", aiState: state, aiStage: 5, createdById: by.id });
  return mid;
}

async function suggest(mid: string, title: string, to: U | null, seq = 1) {
  const sid = id("msg");
  await db.insert(meetingSuggestions).values({ id: sid, meetingId: mid, seq, title, assigneeId: to?.id ?? null, assigneeName: to?.name ?? "Somebody", app: "tasks", priority: "normal", dueDate: day, quote: "Priya, you send it.", lineSeq: null });
  return sid;
}

const status = async (sid: string) => (await db.select({ s: meetingSuggestions.status, t: meetingSuggestions.taskId }).from(meetingSuggestions).where(eq(meetingSuggestions.id, sid)))[0];

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table meeting_suggestions, meeting_actions, meeting_people, meeting_lines, meeting_files, meetings,
      task_cover_moves, task_events, tasks, task_batches, audit_log, notifications, app_module_access, app_access, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  day = await today();
  admin = await makeUser("Vikram Shah", [["meetings", "admin"], ["tasks", "admin"]]);
  meetingsOnlyAdmin = await makeUser("Suresh Kumar", [["meetings", "admin"], ["tasks", "associate"]]);
  owner = await makeUser("Deepa Nair", [["meetings", "associate"], ["tasks", "manager"]]);
  other = await makeUser("Neha Joshi", [["meetings", "associate"], ["tasks", "associate"]]);
  priya = await makeUser("Priya Sharma", [["tasks", "associate"]], owner.id);
  rakesh = await makeUser("Rakesh Yadav", [["crm", "associate"]]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("A suggested task", () => {
  test("becomes a task only when its owner adds it, with the meeting named on it", async () => {
    const mid = await meeting(owner);
    const sid = await suggest(mid, "Send the new price list to Shree Ganesh Traders", priya);

    setTestUser(other);
    const refused = await addSuggestion(sid);
    assert.equal(refused.ok, false, "somebody who did not log it, and is not an admin, cannot decide it");
    assert.equal((await status(sid)).s, "pending");

    setTestUser(owner);
    const r = await addSuggestion(sid);
    assert.ok(r.ok, r.ok ? "" : r.error);
    const [t] = await db.select().from(tasks).where(eq(tasks.id, r.data.taskId));
    assert.equal(t.assigneeId, priya.id);
    assert.equal(t.title, "Send the new price list to Shree Ganesh Traders");
    assert.deepEqual(await status(sid), { s: "added", t: t.id });
    const events = await db.select({ body: taskEvents.body }).from(taskEvents).where(eq(taskEvents.taskId, t.id));
    assert.ok(events.some((e) => /Suggested by meeting MTG-/.test(e.body ?? "")), "the task says which meeting it came from");
  });

  test("pressed twice at once makes one task", async () => {
    const mid = await meeting(owner);
    const sid = await suggest(mid, "Chase stores for the Kolhapur cans", priya);
    setTestUser(admin);
    const [a, b] = await Promise.all([addSuggestion(sid), addSuggestion(sid)]);
    assert.equal([a, b].filter((x) => x.ok).length, 1);
    assert.equal((await db.select().from(tasks)).length, 1);
  });

  test("for somebody without the Tasks app is refused and goes back to the queue", async () => {
    const mid = await meeting(owner);
    const sid = await suggest(mid, "Get the sample cans out", rakesh);
    const ok = await suggest(mid, "Send the price list", priya, 2);
    setTestUser(admin);
    const r = await addSuggestions([sid, ok]);
    assert.ok(r.ok);
    assert.equal(r.data.added, 1);
    assert.equal(r.data.failed.length, 1);
    assert.equal((await status(sid)).s, "pending", "the claim was rolled back");
    assert.equal((await db.select().from(tasks)).length, 1);
  });

  test("goes through the decider's own Tasks permissions: Meetings never widens who they can give tasks to", async () => {
    const mid = await meeting(owner);
    const sid = await suggest(mid, "Send the price list", priya);
    setTestUser(meetingsOnlyAdmin);
    const r = await addSuggestion(sid);
    assert.equal(r.ok, false, "Priya is not under Suresh, and Suresh cannot give tasks to anyone");
    assert.match(r.ok ? "" : r.error, /org chart/);
    assert.equal((await status(sid)).s, "pending", "the claim was rolled back");
  });

  test("with nobody to give it to cannot be added", async () => {
    const mid = await meeting(owner);
    const sid = await suggest(mid, "Somebody look at the Pune split", null);
    setTestUser(admin);
    const r = await addSuggestion(sid);
    assert.equal(r.ok, false);
    assert.equal((await status(sid)).s, "pending");
  });
});

describe("Undo", () => {
  test("takes back an untouched task, and refuses one somebody has started", async () => {
    const mid = await meeting(owner);
    const a = await suggest(mid, "Call Patil Auto on Monday", priya, 1);
    const b = await suggest(mid, "Send the price list", priya, 2);
    setTestUser(owner);
    const ra = await addSuggestion(a);
    const rb = await addSuggestion(b);
    assert.ok(ra.ok && rb.ok);

    const back = await undoSuggestion(a);
    assert.ok(back.ok, back.ok ? "" : back.error);
    assert.deepEqual(await status(a), { s: "pending", t: null });
    assert.equal((await db.select().from(tasks).where(eq(tasks.id, ra.data.taskId))).length, 0, "the task is gone");

    await db.update(tasks).set({ status: "doing" }).where(eq(tasks.id, rb.data.taskId));
    const refused = await undoSuggestion(b);
    assert.equal(refused.ok, false);
    assert.equal((await status(b)).s, "added");
  });

  test("puts a dismissed suggestion back in the queue", async () => {
    const mid = await meeting(owner);
    const sid = await suggest(mid, "Review the Pune target split", priya);
    setTestUser(owner);
    assert.ok((await dismissSuggestion(sid)).ok);
    assert.equal((await status(sid)).s, "dismissed");
    assert.ok((await undoSuggestion(sid)).ok);
    assert.equal((await status(sid)).s, "pending");
  });
});

describe("The queue", () => {
  test("keeps a meeting's pending suggestions when its re-read failed, and hides them only while it is being read", async () => {
    const failed = await meeting(owner, "failed");
    const reading = await meeting(owner, "reading");
    await suggest(failed, "Follow up the Nashik leads", priya);
    await suggest(reading, "Being replaced right now", priya);
    const v = await viewerFor(admin);
    const listed = (await decidableSuggestions(v, { status: "pending" })).map((s) => s.title);
    assert.deepEqual(listed, ["Follow up the Nashik leads"]);
    assert.equal((await suggestionCounts(v)).pending, 1);

    /* A read a deploy killed is stuck in 'reading': past 15 minutes it counts again. */
    await db.execute(sql`update meetings set updated_at = now() - interval '20 minutes' where id = ${reading}`);
    assert.equal((await suggestionCounts(v)).pending, 2);
  });

  test("shows an associate only the meetings they logged; an admin sees every one", async () => {
    await suggest(await meeting(owner), "Owner's", priya);
    await suggest(await meeting(other), "Other's", priya);
    assert.deepEqual((await decidableSuggestions(await viewerFor(owner))).map((s) => s.title), ["Owner's"]);
    assert.equal((await decidableSuggestions(await viewerFor(admin))).length, 2);
  });
});

describe("Editing a meeting's details", () => {
  const details = (title: string, heldOn: string) => ({ title, kind: "internal", heldOn, startsAt: null, durationMin: null, place: null, summary: null, people: [] });

  test("refuses a date that does not exist instead of failing the save", async () => {
    const mid = await meeting(owner);
    setTestUser(owner);
    const r = await saveMeetingDetails(mid, details("West region sales review", "2026-02-30"));
    assert.equal(r.ok, false);
    assert.equal(r.ok ? "" : r.code, "validation");
  });

  test("marks the title or date as typed only when somebody changed it", async () => {
    const mid = await meeting(owner);
    setTestUser(owner);
    assert.ok((await saveMeetingDetails(mid, details("West region sales review", day))).ok);
    let [m] = await db.select({ t: meetings.titleGiven, d: meetings.dateGiven }).from(meetings).where(eq(meetings.id, mid));
    assert.deepEqual(m, { t: false, d: false }, "saving what AI read back unchanged leaves a re-read free to correct it");

    assert.ok((await saveMeetingDetails(mid, details("West sales review — December", day))).ok);
    [m] = await db.select({ t: meetings.titleGiven, d: meetings.dateGiven }).from(meetings).where(eq(meetings.id, mid));
    assert.deepEqual(m, { t: true, d: false });
  });
});
