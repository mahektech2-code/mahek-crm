import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { openId } from "@/lib/hrms/id-seal";
import { employees, hrmsAdvanceRequests, hrmsAdvances, hrmsExpenses, hrmsPayrollCycleMembers, hrmsPayrollRuns, hrmsSalaries, type HrmsPayrollRun, type HrmsSalary } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { inr, nf } from "@/lib/erp/ui";
import { rupeesFromPaise } from "@/lib/format";
import { has, type HrmsContext } from "../access";
import { allPeople, isActive, type Person } from "./people";
import { defaultDeduction, emiFor, monthlyRecovery } from "../engines/advance";
import { emiPlans } from "./advances-emi";
import {
  advanceEmi,
  bankFile,
  csvCell,
  cycleOf,
  lineNet,
  lineReimbursement,
  lossOfPayDays,
  monthEnd,
  openRunMonth,
  payDateOf,
  runJournal,
  runStepRefusal,
  runTotals,
  type CycleRule,
  type JournalLedgers,
  type PayCycle,
  type RunLine,
  type RunStatus,
  type RunStep,
  type RunTotals,
} from "../engines/payroll";
import { advanceTotals, countChanges, countsFor, figuresOf, payEmployees, recoveredByAdvance } from "../screens/pay";
import { today } from "../server";
import { daysBetweenISO, monLabel, monthName, monthOf } from "../time";

/* ---------------------------------------------------------------------------
 * PAYROLL RUNS — the reads (Dec 2026 canvas, "Payroll run"). A cycle is a
 * pay day (`hrms.payroll.cycles`); who is paid in it is the rule
 * (`hrms.payroll.cycleRule`) unless HR moved them; a run is one cycle's month
 * (`hrms_payroll_runs`) and its salaries are ordinary `hrms_salaries` rows
 * carrying its id, so payslips, the advance balance and My HR read them as
 * they read every other salary. Every figure on the Payroll tab, the register
 * export, the bank file and the journal comes from `runLines` here, so none
 * of them can disagree. The writes are `screens/payroll-runs.ts`.
 * ------------------------------------------------------------------------- */

const money = (p: number) => inr(p) || "₹0";

export type PayrollSetup = {
  cycles: PayCycle[];
  rule: CycleRule;
  payingBank: string;
  ledgers: JournalLedgers;
  /** "PF 12% of half the basic (up to ₹1,800) · ESIC 0.75% under ₹21,000 gross · PT by the Maharashtra slab" */
  ratesLine: string;
};

export async function payrollSetup(): Promise<PayrollSetup> {
  const c = await getConfig();
  const cycles = (c["hrms.payroll.cycles"] ?? []).filter((x) => x && x.key && x.label);
  return {
    cycles,
    rule: c["hrms.payroll.cycleRule"],
    payingBank: c["hrms.payroll.payingBank"] || "",
    ledgers: c["hrms.payroll.journalLedgers"],
    ratesLine: `PF ${nf(c["hrms.payroll.pfRatePercent"])}% of half the basic (up to ${money(c["hrms.payroll.pfCapPaise"])}) · ESIC ${nf(c["hrms.payroll.esicEmployeePercent"])}% under ${money(c["hrms.payroll.esicCeilingPaise"])} gross · PT by the Maharashtra slab. Rates are set in HRMS Settings.`,
  };
}

/* ============================================================ who is in */

/** People HR moved to a cycle other than the rule's. */
export async function cycleOverrides(): Promise<Map<string, string>> {
  const rows = await db.select({ e: hrmsPayrollCycleMembers.employeeId, c: hrmsPayrollCycleMembers.cycle }).from(hrmsPayrollCycleMembers);
  return new Map(rows.map((r) => [r.e, r.c]));
}

/** Somebody a month's payroll pays: active, joined by its end, not gone before it began. */
export const paidInMonth = (p: Person, month: string) =>
  isActive(p) && (!p.dateOfJoining || p.dateOfJoining <= monthEnd(month)) && (!p.dateOfLeaving || p.dateOfLeaving >= `${month}-01`);

/** Everybody a cycle pays for a month, by the rule and HR's moves. */
export async function membersOf(cycle: string, month: string, setup?: PayrollSetup): Promise<Person[]> {
  const s = setup ?? (await payrollSetup());
  const [people, overrides] = await Promise.all([allPeople(), cycleOverrides()]);
  return people.filter((p) => paidInMonth(p, month) && cycleOf({ joined: p.dateOfJoining, override: overrides.get(p.id) }, month, s.rule, s.cycles) === cycle);
}

/* ======================================================= what it recovers */

/**
 * The advance EMI and the expense reimbursement a run would settle for each
 * person — the defaults a calculation writes. The EMI is the one in force
 * for the month on the advances desk (`hrms_advance_emis`, nothing while
 * paused); without one, each request's own monthly cut, and an advance given
 * by hand is recovered whole. `exceptRunId` leaves that run's own deductions
 * out, so calculating a run again does not count them twice.
 */
export async function runDefaults(ids: string[], month: string, exceptRunId?: string): Promise<{ emi: Map<string, number>; outstanding: Map<string, number>; reimbursement: Map<string, number> }> {
  const emi = new Map<string, number>();
  const outstanding = new Map<string, number>();
  const reimbursement = new Map<string, number>();
  if (!ids.length) return { emi, outstanding, reimbursement };
  const [advances, totals, own, expenseRows, plans] = await Promise.all([
    db.select().from(hrmsAdvances).where(inArray(hrmsAdvances.employeeId, ids)),
    advanceTotals(ids),
    exceptRunId
      ? db
          .select({ emp: hrmsSalaries.employeeId, d: hrmsSalaries.advanceDeductionPaise })
          .from(hrmsSalaries)
          .where(and(eq(hrmsSalaries.runId, exceptRunId), inArray(hrmsSalaries.employeeId, ids)))
      : Promise.resolve([] as { emp: string; d: number }[]),
    db
      .select({
        emp: hrmsExpenses.employeeId,
        bal: sql<number>`coalesce(sum(coalesce(${hrmsExpenses.claimPaise}, 0) - coalesce(${hrmsExpenses.paidPaise}, 0)), 0)`.mapWith(Number),
      })
      .from(hrmsExpenses)
      .where(and(inArray(hrmsExpenses.employeeId, ids), eq(hrmsExpenses.verify, "Verified")))
      .groupBy(hrmsExpenses.employeeId),
    emiPlans(ids),
  ]);
  const deducted = new Map(totals.deducted);
  for (const r of own) deducted.set(r.emp, (deducted.get(r.emp) ?? 0) - r.d);
  const recovered = recoveredByAdvance(advances, deducted);
  const advIds = advances.map((a) => a.id);
  const requests = advIds.length
    ? await db
        .select({ advanceId: hrmsAdvanceRequests.advanceId, amountPaise: hrmsAdvanceRequests.amountPaise, months: hrmsAdvanceRequests.months })
        .from(hrmsAdvanceRequests)
        .where(and(eq(hrmsAdvanceRequests.status, "Paid"), inArray(hrmsAdvanceRequests.advanceId, advIds)))
    : [];
  const monthly = new Map(requests.map((r) => [r.advanceId!, monthlyRecovery(r.amountPaise, r.months)]));
  for (const id of ids) {
    const mine = advances.filter((a) => a.employeeId === id);
    const owed = Math.max(0, (totals.given.get(id) ?? 0) - (deducted.get(id) ?? 0));
    const plan = plans.get(id) ?? [];
    emi.set(
      id,
      emiFor(plan, month)
        ? defaultDeduction(plan, month, owed)
        : Math.min(owed, advanceEmi(mine.map((a) => ({ amountPaise: a.amountPaise, recoveredPaise: recovered.get(a.id) ?? 0, monthlyPaise: monthly.get(a.id) ?? null })))),
    );
    outstanding.set(id, owed);
  }
  for (const r of expenseRows) if (r.bal > 0) reimbursement.set(r.emp, r.bal);
  return { emi, outstanding, reimbursement };
}

/* ============================================================ the lines */

export type RunLineView = RunLine & {
  salaryId: string;
  employeeId: string;
  code: string;
  name: string;
  office: string;
  fixedPaise: number;
  netPaise: number;
  paidBesidePaise: number;
  lossOfPay: number;
  halfDays: number;
  unpaidLeave: number;
  lateCount: number;
  lateHalfDays: number;
  compDays: number;
  specialPaise: number;
  salaryStatus: string;
};

function lineOf(s: HrmsSalary, p: Person | undefined): RunLineView {
  const f = figuresOf(s);
  const n = (v: unknown) => Number(v ?? 0) || 0;
  const line: RunLine = {
    daysInMonth: n(f.daysInMonth),
    attendanceCount: n(f.attendanceCount),
    grossPaise: n(f.grossPaise),
    pfPaise: n(f.pfPaise),
    esicPaise: n(f.esicPaise),
    ptPaise: n(f.ptPaise),
    advanceDeductionPaise: n(f.advanceDeductionPaise),
    lateDeductionPaise: n(f.lateDeductionPaise),
    inHandPaise: s.inHandPaise,
    otherPaymentPaise: n(f.otherPaymentPaise),
    reimbursementPaise: s.reimbursementPaise ?? 0,
    employerPfPaise: n(f.employerPfPaise),
    employerEsicPaise: n(f.employerEsicPaise),
    ctcPaise: n(f.ctcPaise),
  };
  return {
    ...line,
    salaryId: s.id,
    employeeId: s.employeeId,
    code: p?.code ?? "",
    name: p?.name ?? "Unknown employee",
    office: p?.office ?? "",
    fixedPaise: n(f.fixedPaise),
    netPaise: lineNet(line),
    paidBesidePaise: lineReimbursement(line),
    lossOfPay: lossOfPayDays(line),
    halfDays: n(f.halfDays),
    unpaidLeave: n(f.unpaidLeave),
    lateCount: n(f.lateCount),
    lateHalfDays: n(f.lateHalfDays),
    compDays: n(f.compDays),
    specialPaise: n(f.specialPaise),
    salaryStatus: s.status,
  };
}

/** A run's salaries as register lines, by name. */
export async function runLines(runId: string): Promise<{ lines: RunLineView[]; salaries: HrmsSalary[] }> {
  const [salaries, people] = await Promise.all([db.select().from(hrmsSalaries).where(eq(hrmsSalaries.runId, runId)), allPeople()]);
  const pb = new Map(people.map((p) => [p.id, p]));
  const lines = salaries.map((s) => lineOf(s, pb.get(s.employeeId))).sort((a, b) => a.name.localeCompare(b.name));
  return { lines, salaries };
}

/** What moved in attendance since each salary of the run was worked out, by employee. */
export async function runChanges(salaries: HrmsSalary[]): Promise<Map<string, string[]>> {
  const ids = salaries.map((s) => s.employeeId);
  const pe = await payEmployees(ids);
  const counts = await countsFor(salaries.map((s) => ({ employeeId: s.employeeId, office: pe.get(s.employeeId)?.office ?? null, month: s.month })));
  const out = new Map<string, string[]>();
  for (const s of salaries) {
    const c = counts.get(`${s.employeeId}|${s.month}`);
    const ch = c ? countChanges(figuresOf(s), c) : [];
    if (ch.length) out.set(s.employeeId, ch);
  }
  return out;
}

export type RunFlag = { who: string; what: string; why: string; blocks?: boolean };

const days = (n: number) => `${nf(n) || "0"} day${n === 1 ? "" : "s"}`;

/**
 * What review has to clear, from the lines themselves: loss of pay, late
 * deductions, advance EMIs, what is paid beside wages, attendance that moved
 * since the calculation (which BLOCKS the check), people left out, and people
 * the bank file cannot carry.
 */
export function reviewFlags(lines: RunLineView[], x: { changes: Map<string, string[]>; held: HrmsPayrollRun["held"]; outstandingAfter: Map<string, number>; unbanked: { name: string; why: string }[] }): RunFlag[] {
  const out: RunFlag[] = [];
  for (const l of lines) {
    const ch = x.changes.get(l.employeeId);
    if (ch?.length) out.push({ who: l.name, what: `${l.name} · attendance changed since it was calculated`, why: `${ch.join(" · ")}. Calculate the run again before it is checked.`, blocks: true });
    if (l.lossOfPay > 0) {
      const parts = [l.unpaidLeave ? `${days(l.unpaidLeave)} unpaid leave` : "", l.halfDays ? `${l.halfDays} half day${l.halfDays === 1 ? "" : "s"}` : ""].filter(Boolean);
      out.push({ who: l.name, what: `${l.name} · ${days(l.lossOfPay)} loss of pay`, why: `From the locked register — ${nf(l.attendanceCount) || "0"} of ${l.daysInMonth} days paid${parts.length ? `; ${parts.join(", ")}` : ""}` });
    }
    if (l.lateDeductionPaise > 0)
      out.push({ who: l.name, what: `${l.name} · late deduction ${money(l.lateDeductionPaise)}`, why: `${l.lateCount} late check-ins: ${l.lateHalfDays} half-day${l.lateHalfDays === 1 ? "" : "s"} of salary` });
    if (l.compDays > 0)
      out.push({ who: l.name, what: `${l.name} · ${days(l.compDays)} off worked, paid ${money(l.specialPaise)}`, why: "Extra-day pay decided on the attendance register, paid as special allowance" });
    if (l.advanceDeductionPaise > 0)
      out.push({ who: l.name, what: `${l.name} · advance EMI ${money(l.advanceDeductionPaise)}`, why: `${money(x.outstandingAfter.get(l.employeeId) ?? 0)} still to recover after this run` });
    if (l.reimbursementPaise > 0)
      out.push({ who: l.name, what: `${l.name} · expense claims ${money(l.reimbursementPaise)}`, why: "Verified claims, settled through payroll as non-wage" });
    if (l.otherPaymentPaise > 0)
      out.push({ who: l.name, what: `${l.name} · other payment ${money(l.otherPaymentPaise)}`, why: "Paid beside salary in hand, not in it" });
  }
  for (const h of x.held) out.push({ who: h.name, what: `${h.name} · not in this run`, why: h.why });
  for (const u of x.unbanked) out.push({ who: u.name, what: `${u.name} · not in the bank file`, why: `${u.why}. Pay them by hand, or add the account on their employee record.` });
  return out;
}

/* ============================================================== the run */

export type StepState = { ok: boolean; why?: string };

/** Whether this person may take each step on this run, and why not: powers here, people in `runStepRefusal`. */
export function runCan(ctx: HrmsContext, run: Pick<HrmsPayrollRun, "status" | "preparedById" | "checkedById" | "approvedById"> | null): Record<RunStep, StepState> {
  const need: Record<RunStep, ["payroll" | "pay" | "payApprove", string]> = {
    calculate: ["payroll", "Calculating payroll needs the “Prepare salaries” power"],
    check: ["pay", "Checking a run is accounts’ — it needs the “Pay salaries” power"],
    approve: ["payApprove", "Approving a run is the Owner’s step — it needs the “Approve payroll” power"],
    sendBack: ["pay", "Sending a run back needs the “Pay salaries”, “Prepare salaries” or “Approve payroll” power"],
    reopen: ["payApprove", "Reopening a run is the Owner’s step — it needs the “Approve payroll” power"],
    pay: ["pay", "Paying a run needs the “Pay salaries” power"],
  };
  const people = { status: (run?.status as RunStatus | undefined) ?? null, preparedById: run?.preparedById ?? null, checkedById: run?.checkedById ?? null, approvedById: run?.approvedById ?? null };
  const out = {} as Record<RunStep, StepState>;
  for (const step of Object.keys(need) as RunStep[]) {
    const [power, msg] = need[step];
    const holds = step === "sendBack" ? has(ctx, "pay") || has(ctx, "payroll") || has(ctx, "payApprove") : has(ctx, power);
    if (!holds) out[step] = { ok: false, why: msg };
    else {
      const why = runStepRefusal(people, step, ctx.user.id);
      out[step] = why ? { ok: false, why } : { ok: true };
    }
  }
  return out;
}

/**
 * The accounts salaries are paid into. HRMS keeps the whole number in its own
 * column only for people it signed up; a sheet row keeps it in `raw`, which no
 * list or screen selects — so this reads that ONE cell and nothing else of
 * `raw`, for the bank file alone (the payroll and pay powers, an approved
 * run, every download audited) and for counting who the file can carry. The
 * number never reaches a screen.
 */
async function bankAccounts(ids: string[]): Promise<Map<string, { accountNumber: string | null; accountLast4: string | null; ifsc: string | null }>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      id: employees.id,
      own: employees.accountNumber,
      last4: employees.accountNumberLast4,
      ifsc: employees.ifscCode,
      sheet: sql<string | null>`(select v from jsonb_each_text(${employees.raw}) as t(k, v) where lower(regexp_replace(trim(k), '\\s+', '_', 'g')) = 'account_number' limit 1)`,
    })
    .from(employees)
    .where(inArray(employees.id, ids));
  return new Map(rows.map((r) => [r.id, { accountNumber: openId(r.own) || openId(r.sheet) || null, accountLast4: r.last4, ifsc: r.ifsc }]));
}

/** Bank file readiness for a run's lines: who it carries and who it cannot. */
export async function runBank(lines: RunLineView[], payingBank: string) {
  const acc = await bankAccounts(lines.map((l) => l.employeeId));
  return bankFile(
    lines.map((l) => {
      const e = acc.get(l.employeeId);
      return { code: l.code, name: l.name, accountNumber: e?.accountNumber ?? null, accountLast4: e?.accountLast4 ?? null, ifsc: e?.ifsc ?? null, netPaise: l.netPaise };
    }),
    payingBank,
  );
}

export type CycleTab = { key: string; label: string; month: string; payDate: string; status: string | null };

export type PastRun = { id: string; runNo: string; cycle: string; cycleLabel: string; month: string; payDate: string; status: string; people: number; netPaise: number; paidOn: string | null; utr: string | null };

export type MemberRow = { id: string; name: string; code: string; office: string; cycle: string | null; moved: boolean; reason: string | null };

export type PayrollRunView = {
  setup: PayrollSetup;
  cycleTabs: CycleTab[];
  /** null on Past runs. */
  cycle: CycleTab | null;
  run: HrmsPayrollRun | null;
  lines: RunLineView[];
  totals: RunTotals;
  flags: RunFlag[];
  /** True once the checker has cleared them (the run's stored flags). */
  flagsCleared: boolean;
  held: HrmsPayrollRun["held"];
  /** Before the first calculation: who the run would pay. */
  members: { id: string; name: string }[];
  bank: { rows: number; missing: { code: string; name: string; why: string }[] };
  can: Record<RunStep, StepState>;
  daysToPay: number;
  past: PastRun[];
  people: MemberRow[];
  /** Moving people between cycles: the payroll power's, whatever the run's state. */
  canMove: boolean;
  today: string;
};

/** Everything the Payroll tab draws, for one cycle's month (or Past runs). */
export async function payrollRunView(ctx: HrmsContext, sp: { cycle?: string; month?: string }): Promise<PayrollRunView> {
  const setup = await payrollSetup();
  const t = today();
  const runs = await db.select().from(hrmsPayrollRuns).orderBy(desc(hrmsPayrollRuns.month));
  const runOf = (cycle: string, month: string) => runs.find((r) => r.cycle === cycle && r.month === month) ?? null;

  const cycleTabs: CycleTab[] = setup.cycles.map((c) => {
    const month = openRunMonth(t, (m) => runOf(c.key, m)?.status === "Paid");
    return { key: c.key, label: c.label, month, payDate: payDateOf(c, month), status: runOf(c.key, month)?.status ?? null };
  });

  /* Past runs: every run, with its people and net, newest first. */
  const runIds = runs.map((r) => r.id);
  const runSalaries = runIds.length ? await db.select().from(hrmsSalaries).where(inArray(hrmsSalaries.runId, runIds)) : [];
  const byRun = new Map<string, HrmsSalary[]>();
  for (const s of runSalaries) byRun.set(s.runId!, [...(byRun.get(s.runId!) ?? []), s]);
  const label = new Map(setup.cycles.map((c) => [c.key, c.label]));
  const past: PastRun[] = runs.map((r) => {
    const ss = byRun.get(r.id) ?? [];
    const tot = runTotals(ss.map((s) => lineOf(s, undefined)));
    return { id: r.id, runNo: r.runNo, cycle: r.cycle, cycleLabel: label.get(r.cycle) ?? r.cycle, month: r.month, payDate: r.payDate, status: r.status, people: ss.length, netPaise: tot.netPaise, paidOn: r.paidOn, utr: r.utr };
  });

  /* Who is in which cycle — the rule, or HR's move. */
  const [people, overrides, moves] = await Promise.all([
    allPeople(),
    cycleOverrides(),
    db.select().from(hrmsPayrollCycleMembers),
  ]);
  const reasons = new Map(moves.map((m) => [m.employeeId, m.reason]));

  const empty: PayrollRunView = {
    setup,
    cycleTabs,
    cycle: null,
    run: null,
    lines: [],
    totals: runTotals([]),
    flags: [],
    flagsCleared: false,
    held: [],
    members: [],
    bank: { rows: 0, missing: [] },
    can: runCan(ctx, null),
    daysToPay: 0,
    past,
    people: [],
    canMove: has(ctx, "payroll"),
    today: t,
  };
  if (sp.cycle === "past" || !cycleTabs.length) return empty;

  const base = cycleTabs.find((c) => c.key === sp.cycle) ?? cycleTabs[0];
  const conf = setup.cycles.find((c) => c.key === base.key)!;
  const month = sp.month && /^\d{4}-\d{2}$/.test(sp.month) && sp.month <= monthOf(t) ? sp.month : base.month;
  const cycle: CycleTab = { ...base, month, payDate: payDateOf(conf, month), status: runOf(base.key, month)?.status ?? null };
  const run = runOf(cycle.key, month);

  const memberRows: MemberRow[] = people
    .filter((p) => paidInMonth(p, month))
    .map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      office: p.office ?? "",
      cycle: cycleOf({ joined: p.dateOfJoining, override: overrides.get(p.id) }, month, setup.rule, setup.cycles),
      moved: overrides.has(p.id),
      reason: reasons.get(p.id) ?? null,
    }));

  const view: PayrollRunView = {
    ...empty,
    cycle,
    run,
    can: runCan(ctx, run),
    daysToPay: daysBetweenISO(t, cycle.payDate),
    people: memberRows,
  };
  if (!run) {
    view.members = memberRows.filter((m) => m.cycle === cycle.key).map((m) => ({ id: m.id, name: m.name }));
    return view;
  }

  const { lines, salaries } = await runLines(run.id);
  const [changes, bank, defaults] = await Promise.all([
    run.status === "Paid" ? Promise.resolve(new Map<string, string[]>()) : runChanges(salaries.filter((s) => s.status !== "Paid")),
    runBank(lines, setup.payingBank),
    runDefaults(lines.map((l) => l.employeeId), run.month),
  ]);
  /* The deductions of an unpaid run are counted as recovered already, the
     same way every Prepared salary is (`advanceTotals`). */
  const outstandingAfter = defaults.outstanding;
  const live = reviewFlags(lines, { changes, held: run.held, outstandingAfter, unbanked: bank.missing });
  const checked = run.status !== "Calculated";
  return {
    ...view,
    lines,
    totals: runTotals(lines),
    /* Once checked, what the checker cleared — plus anything that has moved since, which still blocks. */
    flags: checked ? [...run.flags, ...live.filter((f) => f.blocks)] : live,
    flagsCleared: checked,
    held: run.held,
    bank: { rows: bank.rows.length, missing: bank.missing },
  };
}

/* ================================================================ files */

export type RunFile = "bank" | "register" | "journal";

const rupees = (p: number) => rupeesFromPaise(p);
const csv = (rows: (string | number)[][]) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

/**
 * A run's files. The bank file needs an approved run — a transfer list made
 * before management approves is a payment nobody approved — and carries only
 * people with a whole account number and a valid IFSC (`bankFile`). The
 * register and the journal are the run's figures at any stage.
 */
export async function runFile(runId: string, kind: RunFile): Promise<{ ok: true; name: string; body: string } | { ok: false; status: number; message: string }> {
  const [run] = await db.select().from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.id, runId));
  if (!run) return { ok: false, status: 404, message: "Not found" };
  const setup = await payrollSetup();
  const { lines } = await runLines(run.id);
  const cycleLabel = setup.cycles.find((c) => c.key === run.cycle)?.label ?? run.cycle;
  const stem = `${run.runNo}-${cycleLabel}-${run.month}`.replace(/[^A-Za-z0-9-]+/g, "-");

  if (kind === "bank") {
    if (run.status !== "Approved" && run.status !== "Paid") return { ok: false, status: 409, message: "The bank transfer file is made once management has approved the run." };
    const { rows } = await runBank(lines, setup.payingBank);
    const narration = `Salary ${monthName(run.month)}`.slice(0, 30);
    return {
      ok: true,
      name: `${stem}-bank-transfer.csv`,
      body: csv([
        ["Payment mode", "Beneficiary name", "Account number", "IFSC", "Amount", "Payment date", "Narration", "Employee code"],
        ...rows.map((r) => [r.mode, r.name, r.accountNumber, r.ifsc, rupees(r.netPaise), run.payDate, narration, r.code]),
      ]),
    };
  }
  if (kind === "register") {
    const t = runTotals(lines);
    return {
      ok: true,
      name: `${stem}-register.csv`,
      body: csv([
        ["Employee code", "Employee", "Office", "Fixed salary", "Days in month", "Days paid", "Loss of pay days", "Earned", "PF", "ESIC", "Professional tax", "Advance EMI", "Late deduction", "In hand", "Reimbursement", "Net pay", "Employer PF", "Employer ESIC", "Cost to company"],
        ...lines.map((l) => [
          l.code, l.name, l.office, rupees(l.fixedPaise), l.daysInMonth, l.attendanceCount, l.lossOfPay, rupees(l.grossPaise), rupees(l.pfPaise), rupees(l.esicPaise), rupees(l.ptPaise),
          rupees(l.advanceDeductionPaise), rupees(l.lateDeductionPaise), rupees(l.inHandPaise), rupees(l.paidBesidePaise), rupees(l.netPaise), rupees(l.employerPfPaise), rupees(l.employerEsicPaise), rupees(l.ctcPaise),
        ]),
        ["", `All ${t.people}`, "", "", "", "", "", rupees(t.grossPaise), rupees(t.pfPaise), rupees(t.esicPaise), rupees(t.ptPaise), rupees(t.advancePaise), rupees(t.latePaise), rupees(t.netPaise - t.reimbursementPaise), rupees(t.reimbursementPaise), rupees(t.netPaise), rupees(t.employerPfPaise), rupees(t.employerEsicPaise), rupees(t.ctcPaise)],
      ]),
    };
  }
  const j = runJournal(runTotals(lines), setup.ledgers);
  const narration = `${run.runNo} · ${cycleLabel} payroll for ${monLabel(run.month)}`;
  return {
    ok: true,
    name: `${stem}-journal.csv`,
    body: csv([["Date", "Ledger", "Debit", "Credit", "Narration"], ...j.map((l) => [run.payDate, l.ledger, l.debitPaise ? rupees(l.debitPaise) : "", l.creditPaise ? rupees(l.creditPaise) : "", narration])]),
  };
}
