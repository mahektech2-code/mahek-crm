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
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => hrmsScreenModule("exits")!;

let leaver: typeof employees.$inferSelect;
let leaverUser: typeof users.$inferSelect;
let hrUser: typeof users.$inferSelect;
let accounts: typeof users.$inferSelect;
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
    const r = await mod().forms!.new(await as(hrUser), { emp: "Kishor More · MMI-0142", kind: "Resigned", noticeOn: today(), lastDay: addDaysISO(today(), 1), reason: "Moving to Pune" }, []);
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
    const over = await mod().actions!.statement(await as(hrUser), exitId, { salary: "18000", advance: "7000" });
    assert.equal(!over.ok ? over.fieldErrors?.[0]?.field : "", "advance");
  });

  test("settling waits for clearance and the phone, and is never paid by whoever prepared it", async () => {
    const early = await mod().actions!.settle(await as(accounts), exitId, { paidOn: today(), utr: "UTR1" });
    assert.match(!early.ok ? early.error : "", /company thing is still with them/);
    await db.update(hrmsAssetAssignments).set({ status: "Restored", restoredOn: today(), restoredQty: 1 }).where(eq(hrmsAssetAssignments.id, assignmentId));
    assert.ok((await mod().actions!.clear(await as(hrUser), exitId, { idCard: "Yes", handover: "Yes", accounts: "Yes" })).ok);
    const self = await mod().actions!.settle(await as(hrUser), exitId, { paidOn: today(), utr: "UTR1" });
    assert.equal(self.ok, false);
    const r = await mod().actions!.settle(await as(accounts), exitId, { paidOn: today(), utr: "UTR778899" });
    assert.ok(r.ok, !r.ok ? r.error : "");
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
