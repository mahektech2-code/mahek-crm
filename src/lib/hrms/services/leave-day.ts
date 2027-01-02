import "server-only";
import { asc, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { hrmsLeaveDayChanges } from "@/db/schema";
import { LEAVE_DAY_WORDS, type LeaveDayChoice, type ReturnedDay } from "../engines/leave-day";

/**
 * The days of leave given back, for some employees (or all). Only while the
 * leave itself still stands: a request withdrawn or rejected afterwards takes
 * its day changes with it.
 */
export async function returnedDays(employeeIds?: string[] | null): Promise<ReturnedDay[]> {
  if (employeeIds && !employeeIds.length) return [];
  return (await db.execute(sql`
    select d.employee_id as "employeeId", d.date::text as "date", d.leave_ref as "leaveRef", d.choice
      from hrms_attendance_decisions d
     where d.kind = 'leave_day' and d.choice in ('cancel_leave','half_leave')
       ${employeeIds ? sql`and d.employee_id in ${employeeIds}` : sql``}
       and (
         exists (select 1 from hrms_leave_requests l where l.id = d.leave_ref and l.status = 'Approved')
         or exists (
           select 1 from mbos_leave_requests m
             join mbos_approvals a on a.subject_id = m.id and a.type = 'leave'
            where 'mbos:' || m.id = d.leave_ref and m.cancelled_at is null
              and a.state::text in ('approved','partially_approved'))
       )
  `)) as unknown as ReturnedDay[];
}

export type LeaveDayChange = typeof hrmsLeaveDayChanges.$inferSelect;

/** Every change HR made to these leave requests, oldest first. */
export async function leaveDayChanges(leaveRefs: string[]): Promise<LeaveDayChange[]> {
  if (!leaveRefs.length) return [];
  return db.select().from(hrmsLeaveDayChanges).where(inArray(hrmsLeaveDayChanges.leaveRef, leaveRefs)).orderBy(asc(hrmsLeaveDayChanges.changedAt), asc(hrmsLeaveDayChanges.id));
}

/** "Leave cancelled for this day · was: comp-off given · by Kavita · “urgent dispatch”". */
export function leaveChangeWords(c: LeaveDayChange): string {
  const was = c.fromChoice ? `was: ${LEAVE_DAY_WORDS[c.fromChoice as LeaveDayChoice] ?? c.fromChoice}` : null;
  return [LEAVE_DAY_WORDS[c.toChoice as LeaveDayChoice] ?? c.toChoice, was, c.changedByName ? `by ${c.changedByName}` : null, `“${c.reason}”`].filter(Boolean).join(" · ");
}
