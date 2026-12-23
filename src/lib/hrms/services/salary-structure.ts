import "server-only";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { hrmsSalaries, hrmsSalaryStructures } from "@/db/schema";

/* ---------------------------------------------------------------------------
 * An employee's salary structure for a month (HRMS PRD §3.4, §8): the admin's
 * Basic and whether PF and ESIC each apply, from the latest revision on or
 * before the month's first day. None means the employee record's own flag and
 * the old rule — which is every employee until an admin sets one.
 * ------------------------------------------------------------------------- */

export type Structure = { id: string; effectiveFrom: string; basicPaise: number | null; pfApplicable: boolean | null; esicApplicable: boolean | null };

export async function structuresFor(ids: string[], month: string): Promise<Map<string, Structure>> {
  const out = new Map<string, Structure>();
  if (!ids.length) return out;
  const rows = await db
    .select()
    .from(hrmsSalaryStructures)
    .where(and(inArray(hrmsSalaryStructures.employeeId, ids), lte(hrmsSalaryStructures.effectiveFrom, `${month}-01`)))
    .orderBy(desc(hrmsSalaryStructures.effectiveFrom));
  for (const r of rows) {
    if (out.has(r.employeeId)) continue;
    out.set(r.employeeId, { id: r.id, effectiveFrom: r.effectiveFrom, basicPaise: r.basicPaise, pfApplicable: r.pfApplicable, esicApplicable: r.esicApplicable });
  }
  return out;
}

/** Every revision a person has had, newest first. */
export async function structureHistory(employeeId: string) {
  return db.select().from(hrmsSalaryStructures).where(eq(hrmsSalaryStructures.employeeId, employeeId)).orderBy(desc(hrmsSalaryStructures.effectiveFrom));
}

/** The latest month one person's salary has been approved or paid for, "YYYY-MM", or null — a revision never starts on or before it. */
export async function lockedThroughFor(employeeId: string): Promise<string | null> {
  const [r] = (await db.execute(sql`select max(month) as m from ${hrmsSalaries} where employee_id = ${employeeId} and status in ('Approved','Paid')`)) as unknown as { m: string | null }[];
  return r?.m ?? null;
}
