import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { employees } from "@/db/schema";
import { isSealed, sealId, sealRaw } from "../id-seal";
import { vaultAvailable } from "@/lib/hire/services/vault-cipher";

/**
 * Seals the Aadhaar, PAN and account numbers already stored in plain text —
 * in the three columns and in the identity cells of the sheet's `raw` snapshot
 * (HRMS PRD §2, §15). `npm run jobs -- hrms-seal-ids --dry-run` first.
 *
 * IDEMPOTENT: a value already sealed is left alone, so it can be run again
 * and a second pass writes nothing. It never prints a number — only counts —
 * and it refuses to run where nothing could seal them, since that would be a
 * report of success over unchanged data.
 */
export type SealReport = { employees: number; columns: number; rawCells: number; dryRun: boolean };

export async function sealStoredIds(opts: { dryRun?: boolean } = {}): Promise<SealReport> {
  if (!vaultAvailable()) throw new Error("This deployment has no app signing secret, so there is nothing to seal the numbers with.");
  const dryRun = !!opts.dryRun;
  const report: SealReport = { employees: 0, columns: 0, rawCells: 0, dryRun };
  let after = "";
  for (;;) {
    const page = await db
      .select({ id: employees.id, aadhaar: employees.aadhaarNumber, pan: employees.panNumber, account: employees.accountNumber, raw: employees.raw })
      .from(employees)
      .where(after ? sql`${employees.id} > ${after}` : undefined)
      .orderBy(employees.id)
      .limit(200);
    if (!page.length) break;
    after = page[page.length - 1].id;
    for (const r of page) {
      const set: Partial<typeof employees.$inferInsert> = {};
      let cols = 0;
      if (r.aadhaar && !isSealed(r.aadhaar)) (set.aadhaarNumber = sealId(r.aadhaar)), cols++;
      if (r.pan && !isSealed(r.pan)) (set.panNumber = sealId(r.pan)), cols++;
      if (r.account && !isSealed(r.account)) (set.accountNumber = sealId(r.account)), cols++;
      const sealedRaw = sealRaw((r.raw ?? {}) as Record<string, string>);
      const cells = Object.keys(sealedRaw).filter((k) => sealedRaw[k] !== (r.raw as Record<string, string> | null)?.[k]).length;
      if (cells) set.raw = sealedRaw;
      if (!cols && !cells) continue;
      report.employees++;
      report.columns += cols;
      report.rawCells += cells;
      if (!dryRun) await db.update(employees).set(set).where(eq(employees.id, r.id));
    }
  }
  return report;
}

export const sealReportLine = (r: SealReport) =>
  `${r.dryRun ? "dry run — would seal" : "sealed"} ${r.columns} column values and ${r.rawCells} sheet cells on ${r.employees} employees. Nothing was printed or exported.`;
