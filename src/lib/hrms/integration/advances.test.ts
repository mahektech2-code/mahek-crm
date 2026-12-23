/**
 * Salary advance requests and My HR, against a real database through the real
 * handlers: the limit by service, the three desks each a different person,
 * paying writes the advance salaries recover, and My HR reads it all back.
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
import { appAccess, employees, hrmsAdvanceEmis, hrmsAdvanceRequests, hrmsAdvances, hrmsSalaries, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { today } from "@/lib/hrms/server";
import { addDaysISO } from "@/lib/hrms/time";
import { myHr } from "@/lib/hrms/services/my-hr";
import { advanceStanding } from "@/lib/hrms/services/advances";
import { advanceDesk } from "@/lib/hrms/services/advances-desk";
import { emiPlans } from "@/lib/hrms/services/advances-emi";
import { emiFor } from "@/lib/hrms/engines/advance";
import { monthOf } from "@/lib/hrms/time";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => {
  const m = hrmsScreenModule("advanceRequests");
  if (!m) throw new Error("no advanceRequests module");
  return m;
};

async function person(name: string, joined: string, salaryPaise = 2000000) {
  const [e] = await db
    .insert(employees)
    .values({
      id: id("emp"),
      rowNumber: 0,
      employeeCode: `E-${Math.floor(Math.random() * 1e6)}`,
      name,
      officeName: "Bhandup",
      position: "Accountant",
      department: "Office",
      status: "active",
      raw: {},
      rowHash: "hrms",
      sheetStatus: "present",
      source: "hrms",
      netSalaryPaise: salaryPaise,
      dateOfJoining: joined,
      gender: "Female",
    })
    .returning();
  return e;
}

async function account(name: string, emp: { id: string } | null, powers: string[] = []) {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\s/g, ".")}@adv.test`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
      employeeId: emp?.id ?? null,
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}

async function as(u: typeof users.$inferSelect) {
  setTestUser(u);
  return hrmsContext();
}

const yearsAgo = (n: number) => `${Number(today().slice(0, 4)) - n}${today().slice(4)}`;

let sunita: typeof users.$inferSelect;
let sunitaEmp: typeof employees.$inferSelect;
let newbie: typeof users.$inferSelect;
let newbieEmp: typeof employees.$inferSelect;
let giver: typeof users.$inferSelect;
let hrUser: typeof users.$inferSelect;
let boss: typeof users.$inferSelect;
let accounts: typeof users.$inferSelect;
let both: typeof users.$inferSelect;

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_advances, hrms_advance_requests, hrms_advance_emis, hrms_salaries, hrms_user_powers, notifications, audit_log restart identity cascade`);
  sunitaEmp = await person("Sunita Kale", yearsAgo(2)); /* 12+ months: 2 × ₹20,000 */
  sunita = await account("Sunita Kale", sunitaEmp);
  newbieEmp = await person("Nikhil New", addDaysISO(today(), -60));
  newbie = await account("Nikhil New", newbieEmp);
  giver = await account("Gita Giver", null, ["advance"]);
  hrUser = await account("Hema HR", null, ["hr"]);
  boss = await account("Mohan Management", null, ["payApprove"]);
  accounts = await account("Anil Accounts", null, ["pay"]);
  both = await account("Bina Both", null, ["hr", "payApprove"]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("asking", () => {
  test("somebody under six months is told when advances open, and nothing is written", async () => {
    const ctx = await as(newbie);
    const r = await mod().forms!.new(ctx, { amount: "5000", months: "2", reason: "Rent" }, []);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", /after 6 months/);
    assert.equal((await db.select().from(hrmsAdvanceRequests)).length, 0);
  });

  test("the limit counts what is still owed and what is already asked for", async () => {
    await db.insert(hrmsAdvances).values({ id: id("hadv"), employeeId: sunitaEmp.id, date: addDaysISO(today(), -90), amountPaise: 800000 });
    const ctx = await as(sunita);
    const s = await advanceStanding(sunitaEmp.id);
    assert.equal(s?.verdict.capPaise, 4000000);
    assert.equal(s?.verdict.roomPaise, 3200000);
    const over = await mod().forms!.new(ctx, { amount: "32001", months: "3", reason: "Hospital" }, []);
    assert.equal(over.ok, false);
    assert.equal(!over.ok ? over.fieldErrors?.[0]?.field : "", "amount");
    const okR = await mod().forms!.new(ctx, { amount: "15000", months: "3", reason: "Mother’s hospital bill" }, []);
    assert.ok(okR.ok, !okR.ok ? okR.error : "");
    const after = await advanceStanding(sunitaEmp.id);
    assert.equal(after?.pendingPaise, 1500000);
    assert.equal(after?.verdict.roomPaise, 1700000, "the waiting request counts against the limit");
  });
});

describe("the three desks", () => {
  test("HR verifies, a different person approves, accounts pays, and the advance is on her account", async () => {
    const [req] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.employeeId, sunitaEmp.id));
    assert.equal(req.status, "Requested");
    assert.match(req.reqNo, /^ADV-\d{4}$/);

    /* Nobody approves before HR has verified, and nobody pays before approval. */
    assert.equal((await mod().actions!.approve(await as(boss), req.id, {})).ok, false);
    assert.equal((await mod().actions!.pay(await as(accounts), req.id, { paidOn: today(), utr: "X" })).ok, false);
    /* Her own request is never hers to move. */
    assert.equal((await mod().actions!.verify(await as(sunita), req.id, {})).ok, false);

    /* HR verifies only with the signed deduction authorisation on file, and never more than was asked. */
    const noAuth = await mod().actions!.verify(await as(both), req.id, {});
    assert.equal(!noAuth.ok ? noAuth.fieldErrors?.[0]?.field : "", "authorised");
    const more = await mod().actions!.verify(await as(both), req.id, { amount: "16000", authorised: "Yes" });
    assert.equal(!more.ok ? more.fieldErrors?.[0]?.field : "", "amount");
    assert.ok((await mod().actions!.verify(await as(both), req.id, { amount: "15000", emi: "2500", authorised: "Yes" })).ok);
    /* Whoever verified may not also approve: maker and checker are two people. */
    const self = await mod().actions!.approve(await as(both), req.id, {});
    assert.equal(self.ok, false);
    assert.match(!self.ok ? self.error : "", /verified this request/);
    /* A payroll clerk calculates and checks; approving an advance, or changing its EMI, is the Owner's. */
    const clerkCtx = await as(await account("Clerk Only", null, ["payroll"]));
    const byClerk = await mod().actions!.approve(clerkCtx, req.id, {});
    assert.equal(byClerk.ok, false);
    assert.match(!byClerk.ok ? byClerk.error : "", /Approve payroll/);
    const emiByClerk = await mod().actions!.emi(clerkCtx, req.id, { amount: "100", from: "2027-01" });
    assert.equal(emiByClerk.ok, false);
    assert.match(!emiByClerk.ok ? emiByClerk.error : "", /Approve payroll/);
    assert.ok((await mod().actions!.approve(await as(boss), req.id, {})).ok);

    const noUtr = await mod().actions!.pay(await as(accounts), req.id, { paidOn: today(), utr: "" });
    assert.equal(!noUtr.ok ? noUtr.fieldErrors?.[0]?.field : "", "utr");
    assert.ok((await mod().actions!.pay(await as(accounts), req.id, { paidOn: today(), utr: "UTR998877" })).ok);

    const [paid] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.id, req.id));
    assert.equal(paid.status, "Paid");
    assert.ok(paid.advanceId);
    const [adv] = await db.select().from(hrmsAdvances).where(eq(hrmsAdvances.id, paid.advanceId!));
    assert.equal(adv.amountPaise, 1500000);
    const s = await advanceStanding(sunitaEmp.id);
    assert.equal(s?.owedPaise, 2300000, "₹8,000 old + ₹15,000 new");
    assert.equal(s?.pendingPaise, 0);
    /* Paying it puts the EMI HR verified in force from its first month. */
    const plan = emiFor((await emiPlans([sunitaEmp.id])).get(sunitaEmp.id) ?? [], monthOf(today()));
    assert.equal(plan?.emiPaise, 250000);
    assert.equal(paid.sanctionedPaise, 1500000);
    assert.ok(paid.authorisedOn);
  });

  test("a decline needs a reason, and only the desk it waits on may give it", async () => {
    const ctx = await as(sunita);
    assert.ok((await mod().forms!.new(ctx, { amount: "2000", months: "1", reason: "School fees" }, [])).ok);
    const [req] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.status, "Requested"));
    assert.equal((await mod().actions!.decline(await as(accounts), req.id, { remark: "No" })).ok, false, "accounts is not the desk yet");
    assert.equal((await mod().actions!.decline(await as(hrUser), req.id, { remark: "" })).ok, false);
    assert.ok((await mod().actions!.decline(await as(hrUser), req.id, { remark: "Ask again after the December salary" })).ok);
  });

  test("she withdraws her own request before it is approved, and nobody else can", async () => {
    const ctx = await as(sunita);
    assert.ok((await mod().forms!.new(ctx, { amount: "1000", months: "1", reason: "Travel" }, [])).ok);
    const [req] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.status, "Requested"));
    assert.equal((await mod().actions!.withdraw(await as(hrUser), req.id, {})).ok, false);
    assert.ok((await mod().actions!.withdraw(ctx, req.id, {})).ok);
  });

  test("an associate's list holds only her own requests; a desk sees everybody's", async () => {
    const mine = await mod().load(await as(sunita), { scope: "all" });
    assert.deepEqual(mine.spec.hrms?.scope?.options, ["mine"]);
    assert.equal(mine.rows.length, 3);
    const desk = await mod().load(await as(hrUser), {});
    assert.equal(desk.spec.hrms?.scope?.current, "all");
  });
});

describe("my HR", () => {
  test("reads her advance, her requests and only a PAID payslip", async () => {
    await db.insert(hrmsSalaries).values([
      { id: id("hsal"), salaryNo: "S-1", employeeId: sunitaEmp.id, month: "2026-10", salaryDate: "2026-11-07", status: "Paid", daysInMonth: 31, figures: { grossPaise: 2000000, pfPaise: 132000, ptPaise: 20000 }, inHandPaise: 1848000, advanceDeductionPaise: 0, paidOn: "2026-11-07" },
      { id: id("hsal"), salaryNo: "S-2", employeeId: sunitaEmp.id, month: "2026-11", salaryDate: "2026-12-07", status: "Prepared", daysInMonth: 30, figures: { grossPaise: 2000000 }, inHandPaise: 1900000, advanceDeductionPaise: 0 },
    ]);
    const me = await myHr(sunitaEmp.id);
    assert.ok(me);
    assert.equal(me.payslip?.month, "2026-10", "a prepared salary is never shown as a payslip");
    assert.equal(me.payslip?.inHandPaise, 1848000);
    assert.deepEqual(me.salaryInProgress, { month: "2026-11", status: "Prepared" });
    assert.equal(me.advance?.owedPaise, 2300000);
    assert.equal(me.requests.filter((r) => r.kind === "Advance").length, 3);
    assert.equal(me.requests.find((r) => r.status === "Paid")?.amountPaise, 1500000);
    assert.ok(!("paid" in me.leave), "no leave balance is ever part of the answer");
  });
});

describe("the advances desk", () => {
  test("HR sends a request back to the person, and management back to HR", async () => {
    assert.ok((await mod().forms!.new(await as(sunita), { amount: "3000", months: "1", reason: "Phone repair" }, [])).ok);
    const [req] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.status, "Requested"));
    assert.equal((await mod().actions!.sendBack(await as(hrUser), req.id, { remark: "" })).ok, false, "a reason is needed");
    assert.ok((await mod().actions!.sendBack(await as(hrUser), req.id, { remark: "Attach the bill" })).ok);
    const [back] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.id, req.id));
    assert.equal(back.status, "Returned");
    assert.equal((await advanceStanding(sunitaEmp.id))?.pendingPaise, 0, "a returned request no longer counts against the limit");

    assert.ok((await mod().forms!.new(await as(sunita), { amount: "2000", months: "1", reason: "Phone repair, bill attached" }, [])).ok);
    const [again] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.status, "Requested"));
    assert.ok((await mod().actions!.verify(await as(hrUser), again.id, { authorised: "Yes" })).ok);
    assert.ok((await mod().actions!.sendBack(await as(boss), again.id, { remark: "Check the EMI" })).ok);
    const [toHr] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.id, again.id));
    assert.equal(toHr.status, "Requested");
    assert.equal(toHr.verifiedById, null);
  });

  test("management pauses and changes the EMI, always with a reason; HR cannot", async () => {
    const month = monthOf(today());
    assert.equal((await mod().actions!.emi(await as(hrUser), sunitaEmp.id, { mode: "Pause", from: `x · ${month}`, until: `x · ${month}`, reason: "Festival" })).ok, false);
    const noWhy = await mod().actions!.emi(await as(boss), sunitaEmp.id, { mode: "Pause", from: `x · ${month}`, until: `x · ${month}`, reason: "" });
    assert.equal(!noWhy.ok ? noWhy.fieldErrors?.[0]?.field : "", "reason");
    assert.ok((await mod().actions!.emi(await as(boss), sunitaEmp.id, { mode: "Pause", from: `x · ${month}`, until: `x · ${month}`, reason: "Festival month" })).ok);
    assert.equal(emiFor((await emiPlans([sunitaEmp.id])).get(sunitaEmp.id) ?? [], month)?.paused, true);
    const rows = await db.select().from(hrmsAdvanceEmis).where(eq(hrmsAdvanceEmis.employeeId, sunitaEmp.id));
    assert.equal(rows.length, 2);
  });

  test("old balances import all or nothing, once a person", async () => {
    const bad = await mod().forms!.importOld(await as(giver), { lines: `${newbieEmp.employeeCode}, 12000, 2026-04-01\nNOBODY, 100, 2026-04-01` }, []);
    assert.equal(bad.ok, false);
    assert.equal((await db.select().from(hrmsAdvances).where(eq(hrmsAdvances.kind, "opening"))).length, 0);
    assert.equal((await mod().forms!.importOld(await as(hrUser), { lines: `${newbieEmp.employeeCode}, 12000, 2026-04-01` }, [])).ok, false, "needs the advances power");
    assert.ok((await mod().forms!.importOld(await as(giver), { lines: `${newbieEmp.employeeCode}, 12000, 2026-04-01, 1500` }, [])).ok);
    assert.equal((await advanceStanding(newbieEmp.id))?.owedPaise, 1200000);
    assert.equal((await mod().forms!.importOld(await as(giver), { lines: `${newbieEmp.employeeCode}, 12000, 2026-04-01` }, [])).ok, false, "a second run changes nothing");
  });

  test("the desk reads the figures, the queue and the person's ledger", async () => {
    const d = await advanceDesk(await as(hrUser), {});
    assert.equal(d.figures.owingPeople, 2);
    assert.equal(d.figures.outstandingPaise, 2300000 + 1200000);
    assert.equal(d.figures.paused, 1);
    assert.ok(d.figures.aboveCap >= 1, "Nikhil owes ₹12,000 with no advance allowed yet");
    assert.ok(d.queue.some((q) => q.onMe), "the request back with HR waits on HR");
    assert.ok(d.open);
    assert.equal(d.open!.person.id, sunitaEmp.id);
    assert.equal(d.open!.ledger.at(-1)?.balancePaise, 2300000, "the ledger ends on what is owed");
    assert.ok(d.open!.ledger.some((l) => l.badge === "Paused"));
    assert.equal(d.bands.length, 3);
  });
});
