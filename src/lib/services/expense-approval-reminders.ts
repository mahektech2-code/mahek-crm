import "server-only";
import { and, eq, isNull, or, lte } from "drizzle-orm";
import { db } from "@/db";
import { expenseApprovals } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { entryLabel } from "@/lib/engines/expense-entries";
import { money } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { myExpensesHome } from "@/lib/services/expense-entry-service";
import { adminApproverIds, approvalsToRemind, platformAdminIds } from "@/lib/services/expense-limits-service";

/**
 * Requests still waiting past `expenses.approvalReminderHours` remind whoever
 * can approve them, then again each interval until decided. A request routed
 * to nobody reminds the Admin-level approvers. Each reminder is claimed by
 * moving `reminded_at` first, so two runs at once remind once.
 */
export async function remindExpenseApprovals(now: Date): Promise<number> {
  const hours = (await getConfig())["expenses.approvalReminderHours"];
  const due = await approvalsToRemind(hours, now);
  if (!due.length) return 0;
  const [admins, platform] = await Promise.all([adminApproverIds(), platformAdminIds()]);
  const cutoff = new Date(now.getTime() - hours * 3_600_000);
  let n = 0;
  for (const { a, no } of due) {
    const [claimed] = await db
      .update(expenseApprovals)
      .set({ remindedAt: now })
      .where(and(eq(expenseApprovals.id, a.id), eq(expenseApprovals.status, "pending"), or(isNull(expenseApprovals.remindedAt), lte(expenseApprovals.remindedAt, cutoff))))
      .returning({ id: expenseApprovals.id });
    if (!claimed) continue;
    const who = (a.approverIds.length ? a.approverIds : a.kind === "adjustment" ? platform : admins).filter((id) => id !== a.requestedById);
    const to = await Promise.all(
      who.map(async (userId) => {
        const href = await myExpensesHome(userId);
        return { userId, kind: "warn" as const, title: `Still waiting: ${money(a.extraPaise)} on ${entryLabel(no ?? 0)}`, body: a.reason, ...(href ? { href } : { general: true as const }) };
      }),
    );
    if (to.length) await notifyEvent("orders.expense.approvalReminder", { to: { approvers: to }, message: { title: "", body: "", general: true } });
    n++;
  }
  return n;
}
