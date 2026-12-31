import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { expenseConflictMessages, expenseConflicts, type ExpenseConflict } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { escalateDue } from "@/lib/engines/expense-ai";
import { money } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { adminIds } from "@/lib/services/accounts-sla-service";
import { myExpensesHome } from "@/lib/services/expense-entry-service";
import { expenseAccountsIds } from "@/lib/services/regular-bills-service";

/* Telling people about an expense conflict, and the hourly step that takes one
   nobody settled to the founders. Not a "use server" file: neither is a door. */

export const conflictLink = {
  accounts: (id: string) => `/accounts/expenses?tab=conflicts&c=${id}`,
  founders: (id: string) => `/hq/expenses?c=${id}`,
  person: async (userId: string, id: string) => {
    const home = await myExpensesHome(userId);
    return home ? `${home}?c=${id}` : null;
  },
};

/** Whoever it is with now, told what was said. */
export async function tellConflict(c: Pick<ExpenseConflict, "id" | "withWho" | "assigneeId" | "amountPaise" | "title">, title: string, body: string, actorId: string | null) {
  const said = { kind: "warn" as const, title, body: `${c.title}. ${body}`.slice(0, 600) };
  if (c.withWho === "person") {
    if (!c.assigneeId || c.assigneeId === actorId) return;
    const href = await conflictLink.person(c.assigneeId, c.id);
    await notifyEvent("orders.expense.conflict", { to: { person: c.assigneeId }, message: { ...said, ...(href ? { href } : { general: true as const }) }, actorId });
  } else if (c.withWho === "founders") {
    await notifyEvent("orders.expense.conflict", { to: { founders: (await adminIds()).filter((id) => id !== actorId) }, message: { ...said, href: conflictLink.founders(c.id) }, actorId });
  } else await notifyEvent("orders.expense.conflict", { to: { accounts: (await expenseAccountsIds()).filter((id) => id !== actorId) }, message: { ...said, href: conflictLink.accounts(c.id) }, actorId });
}

/** Conflicts that waited past `expenses.conflictEscalateDays`: to the founders, once. */
export async function escalateConflicts(now: Date): Promise<number> {
  const days = (await getConfig())["expenses.conflictEscalateDays"];
  const open = await db.select().from(expenseConflicts).where(eq(expenseConflicts.status, "open"));
  let n = 0;
  for (const c of open.filter((x) => escalateDue(x, now, days))) {
    const [moved] = await db
      .update(expenseConflicts)
      .set({ withWho: "founders", assigneeId: null, withSince: now, escalatedAt: now })
      .where(and(eq(expenseConflicts.id, c.id), eq(expenseConflicts.status, "open"), eq(expenseConflicts.withWho, c.withWho)))
      .returning();
    if (!moved) continue;
    const why = `Not settled in ${days} day${days === 1 ? "" : "s"}, so it went to the founders.`;
    await db.insert(expenseConflictMessages).values({ id: `ecm_${randomUUID().slice(0, 12)}`, conflictId: c.id, kind: "event", body: why, at: now });
    await tellConflict(moved, `${money(c.amountPaise)}: a conflict nobody settled`, why, null);
    n++;
  }
  return n;
}
