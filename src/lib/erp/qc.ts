import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import type { SfgQc } from "./engines/trace";
import type { QcEvidence, TestResults } from "./engines/sfg-tests";
import type { Ex } from "./stock";

/** Every SFG lot's QC verdict. A lot missing from the map is Pending. */
export type SfgQcVerdict = { status: SfgQc; note: string | null; tests: TestResults; evidence: QcEvidence; by: string | null; at: string | null };

/**
 * The QC verdicts of these lots — every lot ever made has one, each with its
 * evidence, so a screen asks only for the lots it is drawing.
 */
export async function sfgQcMap(lots: string[], ex: Ex = db): Promise<Map<string, SfgQcVerdict>> {
  if (!lots.length) return new Map();
  const rows = (await ex.execute(sql`
    select q.lot_code as lot, q.status, q.note, q.tests, q.evidence, u.name as by, q.decided_at::text as at
      from erp_sfg_qc q left join users u on u.id = q.decided_by_id
     where q.lot_code in ${[...new Set(lots)]}
  `)) as unknown as (SfgQcVerdict & { lot: string })[];
  return new Map(rows.map((r) => [r.lot, { status: r.status, note: r.note, tests: r.tests ?? {}, evidence: (r.evidence ?? { photos: {} }) as QcEvidence, by: r.by, at: r.at }]));
}

/** The SFG product behind each of these lots, with its own Testing list. A rework lot is found through its stock entry like any other. */
export type SfgLotProduct = { id: string; name: string; testingList: string[] };
export async function sfgLotProducts(lots: string[], ex: Ex = db): Promise<Map<string, SfgLotProduct>> {
  if (!lots.length) return new Map();
  const list = [...new Set(lots)];
  const rows = (await ex.execute(sql`
    select x.lot, f.id, f.name, f.testing_list as "testingList"
      from (select lot_code as lot, formulation_id from erp_sfg_lines where lot_code in ${list}
            union select lot_code, formulation_id from erp_sfg_entries where lot_code in ${list}) x
      join product_formulations f on f.id = x.formulation_id
  `)) as unknown as (SfgLotProduct & { lot: string })[];
  return new Map(rows.map((r) => [r.lot, { id: r.id, name: r.name, testingList: r.testingList ?? [] }]));
}

export async function sfgQcOf(lot: string, ex: Ex = db): Promise<SfgQc> {
  const rows = (await ex.execute(sql`select status from erp_sfg_qc where lot_code = ${lot}`)) as unknown as { status: SfgQc }[];
  return rows[0]?.status ?? "Pending";
}

/**
 * Records a QC decision on a lot, with the Testing list's checks as answered.
 * The verdict is a row per lot, rewritten; the audit log keeps every one.
 */
export async function setSfgQc(
  ex: Ex,
  lot: string,
  status: SfgQc,
  note: string | null,
  byId: string,
  tests: TestResults = {},
  evidence: QcEvidence = { photos: {} },
): Promise<void> {
  await ex.execute(sql`
    insert into erp_sfg_qc (lot_code, status, note, tests, evidence, decided_by_id, decided_at, updated_at)
    values (${lot}, ${status}, ${note}, ${JSON.stringify(tests)}::jsonb, ${JSON.stringify(evidence)}::jsonb, ${byId}, now(), now())
    on conflict (lot_code) do update set status = excluded.status, note = excluded.note, tests = excluded.tests, evidence = excluded.evidence, decided_by_id = excluded.decided_by_id, decided_at = excluded.decided_at, updated_at = now()
  `);
}
