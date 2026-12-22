/* ---------------------------------------------------------------------------
 * The salary (spec §10.1), PURE. Every figure the source's Employee Salary
 * row computed, from what the month's attendance, leave and holidays say.
 * Money in paise throughout; each figure is rounded once, where it is made.
 * ------------------------------------------------------------------------- */

import { daysIn, prevMonth, monthOf } from "../time";
import { monthsOfService } from "./advance";

export type PayrollCfg = {
  pfRatePercent: number;
  pfCapPaise: number;
  employerPfExtraPercent: number;
  esicEmployeePercent: number;
  esicEmployerPercent: number;
  esicCeilingPaise: number;
  februaryDays: number;
  ptSlabs: { female: { upToPaise: number; pt: number }[]; male: { upToPaise: number; pt: number }[]; rest: number; february: number };
  lateBands: [number, number][];
};

/** The month a salary dated `salaryDate` pays for: always the one before (spec §10.1, A15). */
export function salaryMonth(salaryDate: string): string {
  return prevMonth(monthOf(salaryDate));
}

export function daysInSalaryMonth(month: string, cfg: Pick<PayrollCfg, "februaryDays">): number {
  return month.slice(5, 7) === "02" ? cfg.februaryDays : daysIn(month);
}

/** Half-days of salary deducted for a month's late check-ins (spec §10.1). */
export function lateHalfDays(lateCount: number, bands: [number, number][]): number {
  const sorted = [...bands].sort((a, b) => b[0] - a[0]);
  for (const [atLeast, half] of sorted) if (lateCount >= atLeast) return half;
  return 0;
}

/** Maharashtra professional tax (spec §10.1). */
export function professionalTax(grossPaise: number, gender: string | null, month: string, cfg: PayrollCfg["ptSlabs"]): number {
  const slabs = /female/i.test(gender ?? "") ? cfg.female : cfg.male;
  for (const s of [...slabs].sort((a, b) => a.upToPaise - b.upToPaise)) if (grossPaise <= s.upToPaise) return s.pt;
  return month.slice(5, 7) === "02" ? cfg.february : cfg.rest;
}

export type SalaryInput = {
  month: string;
  salaryPaise: number;
  conveyancePaise: number;
  otherSalaryPaise: number;
  pfApplies: boolean;
  /** ESIC eligibility on its own. Left out, it follows `pfApplies` — how every employee has been treated until an admin sets one. */
  esicApplies?: boolean;
  /**
   * The Basic part of the fixed monthly gross, set by the admin (`hrms_salary_structures`).
   * PF is worked on it, pro-rated by the days paid like the rest. Left out, PF
   * is worked on half of the pro-rated gross, as it always was — so setting
   * no Basic moves no figure.
   */
  fixedBasicPaise?: number | null;
  gender: string | null;
  /** Distinct attendance dates that were Full Days / Half Days. */
  fullDays: number;
  halfDays: number;
  /** Days with a check-in and no check-out in the month. */
  pendingCheckouts: number;
  /** Late-beyond-grace check-ins in the month. */
  lateCount: number;
  /** From approved Leave requests in the month. */
  paidLeave: number;
  unpaidLeave: number;
  leaveDays: number;
  holidaysInsideLeave: number;
  /** Holidays in the month tagged to the employee. */
  officialHolidays: number;
  compDays: number;
  incentivePaise: number;
  /** Advance to recover this month. */
  advanceDeductionPaise: number;
};

export type SalaryFigures = {
  month: string;
  daysInMonth: number;
  fullDays: number;
  halfDays: number;
  paidLeave: number;
  unpaidLeave: number;
  leaveDays: number;
  holidaysInsideLeave: number;
  officialHolidays: number;
  compDays: number;
  attendanceCount: number;
  /** The reconciliation the source checked: must equal days in month. */
  accounted: number;
  missingDays: number;
  pendingCheckouts: number;
  fixedPaise: number;
  basicPaise: number;
  incentivePaise: number;
  conveyancePaise: number;
  specialPaise: number;
  grossPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  advanceDeductionPaise: number;
  lateCount: number;
  lateHalfDays: number;
  lateDeductionPaise: number;
  grossDeductionPaise: number;
  inHandPaise: number;
  otherPaymentPaise: number;
  employerPfPaise: number;
  employerEsicPaise: number;
  ctcPaise: number;
  hint: string;
};

export function computeSalary(x: SalaryInput, cfg: PayrollCfg): SalaryFigures {
  const days = daysInSalaryMonth(x.month, cfg);
  /* A month cannot be paid for more days than it has, whatever the counts say. */
  const attendanceCount = Math.min(days, x.fullDays + x.halfDays / 2 + x.officialHolidays + x.paidLeave - x.holidaysInsideLeave - x.compDays);
  const accounted = x.fullDays + x.halfDays + x.leaveDays + x.officialHolidays - x.holidaysInsideLeave - x.compDays;
  const perDay = x.salaryPaise / days;
  const basicPaise = Math.round(perDay * attendanceCount);
  const conveyancePaise = Math.round((x.conveyancePaise / days) * attendanceCount);
  const specialPaise = Math.round(perDay * x.compDays);
  const grossPaise = basicPaise + x.incentivePaise + conveyancePaise + specialPaise;
  /* The wage PF is worked on: the admin's Basic, pro-rated by the days paid, or — with none set — half the pro-rated gross. */
  const pfWagePaise = x.fixedBasicPaise != null ? (x.fixedBasicPaise / days) * attendanceCount : basicPaise / 2;
  const pfPaise = x.pfApplies ? Math.round(Math.min((pfWagePaise * cfg.pfRatePercent) / 100, cfg.pfCapPaise)) : 0;
  const underCeiling = (x.esicApplies ?? x.pfApplies) && grossPaise < cfg.esicCeilingPaise;
  const esicPaise = underCeiling ? Math.round((grossPaise * cfg.esicEmployeePercent) / 100) : 0;
  const ptPaise = professionalTax(grossPaise, x.gender, x.month, cfg.ptSlabs);
  const half = lateHalfDays(x.lateCount, cfg.lateBands);
  const lateDeductionPaise = Math.round((perDay / 2) * half);
  /* Pay never goes negative: the advance recovers what the month's pay can bear after the statutory cuts, and the rest stays owed. */
  const statutoryPaise = lateDeductionPaise + pfPaise + ptPaise + esicPaise;
  const advanceDeductionPaise = Math.max(0, Math.min(x.advanceDeductionPaise, grossPaise - statutoryPaise));
  const grossDeductionPaise = advanceDeductionPaise + statutoryPaise;
  const employerPfPaise = x.pfApplies ? pfPaise + Math.round((pfWagePaise * cfg.employerPfExtraPercent) / 100) : 0;
  const employerEsicPaise = underCeiling ? Math.round((grossPaise * cfg.esicEmployerPercent) / 100) : 0;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    month: x.month,
    daysInMonth: days,
    fullDays: x.fullDays,
    halfDays: x.halfDays,
    paidLeave: x.paidLeave,
    unpaidLeave: x.unpaidLeave,
    leaveDays: x.leaveDays,
    holidaysInsideLeave: x.holidaysInsideLeave,
    officialHolidays: x.officialHolidays,
    compDays: x.compDays,
    attendanceCount: r2(attendanceCount),
    accounted: r2(accounted),
    missingDays: r2(days - accounted),
    pendingCheckouts: x.pendingCheckouts,
    fixedPaise: x.salaryPaise,
    basicPaise,
    incentivePaise: x.incentivePaise,
    conveyancePaise,
    specialPaise,
    grossPaise,
    pfPaise,
    esicPaise,
    ptPaise,
    advanceDeductionPaise,
    lateCount: x.lateCount,
    lateHalfDays: half,
    lateDeductionPaise,
    grossDeductionPaise,
    inHandPaise: grossPaise - grossDeductionPaise,
    otherPaymentPaise: Math.round((x.otherSalaryPaise / days) * attendanceCount),
    employerPfPaise,
    employerEsicPaise,
    ctcPaise: grossPaise + employerPfPaise + employerEsicPaise,
    hint: `Full days ${x.fullDays} + half days ${x.halfDays} + leave days ${x.leaveDays} + holidays ${x.officialHolidays} − holidays inside leave ${x.holidaysInsideLeave} − compensation days ${x.compDays} = ${r2(accounted)} of ${days} days`,
  };
}

/** "1 day", "2.5 days". */
const dayCount = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/**
 * Why a salary may not be prepared yet (spec §10.1), in plain words; null when
 * it may. The same two checks the source made: every check-in has a check-out,
 * and attendance, leave and holidays add up to exactly the days in the month.
 */
export function salaryBlock(f: SalaryFigures): string | null {
  if (f.pendingCheckouts > 0)
    return `${dayCount(f.pendingCheckouts)} this month ${f.pendingCheckouts === 1 ? "has" : "have"} a check-in with no check-out. Add the check-outs before preparing the salary.`;
  if (f.missingDays > 0.001)
    return `${dayCount(f.missingDays)} of ${f.daysInMonth} ${f.missingDays === 1 ? "is" : "are"} not covered by attendance, leave or holidays. Check the month's attendance and leave before preparing the salary.`;
  if (f.missingDays < -0.001)
    return `Attendance, leave and holidays add up to ${dayCount(-f.missingDays)} more than the ${f.daysInMonth} days in the month. Check for days counted twice before preparing the salary.`;
  return null;
}

/* ===========================================================================
 * PAYROLL RUNS AS CYCLES (Dec 2026). A cycle is a pay day of the following
 * month (`hrms.payroll.cycles`); which cycle a person is paid in is a rule in
 * configuration (`hrms.payroll.cycleRule`) unless HR moved them
 * (`hrms_payroll_cycle_members`). A run is one cycle's month, made by one
 * person, checked by a second and approved by a third. All of it PURE.
 * ======================================================================== */

export type PayCycle = { key: string; label: string; payDay: number };
export type CycleRule = { newJoinerCycle: string; newJoinerMonths: number; otherwise: string };

const nextMonthOf = (month: string): string => {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};

/** The last date of a month, "YYYY-MM-DD". */
export const monthEnd = (month: string): string => `${month}-${String(daysIn(month)).padStart(2, "0")}`;

/**
 * The cycle a person is paid in for `month`: the one HR moved them to, else
 * the new-joiner cycle while they are under `newJoinerMonths` of service at
 * the month's end, else `otherwise`. A key that is no longer a cycle falls
 * through to the rule rather than leaving the person in no run at all.
 */
export function cycleOf(p: { joined: string | null; override?: string | null }, month: string, rule: CycleRule, cycles: PayCycle[]): string | null {
  const known = new Set(cycles.map((c) => c.key));
  if (p.override && known.has(p.override)) return p.override;
  const served = monthsOfService(p.joined, monthEnd(month));
  if (served != null && served < rule.newJoinerMonths && known.has(rule.newJoinerCycle)) return rule.newJoinerCycle;
  if (known.has(rule.otherwise)) return rule.otherwise;
  return cycles[0]?.key ?? null;
}

/** The date a cycle pays `month`: its pay day of the following month, never past that month's end. */
export function payDateOf(cycle: Pick<PayCycle, "payDay">, month: string): string {
  const pays = nextMonthOf(month);
  const day = Math.min(Math.max(1, Math.round(cycle.payDay)), daysIn(pays));
  return `${pays}-${String(day).padStart(2, "0")}`;
}

/**
 * The month a cycle's screen opens on: last month's run until it is paid,
 * then this month's — so on 17 December the 7th's cycle, November paid,
 * shows December, paying 7 January.
 */
export function openRunMonth(todayDate: string, paid: (month: string) => boolean): string {
  const last = salaryMonth(todayDate);
  return paid(last) ? monthOf(todayDate) : last;
}

export type RunStatus = "Calculated" | "Checked" | "Approved" | "Paid";
export type RunStep = "calculate" | "check" | "approve" | "sendBack" | "reopen" | "pay";
export type RunPeople = { status: RunStatus | null; preparedById: string | null; checkedById: string | null; approvedById?: string | null };

/**
 * MAKER AND CHECKER, as one rule both the screen and the handlers read: why
 * this person may not take this step on this run, or null when they may. The
 * powers are checked by the caller; this is who and when.
 *  - calculate: before any check (a checked run is sent back first).
 *  - check: accounts, never whoever calculated it.
 *  - approve: management, neither the maker nor the checker.
 *  - sendBack: the checker or the approver, never the maker.
 *  - reopen: an approved, unpaid run, with a reason.
 *  - pay: an approved run, by somebody other than the person who approved it
 *    — the Owner releases nothing they approved (HRMS PRD §2, §8.1).
 */
export function runStepRefusal(run: RunPeople, step: RunStep, userId: string): string | null {
  const s = run.status;
  switch (step) {
    case "calculate":
      if (s && s !== "Calculated") return `This run is ${s.toLowerCase()}. ${s === "Paid" ? "A paid run is final." : s === "Approved" ? "Reopen it, with a reason, to calculate it again." : "Send it back to calculate it again."}`;
      return null;
    case "check":
      if (s !== "Calculated") return s ? `Only a calculated run is checked. This one is ${s.toLowerCase()}.` : "Calculate the run first.";
      if (run.preparedById === userId) return "You calculated this run, so somebody else checks it.";
      return null;
    case "approve":
      if (s !== "Checked") return s === "Calculated" ? "Accounts checks the run before management approves it." : s ? `This run is ${s.toLowerCase()}.` : "Calculate the run first.";
      if (run.preparedById === userId) return "You calculated this run, so somebody else approves it.";
      if (run.checkedById === userId) return "You checked this run, so somebody else approves it.";
      return null;
    case "sendBack":
      if (s !== "Calculated" && s !== "Checked") return s ? `A run that is ${s.toLowerCase()} is not sent back${s === "Approved" ? "; reopen it instead" : ""}.` : "There is no run to send back.";
      if (run.preparedById === userId) return "You calculated this run. Calculate it again instead of sending it back.";
      return null;
    case "reopen":
      if (s !== "Approved") return s === "Paid" ? "A paid run is final." : "Only an approved run is reopened.";
      return null;
    case "pay":
      if (s !== "Approved") return s === "Paid" ? "This run is already paid." : "Management approves the run before it is paid.";
      if (run.approvedById && run.approvedById === userId) return "You approved this run, so somebody else pays it.";
      return null;
  }
}

/** One person's line of a run, as the register and the files read it. */
export type RunLine = {
  daysInMonth: number;
  attendanceCount: number;
  grossPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  advanceDeductionPaise: number;
  lateDeductionPaise: number;
  inHandPaise: number;
  otherPaymentPaise: number;
  reimbursementPaise: number;
  employerPfPaise: number;
  employerEsicPaise: number;
  ctcPaise: number;
};

/** Paid beside wages: the other payment and the expense claims settled with the salary. */
export const lineReimbursement = (l: Pick<RunLine, "otherPaymentPaise" | "reimbursementPaise">) => l.otherPaymentPaise + l.reimbursementPaise;
/** What goes to the person's bank: salary in hand and what is paid beside it. */
export const lineNet = (l: Pick<RunLine, "inHandPaise" | "otherPaymentPaise" | "reimbursementPaise">) => l.inHandPaise + l.otherPaymentPaise + l.reimbursementPaise;
/** Days not paid for: the month's days less the attendance count. */
export const lossOfPayDays = (l: Pick<RunLine, "daysInMonth" | "attendanceCount">) => Math.max(0, Math.round((l.daysInMonth - l.attendanceCount) * 100) / 100);

export type RunTotals = {
  people: number;
  withLossOfPay: number;
  grossPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  advancePaise: number;
  latePaise: number;
  deductionsPaise: number;
  reimbursementPaise: number;
  netPaise: number;
  employerPfPaise: number;
  employerEsicPaise: number;
  ctcPaise: number;
};

/** The register's footer and the tiles above it: plain sums of the lines. */
export function runTotals(lines: RunLine[]): RunTotals {
  const t: RunTotals = { people: lines.length, withLossOfPay: 0, grossPaise: 0, pfPaise: 0, esicPaise: 0, ptPaise: 0, advancePaise: 0, latePaise: 0, deductionsPaise: 0, reimbursementPaise: 0, netPaise: 0, employerPfPaise: 0, employerEsicPaise: 0, ctcPaise: 0 };
  for (const l of lines) {
    if (lossOfPayDays(l) > 0) t.withLossOfPay++;
    t.grossPaise += l.grossPaise;
    t.pfPaise += l.pfPaise;
    t.esicPaise += l.esicPaise;
    t.ptPaise += l.ptPaise;
    t.advancePaise += l.advanceDeductionPaise;
    t.latePaise += l.lateDeductionPaise;
    t.deductionsPaise += l.pfPaise + l.esicPaise + l.ptPaise + l.advanceDeductionPaise + l.lateDeductionPaise;
    t.reimbursementPaise += lineReimbursement(l);
    t.netPaise += lineNet(l);
    t.employerPfPaise += l.employerPfPaise;
    t.employerEsicPaise += l.employerEsicPaise;
    /* CTC is wages and the employer's share; what is paid back is not pay. */
    t.ctcPaise += l.ctcPaise;
  }
  return t;
}

export type JournalLedgers = Record<"salaries" | "employerPf" | "employerEsic" | "reimbursements" | "pfPayable" | "esicPayable" | "ptPayable" | "advances" | "net", string>;
export type JournalLine = { ledger: string; debitPaise: number; creditPaise: number };

/**
 * The run as one journal: wages (less late deductions), the employer's PF and
 * ESIC and what is paid back on the debit side; PF, ESIC and PT owed, advances
 * recovered and the net payable on the credit side. It balances by
 * construction — in hand is gross less every deduction — and a ledger with
 * nothing on it is left out.
 */
export function runJournal(t: RunTotals, ledgers: JournalLedgers): JournalLine[] {
  const lines: JournalLine[] = [
    { ledger: ledgers.salaries, debitPaise: t.grossPaise - t.latePaise, creditPaise: 0 },
    { ledger: ledgers.employerPf, debitPaise: t.employerPfPaise, creditPaise: 0 },
    { ledger: ledgers.employerEsic, debitPaise: t.employerEsicPaise, creditPaise: 0 },
    { ledger: ledgers.reimbursements, debitPaise: t.reimbursementPaise, creditPaise: 0 },
    { ledger: ledgers.pfPayable, debitPaise: 0, creditPaise: t.pfPaise + t.employerPfPaise },
    { ledger: ledgers.esicPayable, debitPaise: 0, creditPaise: t.esicPaise + t.employerEsicPaise },
    { ledger: ledgers.ptPayable, debitPaise: 0, creditPaise: t.ptPaise },
    { ledger: ledgers.advances, debitPaise: 0, creditPaise: t.advancePaise },
    { ledger: ledgers.net, debitPaise: 0, creditPaise: t.netPaise },
  ];
  return lines.filter((l) => l.debitPaise !== 0 || l.creditPaise !== 0);
}

export type BankPayee = { code: string; name: string; accountNumber: string | null; accountLast4: string | null; ifsc: string | null; netPaise: number };
export type BankRow = { mode: "Within bank" | "NEFT"; name: string; accountNumber: string; ifsc: string; netPaise: number; code: string };

/**
 * Who the bank transfer file can carry, and who it cannot and why. A transfer
 * needs the WHOLE account number and the IFSC: HRMS keeps the whole number
 * only for people it signed up (the sheet's rows keep the last four), so
 * anybody else is listed to be paid by hand rather than sent to the bank with
 * a blank account. Nobody with nothing to receive is in the file.
 */
export function bankFile(payees: BankPayee[], payingBank: string): { rows: BankRow[]; missing: { code: string; name: string; why: string }[] } {
  const rows: BankRow[] = [];
  const missing: { code: string; name: string; why: string }[] = [];
  const bankCode = payingBank.trim().slice(0, 4).toUpperCase();
  for (const p of payees) {
    if (p.netPaise <= 0) continue;
    const acct = (p.accountNumber ?? "").replace(/\s/g, "");
    const ifsc = (p.ifsc ?? "").replace(/\s/g, "").toUpperCase();
    if (!/^\d{6,20}$/.test(acct))
      missing.push({ code: p.code, name: p.name, why: p.accountLast4 ? `Only the last four digits (••••${p.accountLast4}) are on the record` : "No bank account on the record" });
    else if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) missing.push({ code: p.code, name: p.name, why: ifsc ? `IFSC ${ifsc} is not a valid IFSC` : "No IFSC on the record" });
    else rows.push({ mode: bankCode && ifsc.startsWith(bankCode) ? "Within bank" : "NEFT", name: p.name, accountNumber: acct, ifsc, netPaise: p.netPaise, code: p.code });
  }
  return { rows, missing };
}

/** One CSV cell: quoted when it carries a comma, a quote or a line break, and never read as a formula. */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The advance a run recovers from one person: for each advance not yet fully
 * recovered, its monthly cut where it came from a request (the months the
 * person asked to repay over), else whatever is left of it — the old rule
 * (spec §10.1, A13) for an advance given by hand.
 */
export function advanceEmi(advances: { amountPaise: number; recoveredPaise: number; monthlyPaise: number | null }[]): number {
  let emi = 0;
  for (const a of advances) {
    const left = Math.max(0, a.amountPaise - a.recoveredPaise);
    if (!left) continue;
    emi += a.monthlyPaise && a.monthlyPaise > 0 ? Math.min(left, a.monthlyPaise) : left;
  }
  return emi;
}
