import { sql, type SQL } from "drizzle-orm";

/** Days of one leave request HR gave back because the person worked them. */
export const leaveGivenBackSql = (leaveRef: SQL): SQL =>
  sql`select coalesce(sum(case d.choice when 'cancel_leave' then 1 when 'half_leave' then 0.5 else 0 end), 0)::float8
        from hrms_attendance_decisions d where d.kind = 'leave_day' and d.leave_ref = ${leaveRef}`;
