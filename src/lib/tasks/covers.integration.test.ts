/**
 * COVERS, end to end against a real database.
 *
 * A manager sets one up for somebody below them: their open tasks in the
 * window move where the main cover, the rules and the task-by-task picks say,
 * and a pick can keep one with them. While it runs, a task given to them and
 * their routine's day go to whoever covers. Ending it sends what is open back
 * and leaves what was done. A cover linked to a leave follows the leave.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsLeaveRequests, taskCoverMoves, taskCovers, tasks, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { today } from "@/lib/recompute";
import { closeTask, createTask } from "@/lib/actions/tasks";
import { saveRoutine } from "@/lib/actions/task-routines";
import { cancelCover, decideCover, endCoverNow, loadCoverNotice, saveCover, type CoverInputWire } from "@/lib/actions/task-covers";
import { coverDetail, coverForApprovedLeave, coverList, syncCovers, uncoveredLeaves } from "@/lib/tasks/cover-service";
import { writeRoutineTasks } from "@/lib/tasks/routine-service";
import { plusDays } from "@/lib/tasks/rules";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function makeUser(name: string, reportsToId: string | null = null, apps: ("tasks" | "crm" | "accounts")[] = ["tasks", "crm"]) {
  const employeeId = id("emp");
  await db.insert(employees).values({ id: employeeId, rowNumber: 1, employeeCode: employeeId, name, position: "Telecaller", department: "Sales", raw: {}, rowHash: employeeId });
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\W+/g, "")}-${randomUUID().slice(0, 4)}@test.local`,
      passwordHash: "x",
      role: reportsToId ? "associate" : "manager",
      initials: name.slice(0, 2).toUpperCase(),
      reportsToId,
      employeeId,
    })
    .returning();
  for (const app of apps) await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app, role: reportsToId ? "associate" : "manager" });
  return row;
}

let vikram: typeof users.$inferSelect; // manager
let rakesh: typeof users.$inferSelect; // away
let anjali: typeof users.$inferSelect; // main cover
let neha: typeof users.$inferSelect; // takes Accounts
let day = "";

const holder = async (title: string) => (await db.select({ a: tasks.assigneeId }).from(tasks).where(eq(tasks.title, title)))[0]?.a;

async function give(title: string, to: string, opts: { app?: string; dueDate?: string; coverChoice?: "cover" | "anyway" } = {}) {
  setTestUser(vikram);
  const r = await createTask({ title, app: opts.app ?? "crm", customerId: null, dueDate: opts.dueDate ?? day, dueTime: null, priority: "normal", note: "", checklist: "", proofRequired: false, assigneeIds: [to], coverChoice: opts.coverChoice });
  assert.ok(r.ok, r.ok ? "" : r.error);
}

const cover = (over: Partial<CoverInputWire> = {}): CoverInputWire => ({
  awayId: rakesh.id,
  reason: "leave",
  reasonNote: null,
  note: "Back soon",
  hrmsLeaveId: null,
  startsOn: day,
  endsOn: plusDays(day, 14),
  mainCoverId: anjali.id,
  moveLate: true,
  redirectNew: true,
  followAuto: true,
  tellManager: true,
  onEnd: "back",
  rules: [],
  picks: [],
  ...over,
});

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table task_cover_moves, task_cover_picks, task_cover_rules, task_covers, hrms_leave_requests, task_routines, task_transfers, task_events, tasks, task_batches,
      audit_log, notifications, app_module_access, app_access, users, employees, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  day = await today();
  vikram = await makeUser("Vikram Shah", null, ["tasks", "crm", "accounts"]);
  rakesh = await makeUser("Rakesh Iyer", vikram.id, ["tasks", "crm", "accounts"]);
  anjali = await makeUser("Anjali Rao", vikram.id);
  neha = await makeUser("Neha Joshi", vikram.id, ["tasks", "crm", "accounts"]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("A cover", () => {
  test("moves the open tasks in its window where the main cover, a rule and a pick say", async () => {
    await give("Call back Shree Ganesh", rakesh.id);
    await give("Approve credit note", rakesh.id, { app: "accounts" });
    await give("Renew insurance", rakesh.id);
    await give("Late price list", rakesh.id, { dueDate: plusDays(day, -2) });
    await give("After the cover", rakesh.id, { dueDate: plusDays(day, 30) });
    const keep = (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.title, "Renew insurance")))[0].id;

    setTestUser(vikram);
    const r = await saveCover(cover({ rules: [{ kind: "app", value: "accounts", toId: neha.id }], picks: [{ refKind: "task", refId: keep, toId: null }] }));
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.data.moved, 3);
    assert.equal(await holder("Call back Shree Ganesh"), anjali.id);
    assert.equal(await holder("Approve credit note"), neha.id, "the Accounts rule");
    assert.equal(await holder("Late price list"), anjali.id, "late work moves too");
    assert.equal(await holder("Renew insurance"), rakesh.id, "kept by the pick");
    assert.equal(await holder("After the cover"), rakesh.id, "outside the window");

    const [c] = await db.select().from(taskCovers);
    assert.equal(c.status, "active");
    const view = await coverDetail(vikram, c.id, day);
    assert.equal(view?.counts.moved, 3);
    assert.equal(view?.counts.late, 1);
    assert.equal(view?.stayed, 1);
    assert.equal((await coverList(vikram, "active", day)).rows.length, 1);
  });

  test("is set only by somebody above the person, and never onto themselves", async () => {
    setTestUser(anjali);
    const r = await saveCover(cover());
    assert.ok(!r.ok);
    setTestUser(vikram);
    const self = await saveCover(cover({ mainCoverId: rakesh.id }));
    assert.ok(!self.ok);
    assert.equal(self.ok ? "" : self.fieldErrors?.[0].field, "mainCoverId");
  });

  test("refuses to send a task to somebody who can't open its app", async () => {
    await give("Approve credit note", rakesh.id, { app: "accounts" });
    const suresh = await makeUser("Suresh Kumar", vikram.id, ["crm"]);
    setTestUser(vikram);
    const r = await saveCover(cover({ mainCoverId: suresh.id }));
    assert.ok(!r.ok, "Suresh holds neither Accounts nor Tasks");
    assert.match(r.ok ? "" : r.error, /can't open/);
  });

  test("while it runs, a task given to them goes to the cover — unless the giver says anyway", async () => {
    setTestUser(vikram);
    assert.ok((await saveCover(cover())).ok);
    const notice = await loadCoverNotice({ app: "crm", dueDate: day, assigneeIds: [rakesh.id] });
    assert.ok(notice.ok);
    assert.equal(notice.data[0]?.toId, anjali.id);
    await give("Given while away", rakesh.id);
    await give("Given anyway", rakesh.id, { coverChoice: "anyway" });
    assert.equal(await holder("Given while away"), anjali.id);
    assert.equal(await holder("Given anyway"), rakesh.id);
    const moves = await db.select().from(taskCoverMoves);
    assert.equal(moves.find((m) => m.why === "new")?.fromId, rakesh.id);
  });

  test("while it runs, their routine's day is written to whoever covers it", async () => {
    setTestUser(vikram);
    assert.ok((await saveCover(cover({ startsOn: plusDays(day, 1) }))).ok);
    const routine = await saveRoutine({ assigneeId: rakesh.id, title: "Daily call report", app: "crm", priority: "normal", frequency: "daily", weekdays: [0, 1, 2, 3, 4, 5, 6], dayOfMonth: null, completeByDay: null, startTime: null, dueTime: null, proofRequired: false, checklist: "" });
    assert.ok(routine.ok, routine.ok ? "" : routine.error);
    assert.equal((await syncCovers(plusDays(day, 1))).started, 1);
    await writeRoutineTasks(plusDays(day, 1));
    const written = await db.select().from(tasks).where(sql`${tasks.title} = 'Daily call report' and ${tasks.routineDay} = ${plusDays(day, 1)}`);
    assert.equal(written.length, 1, "written once, not for both");
    assert.equal(written[0].assigneeId, anjali.id);
    await writeRoutineTasks(plusDays(day, 1));
    assert.equal((await db.select().from(tasks).where(sql`${tasks.title} = 'Daily call report' and ${tasks.routineDay} = ${plusDays(day, 1)}`)).length, 1);
  });

  test("ended early sends the open ones back and leaves the done ones", async () => {
    await give("Open one", rakesh.id);
    await give("Done one", rakesh.id);
    setTestUser(vikram);
    const r = await saveCover(cover());
    assert.ok(r.ok);
    const done = (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.title, "Done one")))[0].id;
    setTestUser(anjali);
    const closed = await closeTask(done, { remark: "Sent it", confirmed: true, attachmentIds: [] });
    assert.ok(closed.ok, closed.ok ? "" : closed.error);

    setTestUser(vikram);
    const ended = await endCoverNow(r.ok ? r.data.id : "", { lastDay: day, choice: "back", note: "Back early" });
    assert.ok(ended.ok, ended.ok ? "" : ended.error);
    assert.equal(await holder("Open one"), rakesh.id);
    assert.equal(await holder("Done one"), anjali.id);
    const moves = await db.select().from(taskCoverMoves);
    assert.ok(moves.every((m) => m.settledAt));
    assert.deepEqual(moves.map((m) => m.outcome).sort(), ["done", "returned"]);
    await give("After it ended", rakesh.id);
    assert.equal(await holder("After it ended"), rakesh.id);
  });

  test("set to ask waits for a decision when its dates run out", async () => {
    await give("Open one", rakesh.id);
    setTestUser(vikram);
    const r = await saveCover(cover({ endsOn: day, onEnd: "ask" }));
    assert.ok(r.ok);
    await syncCovers(plusDays(day, 1));
    const [c] = await db.select().from(taskCovers);
    assert.equal(c.status, "ended");
    assert.equal(c.settledAt, null);
    assert.equal(await holder("Open one"), anjali.id, "nothing moves until somebody decides");
    assert.ok((await decideCover(c.id, "keep")).ok);
    assert.equal(await holder("Open one"), anjali.id);
    assert.ok((await db.select().from(taskCovers))[0].settledAt);
  });

  test("not started can be called off, and moves nothing", async () => {
    await give("Open one", rakesh.id);
    setTestUser(vikram);
    const r = await saveCover(cover({ startsOn: plusDays(day, 3) }));
    assert.ok(r.ok && r.data.moved === 0);
    assert.ok((await cancelCover(r.ok ? r.data.id : "")).ok);
    assert.equal((await db.select().from(taskCovers))[0].status, "cancelled");
    assert.equal(await holder("Open one"), rakesh.id);
  });
});

describe("A cover from a leave", () => {
  async function leave(status: string, start: string, end: string) {
    const [l] = await db
      .insert(hrmsLeaveRequests)
      .values({ id: id("lv"), reqNo: `LV-${randomUUID().slice(0, 4)}`, employeeId: rakesh.employeeId!, appliedOn: day, type: "Casual", startDate: start, endDate: end, days: 3, status })
      .returning();
    return l;
  }

  test("an approved leave with work due and no cover is flagged, and stops being once covered", async () => {
    await give("Due in the leave", rakesh.id, { dueDate: plusDays(day, 2) });
    const l = await leave("Approved", plusDays(day, 1), plusDays(day, 3));
    assert.equal((await uncoveredLeaves(vikram, day)).length, 1);
    const c = await coverForApprovedLeave(vikram.id, l.id, anjali.id);
    assert.ok("id" in c);
    assert.equal((await uncoveredLeaves(vikram, day)).length, 0);
  });

  test("follows its leave: new dates move it, a rejected leave calls it off", async () => {
    const l = await leave("Approved", plusDays(day, 2), plusDays(day, 4));
    const c = await coverForApprovedLeave(vikram.id, l.id, anjali.id);
    assert.ok("id" in c);
    await db.update(hrmsLeaveRequests).set({ endDate: plusDays(day, 6) }).where(eq(hrmsLeaveRequests.id, l.id));
    await syncCovers(day);
    assert.equal((await db.select().from(taskCovers))[0].endsOn, plusDays(day, 6));
    await db.update(hrmsLeaveRequests).set({ status: "Rejected" }).where(eq(hrmsLeaveRequests.id, l.id));
    await syncCovers(day);
    assert.equal((await db.select().from(taskCovers))[0].status, "cancelled");
  });
});
