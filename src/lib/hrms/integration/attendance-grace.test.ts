/**
 * Grace time against a real database, through the real handlers: the verdict
 * moves and the punches do not, payroll counts it, every refusal, the change
 * history, the bulk act and the notification to HRMS administrators.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsAttendance, hrmsAttendanceGrace, hrmsAttendanceLocks, hrmsUserPowers, notifications, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { today } from "@/lib/hrms/server";
import { shiftMonth } from "@/lib/hrms/engines/attendance-month";
import { attendanceRows, monthCounts } from "@/lib/hrms/services/attendance";
import { seedConfig } from "@/lib/config/store";
import { testPhone } from "@/lib/test-phone";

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
      employeeCode: `G-${Math.floor(Math.random() * 1e6)}`,
      name,
      officeName: "Ambernath",
      position: "Machine operator",
      department: "Factory",
      status: "active",
      raw: {},
      rowHash: "grace",
      sheetStatus: "present",
      source: "hrms",
      netSalaryPaise: 2000000,
      gender: "Female",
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
      email: `${name.toLowerCase().replace(/\s/g, ".")}.${randomUUID().slice(0, 6)}@grace.test`,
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

describe("grace time on attendance", () => {
  const month = shiftMonth(today().slice(0, 7), -1);
  const d = (n: number) => `${month}-${String(n).padStart(2, "0")}`;
  let worker: typeof employees.$inferSelect;
  let second: typeof employees.$inferSelect;
  let hrUser: typeof users.$inferSelect;
  let adminUser: typeof users.$inferSelect;
  let plainUser: typeof users.$inferSelect;
  const short = id("hatt"), other = id("hatt"), open = id("hatt"), off = id("hatt"), own = id("hatt");
  const form = { hours: "4", mins: "0", reason: "Office closed early", note: "Power failed at 3 pm" };

  const dayOf = async (rowId: string) => (await attendanceRows({ from: d(1), to: d(28) })).find((r) => r.id === rowId)!;
  const bells = async (userId: string) => db.select().from(notifications).where(eq(notifications.userId, userId));

  before(async () => {
    await db.execute(sql`truncate hrms_attendance_grace, hrms_attendance_corrections, hrms_attendance_locks, hrms_attendance, hrms_holidays, hrms_staff_timings, hrms_office_timings cascade`);
    await seedConfig();
    worker = await person("Asha Kale");
    second = await person("Meena Joshi");
    const hrEmp = await person("Sarla Hr");
    hrUser = await account("Sarla Hr", hrEmp, "associate", ["hr", "editAtt"]);
    adminUser = await account("Farhan Admin", await person("Farhan Admin"), "admin");
    plainUser = await account("Asha Kale", worker, "associate");
    await db.insert(hrmsAttendance).values([
      { id: short, employeeId: worker.id, date: d(3), checkIn: "09:00", checkOut: "13:00" },
      { id: other, employeeId: second.id, date: d(3), checkIn: "09:00", checkOut: "13:00" },
      { id: open, employeeId: worker.id, date: d(4), checkIn: "09:00" },
      { id: off, employeeId: worker.id, date: d(5), checkIn: "09:00", checkOut: "11:00", offDay: "holiday" },
      { id: own, employeeId: hrEmp.id, date: d(3), checkIn: "09:00", checkOut: "13:00" },
    ]);
  });

  after(async () => {
    setTestUser(null);
    await db.$client.end();
  });

  test("only someone who can edit attendance may add it", async () => {
    const res = await mod("attendance").actions!.grace(await as(plainUser), short, form);
    assert.equal(res.ok, false);
    assert.equal((await dayOf(short)).graceMin, 0);
  });

  test("the reason, the note and a time are required", async () => {
    const ctx = await as(hrUser);
    for (const bad of [{ ...form, hours: "", mins: "" }, { ...form, reason: "Because" }, { ...form, note: "  " }, { ...form, hours: "25" }]) {
      assert.equal((await mod("attendance").actions!.grace(ctx, short, bad)).ok, false);
    }
    assert.equal((await db.select().from(hrmsAttendanceGrace)).length, 0);
  });

  test("it moves the verdict, keeps the punches, and payroll counts it", async () => {
    const before = await dayOf(short);
    assert.equal(before.fig.workDay, "Half Day");
    const res = await mod("attendance").actions!.grace(await as(hrUser), short, form);
    assert.equal(res.ok, true);
    const after = await dayOf(short);
    assert.equal(after.fig.workDay, "Full Day");
    assert.equal(after.fig.workedMin, 240);
    assert.deepEqual([after.checkIn, after.checkOut], ["09:00", "13:00"]);
    const counts = monthCounts({ employeeId: worker.id, office: "Ambernath", month, days: await attendanceRows({ from: d(1), to: d(28) }), approved: [], holidays: [] });
    assert.equal(counts.fullDays, 1);
  });

  test("the administrator is told, the person who did it is not", async () => {
    const told = await bells(adminUser.id);
    assert.equal(told.length, 1);
    assert.match(told[0].title, /added 4h grace for Asha Kale/);
    assert.match(told[0].body ?? "", /Half Day → Full Day · Office closed early: Power failed/);
    assert.equal((await bells(hrUser.id)).length, 0);
  });

  test("changing it keeps what it replaced", async () => {
    await mod("attendance").actions!.grace(await as(hrUser), short, { ...form, hours: "", mins: "1" });
    const rows = await db.select().from(hrmsAttendanceGrace).where(eq(hrmsAttendanceGrace.employeeId, worker.id));
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((r) => !r.removedAt).length, 1);
    assert.equal((await dayOf(short)).fig.workDay, "Half Day");
  });

  test("no check-out, a day off and your own day are refused", async () => {
    const ctx = await as(hrUser);
    for (const rowId of [open, off, own]) assert.equal((await mod("attendance").actions!.grace(ctx, rowId, form)).ok, false);
    assert.equal((await dayOf(open)).graceMin, 0);
  });

  test("the list offers it, with the reason it cannot where it cannot", async () => {
    const data = await mod("attendance").load(await as(hrUser), { scope: "all", from: d(1) });
    const act = (rowId: string) => data.rows.find((r) => r.id === rowId)!.actions?.find((a) => a.id === "grace");
    assert.equal(act(short)!.l, "Edit grace time");
    assert.equal(act(open)!.why, "Check out first");
    assert.equal(act(off), undefined);
    assert.ok(act(own)!.why);
    assert.equal(data.rows.find((r) => r.id === short)!.v.grace, "+1m grace");
    assert.ok(data.spec.bulk?.some((b) => b.id === "grace"));
  });

  test("bulk adds to every day that can take it, with one notification", async () => {
    const had = (await bells(adminUser.id)).length;
    const res = await mod("attendance").bulk!.grace(await as(hrUser), [short, other, open, off, own], form);
    assert.equal(res.ok, true);
    assert.match(res.ok ? (res.message ?? "") : "", /2 days .* 3 skipped/);
    assert.equal((await dayOf(other)).fig.workDay, "Full Day");
    assert.equal((await bells(adminUser.id)).length, had + 1);
  });

  test("removing it puts the verdict back", async () => {
    const res = await mod("attendance").actions!.removeGrace(await as(hrUser), short, {});
    assert.equal(res.ok, true);
    assert.equal((await dayOf(short)).fig.workDay, "Half Day");
    const live = await db.select().from(hrmsAttendanceGrace).where(and(eq(hrmsAttendanceGrace.employeeId, worker.id), isNull(hrmsAttendanceGrace.removedAt)));
    assert.equal(live.length, 0);
  });

  test("a month locked for payroll takes no grace", async () => {
    await db.insert(hrmsAttendanceLocks).values({ month, lockedAt: new Date() });
    const res = await mod("attendance").actions!.grace(await as(hrUser), short, form);
    assert.equal(res.ok, false);
    assert.equal((await dayOf(short)).graceMin, 0);
  });
});
