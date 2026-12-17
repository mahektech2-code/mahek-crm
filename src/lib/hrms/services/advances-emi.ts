import "server-only";
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { hrmsAdvanceEmis } from "@/db/schema";
import type { EmiPlan } from "../engines/advance";

/* ---------------------------------------------------------------------------
 * The EMI changes on record, per person, as the engine reads them. Its own
 * file, apart from the desk's read, because the salary screen asks it for the
 * default deduction and the desk's read imports the salary screen.
 * ------------------------------------------------------------------------- */

export async function emiPlans(employeeIds?: string[]): Promise<Map<string, EmiPlan[]>> {
  if (employeeIds && !employeeIds.length) return new Map();
  const rows = await db
    .select()
    .from(hrmsAdvanceEmis)
    .where(employeeIds ? inArray(hrmsAdvanceEmis.employeeId, employeeIds) : undefined)
    .orderBy(asc(hrmsAdvanceEmis.fromMonth), asc(hrmsAdvanceEmis.createdAt));
  const out = new Map<string, EmiPlan[]>();
  for (const r of rows) {
    const list = out.get(r.employeeId) ?? [];
    list.push({ id: r.id, fromMonth: r.fromMonth, emiPaise: r.emiPaise, paused: r.paused, untilMonth: r.untilMonth, reason: r.reason, at: r.createdAt.getTime() });
    out.set(r.employeeId, list);
  }
  return out;
}

export const emiRowsOf = (employeeId: string) => db.select().from(hrmsAdvanceEmis).where(eq(hrmsAdvanceEmis.employeeId, employeeId)).orderBy(asc(hrmsAdvanceEmis.fromMonth), asc(hrmsAdvanceEmis.createdAt));
