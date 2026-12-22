/**
 * A record signed up in HRMS is not paid until HR has verified it (HRMS PRD
 * acceptance 1), and the audit trail cannot be
 * edited or deleted. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, auditLog, employees, hrmsAttendance, hrmsPayrollRuns, hrmsSalaries, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { verifyPart } from "@/lib/hrms/services/employee-record-ops";
import { datesOfMonth } from "@/lib/hrms/time";
import { testPhone } from "@/lib/test-phone";

const MONTH = "2026-11";
const KEY = `probation|${MONTH}`;
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let hr: typeof users.$inferSelect;
let fresh: typeof employees.$inferSelect;

async function as(u: typeof users.$inferSelect) {
  setTestUser(u);
  return hrmsContext();
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_attendance, hrms_salaries, hrms_payroll_runs, hrms_payroll_cycle_members, hrms_record_verifications, hrms_user_powers, notifications, audit_log restart identity cascade`);
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Gate HR", email: "gate.hr@gate.test", phone: testPhone(), passwordHash: "x", role: "associate", initials: "GH" })
    .returning();
  hr = u;
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  await db.insert(hrmsUserPowers).values(["payroll", "hr", "admin"].map((power) => ({ userId: u.id, power })));
  [fresh] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: 0, employeeCode: "GATE-1", name: "Newly Signed", officeName: "Bhandup", status: "active", raw: {}, rowHash: "hrms", sheetStatus: "present", source: "hrms", netSalaryPaise: 1500000, dateOfJoining: "2026-09-01", gender: "Female", needsHrVerification: true })
    .returning();
  await db.insert(hrmsAttendance).values(
    datesOfMonth(MONTH).map((date) => ({ id: id("hatt"), employeeId: fresh.id, date, officeName: "Bhandup", method: "admin", checkIn: "09:00", checkOut: "19:00", officialIn: "09:00", officialOut: "18:00" })),
  );
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("HR verification gates payroll", () => {
  test("an unverified signed-up employee is held out of the run, with the reason", async () => {
    const m = hrmsScreenModule("payrollRuns")!;
    const r = await m.actions!.calculate(await as(hr), KEY, {});
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [run] = await db.select().from(hrmsPayrollRuns);
    assert.deepEqual(run.held.map((h) => h.name), ["Newly Signed"]);
    assert.match(run.held[0].why, /HR has not verified/);
  });

  test("verifying the part of the record that holds data lifts the hold, and the lift is audited", async () => {
    const res = await verifyPart(await as(hr), fresh.id, "personal");
    assert.ok(res.ok, !res.ok ? res.error : "");
    const [e] = await db.select().from(employees).where(eq(employees.id, fresh.id));
    assert.equal(e.needsHrVerification, false);
    const m = hrmsScreenModule("payrollRuns")!;
    assert.ok((await m.actions!.calculate(await as(hr), KEY, {})).ok);
    const [run] = await db.select().from(hrmsPayrollRuns);
    assert.deepEqual(run.held, []);
    const trail = await db.select().from(auditLog).where(eq(auditLog.action, "hrms.record.releasedForPayroll"));
    assert.equal(trail.length, 1);
  });

  test("a verified part is not enough while another part holding data is unverified", async () => {
    const [other] = await db
      .insert(employees)
      .values({ id: id("emp"), rowNumber: 0, employeeCode: "GATE-2", name: "Has Address", officeName: "Bhandup", status: "active", raw: {}, rowHash: "hrms", sheetStatus: "present", source: "hrms", address: "12 Test Lane", needsHrVerification: true })
      .returning();
    assert.ok((await verifyPart(await as(hr), other.id, "personal")).ok);
    const [still] = await db.select().from(employees).where(eq(employees.id, other.id));
    assert.equal(still.needsHrVerification, true);
    assert.ok((await verifyPart(await as(hr), other.id, "address_current")).ok);
    const [done] = await db.select().from(employees).where(eq(employees.id, other.id));
    assert.equal(done.needsHrVerification, false);
  });
});

describe("the trail is never destroyed", () => {
  test("the audit log refuses an update and a delete", async () => {
    const [row] = await db.select().from(auditLog).limit(1);
    assert.ok(row, "there is at least one audit row");
    const refused = (e: unknown) => /append-only/.test(String((e as { cause?: Error }).cause?.message ?? e));
    await assert.rejects(() => db.execute(sql`update audit_log set action = 'tampered' where id = ${row.id}`), refused);
    await assert.rejects(() => db.execute(sql`delete from audit_log where id = ${row.id}`), refused);
    /* A deliberate maintenance act says so for its own transaction; nothing else gets through. */
    const { withAuditMaintenance } = await import("@/lib/audit-maintenance");
    await withAuditMaintenance((tx) => tx.execute(sql`delete from audit_log where id = ${row.id}`));
    assert.equal((await db.select().from(auditLog).where(eq(auditLog.id, row.id))).length, 0);
    await assert.rejects(() => db.execute(sql`delete from audit_log`), refused, "the flag does not outlive its transaction");
  });
});

describe("approving payroll is the Owner's step, on a salary made on its own too", () => {
  const power = async (name: string, powers: string[], employeeId?: string) => {
    const [u] = await db
      .insert(users)
      .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@owner.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX", employeeId: employeeId ?? null })
      .returning();
    await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
    if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((p) => ({ userId: u.id, power: p })));
    return u;
  };

  test("a clerk with only the payroll power cannot approve a salary, one by one or in bulk", async () => {
    const clerk = await power("Clerk Only", ["payroll"]);
    const m = hrmsScreenModule("payroll")!;
    const one = await m.actions!.approve!(await as(clerk), "none", {});
    assert.equal(one.ok, false);
    assert.match(one.ok ? "" : one.error, /Owner/);
    const many = await m.bulk!.approve!(await as(clerk), ["none"], {});
    assert.equal(many.ok, false);
    assert.match(many.ok ? "" : many.error, /Owner/);
  });

  test("whoever approved a salary on its own does not pay it, even holding both powers", async () => {
    const both = await power("Owner And Accounts", ["payApprove", "pay"]);
    const [s] = await db
      .insert(hrmsSalaries)
      .values({ id: id("hsal"), salaryNo: "SAL-OWN", employeeId: fresh.id, month: "2026-09", salaryDate: "2026-09-30", daysInMonth: 30, figures: {}, inHandPaise: 0, status: "Approved", approvedById: both.id } as typeof hrmsSalaries.$inferInsert)
      .returning();
    const m = hrmsScreenModule("payroll")!;
    const r = await m.actions!.pay!(await as(both), s.id, { utr: "U1", paidOn: "2026-10-01" });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /You approved this salary/);
    const b = await m.bulk!.pay!(await as(both), [s.id], { utr: "U1", paidOn: "2026-10-01" });
    assert.ok(b.ok);
    assert.equal((await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.id, s.id)))[0].status, "Approved", "the bulk path skipped it too");
    const other = await power("Plain Accounts", ["pay"]);
    assert.ok((await m.actions!.pay!(await as(other), s.id, { utr: "U1", paidOn: "2026-10-01" })).ok, "somebody else pays it");
  });

  test("the migration grants the Owner's power to a CEO who held payroll, and to nobody else", async () => {
    const [ceoEmp] = await db
      .insert(employees)
      .values({ id: id("emp"), rowNumber: 0, employeeCode: "CEO-1", name: "Chief Exec", position: "CEO", officeName: "Bhandup", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms" })
      .returning();
    const ceo = await power("Chief Exec", ["payroll"], ceoEmp.id);
    const clerk = await power("Other Clerk", ["payroll"]);
    const file = readFileSync("drizzle/0448_payroll_owner_approval.sql", "utf8");
    await db.execute(sql.raw(file.replace(/^--.*$/gm, "")));
    const granted = (await db.select().from(hrmsUserPowers).where(eq(hrmsUserPowers.power, "payApprove"))).map((r) => r.userId);
    assert.ok(granted.includes(ceo.id));
    assert.ok(!granted.includes(clerk.id));
  });
});
