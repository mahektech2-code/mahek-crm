import "server-only";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { hrmsPayrollRuns, hrmsSalaries, hrmsStatutoryVersions } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { versionFor, type StatutoryValues } from "../engines/statutory";

/* ---------------------------------------------------------------------------
 * Which statutory rates a month is worked on (HRMS PRD §8). The latest
 * APPROVED version in force on the month's first day; none yet means the stored
 * settings, which is every deployment until somebody approves a first version.
 * The decision, the people and the dates are `engines/statutory.ts`.
 * ------------------------------------------------------------------------- */

/** The stored settings as a version's values — the baseline. */
export async function baselineValues(): Promise<StatutoryValues> {
  const c = await getConfig();
  return {
    pfRatePercent: c["hrms.payroll.pfRatePercent"],
    pfCapPaise: c["hrms.payroll.pfCapPaise"],
    employerPfExtraPercent: c["hrms.payroll.employerPfExtraPercent"],
    esicEmployeePercent: c["hrms.payroll.esicEmployeePercent"],
    esicEmployerPercent: c["hrms.payroll.esicEmployerPercent"],
    esicCeilingPaise: c["hrms.payroll.esicCeilingPaise"],
    februaryDays: c["hrms.payroll.februaryDays"],
    ptSlabs: c["hrms.payroll.ptSlabs"],
  };
}

export type RatesInForce = { values: StatutoryValues; version: { id: string; versionNo: string; effectiveFrom: string } | null };

/** The rates a month ("YYYY-MM") is worked on, and the version they came from (null: the baseline). */
export async function ratesFor(month: string): Promise<RatesInForce> {
  const rows = await db.select().from(hrmsStatutoryVersions).where(eq(hrmsStatutoryVersions.status, "approved"));
  const approved = rows.map((r) => ({ ...r, approvedAt: (r.decidedAt ?? r.updatedAt).toISOString() }));
  const hit = versionFor(approved, month);
  if (!hit) return { values: await baselineValues(), version: null };
  return { values: hit.values as unknown as StatutoryValues, version: { id: hit.id, versionNo: hit.versionNo, effectiveFrom: hit.effectiveFrom } };
}

/**
 * The latest month an approved or paid payroll has reached, "YYYY-MM", or
 * null. A new version may not start on or before it: a change never reaches
 * back into money already approved.
 */
export async function lockedThroughMonth(): Promise<string | null> {
  const [runs] = (await db.execute(sql`select max(month) as m from ${hrmsPayrollRuns} where status in ('Approved','Paid')`)) as unknown as { m: string | null }[];
  const [sal] = (await db.execute(sql`select max(month) as m from ${hrmsSalaries} where status in ('Approved','Paid')`)) as unknown as { m: string | null }[];
  const all = [runs?.m, sal?.m].filter((x): x is string => !!x);
  return all.length ? all.sort().at(-1)! : null;
}

export async function versionsNewestFirst() {
  return db.select().from(hrmsStatutoryVersions).orderBy(sql`${hrmsStatutoryVersions.createdAt} desc`);
}

export async function versionById(id: string) {
  const [v] = await db.select().from(hrmsStatutoryVersions).where(eq(hrmsStatutoryVersions.id, id));
  return v;
}

/** The pending versions whose effective month a run is about to be calculated for — what the run's screen says. */
export async function pendingVersions() {
  return db.select().from(hrmsStatutoryVersions).where(inArray(hrmsStatutoryVersions.status, ["draft", "in_review", "awaiting_owner"]));
}
