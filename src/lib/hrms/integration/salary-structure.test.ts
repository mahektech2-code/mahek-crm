/**
 * The admin sets an employee's Basic and PF / ESIC eligibility, from the first
 * of a month (HRMS PRD §3.4, §8): refused for anybody but an Admin, refused
 * above the fixed gross or back into an approved month, kept as history, and
 * worked into the payroll run — PF on the Basic — while an employee with none
 * set is paid exactly as before. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsAttendance, hrmsSalaries, hrmsSalaryStructures, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { structuresFor } from "@/lib/hrms/services/salary-structure";
import { datesOfMonth } from "@/lib/hrms/time";
import { testPhone } from "@/lib/test-phone";

const MONTH = "2026-11";
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => hrmsScreenModule("salaryStructure")!;

let admin: typeof users.$inferSelect;
let hr: typeof users.$inferSelect;
let clerk: typeof users.$inferSelect;
let asha: typeof employees.$inferSelect; /* gets a Basic */
let bhavna: typeof employees.$inferSelect; /* never set: the old rule */

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function account(name: string, powers: string[]) {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@struct.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX" })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}
async function worker(name: string, code: string) {
  const [e] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: 0, employeeCode: code, name, officeName: "Bhandup", position: "Accountant", department: "Office", status: "active", raw: {}, rowHash: "hrms", sheetStatus: "present", source: "hrms", netSalaryPaise: 1500000, pfEsicApplicable: true, dateOfJoining: "2026-09-01", gender: "Female" })
    .returning();
  await db.insert(hrmsAttendance).values(
    datesOfMonth(MONTH).map((date) => ({ id: id("hatt"), employeeId: e.id, date, officeName: "Bhandup", method: "admin", checkIn: "09:00", checkOut: "19:00", officialIn: "09:00", officialOut: "18:00" })),
  );
  return e;
}
const form = (over: Record<string, string> = {}) => ({ effective: "2026-11-01", basic: "6000", pf: "Applies", esic: "Follow the employee record", reason: "Appointment letter: Basic 6,000", ...over });

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_attendance, hrms_salaries, hrms_payroll_runs, hrms_payroll_cycle_members, hrms_salary_structures, hrms_statutory_versions, hrms_user_powers, notifications, audit_log restart identity cascade`);
  admin = await account("Struct Admin", ["admin"]);
  hr = await account("Struct HR", ["hr"]);
  clerk = await account("Struct Clerk", ["payroll"]);
  asha = await worker("Asha Structure", "STR-1");
  bhavna = await worker("Bhavna Plain", "STR-2");
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("setting a structure", () => {
  test("only an Admin sets one", async () => {
    assert.equal((await mod().forms!.edit!(await as(hr), form(), [], asha.id)).ok, false);
    assert.equal((await mod().forms!.edit!(await as(clerk), form(), [], asha.id)).ok, false);
  });

  test("the Basic is part of the gross; the date is a month's first; something must be set; the reason is required", async () => {
    const edit = mod().forms!.edit!;
    const ctx = await as(admin);
    const over = await edit(ctx, form({ basic: "20000" }), [], asha.id);
    assert.equal(over.ok ? "" : over.fieldErrors?.[0]?.field, "basic");
    assert.match(over.ok ? "" : (over.fieldErrors?.[0]?.message ?? ""), /cannot be more than/);
    assert.equal((await edit(ctx, form({ effective: "2026-11-10" }), [], asha.id)).ok, false);
    assert.equal((await edit(ctx, form({ reason: "" }), [], asha.id)).ok, false);
    const nothing = await edit(ctx, form({ basic: "", pf: "Follow the employee record", esic: "Follow the employee record" }), [], asha.id);
    assert.equal(nothing.ok, false);
    assert.match(nothing.ok ? "" : nothing.error, /Nothing to set/);
  });

  test("a good one is kept as history, and a second from the same date is refused", async () => {
    const edit = mod().forms!.edit!;
    const ctx = await as(admin);
    assert.ok((await edit(ctx, form(), [], asha.id)).ok);
    const rows = await db.select().from(hrmsSalaryStructures).where(eq(hrmsSalaryStructures.employeeId, asha.id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].basicPaise, 600000);
    assert.equal(rows[0].pfApplicable, true);
    assert.equal(rows[0].esicApplicable, null);
    assert.equal(rows[0].setById, admin.id);
    assert.equal((await edit(ctx, form({ basic: "7000" }), [], asha.id)).ok, false);
    assert.ok((await edit(ctx, form({ effective: "2027-01-01", basic: "7000" }), [], asha.id)).ok, "a later month adds a revision");
  });

  test("a month is read on the latest revision on or before its first day", async () => {
    assert.equal((await structuresFor([asha.id], "2026-10")).get(asha.id), undefined, "before the date: nothing set");
    assert.equal((await structuresFor([asha.id], "2026-12")).get(asha.id)?.basicPaise, 600000);
    assert.equal((await structuresFor([asha.id], "2027-01")).get(asha.id)?.basicPaise, 700000);
    assert.equal((await structuresFor([bhavna.id], "2027-01")).get(bhavna.id), undefined);
  });
});

describe("payroll works PF on the Basic", () => {
  test("Asha's PF is on her Basic; Bhavna, with none set, is paid exactly as before", async () => {
    const r = await hrmsScreenModule("payrollRuns")!.actions!.calculate(await as(clerk), `probation|${MONTH}`, {});
    assert.ok(r.ok, !r.ok ? r.error : "");
    const sal = await db.select().from(hrmsSalaries);
    const a = sal.find((s) => s.employeeId === asha.id)!;
    const b = sal.find((s) => s.employeeId === bhavna.id)!;
    assert.equal((a.figures as { pfPaise: number }).pfPaise, 72000, "12% of a Basic of ₹6,000");
    assert.equal((b.figures as { pfPaise: number }).pfPaise, 90000, "12% of half of ₹15,000, the old rule");
  });

  test("the admin cannot set a structure back into a month already approved for that person", async () => {
    await db.update(hrmsSalaries).set({ status: "Approved" }).where(eq(hrmsSalaries.employeeId, asha.id));
    const back = await mod().forms!.edit!(await as(admin), form({ effective: "2026-11-01", basic: "5000" }), [], bhavna.id);
    assert.ok(back.ok, "another person's approved month does not lock Bhavna");
    const blocked = await mod().forms!.edit!(await as(admin), form({ effective: "2026-10-01", basic: "5000" }), [], asha.id);
    assert.equal(blocked.ok, false);
    assert.match(blocked.ok ? "" : (blocked.fieldErrors?.[0]?.message ?? blocked.error), /already been approved for 2026-11/);
  });
});
