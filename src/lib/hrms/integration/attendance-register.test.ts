/**
 * HR's attendance register against a real database, through the real
 * handlers: what each cell counts as and Paid days, a correction kept beside
 * the punch, the day off worked decided, and the monthly lock — refused while
 * anything is open, refusing changes once closed, reopened only by an
 * administrator with a reason.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  employees,
  hrmsAttendance,
  hrmsAttendanceCorrections,
  hrmsAttendanceDecisions,
  hrmsAttendanceLocks,
  hrmsHolidays,
  hrmsLeaveCredits,
  hrmsLeaveRequests,
  hrmsUserPowers,
  mbosAttendanceDays,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { today } from "@/lib/hrms/server";
import { shiftMonth } from "@/lib/hrms/engines/attendance-month";
import { extraDayPay, lockRefusal, openWords, registerMonth } from "@/lib/hrms/services/attendance-register";
import { allPeople } from "@/lib/hrms/services/people";
import { weekdayOf } from "@/lib/hrms/time";
import { approvedLeave } from "@/lib/hrms/services/attendance";
import { seedConfig } from "@/lib/config/store";
import { testPhone } from "@/lib/test-phone";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import type { MbosPrincipal } from "@/lib/services/mbos-service";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = (k: string) => {
  const m = hrmsScreenModule(k);
  if (!m) throw new Error(`no ${k} module`);
  return m;
};

async function person(name: string) {
  const [e] = await db
    .insert(employees)
    .values({
      id: id("emp"),
      rowNumber: 0,
      employeeCode: `R-${Math.floor(Math.random() * 1e6)}`,
      name,
      officeName: "Ambernath",
      position: "Machine operator",
      department: "Factory",
      status: "active",
      raw: {},
      rowHash: "reg",
      sheetStatus: "present",
      source: "hrms",
      netSalaryPaise: 2000000,
      gender: "Male",
    })
    .returning();
  return e;
}

async function account(name: string, emp: { id: string } | null, level: "associate" | "manager" | "admin", powers: string[] = []) {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\s/g, ".")}.${randomUUID().slice(0, 6)}@reg.test`,
      phone: testPhone(),
      passwordHash: "x",
      role: level === "admin" ? "manager" : level,
      initials: name.slice(0, 2).toUpperCase(),
      employeeId: emp?.id ?? null,
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: level });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}

async function as(u: typeof users.$inferSelect) {
  setTestUser(u);
  return hrmsContext();
}

describe("the attendance register", () => {
  /* A finished month, two back, so the lock may close it. */
  const month = shiftMonth(today().slice(0, 7), -2);
  const d = (n: number) => `${month}-${String(n).padStart(2, "0")}`;
  let worker: typeof employees.$inferSelect;
  let hrUser: typeof users.$inferSelect;
  let adminUser: typeof users.$inferSelect;
  let workerUser: typeof users.$inferSelect;
  let missedId: string;
  let fullId: string;
  let leaveId: string;

  before(async () => {
    await db.execute(
      sql`truncate hrms_attendance_corrections, hrms_attendance_locks, hrms_attendance_decisions, hrms_attendance, hrms_holidays, hrms_leave_requests, hrms_leave_credits, hrms_leave_day_changes, hrms_help, hrms_workday_claims, hrms_staff_timings, hrms_office_timings cascade`,
    );
    await seedConfig();
    worker = await person("Ramesh Patil");
    workerUser = await account("Ramesh Patil", worker, "associate");
    hrUser = await account("Kavita Hr", await person("Kavita Hr"), "associate", ["hr", "payroll", "editAtt", "checkoutStaff", "approveLeave"]);
    adminUser = await account("Farhan Admin", await person("Farhan Admin"), "admin");

    fullId = id("hatt");
    missedId = id("hatt");
    await db.insert(hrmsAttendance).values([
      { id: fullId, employeeId: worker.id, date: d(3), checkIn: "09:00", checkOut: "18:00" },
      { id: missedId, employeeId: worker.id, date: d(4), checkIn: "08:58" },
      /* A weekly off worked anyway: stamped as the punch-in stamps it. */
      { id: id("hatt"), employeeId: worker.id, date: d(7), checkIn: "10:00", checkOut: "14:00", offDay: "holiday" },
    ]);
    await db.insert(hrmsHolidays).values({ id: id("hhol"), date: d(7), category: "Weekly", name: "Sunday", tagged: "All employees", taggedEmployeeIds: [] });
    leaveId = id("hlr");
    await db.insert(hrmsLeaveRequests).values({
      id: leaveId,
      reqNo: `LR-T${Math.floor(Math.random() * 1e6)}`,
      employeeId: worker.id,
      appliedOn: d(1),
      type: "Leave",
      startDate: d(10),
      endDate: d(10),
      days: 1,
      status: "Approved",
      paid: 1,
      unpaid: 0,
    });
  });
  after(async () => {
    setTestUser(null);
    await db.$client.end();
  });

  test("each cell says what the day counted as, and Paid days is payroll's count", async () => {
    const m = await registerMonth((await allPeople()).filter((p) => p.id === worker.id), month, today());
    const row = m.rows[0];
    const cell = (n: number) => row.cells.find((c) => c.date === d(n))!;
    assert.equal(cell(3).kind, "present");
    assert.equal(cell(4).kind, "missed");
    assert.equal(cell(4).t, "?");
    assert.equal(cell(7).kind, "extra", "a weekly off worked is extra work, never Present");
    assert.equal(cell(7).t, "EW");
    assert.equal(cell(10).kind, "leave");
    assert.equal(cell(10).t, "LV");
    assert.equal(cell(12).kind, "absent");
    /* One full day + the weekly holiday + one day of paid leave. */
    assert.equal(row.paid, 3);
    const kinds = m.exceptions.map((e) => e.kind).sort();
    assert.deepEqual(kinds, ["missed", "offDay"]);
    assert.equal(openWords(m).count, 2);
  });

  test("a missed out-punch set on their behalf keeps the punch beside it, and the cell is marked", async () => {
    const hr = await as(hrUser);
    const r = await mod("attendance").actions!.officerOut(hr, missedId, { out: "17:05", remark: "machine was down" });
    assert.ok(r.ok, JSON.stringify(r));
    const [c] = await db.select().from(hrmsAttendanceCorrections).where(eq(hrmsAttendanceCorrections.attendanceId, missedId));
    assert.equal(c.wasOut, null);
    assert.equal(c.nowOut, "17:05");
    assert.equal(c.wasIn, "08:58", "the punch as recorded is kept");
    assert.equal(c.reason, "machine was down");
    assert.equal(c.approvedByName, "Kavita Hr");
    const m = await registerMonth((await allPeople()).filter((p) => p.id === worker.id), month, today());
    const cell = m.rows[0].cells.find((x) => x.date === d(4))!;
    assert.equal(cell.corrected, true);
    assert.notEqual(cell.kind, "missed");
    /* The day's own record lists it. */
    const { rows } = await mod("attendance").load(hr, { emp: worker.id, from: d(1), to: d(28), scope: "all" });
    const day = rows.find((x) => x.id === missedId)!;
    assert.ok(day.fields?.some((f) => f.l === "As punched" && String(f.v).startsWith("08:58")), JSON.stringify(day.fields));
  });

  test("a salesman's forgotten punch-out is set from HRMS, and his phone cannot reopen it", async () => {
    const rowId = id("mbos_att");
    const day = d(14);
    const inAt = new Date(`${day}T09:00:00+05:30`).getTime();
    const open = [{ inAt, outAt: null, inSelfieId: null, outSelfieId: null }];
    await db.insert(mbosAttendanceDays).values({
      id: rowId, userId: workerUser.id, day, checkInAt: new Date(inAt), sessions: open,
      clientCreatedAt: new Date(inAt), createdById: workerUser.id, updatedById: workerUser.id,
    });
    const hr = await as(hrUser);
    const { rows } = await mod("attendance").load(hr, { emp: worker.id, from: day, to: day, scope: "all" });
    assert.ok(rows[0].actions?.some((a) => a.id === "officerOut"), JSON.stringify(rows[0]));

    const r = await mod("attendance").actions!.officerOut(hr, `mbos:${rowId}`, { out: "18:00" });
    assert.ok(r.ok, JSON.stringify(r));
    const read = async () => (await db.select().from(mbosAttendanceDays).where(eq(mbosAttendanceDays.id, rowId)))[0];
    let row = await read();
    const outAt = new Date(`${day}T18:00:00+05:30`).getTime();
    assert.equal(row.checkOutAt?.getTime(), outAt);
    assert.equal(row.sessions[0].outAt, outAt);
    assert.equal(row.workedSeconds, 9 * 3600);

    /* The phone never heard, and sends the day again as it holds it. */
    const [sent] = await ingestSyncBatch(
      { user: workerUser, deviceId: "probe", role: "associate", scope: { kind: "own", userIds: [workerUser.id] } } as MbosPrincipal,
      [{ queueId: id("q"), entityId: rowId, entityType: "attendance", op: "update", idempotencyKey: id("k"), clientCreatedAt: inAt,
         payload: { id: rowId, day, checkInAt: inAt, sessions: open, resumedAt: inAt } }],
    );
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    row = await read();
    assert.equal(row.checkOutAt?.getTime(), outAt);
    assert.equal(row.sessions[0].outAt, outAt);
  });

  test("a day off worked is decided once, by somebody else: a comp-off is a day of paid leave", async () => {
    const own = await as(workerUser);
    const mine = await mod("register").actions!.decideOffDay(own, `${worker.id}|${d(7)}`, { choice: "extra_pay" });
    assert.equal(mine.ok, false, "nobody decides their own");
    const hr = await as(hrUser);
    assert.equal((await mod("register").actions!.decideOffDay(hr, `${worker.id}|${d(3)}`, { choice: "comp_off" })).ok, false, "a working day is not a day off worked");
    const r = await mod("register").actions!.decideOffDay(hr, `${worker.id}|${d(7)}`, { choice: "comp_off", note: "Dispatch rush" });
    assert.ok(r.ok, JSON.stringify(r));
    const [dec] = await db.select().from(hrmsAttendanceDecisions).where(eq(hrmsAttendanceDecisions.employeeId, worker.id));
    assert.equal(dec.choice, "comp_off");
    const [credit] = await db.select().from(hrmsLeaveCredits).where(eq(hrmsLeaveCredits.id, dec.leaveCreditId!));
    assert.equal(Number(credit.days), 1);
    assert.equal(credit.month, month);
    assert.equal((await mod("register").actions!.decideOffDay(hr, `${worker.id}|${d(7)}`, { choice: "none" })).ok, false, "decided once");
    assert.equal((await extraDayPay([worker.id], month)).get(worker.id) ?? 0, 0);
  });

  test("worked on approved leave is HR's to decide, with a reason, and every change is kept", async () => {
    const reqId = id("hlr");
    await db.insert(hrmsLeaveRequests).values([
      { id: reqId, reqNo: `LR-W${Math.floor(Math.random() * 1e6)}`, employeeId: worker.id, appliedOn: d(1), type: "Leave", startDate: d(16), endDate: d(17), days: 2, status: "Approved", paid: 2, unpaid: 0 },
      { id: id("hlr"), reqNo: `LR-H${Math.floor(Math.random() * 1e6)}`, employeeId: worker.id, appliedOn: d(1), type: "Half Day", startDate: d(18), endDate: d(18), days: 0.5, status: "Approved", paid: 0.5, unpaid: 0 },
    ]);
    await db.insert(hrmsAttendance).values([
      { id: id("hatt"), employeeId: worker.id, date: d(16), checkIn: "09:00", checkOut: "18:00", offDay: "leave" },
      { id: id("hatt"), employeeId: worker.id, date: d(18), checkIn: "09:00", checkOut: "13:30" },
    ]);
    await db.insert(hrmsLeaveCredits).values({ id: id("hlc"), employeeId: worker.id, month, days: 4, source: "hand" });
    const read = async () => {
      const m = await registerMonth((await allPeople()).filter((p) => p.id === worker.id), month, today());
      return { m, paid: m.rows[0].paid, cell: (n: number) => m.rows[0].cells.find((c) => c.date === d(n))! };
    };
    const before = await read();
    assert.equal(before.cell(16).t, "LW");
    assert.ok(!["extra", "leaveWorked"].includes(before.cell(18).kind), "working the other half of a half-day leave is an ordinary day");
    assert.deepEqual(before.m.exceptions.filter((e) => e.kind === "leaveDay").map((e) => e.date), [d(16)]);

    const ref = `${worker.id}|${d(16)}`;
    const decide = async (u: typeof users.$inferSelect, choice: string, reason: string) => mod("register").actions!.decideLeaveDay(await as(u), ref, { choice, reason });
    const manager = await account("Manoj Manager", await person("Manoj Manager"), "manager");
    assert.equal((await decide(manager, "none", "x")).ok, false, "a manager is not HR");
    assert.equal((await decide(workerUser, "cancel_leave", "x")).ok, false, "nobody decides their own");
    assert.equal((await decide(hrUser, "none", "")).ok, false, "a reason is required");
    assert.equal((await mod("register").actions!.decideOffDay(await as(hrUser), ref, { choice: "none" })).ok, false, "not an extra-work day");

    let r = await decide(hrUser, "extra_pay", "urgent dispatch");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await extraDayPay([worker.id], month)).get(worker.id), 1);
    assert.equal((await read()).paid, before.paid + 1, "counted once, so payroll can move it to pay");

    r = await decide(hrUser, "comp_off", "wants the day later");
    assert.ok(r.ok, JSON.stringify(r));
    const [comp] = await db.select().from(hrmsAttendanceDecisions).where(and(eq(hrmsAttendanceDecisions.date, d(16)), eq(hrmsAttendanceDecisions.kind, "leave_day")));
    assert.equal((await db.select().from(hrmsLeaveCredits).where(eq(hrmsLeaveCredits.id, comp.leaveCreditId!))).length, 1);

    r = await decide(hrUser, "cancel_leave", "leave was not taken");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await db.select().from(hrmsLeaveCredits).where(eq(hrmsLeaveCredits.id, comp.leaveCreditId!))).length, 0, "the comp-off is taken back");
    const after = await read();
    assert.equal(after.cell(16).kind, "present");
    assert.equal(after.paid, before.paid, "a day of leave became a day worked");
    const [req] = await db.select().from(hrmsLeaveRequests).where(eq(hrmsLeaveRequests.id, reqId));
    assert.equal(Number(req.days), 2, "the request itself is never edited");
    const [away] = (await approvedLeave([worker.id])).filter((l) => l.id === reqId);
    assert.equal(away.days, 1);
    assert.equal(away.paid, 1);
    assert.equal(after.m.leaveDays.find((x) => x.date === d(16))!.history.length, 3);
    const { rows } = await mod("leave").load(await as(hrUser), { scope: "all" });
    assert.equal(rows.find((x) => x.id === reqId)!.fields!.filter((f) => f.l.startsWith("Changed by HR")).length, 3);
  });

  test("the lock: refused while open, closes the month, and only an administrator reopens it", async () => {
    const hr = await as(hrUser);
    const lock = mod("register").actions!.lock;
    /* Something open again: a waiting leave request in the month. */
    const waiting = id("hlr");
    await db.insert(hrmsLeaveRequests).values({ id: waiting, reqNo: `LR-W${Math.floor(Math.random() * 1e6)}`, employeeId: worker.id, appliedOn: d(1), type: "Leave", startDate: d(20), endDate: d(20), days: 1, status: "Waiting" });
    const refused = await lock(hr, month, {});
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error, /1 leave request/);
    await db.delete(hrmsLeaveRequests).where(eq(hrmsLeaveRequests.id, waiting));
    assert.equal(openWords(await registerMonth(await allPeople(), month, today())).count, 0);

    assert.equal((await lock(hr, shiftMonth(today().slice(0, 7), 1), {})).ok, false, "a month cannot be locked before its last day");
    assert.equal((await lock(await as(workerUser), month, {})).ok, false, "only HR or payroll locks");

    const r = await lock(hr, month, {});
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(await lockRefusal([d(3)]));

    /* Nothing in it moves now. */
    assert.equal((await mod("attendance").actions!.setIn(hr, fullId, { in: "08:30", remark: "late fix" })).ok, false);
    assert.equal((await mod("approvals").actions!.reject(hr, leaveId, { remark: "too late" })).ok, false);
    const apply = await mod("leave").forms!.apply(hr, { emp: `${worker.name} · ${worker.employeeCode}`, type: "Leave", start: d(21), end: d(21), reason: "Family function" }, []);
    assert.equal(apply.ok, false, JSON.stringify(apply));
    const [still] = await db.select().from(hrmsAttendance).where(eq(hrmsAttendance.id, fullId));
    assert.equal(still.checkIn, "09:00");

    /* Reopening is the administrator's, with a reason. */
    assert.equal((await mod("register").actions!.unlock(hr, month, { note: "x" })).ok, false);
    const admin = await as(adminUser);
    assert.equal((await mod("register").actions!.unlock(admin, month, {})).ok, false, "a reason is required");
    assert.ok((await mod("register").actions!.unlock(admin, month, { note: "Bonus day missed" })).ok);
    const [row] = await db.select().from(hrmsAttendanceLocks).where(and(eq(hrmsAttendanceLocks.month, month)));
    assert.equal(row.unlockNote, "Bonus day missed");
    assert.equal(await lockRefusal([d(3)]), null);
    const hr2 = await as(hrUser);
    assert.ok((await mod("attendance").actions!.setIn(hr2, fullId, { in: "08:30", remark: "late fix" })).ok);
    const corr = await db.select().from(hrmsAttendanceCorrections).where(eq(hrmsAttendanceCorrections.attendanceId, fullId));
    assert.equal(corr.length, 1);
    assert.equal(corr[0].wasIn, "09:00");
    assert.equal(corr[0].source, "hr");
  });

  test("a weekly off is a paid week off, and replaces the calendar's weekly holiday", async () => {
    const other = await person("Sunil More");
    const days = Array.from({ length: 28 }, (_, i) => d(i + 1));
    const thursdays = days.filter((x) => weekdayOf(x) === "Thursday");
    const sunday = days.find((x) => weekdayOf(x) === "Sunday")!;
    await db.update(employees).set({ weeklyOffs: [{ from: d(1), days: ["Thursday"] }] }).where(eq(employees.id, other.id));
    await db.insert(hrmsHolidays).values({ id: id("hhol"), date: sunday, category: "Weekly", name: "Sunday", tagged: "All employees", taggedEmployeeIds: [] });

    const row = (await registerMonth((await allPeople()).filter((p) => p.id === other.id), month, today())).rows[0];
    const cell = (date: string) => row.cells.find((c) => c.date === date)!;
    for (const t of thursdays) assert.equal(cell(t).kind, "off", t);
    assert.equal(cell(sunday).kind, "absent", "Sunday is a working day for somebody whose off is Thursday");
    const inMonth = row.cells.filter((c) => weekdayOf(c.date) === "Thursday").length;
    assert.equal(row.paid, inMonth);
  });
});
