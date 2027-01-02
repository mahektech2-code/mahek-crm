import "server-only";
import { weeklyOffMap } from "@/lib/hrms/services/attendance";
import { hoursCover, worksOn } from "@/lib/hrms/engines/weekly-off";
import { graceSpan } from "../grace";
import { and, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { db } from "@/db";
import {
  hrmsAttendanceCorrections,
  hrmsAttendanceDecisions,
  hrmsAttendanceLocks,
  hrmsHelp,
  hrmsLeaveRequests,
  hrmsPayrollRuns,
  hrmsWorkdayClaims,
} from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { approvedLeave, attendanceRows, holidays, isFieldDay, monthCounts, type DayRow, type LeaveRef } from "./attendance";
import { timingMap, type Person } from "./people";
import { leaveChangeWords, leaveDayChanges } from "./leave-day";
import { LEAVE_DAY_WORDS, type LeaveDayChoice } from "../engines/leave-day";
import { addDaysISO, daysIn, datesOfMonth, fdShort, hm, monthName, monthOf, weekdayOf } from "../time";
import { HELP, LEAVE_WAITING } from "../values";
import { hrmsId, type Tx } from "../server";
import { holidayApplies } from "../engines/leave";

/* ---------------------------------------------------------------------------
 * HR'S ATTENDANCE REGISTER (Dec 2026, the redesign canvas's Attendance
 * screen): a month, people down the side and days across, each cell what the
 * day counted as; the exceptions that must be settled before the month is
 * locked; and the lock itself.
 *
 * Every figure is read the way payroll reads it — the days from
 * `attendanceRows`, the leave from `approvedLeave`, the holidays, and Paid
 * days from `monthCounts`, payroll's own input — so the register cannot say
 * one thing and the salary another.
 *
 * A PUNCH IS NEVER LOST: a change to a recorded time is written beside it in
 * `hrms_attendance_corrections` (who asked, who approved, why, and what the
 * day said before), and the register marks the cell.
 * ------------------------------------------------------------------------- */

export type CellKind = "present" | "late" | "half" | "leave" | "absent" | "missed" | "off" | "holiday" | "extra" | "leaveWorked" | "today" | "future" | "none";

export type RegisterCell = {
  date: string;
  kind: CellKind;
  /** The cell's few letters: "L", "½", "CL", "A", "?", "LW", "EW", "H". */
  t: string;
  /** What the cell means, in words — the tooltip and the export. */
  title: string;
  corrected: boolean;
  /** The register row behind it, where there is one (opens the day). */
  dayId: string | null;
};

export type CellInput = {
  date: string;
  today: string;
  row: {
    id: string;
    checkIn: string;
    checkOut: string | null;
    workDay: string;
    offDay: string | null;
    late: boolean;
    workedMin: number | null;
    graceMin?: number;
    field: boolean;
  } | null;
  holiday: { name: string; weekly: boolean } | null;
  leave: { code: string; title: string; half?: boolean } | null;
  workingDay: boolean;
  employed: boolean;
  corrected: boolean;
};

/**
 * What one person's one day counts as, PURE. A day off — a weekly holiday, a
 * holiday, leave or a weekday their hours do not cover — is never Absent.
 * Worked anyway, a day of approved full-day leave is "Worked on leave" (LW,
 * HR's to decide) and any other day off is "Extra work" (EW). Half-day leave
 * is not a day off: working the other half is an ordinary day. An
 * office day with an in-punch and no out-punch, before today, is a missed
 * punch: it holds up the month until somebody settles it.
 */
export function registerCell(x: CellInput): RegisterCell {
  const base = { date: x.date, corrected: x.corrected, dayId: x.row?.id ?? null };
  if (!x.employed) return { ...base, kind: "none", t: "", title: "Not employed on this day" };
  const r = x.row;
  if (r) {
    const span = `${r.checkIn}–${r.checkOut ?? "…"}`;
    const onLeave = !!x.leave && !x.leave.half;
    const grace = r.graceMin ? ` · +${graceSpan(r.graceMin)} grace` : "";
    if (!r.checkOut && x.date < x.today && !r.field) return { ...base, kind: "missed", t: "?", title: `Missed punch · in ${r.checkIn}, no out-punch` };
    if (!r.checkOut && x.date >= x.today) return { ...base, kind: "today", t: "•", title: `Working · in ${r.checkIn}` };
    if (onLeave && !x.holiday && x.workingDay) return { ...base, kind: "leaveWorked", t: "LW", title: `Worked on approved leave · ${span}` };
    if (x.holiday || onLeave || !x.workingDay || r.workDay === "Extra" || r.offDay)
      return { ...base, kind: "extra", t: "EW", title: `Extra work${x.holiday ? ` (${x.holiday.name})` : ""} · ${span}` };
    if (r.workDay === "Full Day") return r.late ? { ...base, kind: "late", t: "L", title: `Late beyond the grace · ${span}${grace}` } : { ...base, kind: "present", t: "", title: `Present · ${span}${grace}` };
    if (r.workDay === "Half Day") return { ...base, kind: "half", t: "½", title: `Half day · ${span} · worked ${hm(r.workedMin)}${grace}` };
    return { ...base, kind: "absent", t: "A", title: `Absent on the hours · ${span} · worked ${hm(r.workedMin)}${grace}` };
  }
  if (x.holiday) return x.holiday.weekly ? { ...base, kind: "off", t: "", title: `Off · ${x.holiday.name}` } : { ...base, kind: "holiday", t: "H", title: `Holiday · ${x.holiday.name}` };
  if (x.leave) return { ...base, kind: "leave", t: x.leave.code, title: x.leave.title };
  if (!x.workingDay) return { ...base, kind: "off", t: "", title: "Week off" };
  if (x.date === x.today) return { ...base, kind: "today", t: "", title: "Not punched in yet" };
  if (x.date > x.today) return { ...base, kind: "future", t: "", title: "" };
  return { ...base, kind: "absent", t: "A", title: "Absent · no attendance" };
}

/** The leave kinds the field app asks for, as the register's letters. */
const FIELD_CODE: Record<string, string> = { casual: "CL", sick: "SL", earned: "EL", "loss of pay": "LOP" };

function leaveCell(l: LeaveRef): { code: string; title: string; half?: boolean } {
  if (l.type === "Half Day") return { code: "½L", title: "Half-day leave", half: true };
  if (l.source === "field") {
    const code = FIELD_CODE[l.fieldType ?? ""] ?? "LV";
    return { code, title: `${l.fieldType ? `${l.fieldType[0].toUpperCase()}${l.fieldType.slice(1)} leave` : "Leave"} · asked on the field app` };
  }
  const unpaidOnly = Number(l.paid ?? 0) === 0 && Number(l.unpaid ?? 0) > 0;
  return unpaidOnly ? { code: "LOP", title: "Leave without pay" } : { code: "LV", title: `Leave · ${Number(l.paid ?? 0)} paid, ${Number(l.unpaid ?? 0)} unpaid` };
}

/* ------------------------------------------------------------ corrections */

export type Correction = typeof hrmsAttendanceCorrections.$inferSelect;

/** Writes a correction beside the day, in the caller's transaction where there is one. */
export async function recordCorrection(
  q: Tx | typeof db,
  x: {
    employeeId: string;
    date: string;
    attendanceId: string | null;
    was: { in: string | null; out: string | null };
    now: { in: string | null; out: string | null };
    source: "self" | "officer" | "hr" | "help";
    reason: string;
    askedBy: { id: string | null; name: string | null };
    approvedBy: { id: string | null; name: string | null } | null;
  },
): Promise<void> {
  await q.insert(hrmsAttendanceCorrections).values({
    id: hrmsId("hacr"),
    employeeId: x.employeeId,
    date: x.date,
    attendanceId: x.attendanceId,
    wasIn: x.was.in,
    wasOut: x.was.out,
    nowIn: x.now.in,
    nowOut: x.now.out,
    source: x.source,
    reason: x.reason,
    askedById: x.askedBy.id,
    askedByName: x.askedBy.name,
    approvedById: x.approvedBy?.id ?? null,
    approvedByName: x.approvedBy?.name ?? null,
  });
}

export async function correctionsFor(employeeIds: string[] | null, from: string, to: string): Promise<Correction[]> {
  if (employeeIds && !employeeIds.length) return [];
  return db
    .select()
    .from(hrmsAttendanceCorrections)
    .where(and(gte(hrmsAttendanceCorrections.date, from), lte(hrmsAttendanceCorrections.date, to), employeeIds ? inArray(hrmsAttendanceCorrections.employeeId, employeeIds) : undefined))
    .orderBy(hrmsAttendanceCorrections.createdAt);
}

/** "In 09:40 → 09:00 · asked by Ramesh · approved by Kavita · “machine was down”". */
export function correctionLine(c: Correction): string {
  const parts: string[] = [];
  if (c.wasIn !== c.nowIn) parts.push(`In ${c.wasIn ?? "—"} → ${c.nowIn ?? "—"}`);
  if (c.wasOut !== c.nowOut) parts.push(`Out ${c.wasOut ?? "—"} → ${c.nowOut ?? "—"}`);
  if (c.askedByName) parts.push(`asked by ${c.askedByName}`);
  parts.push(c.approvedByName ? `approved by ${c.approvedByName}` : "nobody else approved it");
  parts.push(`“${c.reason}”`);
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ locks */

export type MonthLock = typeof hrmsAttendanceLocks.$inferSelect;

/** "December 2026". */
export const monthWords = (month: string) => `${monthName(month)} ${month.slice(0, 4)}`;

export async function monthLock(month: string): Promise<MonthLock | null> {
  const [r] = await db.select().from(hrmsAttendanceLocks).where(eq(hrmsAttendanceLocks.month, month));
  return r ?? null;
}

/**
 * Why a change touching these dates is refused, or null. A month locked for
 * payroll takes no change to its attendance, leave or holidays until an HRMS
 * administrator unlocks it — the salaries were worked out from it.
 */
export async function lockRefusal(dates: (string | null | undefined)[], q: Tx | typeof db = db): Promise<string | null> {
  const months = [...new Set(dates.filter((d): d is string => !!d).map(monthOf))];
  if (!months.length) return null;
  const [hit] = await q
    .select({ month: hrmsAttendanceLocks.month })
    .from(hrmsAttendanceLocks)
    .where(and(inArray(hrmsAttendanceLocks.month, months), isNull(hrmsAttendanceLocks.unlockedAt)))
    .limit(1);
  return hit ? `${monthWords(hit.month)} is locked for payroll. An HRMS administrator unlocks it before anything in it changes.` : null;
}

/** The payroll runs of a month, each cycle's own attendance lock (`hrms_payroll_runs`). */
export async function cycleRuns(month: string): Promise<{ cycle: string; label: string; lockedAt: Date | null; payDate: string | null; payDay: number }[]> {
  const cfg = await getConfig();
  const cycles = (cfg["hrms.payroll.cycles"] ?? []) as { key: string; label: string; payDay: number }[];
  const runs = await db.select({ cycle: hrmsPayrollRuns.cycle, lockedAt: hrmsPayrollRuns.attendanceLockedAt, payDate: hrmsPayrollRuns.payDate }).from(hrmsPayrollRuns).where(eq(hrmsPayrollRuns.month, month));
  return cycles.map((c) => {
    const r = runs.find((x) => x.cycle === c.key);
    return { cycle: c.key, label: c.label, lockedAt: r?.lockedAt ?? null, payDate: r?.payDate ?? null, payDay: c.payDay };
  });
}

/* -------------------------------------------------------------- decisions */

export type OffDayChoice = "comp_off" | "extra_pay" | "none";
export const OFF_DAY_WORDS: Record<OffDayChoice, string> = { comp_off: "Comp-off", extra_pay: "Extra-day pay", none: "No compensation" };

/** Every decision about a day worked while off: `off_day` and `leave_day`. */
export async function offDayDecisions(employeeIds: string[] | null, from: string, to: string) {
  if (employeeIds && !employeeIds.length) return [];
  return db
    .select()
    .from(hrmsAttendanceDecisions)
    .where(and(inArray(hrmsAttendanceDecisions.kind, ["off_day", "leave_day"]), gte(hrmsAttendanceDecisions.date, from), lte(hrmsAttendanceDecisions.date, to), employeeIds ? inArray(hrmsAttendanceDecisions.employeeId, employeeIds) : undefined));
}

/**
 * How the month's decisions reach Paid days, for payroll and the register
 * alike: a comp-off or "no compensation" day is not counted as work, and an
 * extra-day-pay day is counted once so `computeSalary` can move it to pay.
 */
export function workSets(decided: { employeeId: string; date: string; choice: string }[]): { unpaidWork: Set<string>; extraPaid: Set<string> } {
  const set = (...choices: string[]) => new Set(decided.filter((d) => choices.includes(d.choice)).map((d) => `${d.employeeId}|${d.date}`));
  return { unpaidWork: set("comp_off", "none"), extraPaid: set("extra_pay") };
}

/**
 * Days off worked in a month that were decided as EXTRA-DAY PAY, per person —
 * what payroll adds. (A comp-off is already a paid-leave credit.)
 */
export async function extraDayPay(employeeIds: string[], month: string): Promise<Map<string, number>> {
  const rows = await offDayDecisions(employeeIds, `${month}-01`, `${month}-${String(daysIn(month)).padStart(2, "0")}`);
  const out = new Map<string, number>();
  for (const r of rows) if (r.choice === "extra_pay") out.set(r.employeeId, (out.get(r.employeeId) ?? 0) + 1);
  return out;
}

/* --------------------------------------------------------------- the month */

export type RegisterRow = { id: string; name: string; code: string; office: string | null; cells: RegisterCell[]; paid: number; late: number };

export type RegisterException = {
  key: string;
  kind: "missed" | "help" | "claim" | "offDay" | "leaveDay" | "late";
  employeeId: string;
  name: string;
  date: string;
  title: string;
  line: string;
  quote: string | null;
  /** Must be settled before the month is locked. A late streak is for information. */
  blocking: boolean;
  /** What to act on: the attendance day, help request or claim id, or "employee|date". */
  ref: string;
  /** A missed out-punch's own help request, when the person asked for a time. */
  helpId: string | null;
};

export type RegisterMonth = {
  month: string;
  from: string;
  to: string;
  dates: string[];
  rows: RegisterRow[];
  exceptions: RegisterException[];
  waitingLeave: number;
  leaveDays: LeaveWorked[];
};

/** A day somebody worked while on approved leave, and what HR did about it. */
export type LeaveWorked = {
  /** "employeeId|date". */
  ref: string;
  employeeId: string;
  name: string;
  date: string;
  leaveRef: string;
  choice: LeaveDayChoice | null;
  choiceWords: string;
  workedMin: number | null;
  /** Every change HR made, oldest first, with its reason. */
  history: { at: string; words: string }[];
};

const HELP_DAY_TYPES = [HELP.forgotCheckIn, HELP.lateCheckIn, HELP.forgotCheckOut];

/**
 * The month for some people: every cell, Paid days, and what is still to be
 * settled. The lock asks it for everybody, the screen for the people the
 * viewer may see — one reading, so the button and the list cannot disagree.
 */
export async function registerMonth(people: Person[], month: string, today: string): Promise<RegisterMonth> {
  const from = `${month}-01`;
  const to = `${month}-${String(daysIn(month)).padStart(2, "0")}`;
  const dates = datesOfMonth(month);
  const shown = people.filter((p) => (!p.dateOfJoining || p.dateOfJoining <= to) && (p.status === "active" || (p.dateOfLeaving != null && p.dateOfLeaving >= from)));
  const ids = shown.map((p) => p.id);
  const cutoff = to < today ? to : today;
  const [rows, leave, allHol, timings, corr, decisions, helps, claims, waiting, cfg] = await Promise.all([
    attendanceRows({ employeeIds: ids, from, to }),
    approvedLeave(ids),
    holidays(),
    timingMap(),
    correctionsFor(ids, from, to),
    offDayDecisions(ids, from, to),
    ids.length
      ? db.select().from(hrmsHelp).where(and(eq(hrmsHelp.status, "Pending"), inArray(hrmsHelp.type, HELP_DAY_TYPES), gte(hrmsHelp.date, from), lte(hrmsHelp.date, to), inArray(hrmsHelp.employeeId, ids)))
      : [],
    ids.length
      ? db.select().from(hrmsWorkdayClaims).where(and(eq(hrmsWorkdayClaims.status, "pending"), gte(hrmsWorkdayClaims.date, from), lte(hrmsWorkdayClaims.date, to), inArray(hrmsWorkdayClaims.employeeId, ids)))
      : [],
    ids.length
      ? db
          .select({ id: hrmsLeaveRequests.id })
          .from(hrmsLeaveRequests)
          .where(and(eq(hrmsLeaveRequests.status, LEAVE_WAITING), lte(hrmsLeaveRequests.startDate, to), gte(hrmsLeaveRequests.endDate, from), inArray(hrmsLeaveRequests.employeeId, ids)))
      : [],
    getConfig(),
  ]);
  const weeklyOffs = await weeklyOffMap();
  const hol = allHol.filter((h) => h.date >= from && h.date <= to);
  const corrected = new Set(corr.map((c) => `${c.employeeId}|${c.date}`));
  const decided = new Set(decisions.map((d) => `${d.employeeId}|${d.date}`));
  const dayOf = new Map<string, DayRow>(rows.map((r) => [`${r.employeeId}|${r.date}`, r]));
  const bands = cfg["hrms.payroll.lateBands"] ?? [];
  const firstBand = bands.length ? Math.min(...bands.map((b) => b[0])) : null;

  const out: RegisterRow[] = [];
  const exceptions: RegisterException[] = [];
  const choiceOf = new Map(decisions.map((d) => [`${d.employeeId}|${d.date}`, d]));
  const worked = workSets(decisions);
  const leaveDays: LeaveWorked[] = [];
  for (const p of shown) {
    const hasTimings = [...timings.keys()].some((k) => k.startsWith(`${p.id}|`));
    const myLeave = new Map<string, { code: string; title: string; half?: boolean; ref: string }>();
    for (const l of leave) {
      if (l.employeeId !== p.id || l.endDate < from || l.startDate > to) continue;
      const cell = { ...leaveCell(l), ref: l.id };
      for (let d = l.startDate < from ? from : l.startDate; d <= l.endDate && d <= to; d = addDaysISO(d, 1)) if (!l.returned?.includes(d)) myLeave.set(d, cell);
    }
    const cells = dates.map((date) => {
      const r = dayOf.get(`${p.id}|${date}`);
      const h = hol.find((x) => x.date === date && holidayApplies(x, p.id, p.office));
      const cell = registerCell({
        date,
        today,
        row: r
          ? { id: r.id, checkIn: r.checkIn, checkOut: r.checkOut, workDay: r.fig.workDay, offDay: r.offDay, late: r.fig.lateBeyondGrace, workedMin: r.fig.workedMin, graceMin: r.graceMin, field: isFieldDay(r) }
          : null,
        holiday: h ? { name: h.name, weekly: h.category === "Weekly" } : null,
        leave: myLeave.get(date) ?? null,
        workingDay: worksOn(weeklyOffs.get(p.id), date, hasTimings, hoursCover(timings, p.id, date)),
        employed: (!p.dateOfJoining || date >= p.dateOfJoining) && (!p.dateOfLeaving || date <= p.dateOfLeaving),
        corrected: corrected.has(`${p.id}|${date}`),
      });
      const d = choiceOf.get(`${p.id}|${date}`);
      const returned = d?.kind === "leave_day" && (d.choice === "cancel_leave" || d.choice === "half_leave");
      if (cell.kind === "leaveWorked" || (returned && r)) {
        const leaveRef = (returned ? d!.leaveRef : myLeave.get(date)?.ref) ?? "";
        const choice = (d?.choice ?? null) as LeaveDayChoice | null;
        const choiceWords = choice ? (LEAVE_DAY_WORDS[choice] ?? choice) : "Waiting for HR";
        leaveDays.push({ ref: `${p.id}|${date}`, employeeId: p.id, name: p.name, date, leaveRef, choice, choiceWords, workedMin: r?.fig.workedMin ?? null, history: [] });
        return { ...cell, title: `${cell.title} · ${choiceWords}` };
      }
      return cell;
    });
    /* Paid days, payroll's own count: full days, half a half day, the
       holidays that apply, paid leave, less holidays inside the leave. In the
       month still running it is so far, to today. */
    const c = monthCounts({
      employeeId: p.id,
      office: p.office,
      month,
      days: rows.filter((r) => r.date <= cutoff),
      approved: leave.filter((l) => l.startDate <= cutoff),
      holidays: to <= today ? allHol : allHol.filter((h) => h.date <= cutoff),
      ...worked,
    });
    const paid = Math.round((c.fullDays + c.halfDays / 2 + c.officialHolidays + c.paidLeave - c.holidaysInsideLeave) * 100) / 100;
    out.push({ id: p.id, name: p.name, code: p.code, office: p.office, cells, paid, late: c.lateCount });

    for (const cell of cells) {
      if (cell.kind === "missed" && cell.dayId) {
        const r = dayOf.get(`${p.id}|${cell.date}`)!;
        const asked = helps.find((h) => h.employeeId === p.id && h.date === cell.date && h.type === HELP.forgotCheckOut);
        exceptions.push({
          key: `missed:${cell.dayId}`,
          kind: "missed",
          employeeId: p.id,
          name: p.name,
          date: cell.date,
          title: "missed out-punch",
          line: `${fdShort(cell.date)} · in ${r.checkIn}${asked?.outTime ? ` · asks for ${asked.outTime}` : ""}`,
          quote: asked?.text ?? null,
          blocking: true,
          ref: cell.dayId,
          helpId: asked?.id ?? null,
        });
      }
      if (cell.kind === "leaveWorked" && cell.date < today && !decided.has(`${p.id}|${cell.date}`))
        exceptions.push({
          key: `leave:${p.id}|${cell.date}`,
          kind: "leaveDay",
          employeeId: p.id,
          name: p.name,
          date: cell.date,
          title: `worked on approved leave ${weekdayOf(cell.date)} ${fdShort(cell.date)}`,
          line: "HR decides what happens to the leave",
          quote: null,
          blocking: true,
          ref: `${p.id}|${cell.date}`,
          helpId: null,
        });
      if (cell.kind === "extra" && cell.date < today && !decided.has(`${p.id}|${cell.date}`))
        exceptions.push({
          key: `off:${p.id}|${cell.date}`,
          kind: "offDay",
          employeeId: p.id,
          name: p.name,
          date: cell.date,
          title: `worked ${weekdayOf(cell.date)} ${fdShort(cell.date)}`,
          line: "Choose comp-off or extra-day pay",
          quote: null,
          blocking: true,
          ref: `${p.id}|${cell.date}`,
          helpId: null,
        });
    }
    if (firstBand != null && c.lateCount >= firstBand) {
      const lateDates = cells.filter((x) => x.kind === "late").map((x) => Number(x.date.slice(8)));
      exceptions.push({
        key: `late:${p.id}`,
        kind: "late",
        employeeId: p.id,
        name: p.name,
        date: to,
        title: `late ${ordinal(c.lateCount)} time this month`,
        line: `Beyond the ${cfg["hrms.attendance.graceMinutes"]}-min grace on ${lateDates.join(", ")} ${monthName(month).slice(0, 3)} · counts toward the late-mark deduction`,
        quote: null,
        blocking: false,
        ref: p.id,
        helpId: null,
      });
    }
  }
  const missedHelp = new Set(exceptions.map((e) => e.helpId).filter(Boolean));
  const names = new Map(shown.map((p) => [p.id, p.name]));
  for (const h of helps) {
    if (missedHelp.has(h.id)) continue;
    exceptions.push({
      key: `help:${h.id}`,
      kind: "help",
      employeeId: h.employeeId,
      name: names.get(h.employeeId) ?? "",
      date: h.date,
      title: h.type === HELP.forgotCheckIn ? "missed in-punch" : h.type === HELP.lateCheckIn ? "late in-punch to correct" : "missed out-punch",
      line: `${fdShort(h.date)}${h.inTime ? ` · asks for in ${h.inTime}` : ""}${h.outTime ? ` · out ${h.outTime}` : ""}`,
      quote: h.text,
      blocking: true,
      ref: h.id,
      helpId: h.id,
    });
  }
  for (const c of claims)
    exceptions.push({
      key: `claim:${c.id}`,
      kind: "claim",
      employeeId: c.employeeId,
      name: names.get(c.employeeId) ?? "",
      date: c.date,
      title: c.kind === "auto_out" ? "away after an automatic punch-out" : "automatic break said to be work",
      line: `${fdShort(c.date)} · ${hm(Math.round((c.toAt.getTime() - c.fromAt.getTime()) / 60_000))} · ${c.category}`,
      quote: c.note,
      blocking: true,
      ref: c.id,
      helpId: null,
    });
  exceptions.sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  const changes = await leaveDayChanges([...new Set(leaveDays.map((x) => x.leaveRef).filter(Boolean))]);
  for (const day of leaveDays)
    day.history = changes.filter((c) => c.employeeId === day.employeeId && c.date === day.date).map((c) => ({ at: c.changedAt.toISOString(), words: leaveChangeWords(c) }));
  leaveDays.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  return { month, from, to, dates, rows: out, exceptions, waitingLeave: waiting.length, leaveDays };
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/** What still stands between a month and its lock, company-wide, in words; empty when nothing does. */
export function openWords(m: Pick<RegisterMonth, "exceptions" | "waitingLeave">): { count: number; words: string } {
  const ex = m.exceptions.filter((e) => e.blocking).length;
  const parts = [ex ? `${ex} exception${ex === 1 ? "" : "s"}` : "", m.waitingLeave ? `${m.waitingLeave} leave request${m.waitingLeave === 1 ? "" : "s"}` : ""].filter(Boolean);
  return { count: ex + m.waitingLeave, words: parts.join(" and ") };
}
