import "server-only";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { db } from "@/db";
import { hrmsExpenses, hrmsPayrollCycleMembers, hrmsPayrollRuns, hrmsSalaries, type HrmsPayrollRun } from "@/db/schema";
import { fdLong, inr, type ColSpec, type ListRow } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, inTx, nextSeries, okVoid, refuse, text, today, type HrmsScreenModule, type Tx } from "../server";
import { payDateOf, runStepRefusal, salaryBlock, type RunStatus, type RunStep } from "../engines/payroll";
import { monLabel, monthOf } from "../time";
import { EXPENSE_PAID } from "../values";
import { countsFor, payEmployees, payMany, payrollCfg, work } from "./pay";
import { structuresFor } from "../services/salary-structure";
import { extraDayPay } from "../services/attendance-register";
import { membersOf, payrollSetup, reviewFlags, runBank, runChanges, runDefaults, runLines } from "../services/payroll-runs";

/* ---------------------------------------------------------------------------
 * PAYROLL RUNS — the writes (Dec 2026 canvas, "Payroll run"). A cycle's month
 * is CALCULATED by one person (the "payroll" power: attendance is locked into
 * it and every salary of the cycle worked out at once), CHECKED by accounts
 * (the "pay" power: the review flags cleared), APPROVED by management (the
 * "payroll" power) — three different people, `runStepRefusal` — and PAID by
 * accounts with one UTR. Sending back returns it to the maker; reopening an
 * approved run needs a reason and is logged on the run and in the audit.
 * The reads are `services/payroll-runs.ts`.
 * ------------------------------------------------------------------------- */

const money = (p: number) => inr(p) || "₹0";

async function runById(id: string): Promise<HrmsPayrollRun | undefined> {
  const [r] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, id));
  return r;
}

/** The powers a step needs, then who may take it: refused before anything is read twice. */
function stepRefusal(ctx: HrmsContext, run: HrmsPayrollRun | null, step: RunStep) {
  /* Calculating is the payroll clerks' and HR's; checking and paying are accounts'; approving and reopening are the Owner's (admin and the CEO). */
  const holds =
    step === "check" || step === "pay"
      ? has(ctx, "pay")
      : step === "approve" || step === "reopen"
        ? has(ctx, "payApprove")
        : step === "sendBack"
          ? has(ctx, "pay") || has(ctx, "payroll") || has(ctx, "payApprove")
          : has(ctx, "payroll");
  if (!holds)
    return err(
      step === "check" || step === "pay"
        ? "Needs the “Pay salaries” power"
        : step === "approve" || step === "reopen"
          ? "Approving payroll is the Owner’s step: it needs the “Approve payroll” power"
          : step === "sendBack"
            ? "Needs the “Pay salaries”, “Prepare salaries” or “Approve payroll” power"
            : "Needs the “Prepare salaries” power",
      "not_permitted",
    );
  const why = runStepRefusal(
    { status: (run?.status as RunStatus | undefined) ?? null, preparedById: run?.preparedById ?? null, checkedById: run?.checkedById ?? null, approvedById: run?.approvedById ?? null },
    step,
    ctx.user.id,
  );
  return why ? err(why, step === "check" || step === "approve" || step === "sendBack" || step === "pay" ? "not_permitted" : undefined) : null;
}

const stamp = () => new Date();
const historyLine = (ctx: HrmsContext, act: string, reason: string) => ({ at: new Date().toISOString(), by: ctx.user.name, act, reason });

/* ============================================================ calculate */

/**
 * Locks the month's attendance into the run and works out every salary of the
 * cycle: a new run, or a calculated one again. Comp days and incentives the
 * maker set are kept; the advance EMI and the expense reimbursement are the
 * defaults again, never above what is owed. Anybody who cannot be paid yet
 * (no salary on the record, an open check-out, days unaccounted for, a salary
 * already made on its own) is HELD, named with the reason, and never guessed.
 */
async function calculate(ctx: HrmsContext, key: string) {
  const [cycleKey, month] = key.split("|");
  const setup = await payrollSetup();
  const cycle = setup.cycles.find((c) => c.key === cycleKey);
  if (!cycle) return err("That payroll cycle is not in Settings any more.", "not_found");
  if (!/^\d{4}-\d{2}$/.test(month ?? "")) return err("That is not a month.");
  if (month > monthOf(today())) return err(`${monLabel(month)} has not started yet.`);
  const [existing] = await db.select().from(hrmsPayrollRuns).where(and(eq(hrmsPayrollRuns.cycle, cycleKey), eq(hrmsPayrollRuns.month, month)));
  const refusal = stepRefusal(ctx, existing ?? null, "calculate");
  if (refusal) return refusal;

  const members = await membersOf(cycleKey, month, setup);
  const ids = members.map((m) => m.id);
  const [emps, current, cfg, defaults, extra] = await Promise.all([
    payEmployees(ids),
    ids.length ? db.select().from(hrmsSalaries).where(and(eq(hrmsSalaries.month, month), inArray(hrmsSalaries.employeeId, ids))) : Promise.resolve([]),
    payrollCfg(month),
    runDefaults(ids, month, existing?.id),
    extraDayPay(ids, month),
  ]);
  const counts = await countsFor(members.map((m) => ({ employeeId: m.id, office: m.office, month })));
  const structures = await structuresFor(ids, month);
  const salaryOf = new Map(current.map((s) => [s.employeeId, s]));

  const held: HrmsPayrollRun["held"] = [];
  const lines: { employeeId: string; salaryId: string | null; figures: ReturnType<typeof work>; compDays: number; incentivePaise: number; advanceDeductionPaise: number; reimbursementPaise: number }[] = [];
  for (const m of members) {
    const e = emps.get(m.id);
    const sal = salaryOf.get(m.id);
    if (sal && (!existing || sal.runId !== existing.id)) {
      held.push({ employeeId: m.id, name: m.name, why: `Already has a ${sal.status.toLowerCase()} ${monLabel(month)} salary (${sal.salaryNo}) made outside this run` });
      continue;
    }
    if (!e?.salaryPaise) {
      held.push({ employeeId: m.id, name: m.name, why: "No salary is set on the employee record" });
      continue;
    }
    if (e.needsVerification) {
      held.push({ employeeId: m.id, name: m.name, why: "HR has not verified this employee record yet" });
      continue;
    }
    const outstanding = defaults.outstanding.get(m.id) ?? 0;
    /* Days off worked decided as extra-day pay on the register are paid; a maker's own higher figure stands. */
    const compDays = Math.max(sal?.compDays ?? 0, extra.get(m.id) ?? 0);
    const incentivePaise = sal?.incentivePaise ?? 0;
    const advanceDeductionPaise = Math.min(outstanding, defaults.emi.get(m.id) ?? 0);
    const figures = work(e, month, counts.get(`${m.id}|${month}`)!, { compDays, incentivePaise, advanceDeductionPaise }, cfg, structures.get(m.id) ?? null);
    const block = salaryBlock(figures);
    if (block) {
      held.push({ employeeId: m.id, name: m.name, why: block });
      continue;
    }
    if (figures.inHandPaise < 0) {
      held.push({ employeeId: m.id, name: m.name, why: `Deductions come to more than the gross of ${money(figures.grossPaise)}` });
      continue;
    }
    lines.push({ employeeId: m.id, salaryId: sal?.id ?? null, figures, compDays, incentivePaise, advanceDeductionPaise, reimbursementPaise: defaults.reimbursement.get(m.id) ?? 0 });
  }

  const at = stamp();
  const payDate = payDateOf(cycle, month);
  let runNo = existing?.runNo ?? "";
  const runId = existing?.id ?? hrmsId("hpr");
  const res = await inTx(async (tx: Tx) => {
    if (existing) {
      const moved = await tx
        .update(hrmsPayrollRuns)
        .set({
          status: "Calculated",
          payDate,
          attendanceLockedAt: at,
          preparedById: ctx.user.id,
          preparedByName: ctx.user.name,
          preparedAt: at,
          checkedById: null,
          checkedByName: null,
          checkedAt: null,
          approvedById: null,
          approvedByName: null,
          approvedAt: null,
          flags: [],
          held,
          updatedAt: at,
          updatedById: ctx.user.id,
        })
        .where(and(eq(hrmsPayrollRuns.id, existing.id), eq(hrmsPayrollRuns.status, "Calculated")))
        .returning({ id: hrmsPayrollRuns.id });
      if (!moved.length) return refuse(err("Someone else moved this run at the same time. Reload and try again."));
    } else {
      runNo = `PR-${String(await nextSeries(tx, "payrollRun")).padStart(4, "0")}`;
      await tx.insert(hrmsPayrollRuns).values({
        id: runId,
        runNo,
        cycle: cycleKey,
        month,
        payDate,
        status: "Calculated",
        attendanceLockedAt: at,
        preparedById: ctx.user.id,
        preparedByName: ctx.user.name,
        preparedAt: at,
        held,
        createdById: ctx.user.id,
      });
    }
    /* Whoever left the cycle, or is held now, leaves the run. */
    const keep = lines.filter((l) => l.salaryId).map((l) => l.salaryId!);
    await tx
      .delete(hrmsSalaries)
      .where(and(eq(hrmsSalaries.runId, runId), eq(hrmsSalaries.status, "Prepared"), keep.length ? notInArray(hrmsSalaries.id, keep) : undefined));
    for (const l of lines) {
      const values = {
        compDays: l.compDays,
        incentivePaise: l.incentivePaise,
        advanceDeductionPaise: l.advanceDeductionPaise,
        reimbursementPaise: l.reimbursementPaise,
        daysInMonth: l.figures.daysInMonth,
        figures: l.figures as unknown as Record<string, number | string>,
        inHandPaise: l.figures.inHandPaise,
      };
      if (l.salaryId) {
        await tx
          .update(hrmsSalaries)
          .set({ ...values, salaryDate: payDate, updatedAt: at, updatedById: ctx.user.id })
          .where(and(eq(hrmsSalaries.id, l.salaryId), eq(hrmsSalaries.status, "Prepared")));
      } else {
        const n = await nextSeries(tx, "salary");
        await tx.insert(hrmsSalaries).values({
          id: hrmsId("hsal"),
          salaryNo: `ES-${String(n).padStart(6, "0")}`,
          employeeId: l.employeeId,
          month,
          salaryDate: payDate,
          status: "Prepared",
          payslipCode: hrmsId("slip"),
          runId,
          createdById: ctx.user.id,
          ...values,
        });
      }
    }
    return okVoid("");
  });
  if (!res.ok) return res;
  const net = lines.reduce((a, l) => a + l.figures.inHandPaise + l.figures.otherPaymentPaise + l.reimbursementPaise, 0);
  await hrmsAudit(ctx, existing ? "hrms.payrollRun.recalculate" : "hrms.payrollRun.calculate", "hrms_payroll_runs", runId, existing ? { status: existing.status } : null, {
    cycle: cycleKey,
    month,
    people: lines.length,
    held: held.length,
    netPaise: net,
  });
  return okVoid(
    `${runNo} calculated · ${lines.length} ${lines.length === 1 ? "person" : "people"} · ${money(net)} to bank${held.length ? ` · ${held.length} held back` : ""} · accounts checks it next`,
  );
}

/* ================================================================ check */

async function check(ctx: HrmsContext, id: string) {
  const run = await runById(id);
  if (!run) return err("That run no longer exists.", "not_found");
  const refusal = stepRefusal(ctx, run, "check");
  if (refusal) return refusal;
  const { lines, salaries } = await runLines(run.id);
  const setup = await payrollSetup();
  const [changes, bank, defaults] = await Promise.all([runChanges(salaries), runBank(lines, setup.payingBank), runDefaults(lines.map((l) => l.employeeId), run.month)]);
  const flags = reviewFlags(lines, { changes, held: run.held, outstandingAfter: defaults.outstanding, unbanked: bank.missing });
  const blocking = flags.filter((f) => f.blocks);
  if (blocking.length) return err(`Attendance changed since this run was calculated (${blocking.map((f) => f.who).join(", ")}). Send it back so it is calculated again.`);
  const cleared = flags.map(({ who, what, why }) => ({ who, what, why }));
  const done = await db
    .update(hrmsPayrollRuns)
    .set({ status: "Checked", checkedById: ctx.user.id, checkedByName: ctx.user.name, checkedAt: stamp(), flags: cleared, updatedAt: stamp(), updatedById: ctx.user.id })
    .where(and(eq(hrmsPayrollRuns.id, run.id), eq(hrmsPayrollRuns.status, "Calculated")))
    .returning({ id: hrmsPayrollRuns.id });
  if (!done.length) return err("Someone else moved this run at the same time. Reload and try again.");
  await hrmsAudit(ctx, "hrms.payrollRun.check", "hrms_payroll_runs", run.id, { status: "Calculated" }, { status: "Checked", flagsCleared: cleared.length });
  return okVoid(`${run.runNo} checked · ${cleared.length} flag${cleared.length === 1 ? "" : "s"} cleared · management approves it next`);
}

/* ============================================================== approve */

async function approve(ctx: HrmsContext, id: string) {
  const run = await runById(id);
  if (!run) return err("That run no longer exists.", "not_found");
  const refusal = stepRefusal(ctx, run, "approve");
  if (refusal) return refusal;
  const { salaries, lines } = await runLines(run.id);
  const changes = await runChanges(salaries);
  if (changes.size) {
    const names = lines.filter((l) => changes.has(l.employeeId)).map((l) => l.name);
    return err(`Attendance changed since this run was calculated (${names.join(", ")}). Send it back so it is calculated again.`);
  }
  const at = stamp();
  const res = await inTx(async (tx: Tx) => {
    const moved = await tx
      .update(hrmsPayrollRuns)
      .set({ status: "Approved", approvedById: ctx.user.id, approvedByName: ctx.user.name, approvedAt: at, updatedAt: at, updatedById: ctx.user.id })
      .where(and(eq(hrmsPayrollRuns.id, run.id), eq(hrmsPayrollRuns.status, "Checked")))
      .returning({ id: hrmsPayrollRuns.id });
    if (!moved.length) return refuse(err("Someone else moved this run at the same time. Reload and try again."));
    await tx
      .update(hrmsSalaries)
      .set({ status: "Approved", approvedById: ctx.user.id, approvedByName: ctx.user.name, approvedAt: at, updatedAt: at, updatedById: ctx.user.id })
      .where(and(eq(hrmsSalaries.runId, run.id), eq(hrmsSalaries.status, "Prepared")));
    return okVoid("");
  });
  if (!res.ok) return res;
  const net = lines.reduce((a, l) => a + l.netPaise, 0);
  await hrmsAudit(ctx, "hrms.payrollRun.approve", "hrms_payroll_runs", run.id, { status: "Checked" }, { status: "Approved", netPaise: net });
  return okVoid(`${run.runNo} approved · ${money(net)} · the bank transfer file is ready`);
}

/* ============================================== send back, reopen, pay */

async function sendBack(ctx: HrmsContext, id: string, reason: string | null) {
  const run = await runById(id);
  if (!run) return err("That run no longer exists.", "not_found");
  const refusal = stepRefusal(ctx, run, "sendBack");
  if (refusal) return refusal;
  if (!reason) return fieldErr("reason", "Say what is wrong — whoever calculated it reads this");
  const done = await db
    .update(hrmsPayrollRuns)
    .set({
      status: "Calculated",
      checkedById: null,
      checkedByName: null,
      checkedAt: null,
      flags: [],
      history: [...run.history, historyLine(ctx, "Sent back", reason)],
      updatedAt: stamp(),
      updatedById: ctx.user.id,
    })
    .where(and(eq(hrmsPayrollRuns.id, run.id), inArray(hrmsPayrollRuns.status, ["Calculated", "Checked"])))
    .returning({ id: hrmsPayrollRuns.id });
  if (!done.length) return err("Someone else moved this run at the same time. Reload and try again.");
  await hrmsAudit(ctx, "hrms.payrollRun.sendBack", "hrms_payroll_runs", run.id, { status: run.status }, { status: "Calculated", reason });
  return okVoid(`${run.runNo} sent back to ${run.preparedByName}`);
}

async function reopen(ctx: HrmsContext, id: string, reason: string | null) {
  const run = await runById(id);
  if (!run) return err("That run no longer exists.", "not_found");
  const refusal = stepRefusal(ctx, run, "reopen");
  if (refusal) return refusal;
  if (!reason) return fieldErr("reason", "Reopening needs a reason; it is logged on the run");
  const at = stamp();
  const res = await inTx(async (tx: Tx) => {
    const moved = await tx
      .update(hrmsPayrollRuns)
      .set({
        status: "Calculated",
        checkedById: null,
        checkedByName: null,
        checkedAt: null,
        approvedById: null,
        approvedByName: null,
        approvedAt: null,
        flags: [],
        history: [...run.history, historyLine(ctx, "Reopened", reason)],
        updatedAt: at,
        updatedById: ctx.user.id,
      })
      .where(and(eq(hrmsPayrollRuns.id, run.id), eq(hrmsPayrollRuns.status, "Approved")))
      .returning({ id: hrmsPayrollRuns.id });
    if (!moved.length) return refuse(err("Someone else moved this run at the same time. Reload and try again."));
    await tx
      .update(hrmsSalaries)
      .set({ status: "Prepared", approvedById: null, approvedByName: null, approvedAt: null, updatedAt: at, updatedById: ctx.user.id })
      .where(and(eq(hrmsSalaries.runId, run.id), eq(hrmsSalaries.status, "Approved")));
    return okVoid("");
  });
  if (!res.ok) return res;
  await hrmsAudit(ctx, "hrms.payrollRun.reopen", "hrms_payroll_runs", run.id, { status: "Approved" }, { status: "Calculated", reason });
  return okVoid(`${run.runNo} reopened · it goes through checking and approval again`);
}

async function pay(ctx: HrmsContext, id: string, utr: string | null, paidOn: string | null) {
  const run = await runById(id);
  if (!run) return err("That run no longer exists.", "not_found");
  const refusal = stepRefusal(ctx, run, "pay");
  if (refusal) return refusal;
  if (!utr) return fieldErr("utr", "Enter the bank’s reference (UTR) for the batch");
  if (!paidOn || !/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) return fieldErr("paidOn", "Enter a valid payment date");
  if (paidOn > today()) return fieldErr("paidOn", "The payment date can’t be in the future");
  /* Claimed first: two people paying at once pay it once. */
  const claimed = await db
    .update(hrmsPayrollRuns)
    .set({ status: "Paid", paidById: ctx.user.id, paidByName: ctx.user.name, paidAt: stamp(), paidOn, utr, updatedAt: stamp(), updatedById: ctx.user.id })
    .where(and(eq(hrmsPayrollRuns.id, run.id), eq(hrmsPayrollRuns.status, "Approved")))
    .returning({ id: hrmsPayrollRuns.id });
  if (!claimed.length) return err("Someone else moved this run at the same time. Reload and try again.");
  const list = await db.select().from(hrmsSalaries).where(and(eq(hrmsSalaries.runId, run.id), eq(hrmsSalaries.status, "Approved")));
  const paid = await payMany(ctx, list, utr, paidOn);
  /* What was paid back with the salary closes the expense balance it came from. */
  for (const s of paid) {
    if (!s.reimbursementPaise) continue;
    const expId = hrmsId("hexp");
    await inTx(async (tx: Tx) => {
      const n = await nextSeries(tx, "expense");
      await tx.insert(hrmsExpenses).values({
        id: expId,
        serial: `EX-${String(n).padStart(4, "0")}`,
        employeeId: s.employeeId,
        date: paidOn,
        payType: EXPENSE_PAID,
        category: "Payroll",
        particular: "Settled with salary",
        paidPaise: s.reimbursementPaise,
        reason: `${run.runNo} · ${monLabel(run.month)} salary · UTR ${utr}`,
        verify: "Verified",
        createdByName: ctx.user.name,
        createdById: ctx.user.id,
      });
      return okVoid("");
    });
  }
  await hrmsAudit(ctx, "hrms.payrollRun.pay", "hrms_payroll_runs", run.id, { status: "Approved" }, { status: "Paid", utr, paidOn, salaries: paid.length });
  return okVoid(`${run.runNo} paid on ${fdLong(paidOn)} · ${paid.length} payslip${paid.length === 1 ? "" : "s"} ready`);
}

/* ======================================================== who is where */

async function setCycle(ctx: HrmsContext, employeeId: string, cycle: string | null, reason: string | null) {
  if (!has(ctx, "payroll")) return err("Moving somebody between payroll cycles needs the “Prepare and approve salaries” power", "not_permitted");
  const setup = await payrollSetup();
  const [before] = await db.select().from(hrmsPayrollCycleMembers).where(eq(hrmsPayrollCycleMembers.employeeId, employeeId));
  if (!cycle || cycle === "rule") {
    if (!before) return okVoid("Already paid by the rule");
    await db.delete(hrmsPayrollCycleMembers).where(eq(hrmsPayrollCycleMembers.employeeId, employeeId));
    await hrmsAudit(ctx, "hrms.payrollCycle.byRule", "hrms_payroll_cycle_members", employeeId, before, null);
    return okVoid("Paid by the rule again");
  }
  const c = setup.cycles.find((x) => x.key === cycle);
  if (!c) return fieldErr("cycle", "Pick a cycle from the list");
  if (!reason) return fieldErr("reason", "Say why — it is shown beside their name");
  const pe = await payEmployees([employeeId]);
  if (!pe.has(employeeId)) return err("That employee’s record could not be found", "not_found");
  await db
    .insert(hrmsPayrollCycleMembers)
    .values({ employeeId, cycle, reason, createdById: ctx.user.id, updatedById: ctx.user.id })
    .onConflictDoUpdate({ target: hrmsPayrollCycleMembers.employeeId, set: { cycle, reason, updatedAt: stamp(), updatedById: ctx.user.id } });
  await hrmsAudit(ctx, "hrms.payrollCycle.move", "hrms_payroll_cycle_members", employeeId, before ?? null, { cycle, reason });
  return okVoid(`${pe.get(employeeId)!.name} is paid in ${c.label} from the next calculation`);
}

/* ============================================================== module */

const RUN_COLS: ColSpec[] = [
  { k: "runNo", l: "Run", t: "b" },
  { k: "cycle", l: "Cycle", t: "t" },
  { k: "monthLbl", l: "Month", t: "t" },
  { k: "payDate", l: "Pays on", t: "d" },
  { k: "status", l: "Status", t: "s" },
];

export const payrollRuns: HrmsScreenModule = {
  key: "payrollRuns",
  /* The tab is drawn by `app/hrms/_ui/payroll-run.tsx`; this list is what a download or a search reads. */
  async load(ctx) {
    if (!has(ctx, "payroll") && !has(ctx, "pay")) return { spec: { screen: "payrollRuns", cols: RUN_COLS, hidden: [], noDataLine: "Payroll runs are for the HR team and accounts." }, rows: [] };
    const [runs, setup] = await Promise.all([db.select().from(hrmsPayrollRuns), payrollSetup()]);
    const label = new Map(setup.cycles.map((c) => [c.key, c.label]));
    const rows: ListRow[] = runs.map((r) => ({
      id: r.id,
      v: { runNo: r.runNo, cycle: label.get(r.cycle) ?? r.cycle, month: r.month, monthLbl: monLabel(r.month), payDate: r.payDate, status: r.status },
      flags: [],
      title: `${r.runNo} · ${label.get(r.cycle) ?? r.cycle} · ${monLabel(r.month)}`,
      header: r.status,
      fields: [],
      actions: [],
    }));
    return { spec: { screen: "payrollRuns", cols: RUN_COLS, hidden: [], sortDefault: ["month", -1], noDataLine: "No payroll runs yet." }, rows };
  },
  actions: {
    calculate: (ctx, id) => calculate(ctx, id),
    check: (ctx, id) => check(ctx, id),
    approve: (ctx, id) => approve(ctx, id),
    sendBack: (ctx, id, v) => sendBack(ctx, id, text(v.reason)),
    reopen: (ctx, id, v) => reopen(ctx, id, text(v.reason)),
    pay: (ctx, id, v) => pay(ctx, id, text(v.utr), text(v.paidOn)),
    setCycle: (ctx, id, v) => setCycle(ctx, id, text(v.cycle), text(v.reason)),
  },
};
