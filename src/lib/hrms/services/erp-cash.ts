import "server-only";
import { inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { erpAdvances, users } from "@/db/schema";
import { advanceRows } from "@/lib/erp/money";
import { cashInHandOf } from "@/lib/erp/cash-people";

/* ---------------------------------------------------------------------------
 * CASH THE ERP HANDED A PERSON TO SPEND FOR THE COMPANY, read where HRMS looks
 * at what a person holds or owes (HRMS PRD §10, §11).
 *
 * An ERP cash advance is NOT a salary advance: it is a float the person
 * accounts for with bills, and it is never recovered from their pay. So it is
 * not in the salary-advance cap or its ledger arithmetic — counting it would
 * stop somebody asking for a salary advance because they hold petty cash — but
 * it is shown beside them, and a leaver with one still open cannot be settled
 * until it is accounted for in the ERP. What it costs is read from the ERP's
 * own position (`advanceRows`), never recomputed here.
 * ------------------------------------------------------------------------- */

export type CashHeld = { id: string; label: string; paise: number; billsWaiting: boolean; /** An open advance, or company cash in their own name on Petty Cash. */ kind: "advance" | "hand" };

/** Company cash by employee: open ERP cash advances, with what no approved bill or return yet accounts for, and cash in their own name. */
export async function cashHeldBy(employeeIds: string[]): Promise<Map<string, CashHeld[]>> {
  const out = new Map<string, CashHeld[]>();
  if (!employeeIds.length) return out;
  /* By employee, or by the account that belongs to them — older rows carry one and not the other. */
  const rows = await advanceRows(
    sql`a.status = 'open' and (a.employee_id in ${employeeIds} or a.user_id in (select u.id from users u where u.employee_id in ${employeeIds}))`,
  );
  const [heads, accounts] = await Promise.all([
    rows.length ? db.select({ id: erpAdvances.id, employeeId: erpAdvances.employeeId }).from(erpAdvances).where(inArray(erpAdvances.id, rows.map((r) => r.id))) : Promise.resolve([]),
    db.select({ id: users.id, employeeId: users.employeeId }).from(users).where(inArray(users.employeeId, employeeIds)),
  ]);
  const byAdvance = new Map(heads.map((h) => [h.id, h.employeeId]));
  const byUser = new Map(accounts.map((a) => [a.id, a.employeeId]));
  for (const r of rows) {
    const emp = byAdvance.get(r.id) ?? (r.userId ? byUser.get(r.userId) : null);
    if (!emp) continue;
    const list = out.get(emp) ?? [];
    list.push({ id: r.id, label: r.label, paise: Math.max(0, r.position.settleAmount), billsWaiting: r.position.toReview > 0, kind: "advance" });
    out.set(emp, list);
  }
  /* Cash in their own name: a receipt or a withdrawal they hold, or cash somebody gave them. */
  for (const [userId, paise] of await cashInHandOf(accounts.map((a) => a.id))) {
    const emp = byUser.get(userId);
    if (!emp || paise <= 0) continue;
    out.set(emp, [...(out.get(emp) ?? []), { id: `hand:${userId}`, label: "Cash in hand", paise, billsWaiting: false, kind: "hand" }]);
  }
  return out;
}

export const cashTotal = (list: CashHeld[] | undefined) => (list ?? []).reduce((a, c) => a + c.paise, 0);
