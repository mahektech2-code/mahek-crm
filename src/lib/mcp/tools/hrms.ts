import "server-only";
import { weeklyOffMap } from "@/lib/hrms/services/attendance";
import { hoursCover, worksOn } from "@/lib/hrms/engines/weekly-off";
import { z } from "zod";
import { and, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsLeaveCredits, hrmsLeaveRequests } from "@/db/schema";
import { hrmsContext } from "@/lib/hrms/access";
import { scopeFor } from "@/lib/hrms/screens/attendance";
import { allPeople, byId, timingMap, visibleIds } from "@/lib/hrms/services/people";
import { approvedLeave, attendanceRows, fieldLeave, holidays } from "@/lib/hrms/services/attendance";
import { balances, holidayApplies } from "@/lib/hrms/engines/leave";
import { monthDays, monthFigures, calendarCells, type MonthDayKind } from "@/lib/hrms/engines/attendance-month";
import { addDaysISO, monthOf, weekdayOf } from "@/lib/hrms/time";
import { ToolError, capped, defineTool } from "../tool";

/* ---------------------------------------------------------------------------
 * HRMS: the person's OWN leave, attendance and the company's holidays, and —
 * for a manager — who on their team is away. Never pay, bank, identity
 * numbers, addresses, personal phones or birthdays: nothing here reads them.
 *
 * Every read goes through `hrmsContext()`, the same resolution the HRMS
 * screens use, so "me" is the employee record the account is linked to and
 * "my team" is the org chart.
 * ------------------------------------------------------------------------- */

const NOT_LINKED = "Your MahekOne account is not linked to an employee record in HRMS, so there is nothing of yours to show. Ask HR to link it.";

const MONTH = /^\d{4}-\d{2}$/;

/** The person's own employee record, or a refusal in words. */
async function me() {
  const hrms = await hrmsContext();
  if (!hrms.employee) throw new ToolError(NOT_LINKED);
  return { hrms, employee: hrms.employee };
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export const myLeave = defineTool({
  name: "my_leave",
  title: "My leave",
  description:
    "The signed-in person's OWN leave: paid leave available this month and next, unpaid leave left this year, and their own leave requests (pending first, then the most recent) with dates, days and status. Includes leave asked for on the field app. Never anybody else's.",
  apps: ["hrms"],
  modules: { hrms: ["hrms.leave"] },
  write: false,
  input: z.object({}),
  async run(_input, ctx) {
    const { employee } = await me();
    const [requests, field, credits, [emp]] = await Promise.all([
      db.select().from(hrmsLeaveRequests).where(eq(hrmsLeaveRequests.employeeId, employee.id)),
      fieldLeave({ employeeIds: [employee.id], states: ["pending", "approved", "rejected"] }),
      db.select({ month: hrmsLeaveCredits.month, days: hrmsLeaveCredits.days }).from(hrmsLeaveCredits).where(eq(hrmsLeaveCredits.employeeId, employee.id)),
      db.select({ yearly: employees.yearlyMaximumLeave }).from(employees).where(eq(employees.id, employee.id)).limit(1),
    ]);

    /* Balances exactly as the leave screen computes them: this month's
       credits less approved paid days, and the yearly maximum less approved
       unpaid days (`engines/leave.ts`). */
    const approved = requests
      .filter((r) => r.status === "Approved")
      .map((r) => ({ startDate: r.startDate, paid: r.paid == null ? null : Number(r.paid), unpaid: r.unpaid == null ? null : Number(r.unpaid) }));
    const thisMonth = monthOf(ctx.today);
    const nextMonth = monthOf(addDaysISO(`${thisMonth}-01`, 32));
    const bal = (month: string) =>
      balances({ month, credits: credits.map((c) => ({ month: c.month, days: Number(c.days) })), approved, yearlyMax: emp?.yearly ?? null });
    const now = bal(thisMonth);
    const next = bal(nextMonth);

    const all = [
      ...requests.map((r) => ({
        request: r.reqNo,
        type: r.type,
        from: r.startDate,
        to: r.endDate,
        days: Number(r.days),
        status: r.status,
        paid_days: r.paid == null ? null : Number(r.paid),
        unpaid_days: r.unpaid == null ? null : Number(r.unpaid),
        applied_on: r.appliedOn,
        reason: r.reason,
        approver_remark: r.officerRemark,
        source: "HRMS",
      })),
      ...field.map((r) => ({
        request: "Field app",
        type: r.type,
        from: r.startDate,
        to: r.endDate,
        days: r.days,
        status: r.status,
        paid_days: r.paid,
        unpaid_days: r.unpaid,
        applied_on: null,
        reason: r.reason ?? null,
        approver_remark: null,
        source: `Field app (${r.fieldType ?? "leave"})`,
      })),
    ].sort((a, b) => Number(b.status === "Waiting") - Number(a.status === "Waiting") || b.from.localeCompare(a.from));
    const rows = capped(all, ctx.maxRows);
    const waiting = all.filter((r) => r.status === "Waiting").length;

    return {
      summary: `${plural(now.paid, "paid day")} available this month, ${plural(now.unpaid, "unpaid day")} left this year. ${waiting} request${waiting === 1 ? "" : "s"} waiting.`,
      data: {
        name: employee.name,
        balances: {
          [thisMonth]: { paid_available: now.paid, unpaid_left_this_year: now.unpaid },
          [nextMonth]: { paid_available: next.paid, unpaid_left_this_year: next.unpaid },
        },
        requests: rows.rows,
        total: rows.total,
        truncated: rows.truncated,
      },
    };
  },
});

const KIND_WORDS: Record<MonthDayKind, string> = {
  full: "Present",
  half: "Half day",
  absent: "Absent",
  off: "Week off",
  leave: "Leave",
  holiday: "Holiday",
  extra: "Extra work (on a day off)",
  today: "Today",
  future: "Not yet",
};

export const myAttendance = defineTool({
  name: "my_attendance",
  title: "My attendance",
  description:
    "The signed-in person's OWN attendance for a month (YYYY-MM, default this month), as HRMS's My attendance reads it: days present, half days, absent, on leave, holidays and week offs, average hours worked, and every day with what it counted as and the hours worked. Never anybody else's.",
  apps: ["hrms"],
  modules: { hrms: ["hrms.attendance"] },
  write: false,
  input: z.object({ month: z.string().regex(MONTH, "A month as YYYY-MM.").optional() }),
  async run({ month: asked }, ctx) {
    const { employee } = await me();
    const month = asked ?? ctx.today.slice(0, 7);
    const dates = calendarCells(month).filter((c): c is string => !!c && c.startsWith(month));
    const from = dates[0];
    const to = dates[dates.length - 1];
    const [rows, hols, leave, timings, offs] = await Promise.all([
      attendanceRows({ employeeIds: [employee.id], from, to }),
      holidays(from, to),
      approvedLeave([employee.id]),
      timingMap(),
      weeklyOffMap(),
    ]);
    const hasTimings = [...timings.keys()].some((k) => k.startsWith(`${employee.id}|`));
    const worked = new Map<string, { workDay: string; workedMin: number | null; open: boolean; lateBeyondGrace: boolean }>();
    const times = new Map<string, { in: string | null; out: string | null }>();
    for (const r of rows) {
      worked.set(r.date, { workDay: r.fig.workDay, workedMin: r.fig.workedMin, open: r.date === ctx.today && !r.checkOut, lateBeyondGrace: false });
      times.set(r.date, { in: r.checkIn, out: r.checkOut });
    }
    const holidayMap = new Map(hols.filter((h) => holidayApplies(h, employee.id, employee.office)).map((h) => [h.date, h.name]));
    const leaveSet = new Set<string>();
    for (const l of leave) if (l.type !== "Half Day") for (let d = l.startDate; d <= l.endDate; d = addDaysISO(d, 1)) leaveSet.add(d);
    const days = monthDays({
      dates,
      today: ctx.today,
      worked,
      holidays: holidayMap,
      leave: leaveSet,
      workingDay: (d) => worksOn(offs.get(employee.id), d, hasTimings, hoursCover(timings, employee.id, d)),
    });
    const fig = monthFigures(days, ctx.today);
    const hours = (min: number | null) => (min == null ? null : Math.round((min / 60) * 100) / 100);
    const shown = days.filter((d) => d.kind !== "future");

    return {
      summary: `${month}: ${fig.present} present of ${fig.workingDaysSoFar} working days so far, ${fig.half.length} half day${fig.half.length === 1 ? "" : "s"}, ${fig.absent.length} absent.`,
      data: {
        month,
        present: fig.present,
        working_days_so_far: fig.workingDaysSoFar,
        half_days: fig.half.length,
        absent: fig.absent.length,
        on_leave: fig.notCounted.leave,
        holidays: fig.notCounted.holiday,
        week_offs: fig.notCounted.off,
        average_hours_worked: hours(fig.averageWorkedMin),
        extra_hours_on_days_off: hours(fig.extraMin),
        days: shown.map((d) => ({
          date: d.date,
          counted_as: KIND_WORDS[d.kind],
          holiday: d.label,
          hours_worked: hours(d.workedMin),
          check_in: times.get(d.date)?.in ?? null,
          check_out: times.get(d.date)?.out ?? null,
        })),
      },
    };
  },
});

export const holidaysTool = defineTool({
  name: "holidays",
  title: "Company holidays",
  description:
    "The company's holidays for a year (default this year): date, name and category, and whether each applies to the signed-in person. Holidays for everybody are always listed; one tagged to an office or to named people is listed only where it applies to this person.",
  apps: ["hrms"],
  modules: { hrms: ["hrms.leave"] },
  write: false,
  input: z.object({ year: z.number().int().min(2000).max(2100).optional() }),
  async run({ year }, ctx) {
    const hrms = await hrmsContext();
    const y = String(year ?? Number(ctx.today.slice(0, 4)));
    const all = await holidays(`${y}-01-01`, `${y}-12-31`);
    const emp = hrms.employee;
    const mine = (h: (typeof all)[number]) => (emp ? holidayApplies(h, emp.id, emp.office) : h.tagged === "All employees");
    const list = all
      .filter((h) => !h.weeklyOff && (h.tagged === "All employees" || mine(h)))
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((h) => ({
        date: h.date,
        weekday: weekdayOf(h.date),
        name: h.name,
        category: h.category,
        for: h.tagged === "All employees" ? "Everybody" : emp?.office && h.tagged === emp.office ? `Your office (${emp.office})` : "You",
        applies_to_you: mine(h),
        past: h.date < ctx.today,
      }));
    const rows = capped(list, ctx.maxRows);
    const upcoming = list.filter((h) => !h.past && h.applies_to_you);
    return {
      summary: `${list.length} holiday${list.length === 1 ? "" : "s"} in ${y}${upcoming.length ? `; next: ${upcoming[0].name} on ${upcoming[0].date}` : ""}.`,
      data: { year: y, holidays: rows.rows, truncated: rows.truncated },
    };
  },
});

export const teamOnLeave = defineTool({
  name: "team_on_leave",
  title: "Who on my team is on leave",
  description:
    "For whoever has people under them in HRMS (a manager, a department head, the HR team): who in the people they look after is on leave (approved or waiting) today, or over the next seven days. Names and dates only — no reasons. A manager sees their team on the org chart; the HR team sees everybody.",
  apps: ["hrms"],
  modules: { hrms: ["hrms.leave"] },
  write: false,
  input: z.object({ when: z.enum(["today", "week"]).optional().describe("today, or the seven days from today (default).") }),
  async run({ when }, ctx) {
    /* HRMS's own rule decides, as on the leave calendar: the HR team and an
       administrator see everybody; a manager, a department head or anybody
       with people under them on the org chart sees that team — whatever
       their level; everybody else has no team to show. */
    const hrms = await hrmsContext();
    const { scope } = scopeFor(hrms, {}, "approveLeave", "hr");
    if (scope === "mine")
      throw new ToolError("Nobody reports to you on the org chart, so there is no team's leave to show. You can ask for your own leave instead; HR can check your reporting line.");
    const ids = visibleIds(hrms, scope);
    if (ids && hrms.employee) ids.delete(hrms.employee.id);
    if (ids && !ids.size) return { summary: "Nobody on your team.", data: { people: [] } };

    const from = ctx.today;
    const to = (when ?? "week") === "today" ? ctx.today : addDaysISO(ctx.today, 6);
    const [reqs, field, people] = await Promise.all([
      db
        .select({ employeeId: hrmsLeaveRequests.employeeId, type: hrmsLeaveRequests.type, startDate: hrmsLeaveRequests.startDate, endDate: hrmsLeaveRequests.endDate, days: hrmsLeaveRequests.days, status: hrmsLeaveRequests.status })
        .from(hrmsLeaveRequests)
        .where(
          and(
            ne(hrmsLeaveRequests.status, "Rejected"),
            lte(hrmsLeaveRequests.startDate, to),
            gte(hrmsLeaveRequests.endDate, from),
            ids ? inArray(hrmsLeaveRequests.employeeId, [...ids]) : undefined,
          ),
        ),
      fieldLeave({ employeeIds: ids ? [...ids] : null, states: ["pending", "approved"], from, to }),
      allPeople(),
    ]);
    const pb = byId(people);
    const list = [
      ...reqs.map((r) => ({ employeeId: r.employeeId, type: r.type, from: r.startDate, to: r.endDate, days: Number(r.days), status: r.status, source: "HRMS" })),
      ...field.map((r) => ({ employeeId: r.employeeId, type: r.type, from: r.startDate, to: r.endDate, days: r.days, status: r.status, source: "Field app" })),
    ]
      .filter((r) => !ids || ids.has(r.employeeId))
      .sort((a, b) => a.from.localeCompare(b.from))
      .map((r) => ({ name: pb.get(r.employeeId)?.name ?? "Unknown", type: r.type, from: r.from, to: r.to, days: r.days, status: r.status === "Waiting" ? "Waiting for a decision" : r.status, asked_on: r.source }));
    const rows = capped(list, ctx.maxRows);
    const names = new Set(list.map((r) => r.name)).size;
    return {
      summary: `${names} ${names === 1 ? "person" : "people"} ${scope === "all" ? "in the company" : "on your team"} on leave ${to === from ? "today" : `between ${from} and ${to}`}.`,
      data: { from, to, whose: scope === "all" ? "everybody" : "your team", leave: rows.rows, truncated: rows.truncated },
    };
  },
});

export const HRMS_TOOLS = [myLeave, myAttendance, holidaysTool, teamOnLeave];
