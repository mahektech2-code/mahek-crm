/**
 * The discretionary Diwali bonus (HRMS PRD §9), against a real database through
 * the real services: who the scheme can include, the amount from service and
 * attendance, management's selection, and HR → Owner → accounts as three
 * different people. Statutory bonus is not in it. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsAttendance, hrmsBonusAwards, hrmsBonusCycles, hrmsExits, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { approveCycle, awardsOf, buildCycle, cycleTotal, overrideFactor, payCycle, recalculateCycle, selectAwards, sendBackCycle, submitCycle } from "@/lib/hrms/services/bonus";
import { datesOfMonth } from "@/lib/hrms/time";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const DIWALI = "2026-11-12";
let hr: typeof users.$inferSelect;
let owner: typeof users.$inferSelect;
let accts: typeof users.$inferSelect;
let both: typeof users.$inferSelect; /* the Owner who also holds "Pay salaries" */
let steady: typeof employees.$inferSelect; /* a full attendance record */
let patchy: typeof employees.$inferSelect; /* half of October missing */
let cycleId = "";

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function account(name: string, powers: string[]) {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@bonus.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX" }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}
async function worker(name: string, code: string, over: Partial<typeof employees.$inferInsert> = {}) {
  const [e] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: 0, employeeCode: code, name, officeName: "Bhandup", department: "Office Staff", position: "Clerk", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", netSalaryPaise: 2000000, dateOfJoining: "2026-08-01", ...over })
    .returning();
  return e;
}
async function attend(employeeId: string, month: string, only?: number) {
  const dates = datesOfMonth(month).slice(0, only);
  await db.insert(hrmsAttendance).values(dates.map((date) => ({ id: id("hatt"), employeeId, date, officeName: "Bhandup", method: "admin", checkIn: "09:00", checkOut: "19:00", officialIn: "09:00", officialOut: "18:00" })));
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_attendance, hrms_holidays, hrms_leave_requests, hrms_attendance_decisions, hrms_bonus_awards, hrms_bonus_cycles, hrms_exits, hrms_user_powers, audit_log restart identity cascade`);
  hr = await account("Bonus HR", ["hr"]);
  owner = await account("Bonus Owner", ["payApprove"]);
  accts = await account("Bonus Accounts", ["pay"]);
  both = await account("Owner And Accounts", ["payApprove", "pay"]);
  steady = await worker("Steady Staff", "BN-1");
  patchy = await worker("Patchy Staff", "BN-2");
  await worker("Sales Person", "BN-3", { department: "Sales" });
  await worker("New Joiner", "BN-4", { dateOfJoining: "2026-11-05" });
  const leaver = await worker("Leaving Soon", "BN-5");
  await worker("No Salary", "BN-6", { netSalaryPaise: null });
  await db.insert(hrmsExits).values({ id: id("hext"), exitNo: "EX-9001", employeeId: leaver.id, kind: "Resigned", noticeOn: "2026-10-20", lastDay: "2026-11-01", status: "Notice" });
  for (const m of ["2026-08", "2026-09"]) {
    await attend(steady.id, m);
    await attend(patchy.id, m);
  }
  await attend(steady.id, "2026-10");
  await attend(patchy.id, "2026-10", 15);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("opening a cycle", () => {
  test("only HR builds one, with a real year and Diwali in it", async () => {
    assert.equal((await buildCycle(await as(accts), { year: 2026, diwali: DIWALI })).ok, false);
    const noYear = await buildCycle(await as(hr), { year: 1999, diwali: "1999-11-01" });
    assert.equal(noYear.ok ? "" : noYear.fieldErrors?.[0]?.field, "year");
    const wrongYear = await buildCycle(await as(hr), { year: 2026, diwali: "2025-11-12" });
    assert.equal(wrongYear.ok ? "" : wrongYear.fieldErrors?.[0]?.field, "diwali");
  });

  test("it lists only who the scheme can include, and says who it left out", async () => {
    const r = await buildCycle(await as(hr), { year: 2026, diwali: DIWALI });
    assert.ok(r.ok, !r.ok ? r.error : "");
    assert.match(r.ok ? (r.message ?? "") : "", /2 people are eligible/);
    assert.match(r.ok ? (r.message ?? "") : "", /1 sales/);
    assert.match(r.ok ? (r.message ?? "") : "", /1 under a month/);
    assert.match(r.ok ? (r.message ?? "") : "", /1 leaving before Diwali/);
    assert.match(r.ok ? (r.message ?? "") : "", /1 with no salary/);
    const [c] = await db.select().from(hrmsBonusCycles);
    cycleId = c.id;
    const awards = await awardsOf(cycleId);
    assert.equal(awards.length, 2);
    assert.ok(awards.every((a) => !a.selected && a.kind === "diwali"), "management selects; nobody is in by default");
    assert.equal((await buildCycle(await as(hr), { year: 2026, diwali: DIWALI })).ok, false, "one cycle a year");
  });

  test("the amount is a month's gross × the share of a year × attendance", async () => {
    const awards = await awardsOf(cycleId);
    const a = awards.find((x) => x.employeeId === steady.id)!;
    const b = awards.find((x) => x.employeeId === patchy.id)!;
    assert.equal(a.serviceMonths, 3);
    assert.equal(a.sharePct, 25);
    assert.equal(a.factorPct, 100);
    assert.equal(a.amountPaise, 500000, "₹20,000 × 25% × 100%");
    assert.equal(b.factorPct, 82.6, "76 of 92 days");
    assert.equal(b.amountPaise, 413000, "₹20,000 × 25% × 82.6%");
  });
});

describe("management selects, HR may set a factor, with a reason", () => {
  test("nothing goes for approval with nobody selected", async () => {
    const r = await submitCycle(await as(hr), cycleId);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /Select at least one/);
  });

  test("selecting and an override change the total; an override needs its reason", async () => {
    const [a, b] = [(await awardsOf(cycleId)).find((x) => x.employeeId === steady.id)!, (await awardsOf(cycleId)).find((x) => x.employeeId === patchy.id)!];
    assert.equal((await selectAwards(await as(accts), [a.id], true)).ok, false, "not accounts' to choose");
    assert.ok((await selectAwards(await as(hr), [a.id, b.id], true)).ok);
    const bare = await overrideFactor(await as(hr), b.id, { pct: "90", reason: " " });
    assert.equal(bare.ok ? "" : bare.fieldErrors?.[0]?.field, "reason");
    assert.equal((await overrideFactor(await as(hr), b.id, { pct: "120", reason: "x" })).ok, false);
    assert.ok((await overrideFactor(await as(hr), b.id, { pct: "90", reason: "Two days lost to the flood, not their doing" })).ok);
    const after = await awardsOf(cycleId);
    assert.equal(after.find((x) => x.id === b.id)!.amountPaise, 450000, "₹20,000 × 25% × 90%");
    assert.equal(cycleTotal(after), 950000);
    assert.ok((await overrideFactor(await as(hr), b.id, { pct: "", reason: "" })).ok, "blank puts it back");
    assert.equal((await awardsOf(cycleId)).find((x) => x.id === b.id)!.amountPaise, 413000);
    assert.ok((await overrideFactor(await as(hr), b.id, { pct: "90", reason: "Flood" })).ok);
  });

  test("a recalculation keeps selections and overrides", async () => {
    const r = await recalculateCycle(await as(hr), cycleId);
    assert.ok(r.ok, !r.ok ? r.error : "");
    const b = (await awardsOf(cycleId)).find((x) => x.employeeId === patchy.id)!;
    assert.equal(b.selected, true);
    assert.equal(b.factorOverridePct, 90);
    assert.equal(b.amountPaise, 450000);
  });
});

describe("HR sends it, the Owner approves, accounts pays", () => {
  test("once sent, the list is fixed; HR cannot approve their own; the Owner can send it back", async () => {
    assert.equal((await submitCycle(await as(owner), cycleId)).ok, false, "whoever prepared it sends it");
    assert.ok((await submitCycle(await as(hr), cycleId)).ok);
    const [a] = await awardsOf(cycleId);
    assert.equal((await selectAwards(await as(hr), [a.id], false)).ok, false, "fixed once with the Owner");
    assert.equal((await approveCycle(await as(hr), cycleId)).ok, false, "HR has no Owner power");
    assert.equal((await sendBackCycle(await as(owner), cycleId, " ")).ok, false, "say what to change");
    assert.ok((await sendBackCycle(await as(owner), cycleId, "Take Patchy off until the flood leave is settled")).ok);
    assert.equal((await db.select().from(hrmsBonusCycles).where(eq(hrmsBonusCycles.id, cycleId)))[0].status, "draft");
    assert.ok((await selectAwards(await as(hr), [(await awardsOf(cycleId)).find((x) => x.employeeId === patchy.id)!.id], false)).ok);
    assert.ok((await submitCycle(await as(hr), cycleId)).ok);
  });

  test("approval is the Owner's; paying waits for it and is never the approver's", async () => {
    assert.equal((await payCycle(await as(accts), cycleId, { utr: "U1", paidOn: "2026-11-10" })).ok, false, "not before the Owner approves");
    assert.ok((await approveCycle(await as(owner), cycleId)).ok);
    assert.equal((await approveCycle(await as(owner), cycleId)).ok, false, "approved once");
    assert.equal((await payCycle(await as(owner), cycleId, { utr: "U1", paidOn: "2026-11-10" })).ok, false, "the Owner does not hold Pay salaries");
    const [c] = await db.select().from(hrmsBonusCycles).where(eq(hrmsBonusCycles.id, cycleId));
    await db.update(hrmsBonusCycles).set({ approvedById: both.id }).where(eq(hrmsBonusCycles.id, cycleId));
    const self = await payCycle(await as(both), cycleId, { utr: "U1", paidOn: "2026-11-10" });
    assert.equal(self.ok, false);
    assert.match(self.ok ? "" : self.error, /You approved this cycle/);
    await db.update(hrmsBonusCycles).set({ approvedById: c.approvedById }).where(eq(hrmsBonusCycles.id, cycleId));
    const noRef = await payCycle(await as(accts), cycleId, { utr: " ", paidOn: "2026-11-10" });
    assert.equal(noRef.ok ? "" : noRef.fieldErrors?.[0]?.field, "utr");
    assert.equal((await payCycle(await as(accts), cycleId, { utr: "U1", paidOn: "2099-01-01" })).ok, false, "not a future date");
    assert.ok((await payCycle(await as(accts), cycleId, { utr: "HDFC9988", paidOn: "2026-11-10" })).ok);
    const [paid] = await db.select().from(hrmsBonusCycles).where(eq(hrmsBonusCycles.id, cycleId));
    assert.equal(paid.status, "paid");
    assert.equal(paid.utr, "HDFC9988");
    assert.equal(paid.approvedById, owner.id);
    assert.equal(paid.paidById, accts.id);
    assert.deepEqual(paid.history.map((h) => h.act), ["Built", "Recalculated", "Sent for approval", "Sent back", "Sent for approval", "Approved", "Paid"]);
    assert.equal((await selectAwards(await as(hr), [(await awardsOf(cycleId))[0].id], true)).ok, false, "a paid cycle is final");
  });
});

describe("the ledger is the discretionary one only", () => {
  test("the database refuses a statutory line in it", async () => {
    const a = (await awardsOf(cycleId))[0];
    await assert.rejects(() => db.execute(sql`update hrms_bonus_awards set kind = 'statutory' where id = ${a.id}`), (e: unknown) => /hrms_bonus_awards_kind/.test(String((e as { cause?: Error }).cause?.message ?? e)));
  });

  test("the screens show the cycle and its lines to those who work on them", async () => {
    const cycles = await hrmsScreenModule("bonusCycles")!.load(await as(hr), {});
    assert.equal(cycles.rows.length, 1);
    assert.equal(cycles.rows[0].v.status, "Paid");
    const awards = await hrmsScreenModule("bonusAwards")!.load(await as(hr), {});
    assert.equal(awards.rows.length, 2);
    assert.ok(awards.rows.every((r) => !(r.actions ?? []).length), "a paid cycle offers no change");
  });
});
