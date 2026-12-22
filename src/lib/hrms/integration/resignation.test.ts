/**
 * Leaving, from the employee's side (HRMS PRD §11, §12), against a real
 * database through the real services: give a resignation and withdraw it,
 * HR accepts it (which opens the exit), the full and final statement is the
 * leaver's to read only once management approves it, "seen" lapses when a
 * figure changes, a question is answered by HR in writing, and nobody reads or
 * acts on a colleague's. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsExitDisputes, hrmsExits, hrmsResignations, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { addDays } from "@/lib/hrms/engines/resignation";
import { today } from "@/lib/hrms/server";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { acceptResignation, answerQuestion, askAboutStatement, declineResignation, giveResignation, leavingView, markStatementSeen, withdrawResignation } from "@/lib/hrms/services/my-exit";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let hr: typeof users.$inferSelect;
let owner: typeof users.$inferSelect;
let asha: typeof users.$inferSelect; /* leaves */
let ravi: typeof users.$inferSelect; /* a colleague, who must see none of it */
let ashaEmp: typeof employees.$inferSelect;
let resignationId = "";
let exitId = "";

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function person(name: string, code: string, powers: string[], link = true) {
  const [e] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: 0, employeeCode: code, name, officeName: "Ambernath", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", netSalaryPaise: 2000000, dateOfJoining: "2024-01-01" })
    .returning();
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${code.toLowerCase()}@leave.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX", employeeId: link ? e.id : null }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return { e, u };
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_exits, hrms_resignations, hrms_exit_disputes, hrms_user_powers, audit_log restart identity cascade`);
  hr = (await person("Leave HR", "LV-HR", ["hr"])).u;
  owner = (await person("Leave Owner", "LV-OWN", ["payApprove"])).u;
  const a = await person("Asha Leaving", "LV-1", []);
  asha = a.u;
  ashaEmp = a.e;
  ravi = (await person("Ravi Staying", "LV-2", [])).u;
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("giving a resignation", () => {
  test("it proposes the standard notice, and needs a day not in the past and a reason", async () => {
    const ctx = await as(asha);
    const v = await leavingView(ctx);
    assert.equal(v?.noticeDays, 30);
    assert.equal(v?.proposedLastDay, addDays(today(), 30));
    const past = await giveResignation(ctx, { lastDay: addDays(today(), -1), reason: "Moving" });
    assert.equal(past.ok ? "" : past.fieldErrors?.[0]?.field, "lastDay");
    const none = await giveResignation(ctx, { lastDay: addDays(today(), 30), reason: " " });
    assert.equal(none.ok ? "" : none.fieldErrors?.[0]?.field, "reason");
  });

  test("it waits with HR, only one at a time, and can be withdrawn", async () => {
    const ctx = await as(asha);
    assert.ok((await giveResignation(ctx, { lastDay: addDays(today(), 30), reason: "Moving to Pune" })).ok);
    assert.equal((await giveResignation(ctx, { lastDay: addDays(today(), 31), reason: "Again" })).ok, false, "one waits at a time");
    assert.equal((await leavingView(ctx))?.resignation?.status, "submitted");
    assert.ok((await withdrawResignation(ctx)).ok);
    assert.equal((await withdrawResignation(ctx)).ok, false, "nothing left to withdraw");
    assert.ok((await giveResignation(ctx, { lastDay: addDays(today(), 30), reason: "Moving to Pune" })).ok, "a new one after withdrawing");
    const [r] = await db.select().from(hrmsResignations).where(eq(hrmsResignations.status, "submitted"));
    resignationId = r.id;
  });

  test("a person with no linked employee record is told so, and nothing is written", async () => {
    const orphan = (await person("No Link", "LV-3", [], false)).u;
    const ctx = await as(orphan);
    assert.equal(await leavingView(ctx), null);
    assert.equal((await giveResignation(ctx, { lastDay: addDays(today(), 30), reason: "x y z" })).ok, false);
  });
});

describe("HR accepts it", () => {
  test("only HR, never on their own resignation; accepting opens the exit with the day HR sets", async () => {
    assert.equal((await acceptResignation(await as(ravi), resignationId, { lastDay: addDays(today(), 30), noticeDays: 30 })).ok, false, "a colleague cannot");
    assert.equal((await acceptResignation(await as(asha), resignationId, { lastDay: addDays(today(), 30), noticeDays: 30 })).ok, false, "nor can the person");
    const bad = await acceptResignation(await as(hr), resignationId, { lastDay: addDays(today(), -5), noticeDays: 30 });
    assert.equal(bad.ok ? "" : bad.fieldErrors?.[0]?.field, "lastDay");
    const r = await acceptResignation(await as(hr), resignationId, { lastDay: addDays(today(), 25), noticeDays: 30 });
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.employeeId, ashaEmp.id));
    exitId = x.id;
    assert.equal(x.kind, "Resigned");
    assert.equal(x.lastDay, addDays(today(), 25));
    assert.equal(x.noticeDays, 30);
    const [done] = await db.select().from(hrmsResignations).where(eq(hrmsResignations.id, resignationId));
    assert.equal(done.status, "accepted");
    assert.equal(done.exitId, exitId);
    assert.equal((await acceptResignation(await as(hr), resignationId, { lastDay: addDays(today(), 25), noticeDays: 30 })).ok, false, "decided once");
  });

  test("a second resignation cannot be given while the exit is under way", async () => {
    const r = await giveResignation(await as(asha), { lastDay: addDays(today(), 40), reason: "Changed my mind" });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /already recorded your leaving/);
  });

  test("a decline needs a reason the person reads", async () => {
    const other = await person("Decline Me", "LV-4", []);
    assert.ok((await giveResignation(await as(other.u), { lastDay: addDays(today(), 30), reason: "Family" })).ok);
    const [r] = await db.select().from(hrmsResignations).where(eq(hrmsResignations.employeeId, other.e.id));
    assert.equal((await declineResignation(await as(hr), r.id, " ")).ok, false);
    assert.ok((await declineResignation(await as(hr), r.id, "We need you until March")).ok);
    const v = await leavingView(await as(other.u));
    assert.equal(v?.resignation?.status, "declined");
    assert.equal(v?.resignation?.decisionNote, "We need you until March");
  });
});

describe("the statement is theirs to read once management approves it", () => {
  const exitsMod = () => hrmsScreenModule("exits")!;

  test("until then there is no figure to see", async () => {
    assert.equal((await leavingView(await as(asha)))?.exit?.statement, null);
    assert.equal((await markStatementSeen(await as(asha))).ok, false);
    assert.equal((await askAboutStatement(await as(asha), "Why is my advance so high?")).ok, false);
    assert.ok((await exitsMod().actions!.statement(await as(hr), exitId, { salary: "20000", advance: "", notice: "3000" })).ok);
    assert.equal((await leavingView(await as(asha)))?.exit?.statement, null, "prepared is not approved");
  });

  test("approved, it is itemised, with what is only shown marked apart, and a colleague sees nothing of it", async () => {
    await db.update(hrmsExits).set({ clearance: { handover: { by: hr.id, at: today() }, attendance: { by: hr.id, at: today() }, accounts: { by: hr.id, at: today() }, idCard: { by: hr.id, at: today() } } }).where(eq(hrmsExits.id, exitId));
    assert.ok((await exitsMod().actions!.approve(await as(owner), exitId, {})).ok);
    const s = (await leavingView(await as(asha)))?.exit?.statement;
    assert.ok(s, "the leaver reads it");
    assert.equal(s?.pay.find((l) => /Salary/.test(l.label))?.paise, 2000000);
    assert.ok(s?.shown.some((l) => /notice/i.test(l.label) && l.paise === 300000), "unserved notice is shown");
    assert.equal(s?.totals.netPaise, 2000000, "the shown line is not deducted");
    assert.equal(s?.seen, false);
    assert.equal((await leavingView(await as(ravi)))?.exit, null, "a colleague has no exit and sees none");
  });

  test("'seen' is recorded against this version, and lapses when a figure changes", async () => {
    assert.ok((await markStatementSeen(await as(asha))).ok);
    assert.equal((await leavingView(await as(asha)))?.exit?.statement?.seen, true);
    /* HR corrects a figure: the leaver has seen the OLD statement, not this one. */
    await db.update(hrmsExits).set({ lines: sql`jsonb_set(lines, '{0,paise}', '2100000')` }).where(eq(hrmsExits.id, exitId));
    assert.equal((await leavingView(await as(asha)))?.exit?.statement?.seen, false);
  });
});

describe("asking HR about it", () => {
  test("a question needs words and waits for HR; one at a time; HR answers in writing", async () => {
    const ctx = await as(asha);
    assert.equal((await askAboutStatement(ctx, "hi")).ok, false);
    assert.ok((await askAboutStatement(ctx, "Why is the unserved notice ₹3,000 when I gave 25 days?")).ok);
    assert.equal((await askAboutStatement(ctx, "And another thing about leave")).ok, false, "one open at a time");
    const [q] = await db.select().from(hrmsExitDisputes).where(eq(hrmsExitDisputes.exitId, exitId));
    assert.equal((await answerQuestion(await as(ravi), q.id, "I will tell you")).ok, false, "a colleague cannot answer");
    assert.equal((await answerQuestion(await as(hr), q.id, " ")).ok, false);
    assert.ok((await answerQuestion(await as(hr), q.id, "It is shown, not deducted: your contract has no clause for it.")).ok);
    assert.equal((await answerQuestion(await as(hr), q.id, "Again")).ok, false, "answered once");
    const mine = (await leavingView(await as(asha)))?.questions ?? [];
    assert.equal(mine.length, 1);
    assert.equal(mine[0].status, "answered");
    assert.match(mine[0].reply ?? "", /not deducted/);
    assert.ok((await askAboutStatement(ctx, "Thank you. Please also check my leave encashment.")).ok, "a new one after the answer");
    assert.equal((await leavingView(await as(ravi)))?.questions.length, 0);
  });
});
