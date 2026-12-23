import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsSalesImports, salesPerformance, users } from "@/db/schema";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import { has, type HrmsContext } from "../access";
import { hrmsAudit, hrmsId } from "../server";
import { nextMonth } from "../engines/statutory";

/* ---------------------------------------------------------------------------
 * THE FIELD APP'S FIGURES, IMPORTED (HRMS PRD §7, §8.3, AC4). The Salesman App
 * already works out a person's final monthly score and the kilometres he rode;
 * HRMS reads them and does not recompute either. Each row keeps the id of the
 * row it came from, so an import run again updates what changed and never adds
 * a second line — and a kilometre figure HR verified lapses if the field app
 * changes it afterwards, because HR verified THAT number.
 *
 *  - score: `sales_performance` — one row a person a month; the total is its
 *    own basis-point score. Source id: that row's id.
 *  - km: the kilometres the policy engine chose to pay on
 *    (`mbos_travel_legs.chosen_metres`), per expense day, leaving out the legs
 *    the field app marks as movement rather than a claim — a meter day is
 *    priced by its two readings, and counting its visits as well would pay the
 *    same ride twice. Source id: the expense day's id.
 * ------------------------------------------------------------------------- */

const NEEDS = "Importing from the field app is HR’s: it needs the HR power";
const r2 = (n: number) => Math.round(n * 100) / 100;

/** JSON with its keys in a fixed order: Postgres hands a jsonb back in ITS key order, so two equal objects must not compare as different. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, val) => (val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : val));

export type ImportReport = { month: string; created: number; updated: number; unchanged: number; unmatched: string[] };

type Incoming = { employeeId: string; kind: "score" | "km"; month: string; sourceId: string; value: number; detail: Record<string, unknown>; sourceUpdatedAt: Date | null };

export async function importFromFieldApp(ctx: HrmsContext, month: string): Promise<Result<ImportReport>> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  if (!/^\d{4}-\d{2}$/.test(month)) return fieldErr("month", "Enter a month like 2026-11");
  const from = `${month}-01`;
  const to = `${nextMonth(month)}-01`;

  /* The field app's people, mapped to HRMS employees by the account's own link. */
  const accounts = await db.select({ id: users.id, name: users.name, employeeId: users.employeeId }).from(users).where(sql`${users.employeeId} is not null or ${users.id} in (select user_id from sales_performance where period = ${month}) or ${users.id} in (select user_id from mbos_expense_days where day >= ${from} and day < ${to})`);
  const empOf = new Map(accounts.filter((a) => a.employeeId).map((a) => [a.id, a.employeeId as string]));
  const nameOf = new Map(accounts.map((a) => [a.id, a.name]));
  const valid = empOf.size ? new Set((await db.select({ id: employees.id }).from(employees).where(inArray(employees.id, [...empOf.values()]))).map((e) => e.id)) : new Set<string>();

  const incoming: Incoming[] = [];
  const unmatched = new Set<string>();
  const take = (userId: string) => {
    const e = empOf.get(userId);
    if (e && valid.has(e)) return e;
    unmatched.add(nameOf.get(userId) ?? userId);
    return null;
  };

  const scores = await db.select().from(salesPerformance).where(eq(salesPerformance.period, month));
  for (const s of scores) {
    const e = take(s.userId);
    if (!e) continue;
    incoming.push({
      employeeId: e,
      kind: "score",
      month,
      sourceId: s.id,
      value: r2(s.totalScoreBp / 100),
      detail: { revenueBp: s.revenueAchievementBp, volumeBp: s.volumeAchievementBp, mixBp: s.mixAchievementBp, newCustomerBp: s.newCustomerAchievementBp, collectionBp: s.collectionAchievementBp, activityBp: s.activityAchievementBp, computedAt: s.computedAt.toISOString() },
      sourceUpdatedAt: s.computedAt,
    });
  }

  const legs = (await db.execute(sql`
    select d.id as "dayId", d.user_id as "userId", d.day::text as day,
           coalesce(sum(l.chosen_metres) filter (where not l.claim_excluded), 0)::float8 as metres,
           count(*) filter (where not l.claim_excluded)::int as legs, max(l.updated_at) as "updatedAt"
      from mbos_expense_days d
      join mbos_travel_legs l on l.expense_day_id = d.id
     where d.day >= ${from} and d.day < ${to}
     group by d.id, d.user_id, d.day`)) as unknown as { dayId: string; userId: string; day: string; metres: number; legs: number; updatedAt: Date | string | null }[];
  for (const d of legs) {
    if (!d.metres) continue;
    const e = take(d.userId);
    if (!e) continue;
    incoming.push({ employeeId: e, kind: "km", month, sourceId: d.dayId, value: r2(d.metres / 1000), detail: { day: d.day, legs: d.legs }, sourceUpdatedAt: d.updatedAt ? new Date(d.updatedAt) : null });
  }

  const have = incoming.length ? await db.select().from(hrmsSalesImports).where(and(eq(hrmsSalesImports.source, "mbos"), inArray(hrmsSalesImports.sourceId, incoming.map((i) => i.sourceId)))) : [];
  const byKey = new Map(have.map((h) => [`${h.kind}|${h.sourceId}`, h]));
  const report: ImportReport = { month, created: 0, updated: 0, unchanged: 0, unmatched: [...unmatched].sort() };
  for (const i of incoming) {
    const old = byKey.get(`${i.kind}|${i.sourceId}`);
    if (!old) {
      await db.insert(hrmsSalesImports).values({ id: hrmsId("hsim"), employeeId: i.employeeId, kind: i.kind, month: i.month, sourceId: i.sourceId, value: i.value, detail: i.detail, sourceUpdatedAt: i.sourceUpdatedAt });
      report.created += 1;
      continue;
    }
    if (old.value === i.value && old.employeeId === i.employeeId && canonical(old.detail) === canonical(i.detail)) {
      report.unchanged += 1;
      continue;
    }
    /* A figure HR verified is no longer the figure: the verification goes with it. */
    const lapse = old.value !== i.value ? { verifiedById: null, verifiedByName: null, verifiedAt: null, verifiedValue: null } : {};
    await db.update(hrmsSalesImports).set({ employeeId: i.employeeId, month: i.month, value: i.value, detail: i.detail, sourceUpdatedAt: i.sourceUpdatedAt, importedAt: new Date(), ...lapse }).where(eq(hrmsSalesImports.id, old.id));
    report.updated += 1;
  }
  await hrmsAudit(ctx, "hrms.salesImport.run", "hrms_sales_imports", null, null, { month, created: report.created, updated: report.updated, unchanged: report.unchanged, unmatched: report.unmatched.length });
  return ok(report);
}

export const reportLine = (r: ImportReport) =>
  `${r.month}: ${r.created} new, ${r.updated} changed, ${r.unchanged} already there.${r.unmatched.length ? ` ${r.unmatched.length} in the field app have no employee record linked: ${r.unmatched.join(", ")}.` : ""}`;

/** HR checks the month's kilometres for one person against what the field app reports, and signs them off. */
export async function verifyKm(ctx: HrmsContext, employeeId: string, month: string): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  const rows = await db.select().from(hrmsSalesImports).where(and(eq(hrmsSalesImports.employeeId, employeeId), eq(hrmsSalesImports.month, month), eq(hrmsSalesImports.kind, "km")));
  if (!rows.length) return err("There are no imported kilometres for them that month.", "rule_violation");
  if (employeeId === ctx.employee?.id) return err("Your own kilometres are verified by someone else.", "not_permitted");
  const done = await db
    .update(hrmsSalesImports)
    .set({ verifiedById: ctx.user.id, verifiedByName: ctx.user.name, verifiedAt: new Date(), verifiedValue: sql`${hrmsSalesImports.value}` })
    .where(and(eq(hrmsSalesImports.employeeId, employeeId), eq(hrmsSalesImports.month, month), eq(hrmsSalesImports.kind, "km")))
    .returning({ id: hrmsSalesImports.id });
  await hrmsAudit(ctx, "hrms.salesImport.verify", "employees", employeeId, null, { month, days: done.length });
  return okVoid(`${done.length} day${done.length === 1 ? "" : "s"} of kilometres verified`);
}

export async function importsFor(months?: string[]) {
  return months?.length ? db.select().from(hrmsSalesImports).where(inArray(hrmsSalesImports.month, months)) : db.select().from(hrmsSalesImports);
}
