/**
 * Exits and full and final, and the nominee, against a real database through
 * the real handlers: clearance waits on the asset register, the statement is
 * prepared by HR and paid by somebody else, shown lines never come off the
 * net, the advance it recovers is no longer owed, and settling ends the
 * employment.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsAdvances, hrmsAssetAssignments, hrmsAssetStock, hrmsExits, hrmsUserPowers, sessions, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { today } from "@/lib/hrms/server";
import { addDaysISO } from "@/lib/hrms/time";
import { advanceStanding } from "@/lib/hrms/services/advances";
import { myHr, setMyNominee } from "@/lib/hrms/services/my-hr";
import { exitDesk } from "@/lib/hrms/services/exit-desk";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => hrmsScreenModule("exits")!;

let leaver: typeof employees.$inferSelect;
let leaverUser: typeof users.$inferSelect;
let hrUser: typeof users.$inferSelect;
let accounts: typeof users.$inferSelect;
let boss: typeof users.$inferSelect;
let assignmentId: string;

async function account(name: string, emp: { id: string } | null, powers: string[] = []) {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@exit.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX", employeeId: emp?.id ?? null })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}
const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};

before(async () => {
  await db.execute(sql`truncate users, sessions, employees, hrms_advances, hrms_advance_requests, hrms_salaries, hrms_exits, hrms_asset_stock, hrms_asset_assignments, hrms_user_powers, audit_log restart identity cascade`);
  [leaver] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: 0, employeeCode: "MMI-0142", name: "Kishor More", officeName: "Ambernath", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", netSalaryPaise: 2000000, dateOfJoining: "2024-01-01" })
    .returning();
  leaverUser = await account("Kishor More", leaver);
  await db.insert(sessions).values({ id: id("ses"), userId: leaverUser.id, expiresAt: new Date(Date.now() + 86400000) });
  hrUser = await account("Hema HR", null, ["hr"]);
  accounts = await account("Anil Accounts", null, ["pay"]);
  boss = await account("Mohan Management", null, ["payApprove"]);
  await db.insert(hrmsAdvances).values({ id: id("hadv"), employeeId: leaver.id, date: addDaysISO(today(), -60), amountPaise: 600000 });
  const [stock] = await db.insert(hrmsAssetStock).values({ id: id("hast"), code: "A-1", purchaseDate: "2025-01-01", name: "Redmi 13C", category: "Equipment", qty: 1 }).returning();
  assignmentId = id("hasa");
  await db.insert(hrmsAssetAssignments).values({ id: assignmentId, stockId: stock.id, employeeId: leaver.id, qty: 1, date: "2025-01-02", status: "Assigned" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("nominee", () => {
  test("the person sets their nominee, and My HR stops asking for it", async () => {
    assert.ok((await myHr(leaver.id))!.gaps.some((g) => g.key === "nominee"));
    assert.equal((await setMyNominee(leaver.id, { name: "Sunanda More", relation: "", mobile: "" })).ok, false);
    assert.equal((await setMyNominee(leaver.id, { name: "Sunanda More", relation: "Spouse", mobile: "98200" })).ok, false);
    assert.ok((await setMyNominee(leaver.id, { name: "Sunanda More", relation: "Spouse", mobile: "9820012345" })).ok);
    const me = await myHr(leaver.id);
    assert.ok(!me!.gaps.some((g) => g.key === "nominee"));
    assert.deepEqual(me!.nominee, { name: "Sunanda More", relation: "Spouse", mobile: "9820012345" });
  });
});

describe("exit and full and final", () => {
  let exitId: string;

  test("HR records the leaver", async () => {
    const r = await mod().forms!.new(await as(hrUser), { emp: "Kishor More · MMI-0142", kind: "Resigned", noticeOn: today(), lastDay: addDaysISO(today(), 1), noticeDays: "30", reason: "Moving to Pune" }, []);
    assert.ok(r.ok, !r.ok ? r.error : "");
    exitId = (await db.select().from(hrmsExits))[0].id;
    const again = await mod().forms!.new(await as(hrUser), { emp: "Kishor More · MMI-0142", kind: "Resigned", noticeOn: today(), lastDay: addDaysISO(today(), 1) }, []);
    assert.equal(again.ok, false, "one exit under way at a time");
  });

  test("the statement: advance recovered, notice recovery shown and never deducted", async () => {
    const r = await mod().actions!.statement(await as(hrUser), exitId, { salary: "18000", leave: "6240", advance: "", notice: "3167", damage: "" });
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.id, exitId));
    assert.equal(x.netPaise, 2424000 - 600000, "₹24,240 payable less the ₹6,000 advance; the ₹3,167 is not taken");
    assert.equal(x.draftNo, 1);
    const over = await mod().actions!.statement(await as(hrUser), exitId, { salary: "18000", advance: "7000" });
    assert.equal(!over.ok ? over.fieldErrors?.[0]?.field : "", "advance");
  });

  test("damage is shown until HR decides it, and a new draft goes to management again", async () => {
    const r = await mod().actions!.statement(await as(hrUser), exitId, { salary: "18000", leave: "6240", notice: "3167", damage: "1500", damageLabel: "Handset screen damage" });
    assert.ok(r.ok, !r.ok ? r.error : "");
    let [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.id, exitId));
    assert.equal(x.netPaise, 1824000, "the ₹1,500 is shown, not deducted, until decided");
    assert.equal(x.draftNo, 2);
    assert.ok((await mod().actions!.damage(await as(hrUser), exitId, { decision: "Waive" })).ok);
    [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.id, exitId));
    assert.equal(x.netPaise, 1824000);
    assert.equal(x.lines?.find((l) => l.key === "damage")?.decision, "waive");
  });

  test("settling waits for clearance, the phone and management, and is never paid or approved by whoever prepared it", async () => {
    const early = await mod().actions!.settle(await as(accounts), exitId, { paidOn: today(), utr: "UTR1" });
    assert.match(!early.ok ? early.error : "", /company thing is still with them/);
    await db.update(hrmsAssetAssignments).set({ status: "Restored", restoredOn: today(), restoredQty: 1 }).where(eq(hrmsAssetAssignments.id, assignmentId));
    assert.ok((await mod().actions!.clear(await as(hrUser), exitId, { idCard: "Yes", handover: "Yes", handoverTo: "Amit Kumar", attendance: "Yes", accounts: "Yes" })).ok);
    const unapproved = await mod().actions!.settle(await as(accounts), exitId, { paidOn: today(), utr: "UTR1" });
    assert.match(!unapproved.ok ? unapproved.error : "", /management has not approved/);
    assert.equal((await mod().actions!.approve(await as(hrUser), exitId, {})).ok, false, "HR prepared it");
    /* A payroll clerk calculates and checks; approving a settlement is the Owner's (admin and the CEO). */
    const clerkOnly = await mod().actions!.approve(await as(await account("Clerk Only", null, ["payroll"])), exitId, {});
    assert.equal(clerkOnly.ok, false);
    assert.match(!clerkOnly.ok ? clerkOnly.error : "", /Approve payroll/);
    assert.ok((await mod().actions!.sendBack(await as(boss), exitId, { remark: "Add the expense claims" })).ok);
    assert.match((await exitDesk(await as(hrUser), { open: exitId })).open?.checklist.find((c) => c.key === "statement")?.sub ?? "", /Add the expense claims/);
    assert.ok((await mod().actions!.approve(await as(boss), exitId, {})).ok);
    const self = await mod().actions!.settle(await as(hrUser), exitId, { paidOn: today(), utr: "UTR1" });
    assert.equal(self.ok, false);

    /* HR switches the sign-in off before the money moves; the employment still runs to the settlement. */
    assert.ok((await mod().actions!.signOff(await as(hrUser), exitId, {})).ok);
    const [off] = await db.select().from(users).where(eq(users.id, leaverUser.id));
    assert.equal(off.active, false);
    assert.equal((await db.select().from(employees).where(eq(employees.id, leaver.id)))[0].status, "active");
    assert.ok((await mod().actions!.letter(await as(hrUser), exitId, { on: today() })).ok, "the letter is never held back for money owed");

    const r = await mod().actions!.settle(await as(accounts), exitId, { paidOn: today(), utr: "UTR778899" });
    assert.ok(r.ok, !r.ok ? r.error : "");
    assert.equal((await mod().actions!.acknowledge(await as(hrUser), exitId, { on: today() })).ok, true);
  });

  test("after settling: the advance is cleared, the employment ended and the sign-in off", async () => {
    const [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.id, exitId));
    assert.equal(x.status, "Settled");
    assert.equal(x.advanceRecoveredPaise, 600000);
    assert.equal((await advanceStanding(leaver.id))?.owedPaise, 0);
    const [e] = await db.select().from(employees).where(eq(employees.id, leaver.id));
    assert.equal(e.status, "inactive");
    assert.equal(e.dateOfLeaving, addDaysISO(today(), 1));
    const [u] = await db.select().from(users).where(eq(users.id, leaverUser.id));
    assert.equal(u.active, false);
    assert.equal((await db.select().from(sessions).where(eq(sessions.userId, leaverUser.id))).length, 0);
  });
});

describe("a shortfall and its undertaking", () => {
  test("recoveries above what is payable become a written undertaking; its receipts count against the advance", async () => {
    const [e] = await db
      .insert(employees)
      .values({ id: id("emp"), rowNumber: 0, employeeCode: "MMI-0200", name: "Ravi Short", officeName: "Ambernath", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", netSalaryPaise: 2000000, dateOfJoining: "2024-01-01" })
      .returning();
    await db.insert(hrmsAdvances).values({ id: id("hadv"), employeeId: e.id, date: addDaysISO(today(), -60), amountPaise: 2500000 });
    assert.ok((await mod().forms!.new(await as(hrUser), { emp: "Ravi Short · MMI-0200", kind: "Resigned", noticeOn: today(), lastDay: today() }, [])).ok);
    const [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.employeeId, e.id));
    assert.ok((await mod().actions!.statement(await as(hrUser), x.id, { salary: "5000" })).ok);
    assert.ok((await mod().actions!.clear(await as(hrUser), x.id, { idCard: "Yes", handover: "Yes", attendance: "Yes", accounts: "Yes" })).ok);
    assert.ok((await mod().actions!.approve(await as(boss), x.id, {})).ok);
    const r = await mod().actions!.settle(await as(accounts), x.id, { paidOn: today(), utr: "Nothing to pay", undertakingDue: addDaysISO(today(), 30) });
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [s1] = await db.select().from(hrmsExits).where(eq(hrmsExits.id, x.id));
    assert.equal(s1.netPaise, 0);
    assert.equal(s1.undertaking?.paise, 2000000, "₹25,000 owed less the ₹5,000 recovered");
    assert.equal((await advanceStanding(e.id))?.owedPaise, 2000000);
    assert.equal((await mod().actions!.received(await as(accounts), x.id, { amount: "25000", on: today() })).ok, false, "never more than is due");
    assert.ok((await mod().actions!.received(await as(accounts), x.id, { amount: "4200", on: today() })).ok);
    assert.equal((await advanceStanding(e.id))?.owedPaise, 2000000 - 420000);
    const d = await exitDesk(await as(accounts), { past: "1" });
    assert.equal(d.settledYear.open, 1);
    assert.equal(d.settledYear.duePaise, 2000000 - 420000);
  });
});
