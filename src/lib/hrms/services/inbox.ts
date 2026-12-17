import "server-only";
import { and, eq, inArray, isNull, lt, ne, notInArray } from "drizzle-orm";
import { db } from "@/db";
import { calendarDate } from "@/lib/business-date";
import {
  hrmsAdvanceRequests,
  hrmsAttendance,
  hrmsExits,
  hrmsExpenses,
  hrmsGrievances,
  hrmsHelp,
  hrmsLeaveRequests,
  hrmsPayrollRuns,
  hrmsSalaries,
  hrmsWorkdayClaims,
} from "@/db/schema";
import { decidesLeave, has, managesFor, type HrmsContext } from "../access";
import { hrmsLink } from "../registry";
import { LEAVE_WAITING } from "../values";
import { allPeople, type Person } from "./people";

/**
 * THE APPROVALS INBOX (Dec 2026): every request waiting on THIS person's
 * decision, from every HRMS screen, as rows — the canvas's "Waiting on you".
 * The inbox page and the HR desk's table both read it, so they cannot
 * disagree, and the nav badge counts the same rows.
 *
 * Each source asks the SAME rule its own screen's action asks
 * (`decidesLeaveFor`, `managesFor`, the hr / payroll / pay powers…), so a row
 * appears here exactly when the button on its record would be live. Nobody
 * sees their own request: maker and checker are two people everywhere.
 */

export type InboxKind = "Attendance" | "Leave" | "Expenses" | "Advances" | "Payroll" | "F&F" | "Help";

export type InboxItem = {
  kind: InboxKind;
  id: string;
  /** "Salary advance · ₹15,000" */
  title: string;
  /** The line under it: what the decider should know. */
  detail: string;
  employeeId: string;
  employee: string;
  /** "Bhandup · Accounts" */
  where: string;
  /** What this person does to it: "HR verify", "Approve", "Pay". */
  step: string;
  /** The date it has waited since (ISO day). */
  since: string;
  href: string;
};

const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
const rupees = (paise: number) => "₹" + Math.round(paise / 100).toLocaleString("en-IN");
const isoDay = (d: Date | string | null | undefined): string => {
  if (!d) return "";
  if (typeof d === "string") return d.slice(0, 10);
  return calendarDate(d);
};

export async function inboxFor(ctx: HrmsContext): Promise<InboxItem[]> {
  const me = ctx.employee?.id ?? null;
  const people = await allPeople();
  const byId = new Map<string, Person>(people.map((p) => [p.id, p]));
  const out: InboxItem[] = [];
  const push = (employeeId: string, item: Omit<InboxItem, "employeeId" | "employee" | "where">) => {
    if (employeeId === me) return;
    const p = byId.get(employeeId);
    out.push({ ...item, employeeId, employee: p?.name ?? "Unknown", where: [p?.office, p?.position].filter(Boolean).join(" · ") });
  };
  const notMine = <T extends { employeeId: string }>(rows: T[]) => rows.filter((r) => r.employeeId !== me);
  const wide = (power: Parameters<typeof has>[1]) => ctx.administrator || has(ctx, power);

  /* LEAVE — whoever may decide it: the power for anybody's, a manager for the team's. */
  if (ctx.screens.has("approvals") && decidesLeave(ctx)) {
    const anyone = ctx.administrator || ctx.granted.has("approveLeave");
    const team = [...ctx.team];
    if (anyone || team.length) {
      const rows = await db
        .select()
        .from(hrmsLeaveRequests)
        .where(and(eq(hrmsLeaveRequests.status, LEAVE_WAITING), anyone ? undefined : inArray(hrmsLeaveRequests.employeeId, team)));
      for (const r of notMine(rows)) {
        push(r.employeeId, {
          kind: "Leave",
          id: r.id,
          title: `${r.type} · ${r.startDate === r.endDate ? r.startDate : `${r.startDate} to ${r.endDate}`}`,
          detail: `${r.days} day${Number(r.days) === 1 ? "" : "s"}${r.reason ? " · " + r.reason : ""}`,
          step: "Approve",
          since: r.appliedOn,
          href: hrmsLink("approvals", { open: r.id }),
        });
      }
    }
  }

  /* CORRECTIONS — breaks somebody says were work: HR's editAtt, or their manager. */
  if (ctx.screens.has("workdayClaims")) {
    const rows = await db.select().from(hrmsWorkdayClaims).where(eq(hrmsWorkdayClaims.status, "pending"));
    for (const r of notMine(rows)) {
      if (!(wide("editAtt") || managesFor(ctx, r.employeeId))) continue;
      push(r.employeeId, {
        kind: "Attendance",
        id: r.id,
        title: `Break counted as work · ${r.date}`,
        detail: [r.category, r.note].filter(Boolean).join(" · "),
        step: "Decide",
        since: isoDay(r.createdAt),
        href: hrmsLink("workdayClaims", { open: r.id }),
      });
    }
  }

  /* HELP — attendance fixes and questions: the resolve power, or their manager. */
  if (ctx.screens.has("help")) {
    const rows = await db.select().from(hrmsHelp).where(eq(hrmsHelp.status, "Pending"));
    for (const r of notMine(rows)) {
      if (!(wide("resolve") || managesFor(ctx, r.employeeId))) continue;
      const punch = r.inTime || r.outTime;
      push(r.employeeId, {
        kind: punch ? "Attendance" : "Help",
        id: r.id,
        title: punch ? `Missed punch · ${r.date}` : r.type,
        detail: punch ? [r.inTime && `in ${r.inTime}`, r.outTime && `out ${r.outTime}`, r.text].filter(Boolean).join(" · ") : r.text ?? "",
        step: "Resolve",
        since: r.date,
        href: hrmsLink("help", { open: r.id }),
      });
    }
  }

  /* GRIEVANCES — HR (resolve) for anybody's, otherwise those addressed to me. */
  if (ctx.screens.has("grievances")) {
    const rows = await db
      .select()
      .from(hrmsGrievances)
      .where(and(eq(hrmsGrievances.status, "Pending"), wide("resolve") ? undefined : me ? eq(hrmsGrievances.toEmployeeId, me) : isNull(hrmsGrievances.id)));
    for (const r of rows) {
      if (r.byEmployeeId === me) continue;
      push(r.byEmployeeId, { kind: "Help", id: r.id, title: `Grievance · to ${r.toLabel}`, detail: r.issue ?? "", step: "Answer", since: r.date, href: hrmsLink("grievances", { open: r.id }) });
    }
  }

  /* EXPENSES — the verify power for anybody's, a manager for the team's. */
  if (ctx.screens.has("expenses")) {
    const rows = await db
      .select()
      .from(hrmsExpenses)
      .where(notInArray(hrmsExpenses.verify, ["Verified", "Paid", "Rejected"]));
    for (const r of notMine(rows)) {
      if (!(wide("verifyExp") || managesFor(ctx, r.employeeId))) continue;
      push(r.employeeId, {
        kind: "Expenses",
        id: r.id,
        title: `${r.category || "Claim"}${r.claimPaise ? " · " + rupees(r.claimPaise) : ""}`,
        detail: [r.particular, r.location].filter(Boolean).join(" · "),
        step: "Verify",
        since: r.date,
        href: hrmsLink("expenses", { open: r.id }),
      });
    }
  }

  /* SALARY ADVANCES — Requested → hr verifies, Verified → payroll approves, Approved → pay pays. */
  if (ctx.screens.has("advanceRequests")) {
    const desk: { status: string; step: string }[] = [
      ...(wide("hr") ? [{ status: "Requested", step: "HR verify" }] : []),
      ...(wide("payroll") ? [{ status: "Verified", step: "Approve" }] : []),
      ...(wide("pay") ? [{ status: "Approved", step: "Pay" }] : []),
    ];
    if (desk.length) {
      const rows = await db.select().from(hrmsAdvanceRequests).where(inArray(hrmsAdvanceRequests.status, desk.map((d) => d.status)));
      for (const r of notMine(rows)) {
        /* Whoever verified does not approve: the checker is another person. */
        if (r.status === "Verified" && r.verifiedById === ctx.user.id) continue;
        const step = desk.find((d) => d.status === r.status)!.step;
        push(r.employeeId, {
          kind: "Advances",
          id: r.id,
          title: `Salary advance · ${rupees(r.amountPaise)}`,
          detail: r.capPaise != null ? `Limit ${rupees(r.capPaise)}${r.owedPaise ? ` · ${rupees(r.owedPaise)} already owed` : ""} · over ${r.months} months` : `Over ${r.months} months`,
          step,
          since: isoDay(r.status === "Requested" ? r.appliedOn : r.status === "Verified" ? r.verifiedAt : r.approvedAt) || r.appliedOn,
          href: hrmsLink("advanceRequests", { open: r.id, scope: "all" }),
        });
      }
    }
  }

  /* SALARIES. A salary in a payroll RUN is decided with its run, never on its
     own (the run's handlers refuse it), so the run is one row: accounts
     (pay) checks a calculated run, management (payroll) approves a checked
     one, accounts pays an approved one — three different people. A salary
     prepared on its own is still decided on its own. */
  if (ctx.screens.has("payroll") && (wide("payroll") || wide("pay"))) {
    const want = [...(wide("payroll") ? ["Prepared"] : []), ...(wide("pay") ? ["Approved"] : [])];
    const rows = await db.select().from(hrmsSalaries).where(and(inArray(hrmsSalaries.status, want), isNull(hrmsSalaries.runId)));
    for (const r of notMine(rows)) {
      if (r.status === "Prepared" && r.preparedByName === ctx.user.name) continue;
      push(r.employeeId, {
        kind: "Payroll",
        id: r.id,
        title: `Salary · ${r.month}${r.inHandPaise != null ? " · net " + rupees(r.inHandPaise) : ""}`,
        detail: r.status === "Prepared" ? `Prepared${r.preparedByName ? " by " + r.preparedByName : ""}` : `Approved${r.approvedByName ? " by " + r.approvedByName : ""}`,
        step: r.status === "Prepared" ? "Approve" : "Pay",
        since: r.status === "Approved" ? isoDay(r.approvedAt) || r.salaryDate : r.salaryDate,
        href: hrmsLink("payroll", { open: r.id }),
      });
    }
  }
  if (ctx.screens.has("payrollRuns") && (wide("payroll") || wide("pay"))) {
    const runs = await db.select().from(hrmsPayrollRuns).where(inArray(hrmsPayrollRuns.status, ["Calculated", "Checked", "Approved"]));
    for (const r of runs) {
      const step =
        r.status === "Calculated" && wide("pay") && r.preparedById !== ctx.user.id
          ? "Check"
          : r.status === "Checked" && wide("payroll") && r.preparedById !== ctx.user.id && r.checkedById !== ctx.user.id
            ? "Approve"
            : r.status === "Approved" && wide("pay")
              ? "Pay"
              : null;
      if (!step) continue;
      out.push({
        kind: "Payroll",
        id: r.id,
        title: `Payroll run ${r.runNo} · ${cap(r.cycle)} · ${r.month}`,
        detail: `${r.status}${r.status === "Calculated" && r.preparedByName ? " by " + r.preparedByName : r.status === "Checked" && r.checkedByName ? " by " + r.checkedByName : r.status === "Approved" && r.approvedByName ? " by " + r.approvedByName : ""} · pays ${r.payDate}`,
        employeeId: "",
        employee: "Whole run",
        where: `${cap(r.cycle)} cycle`,
        step,
        since: isoDay(r.status === "Calculated" ? r.preparedAt : r.status === "Checked" ? r.checkedAt : r.approvedAt) || r.month + "-01",
        href: hrmsLink("payrollRuns", { cycle: r.cycle, month: r.month }),
      });
    }
  }

  /* FULL AND FINAL — HR prepares the statement, management (payroll) approves
     it, accounts (pay) pays and settles; never whoever prepared it. A
     statement sent back is HR's again. */
  if (ctx.screens.has("exits")) {
    const rows = await db.select().from(hrmsExits).where(eq(hrmsExits.status, "Notice"));
    for (const r of notMine(rows)) {
      const prepared = r.lines != null && r.netPaise != null && !r.sentBackRemark;
      const approved = prepared && r.approvedById != null;
      const stage = !prepared ? "prepare" : !approved ? "approve" : "pay";
      if (stage === "prepare" && !wide("hr")) continue;
      if (stage === "approve" && (!wide("payroll") || r.preparedById === ctx.user.id)) continue;
      if (stage === "pay" && (!wide("pay") || r.preparedById === ctx.user.id)) continue;
      push(r.employeeId, {
        kind: "F&F",
        id: r.id,
        title: prepared ? `Full & final · net ${rupees(r.netPaise!)}` : `Exit · last day ${r.lastDay}`,
        detail: stage === "prepare" ? (r.sentBackRemark ? `Sent back · ${r.sentBackRemark}` : "Clearance and statement to prepare") : stage === "approve" ? `Statement prepared · last day ${r.lastDay}` : `Approved · last day ${r.lastDay}`,
        step: stage === "prepare" ? "Prepare" : stage === "approve" ? "Approve" : "Pay and settle",
        since: stage === "pay" ? isoDay(r.approvedAt) || r.noticeOn : stage === "approve" ? isoDay(r.preparedAt) || r.noticeOn : r.noticeOn,
        href: hrmsLink("exits", { open: r.id }),
      });
    }
  }

  return out.sort((a, b) => a.since.localeCompare(b.since));
}

/** Days not checked out, before today, among the people this person may check out. Not a decision — a chore — so not in the inbox. */
export async function openDaysCount(ctx: HrmsContext, today: string, ids: Set<string> | null): Promise<number> {
  const rows = await db
    .select({ employeeId: hrmsAttendance.employeeId })
    .from(hrmsAttendance)
    .where(and(isNull(hrmsAttendance.checkOut), lt(hrmsAttendance.date, today), ctx.employee ? ne(hrmsAttendance.employeeId, ctx.employee.id) : undefined));
  return rows.filter((r) => !ids || ids.has(r.employeeId)).length;
}

/** Whole days between an ISO day and today — how long it has waited. */
export function waitedDays(since: string, today: string): number {
  if (!since) return 0;
  return Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000));
}
