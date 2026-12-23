/**
 * Payroll runs as cycles, against a real database through the real handlers:
 * who is in which cycle (the rule and HR's move), calculating locks the month
 * and holds back who cannot be paid, maker / checker / approver are three
 * different people, a run's salaries are never approved or paid one by one,
 * the bank file is made only once approved and carries only whole accounts,
 * reopening needs a reason, and paying closes the expense claims it settled.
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
import { appAccess, employees, hrmsAdvances, hrmsAttendance, hrmsAttendanceDecisions, hrmsExpenses, hrmsHolidays, hrmsPayrollRuns, hrmsSalaries, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { payrollRunView, runFile } from "@/lib/hrms/services/payroll-runs";
import { countsFor } from "@/lib/hrms/screens/pay";
import { datesOfMonth } from "@/lib/hrms/time";
import { testPhone } from "@/lib/test-phone";

const MONTH = "2026-11";
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = (key = "payrollRuns") => {
  const m = hrmsScreenModule(key);
  if (!m) throw new Error(`no ${key} module`);
  return m;
};

async function person(name: string, joined: string, over: Partial<typeof employees.$inferInsert> = {}) {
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
      netSalaryPaise: 1500000,
      pfEsicApplicable: true,
      dateOfJoining: joined,
      gender: "Female",
      ...over,
    })
    .returning();
  return e;
}

/** A whole month at the desk: every day 09:00 to 19:00, `half` of them half days, `open` without a check-out. */
async function month(employeeId: string, opts: { half?: number; open?: number } = {}) {
  const dates = datesOfMonth(MONTH);
  await db.insert(hrmsAttendance).values(
    dates.map((date, i) => ({
      id: id("hatt"),
      employeeId,
      date,
      officeName: "Bhandup",
      method: "admin",
      checkIn: "09:00",
      checkOut: i < (opts.open ?? 0) ? null : i < (opts.open ?? 0) + (opts.half ?? 0) ? "14:00" : "19:00",
      officialIn: "09:00",
      officialOut: "18:00",
    })),
  );
}

async function account(name: string, powers: string[]) {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\s/g, ".")}@run.test`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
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

const KEY = `probation|${MONTH}`;
let sneha: typeof users.$inferSelect; /* HR: prepares */
let deepa: typeof users.$inferSelect; /* accounts: checks and pays — and holds payroll too, to prove the checker still may not approve */
let boss: typeof users.$inferSelect; /* the Owner: holds only "Approve payroll" */
let pooja: typeof employees.$inferSelect;
let tejas: typeof employees.$inferSelect;
let deepak: typeof employees.$inferSelect;
let nisha: typeof employees.$inferSelect;
let kiran: typeof employees.$inferSelect;
let runId = "";

before(async () => {
  await db.execute(
    sql`truncate users, employees, hrms_attendance, hrms_salaries, hrms_payroll_runs, hrms_payroll_cycle_members, hrms_advances, hrms_advance_requests, hrms_advance_emis, hrms_expenses, hrms_exits, hrms_holidays, hrms_attendance_decisions, hrms_user_powers, notifications, audit_log restart identity cascade`,
  );
  pooja = await person("Pooja Yadav", "2026-08-01", { accountNumber: "50100123456789", accountNumberLast4: "6789", ifscCode: "HDFC0001234", bankName: "HDFC Bank" });
  tejas = await person("Tejas Kale", "2026-09-01", { netSalaryPaise: 1600000, accountNumber: null, accountNumberLast4: "4321", ifscCode: "SBIN0004321" });
  /* A sheet row: the whole number only in the sheet's own cell, which the bank file alone reads. */
  deepak = await person("Deepak Rane", "2020-01-15", { netSalaryPaise: 1800000, source: "sheet", accountNumber: null, accountNumberLast4: "7890", raw: { "Account Number": "0012 3456 7890" }, ifscCode: "SBIN0004321" });
  nisha = await person("Nisha Open", "2026-10-01");
  kiran = await person("Kiran Shinde", "2019-04-01", { netSalaryPaise: 1800000 });
  await month(pooja.id);
  await month(tejas.id, { half: 1 });
  await month(deepak.id);
  await month(nisha.id, { open: 1 });
  await month(kiran.id);
  /* Pooja's verified claim is paid back with the salary; Deepak owes an advance given by hand. */
  await db.insert(hrmsExpenses).values({ id: id("hexp"), serial: "EX-T1", employeeId: pooja.id, date: `${MONTH}-10`, payType: "Claim", claimPaise: 124000, verify: "Verified", reason: "Travel" });
  await db.insert(hrmsAdvances).values({ id: id("hadv"), employeeId: deepak.id, date: "2026-10-05", amountPaise: 300000 });
  /* Pooja worked her weekly off on the 15th, and the register decided it as extra-day pay. */
  await db.insert(hrmsHolidays).values({ id: id("hhol"), date: `${MONTH}-15`, category: "Weekly", name: "Weekly off", tagged: "Selected employees", taggedEmployeeIds: [pooja.id] });
  await db.insert(hrmsAttendanceDecisions).values({ id: id("hdec"), employeeId: pooja.id, date: `${MONTH}-15`, kind: "off_day", choice: "extra_pay" });
  sneha = await account("Sneha Joshi", ["payroll"]);
  deepa = await account("Deepa Accounts", ["pay", "payroll"]);
  boss = await account("Mohan Management", ["payApprove"]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("who is in which cycle", () => {
  test("the rule puts the new joiners in Probation; HR moves Deepak there with a reason", async () => {
    const view = await payrollRunView(await as(sneha), { cycle: "probation", month: MONTH });
    const inProbation = view.members.map((m) => m.name).sort();
    assert.deepEqual(inProbation, ["Nisha Open", "Pooja Yadav", "Tejas Kale"]);
    assert.equal((await mod().actions!.setCycle(await as(sneha), deepak.id, { cycle: "probation", reason: "" })).ok, false, "a move needs a reason");
    assert.ok((await mod().actions!.setCycle(await as(sneha), deepak.id, { cycle: "probation", reason: "Extended probation" })).ok);
    const again = await payrollRunView(await as(sneha), { cycle: "probation", month: MONTH });
    assert.ok(again.members.some((m) => m.name === "Deepak Rane"));
    assert.ok(!again.members.some((m) => m.name === "Kiran Shinde"));
  });
});

describe("the run", () => {
  test("only the payroll power calculates; calculating holds back an open check-out and pays the rest", async () => {
    const noPower = await account("Anil Accounts", ["pay"]);
    assert.equal((await mod().actions!.calculate(await as(noPower), KEY, {})).ok, false);
    const r = await mod().actions!.calculate(await as(sneha), KEY, {});
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [run] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.cycle, "probation"));
    runId = run.id;
    assert.equal(run.status, "Calculated");
    assert.equal(run.preparedById, sneha.id);
    assert.match(run.runNo, /^PR-\d{4}$/);
    assert.equal(run.payDate, "2026-12-18");
    assert.deepEqual(run.held.map((h) => h.name), ["Nisha Open"]);
    assert.match(run.held[0].why, /check-in with no check-out/);

    const sal = await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.runId, run.id));
    assert.equal(sal.length, 3);
    const by = new Map(sal.map((s) => [s.employeeId, s]));
    assert.equal(by.get(pooja.id)!.reimbursementPaise, 124000, "the verified claim rides along");
    const pf = by.get(pooja.id)!.figures as Record<string, number>;
    assert.equal(Number(pf.compDays), 1, "the day off worked, decided as extra-day pay, is paid");
    assert.equal(Number(pf.specialPaise), 50000, "one day of ₹15,000 over 30 days");
    assert.equal(Number(pf.attendanceCount), 30, "and the month itself is still whole");
    assert.equal(by.get(deepak.id)!.advanceDeductionPaise, 300000, "a hand-given advance is recovered whole");
    assert.equal(Number((by.get(tejas.id)!.figures as Record<string, number>).attendanceCount), 29.5);
    assert.ok(!by.has(kiran.id));
  });

  test("a run's salary is never approved or paid on its own", async () => {
    const [s] = await db.select().from(hrmsSalaries).where(and(eq(hrmsSalaries.runId, runId), eq(hrmsSalaries.employeeId, pooja.id)));
    const r = await mod("payroll").actions!.approve(await as(boss), s.id, {});
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.error : "", /approved with the run/);
  });

  test("the maker never checks; the bank file waits for approval", async () => {
    const self = await mod().actions!.check(await as(sneha), runId, {});
    assert.equal(self.ok, false, "Sneha has no pay power and calculated it anyway");
    assert.equal((await mod().actions!.approve(await as(boss), runId, {})).ok, false, "approval waits for the check");
    const early = await runFile(runId, "bank");
    assert.equal(early.ok, false);
    assert.equal(!early.ok ? early.status : 0, 409);

    const ok = await mod().actions!.check(await as(deepa), runId, {});
    assert.ok(ok.ok, !ok.ok ? ok.error : "");
    const [run] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, runId));
    assert.equal(run.status, "Checked");
    const flags = run.flags.map((f) => f.what);
    assert.ok(flags.some((f) => /Tejas Kale · 0\.5 days loss of pay/.test(f)), flags.join(" | "));
    assert.ok(flags.some((f) => /Deepak Rane · advance EMI/.test(f)));
    assert.ok(flags.some((f) => /Pooja Yadav · 1 day off worked, paid ₹500/.test(f)), flags.join(" | "));
    assert.ok(flags.some((f) => /Tejas Kale · not in the bank file/.test(f)));
    assert.ok(flags.some((f) => /Nisha Open · not in this run/.test(f)));
  });

  test("only the Owner approves: not the maker, not the checker, whatever else they hold", async () => {
    const maker = await mod().actions!.approve(await as(sneha), runId, {});
    assert.match(!maker.ok ? maker.error : "", /Owner/);
    const checker = await mod().actions!.approve(await as(deepa), runId, {});
    assert.match(!checker.ok ? checker.error : "", /Owner/);
    const can = (await import("@/lib/hrms/services/payroll-runs")).runCan;
    const [r] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, runId));
    assert.equal(can(await as(deepa), r).approve.ok, false);
    assert.equal(can(await as(boss), r).approve.ok, true);
    assert.ok((await mod().actions!.approve(await as(boss), runId, {})).ok);
    const sal = await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.runId, runId));
    assert.ok(sal.every((s) => s.status === "Approved" && s.approvedById === boss.id));
  });

  test("the bank file carries whole accounts only, at the net to bank; the register and journal add up", async () => {
    const view = await payrollRunView(await as(deepa), { cycle: "probation", month: MONTH });
    const net = new Map(view.lines.map((l) => [l.name, l.netPaise]));
    const f = await runFile(runId, "bank");
    assert.ok(f.ok);
    const rows = f.ok ? f.body.trim().split("\r\n") : [];
    assert.equal(rows[0], "Payment mode,Beneficiary name,Account number,IFSC,Amount,Payment date,Narration,Employee code");
    assert.equal(rows.length, 3, "Pooja and Deepak; Tejas has only the last four digits");
    const pooja = rows.find((r) => r.includes("Pooja Yadav"))!.split(",");
    assert.deepEqual(pooja.slice(0, 4), ["Within bank", "Pooja Yadav", "50100123456789", "HDFC0001234"]);
    assert.equal(Math.round(Number(pooja[4]) * 100), net.get("Pooja Yadav"));
    assert.ok(rows.find((r) => r.includes("Deepak Rane"))!.startsWith("NEFT,Deepak Rane,001234567890,"), "a sheet row's whole number, from its own cell");
    assert.deepEqual(view.bank.missing.map((m) => m.name), ["Tejas Kale"]);

    const reg = await runFile(runId, "register");
    assert.ok(reg.ok && reg.body.split("\r\n").filter(Boolean).length === 5, "header, three people, the total");
    const j = await runFile(runId, "journal");
    assert.ok(j.ok);
    const lines = j.ok ? j.body.trim().split("\r\n").slice(1).map((l) => l.split(",")) : [];
    const dr = lines.reduce((a, l) => a + Math.round(Number(l[2] || 0) * 100), 0);
    const cr = lines.reduce((a, l) => a + Math.round(Number(l[3] || 0) * 100), 0);
    assert.equal(dr, cr, "the journal balances");
    assert.equal(cr - lines.filter((l) => l[1] !== "Salary Payable").reduce((a, l) => a + Math.round(Number(l[3] || 0) * 100), 0), view.totals.netPaise);
  });

  test("reopening needs a reason, is logged, and sends the run round again; the checker sends back", async () => {
    assert.equal((await mod().actions!.reopen(await as(boss), runId, { reason: "" })).ok, false);
    assert.ok((await mod().actions!.reopen(await as(boss), runId, { reason: "Tejas’s half day was a mistake" })).ok);
    let [run] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, runId));
    assert.equal(run.status, "Calculated");
    assert.equal(run.approvedById, null);
    assert.deepEqual(run.history.map((h) => [h.act, h.reason]), [["Reopened", "Tejas’s half day was a mistake"]]);
    const sal = await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.runId, runId));
    assert.ok(sal.every((s) => s.status === "Prepared"));

    assert.equal((await mod().actions!.sendBack(await as(sneha), runId, { reason: "x" })).ok, false, "the maker does not send back their own run");
    assert.ok((await mod().actions!.sendBack(await as(deepa), runId, { reason: "Recheck Tejas" })).ok);
    [run] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, runId));
    assert.equal(run.history.length, 2);

    /* Round again: the maker recalculates, accounts checks, management approves. */
    assert.ok((await mod().actions!.calculate(await as(sneha), KEY, {})).ok);
    assert.equal((await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.runId, runId))).length, 3, "recalculating does not double the run");
    const [d] = await db.select().from(hrmsSalaries).where(and(eq(hrmsSalaries.runId, runId), eq(hrmsSalaries.employeeId, deepak.id)));
    assert.equal(d.advanceDeductionPaise, 300000, "its own deduction is not counted twice");
    assert.ok((await mod().actions!.check(await as(deepa), runId, {})).ok);
    assert.ok((await mod().actions!.approve(await as(boss), runId, {})).ok);
  });

  test("accounts pays the run with one UTR: payslips out, the claim it settled closed, the run final", async () => {
    assert.equal((await mod().actions!.pay(await as(boss), runId, { utr: "UTR1", paidOn: "2026-12-16" })).ok, false, "paying is accounts’");
    /* Even somebody who is both the Owner and accounts never pays what they approved. */
    await db.insert(hrmsUserPowers).values({ userId: boss.id, power: "pay" });
    const self = await mod().actions!.pay(await as(boss), runId, { utr: "UTR1", paidOn: "2026-12-16" });
    assert.equal(self.ok, false);
    assert.match(!self.ok ? self.error : "", /You approved this run/);
    await db.delete(hrmsUserPowers).where(and(eq(hrmsUserPowers.userId, boss.id), eq(hrmsUserPowers.power, "pay")));
    const noUtr = await mod().actions!.pay(await as(deepa), runId, { utr: "", paidOn: "2026-12-16" });
    assert.equal(!noUtr.ok ? noUtr.fieldErrors?.[0]?.field : "", "utr");
    const r = await mod().actions!.pay(await as(deepa), runId, { utr: "HDFC77881", paidOn: "2026-12-16" });
    assert.ok(r.ok, !r.ok ? r.error : "");
    const sal = await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.runId, runId));
    assert.ok(sal.every((s) => s.status === "Paid" && s.utr === "HDFC77881"));
    const exp = await db.select().from(hrmsExpenses).where(eq(hrmsExpenses.employeeId, pooja.id));
    const balance = exp.filter((e) => e.verify === "Verified").reduce((a, e) => a + (e.claimPaise ?? 0) - (e.paidPaise ?? 0), 0);
    assert.equal(balance, 0, "the claim paid with the salary is closed");
    const [run] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, runId));
    assert.equal(run.status, "Paid");
    assert.equal((await mod().actions!.calculate(await as(sneha), KEY, {})).ok, false, "a paid run is final");
    assert.equal((await mod().actions!.reopen(await as(boss), runId, { reason: "late" })).ok, false);
    /* With November paid, the cycle's screen moves on to December. */
    const view = await payrollRunView(await as(sneha), {});
    assert.ok(view.past.some((p) => p.id === runId && p.status === "Paid" && p.people === 3));
  });

  test("a worked off day settled as comp-off or no compensation is the off day once, not also a worked day", async () => {
    /* Kiran worked every day of the month, his weekly off on the 8th among them. */
    await db.insert(hrmsHolidays).values({ id: id("hhol"), date: `${MONTH}-08`, category: "Weekly", name: "Weekly off", tagged: "Selected employees", taggedEmployeeIds: [kiran.id] });
    const before = (await countsFor([{ employeeId: kiran.id, office: "Bhandup", month: MONTH }])).get(`${kiran.id}|${MONTH}`)!;
    await db.insert(hrmsAttendanceDecisions).values({ id: id("hdec"), employeeId: kiran.id, date: `${MONTH}-08`, kind: "off_day", choice: "comp_off" });
    const after = (await countsFor([{ employeeId: kiran.id, office: "Bhandup", month: MONTH }])).get(`${kiran.id}|${MONTH}`)!;
    assert.equal(after.fullDays, before.fullDays - 1, "the off day is no longer also a worked day");
    assert.equal(after.officialHolidays, before.officialHolidays, "it is still the off day");
    assert.equal(after.fullDays + after.officialHolidays, datesOfMonth(MONTH).length, "the month adds up to its days, so the salary is not held");
  });
});
