"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, expenseApprovals, expenseCategories, expenseEntries, expenseLimitExtensions, expenseLimits, type User } from "@/db/schema";
import { isPlatformAdmin } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { entryLabel } from "@/lib/engines/expense-entries";
import { addMonths, firstDay, type Month } from "@/lib/engines/expense-limits";
import { hrmsDepartments } from "@/lib/erp/money";
import { money } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { expenseDesk, myExpensesLink } from "@/lib/services/expense-entry-service";
import { adminApproverIds, mayDecide } from "@/lib/services/expense-limits-service";

/* ---------------------------------------------------------------------------
 * MONTHLY LIMITS AND SPEND APPROVALS, WRITTEN. docs/agents/expenses.md,
 * "Limits and approvals". A limit is never edited: a new setting is a new
 * row from a month on. A request is decided once.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function audit(tx: Tx, user: { id: string; role?: User["role"] | null }, action: string, entityType: string, id: string, before: unknown, after: unknown) {
  await tx.insert(auditLog).values({ id: `aud_${randomUUID().slice(0, 12)}`, actorId: user.id, actorRole: user.role ?? null, action, entityType, entityId: id, beforeState: before, afterState: after });
}

function refresh() {
  try {
    revalidatePath("/accounts/expenses");
  } catch {
    /* no request context */
  }
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Who sets limits: Accounts who set the expense rules, and platform administrators. */
async function limitSetter(): Promise<User | null> {
  const user = await requireUser();
  return (await isPlatformAdmin(user)) || (await expenseDesk(user)).maySetUp ? user : null;
}

async function departmentNamed(d: string): Promise<string | null> {
  return (await hrmsDepartments()).find((x) => x.trim().toLowerCase() === d.trim().toLowerCase()) ?? null;
}

export type LimitInput = {
  department: string;
  /** Null: the department as a whole. */
  categoryCode: string | null;
  /** Null: no limit. */
  amountPaise: number | null;
  carryForward: boolean;
  carryMonths: number;
  /** "YYYY-MM": the month it applies from. */
  month: Month;
  reason: string;
};

/** Sets a limit from a month on. A change keeps the old setting, and says why. */
export async function setLimit(x: LimitInput): Promise<Result> {
  try {
    const user = await limitSetter();
    if (!user) return err("Only Accounts or an administrator sets spending limits.", "not_permitted");
    const department = await departmentNamed(x.department);
    if (!department) return err("Choose a department from HRMS.", "validation");
    if (!MONTH.test(x.month)) return err("Choose the month it starts.", "validation");
    if (x.amountPaise !== null && (!Number.isInteger(x.amountPaise) || x.amountPaise < 0)) return err("Enter the monthly amount, or choose no limit.", "validation");
    const months = Math.trunc(x.carryMonths);
    if (x.carryForward && (months < 1 || months > 24)) return err("Keep unused amounts for 1 to 24 months.", "validation");
    if (x.categoryCode && !(await db.select({ c: expenseCategories.code }).from(expenseCategories).where(eq(expenseCategories.code, x.categoryCode))).length) return err("That category is not there.", "not_found");
    const scope = and(sql`lower(trim(${expenseLimits.department})) = ${department.toLowerCase()}`, x.categoryCode ? eq(expenseLimits.categoryCode, x.categoryCode) : sql`${expenseLimits.categoryCode} is null`);
    const [had] = await db.select().from(expenseLimits).where(scope).limit(1);
    if (had && x.reason.trim().length < 3) return err("Say why the limit changes.", "validation");
    const id = `elm_${randomUUID().slice(0, 12)}`;
    await db.transaction(async (tx) => {
      const values = { id, department, categoryCode: x.categoryCode, amountPaise: x.amountPaise, carryForward: x.carryForward, carryMonths: x.carryForward ? months : 1, effectiveFrom: firstDay(x.month), reason: x.reason.trim() || null, setById: user.id };
      await tx.insert(expenseLimits).values(values);
      await audit(tx, user, "expense.limit.set", "expense_limit", id, null, { department, categoryCode: x.categoryCode, amountPaise: x.amountPaise, carryForward: values.carryForward, carryMonths: values.carryMonths, from: x.month, reason: values.reason });
    });
    refresh();
    return ok(undefined, "Limit saved");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Keeps an amount left unused in `fromMonth` usable to the end of `toMonth`. */
export async function extendCarry(x: { department: string; categoryCode: string | null; fromMonth: Month; toMonth: Month; reason: string }): Promise<Result> {
  try {
    const user = await limitSetter();
    if (!user) return err("Only Accounts or an administrator extends a limit.", "not_permitted");
    const department = await departmentNamed(x.department);
    if (!department) return err("Choose a department from HRMS.", "validation");
    if (!MONTH.test(x.fromMonth) || !MONTH.test(x.toMonth) || x.toMonth <= x.fromMonth) return err("Choose a month after the one it was left in.", "validation");
    if (x.toMonth > addMonths(x.fromMonth, 24)) return err("At most two years.", "validation");
    if (x.reason.trim().length < 3) return err("Say why it is kept longer.", "validation");
    const id = `elx_${randomUUID().slice(0, 12)}`;
    await db.transaction(async (tx) => {
      await tx.insert(expenseLimitExtensions).values({ id, department, categoryCode: x.categoryCode, fromMonth: firstDay(x.fromMonth), expiresMonth: firstDay(x.toMonth), reason: x.reason.trim(), setById: user.id });
      await audit(tx, user, "expense.limit.extend", "expense_limit", id, null, { department, categoryCode: x.categoryCode, from: x.fromMonth, until: x.toMonth, reason: x.reason.trim() });
    });
    refresh();
    return ok(undefined, "Kept longer");
  } catch (e) {
    return fromThrown(e);
  }
}

export type Decision = "approve" | "reject" | "correction";

/**
 * Approve, refuse, or send back to correct, the extra amount of a spend past
 * its limits. Approving says it may be spent; it never says it was paid —
 * Accounts still match the payment. Refusing and sending back need a reason.
 * Sending back returns the expense to whoever entered it, who corrects the
 * same one and is measured again.
 */
export async function decideApproval(id: string, decision: Decision, reason: string): Promise<Result> {
  try {
    const user = await requireUser();
    if (!["approve", "reject", "correction"].includes(decision)) return err("Choose a decision.");
    const why = reason.trim();
    if (decision !== "approve" && why.length < 3) return err(decision === "reject" ? "Say why it is refused." : "Say what to correct.");
    const [a] = await db.select().from(expenseApprovals).where(eq(expenseApprovals.id, id));
    if (!a || a.kind !== "spend") return err("That request is not there.", "not_found");
    if (a.requestedById === user.id) return err("Nobody approves their own expense.", "not_permitted");
    if (!(await mayDecide(user, a, await adminApproverIds()))) return err("This request is not yours to decide.", "not_permitted");
    const status = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "correction";
    const done = await db.transaction(async (tx) => {
      const [now] = await tx.select().from(expenseApprovals).where(eq(expenseApprovals.id, id)).for("update");
      if (now.status !== "pending") return null;
      await tx.update(expenseApprovals).set({ status, decidedById: user.id, decidedAt: new Date(), decisionReason: why || null }).where(eq(expenseApprovals.id, id));
      const [e] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, a.expenseId)).for("update");
      if (status === "correction" && e.status === "submitted")
        await tx.update(expenseEntries).set({ status: "returned", statusReason: why, statusById: user.id, statusAt: new Date(), updatedAt: new Date() }).where(eq(expenseEntries.id, e.id));
      await audit(tx, user, `expense.approval.${decision}`, "expense_entry", e.id, { status: "pending" }, { no: e.entryNo, approval: id, version: now.version, extraPaise: now.extraPaise, reason: why || null });
      return e;
    });
    if (!done) return err("Somebody decided it a moment ago.", "conflict");
    const href = await myExpensesLink(done.enteredById, done.id);
    const label = entryLabel(done.entryNo);
    await notifyEvent("orders.expense.approvalDecided", {
      to: { enterer: done.enteredById },
      message: {
        kind: status === "approved" ? "success" : status === "rejected" ? "warn" : "warn",
        title: status === "approved" ? `${label}: ${money(a.extraPaise)} over the limit approved` : status === "rejected" ? `${label}: going over the limit refused` : `Correct your expense ${label}`,
        body: status === "approved" ? `By ${user.name}.${why ? ` ${why}` : ""}` : why,
        ...(href ? { href } : { general: true as const }),
      },
      actorId: user.id,
    });
    refresh();
    return ok(undefined, status === "approved" ? "Approved" : status === "rejected" ? "Refused" : "Sent back to correct");
  } catch (e) {
    return fromThrown(e);
  }
}
