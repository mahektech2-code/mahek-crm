import "server-only";
import { and, asc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { db } from "@/db";
import { hrmsAttendanceGrace, type HrmsAttendanceGrace } from "@/db/schema";

/* Reads and writes of `hrms_attendance_grace`. Who may, and on which day, is
   the Attendance screen's to decide; this only keeps one live row per person
   per day and never deletes one. */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const graceKey = (employeeId: string, date: string) => `${employeeId}|${date}`;

/** Every grace row in a window, removed ones too, oldest first. */
export async function graceHistory(opts: { employeeIds?: string[] | null; from?: string; to?: string }): Promise<HrmsAttendanceGrace[]> {
  const conds = [];
  if (opts.employeeIds) {
    if (!opts.employeeIds.length) return [];
    conds.push(inArray(hrmsAttendanceGrace.employeeId, opts.employeeIds));
  }
  if (opts.from) conds.push(gte(hrmsAttendanceGrace.date, opts.from));
  if (opts.to) conds.push(lte(hrmsAttendanceGrace.date, opts.to));
  return db.select().from(hrmsAttendanceGrace).where(conds.length ? and(...conds) : undefined).orderBy(asc(hrmsAttendanceGrace.createdAt), asc(hrmsAttendanceGrace.id));
}

/** The live grace of each person's day, by `graceKey`. */
export async function liveGrace(opts: { employeeIds?: string[] | null; from?: string; to?: string }): Promise<Map<string, HrmsAttendanceGrace>> {
  const rows = await graceHistory(opts);
  return new Map(rows.filter((r) => !r.removedAt).map((r) => [graceKey(r.employeeId, r.date), r]));
}

/** Closes the live row of a day, if there is one, and says what it was. */
export async function closeGrace(tx: Tx, employeeId: string, date: string, by: { id: string; name: string }): Promise<HrmsAttendanceGrace | null> {
  const [was] = await tx
    .update(hrmsAttendanceGrace)
    .set({ removedAt: new Date(), removedById: by.id, removedByName: by.name })
    .where(and(eq(hrmsAttendanceGrace.employeeId, employeeId), eq(hrmsAttendanceGrace.date, date), isNull(hrmsAttendanceGrace.removedAt)))
    .returning();
  return was ?? null;
}
