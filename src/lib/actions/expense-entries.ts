"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, auditLog, employees, expenseAssignments, expenseEntries, expenseSubcategories, type User } from "@/db/schema";
import { listUserApps } from "@/lib/access";
import { requireCapability } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { entryLabel, EXPENSE_AREAS, expenseProblems, type ExpenseInput } from "@/lib/engines/expense-entries";
import { money } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { canSeeExpense, expenseDesk, expenseRules, myExpensesLink, similarExpenses } from "@/lib/services/expense-entry-service";
import { inDepartment, lockRefusal } from "@/lib/services/expense-matching-service";
import { expenseCompanyOfTally } from "@/lib/engines/expense-matching";

/* ---------------------------------------------------------------------------
 * THE COMMON EXPENSE, WRITTEN. Anybody who holds an app enters what they
 * spent; only they correct or cancel it; only the Accounts desk sends it back.
 * Nothing here moves money. See docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Who = { id: string; role?: User["role"] | null; app?: string | null };

async function audit(tx: Tx, who: Who, action: string, id: string, before: unknown, after: unknown) {
  await tx.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: who.id,
    actorRole: who.role ?? null,
    actorApp: (who.app ?? null) as (typeof auditLog.$inferInsert)["actorApp"],
    action,
    entityType: "expense_entry",
    entityId: id,
    beforeState: before,
    afterState: after,
  });
}

function refresh() {
  try {
    revalidatePath("/accounts/expenses");
  } catch {
    /* no request context */
  }
}

/** New (`id` null) or a correction by whoever entered it. A correction of one sent back submits it again. */
export async function saveExpense(id: string | null, x: ExpenseInput): Promise<Result<{ id: string }>> {
  try {
    const user = await requireUser();
    if (!(await listUserApps(user.id)).length) return err("No app is on your account.", "not_permitted");
    if (!x.requestKey) return err("Close the form and open it again.");

    const [already] = await db.select().from(expenseEntries).where(id ? eq(expenseEntries.id, id) : eq(expenseEntries.requestKey, x.requestKey));
    if (id && (!already || already.enteredById !== user.id)) return err("Only the person who entered an expense can change it.", "not_permitted");
    if (!id && already) return already.enteredById === user.id ? ok({ id: already.id }, `${entryLabel(already.entryNo)} saved`) : err("Close the form and open it again.");

    const sub = (await expenseRules(true)).find((r) => r.code === x.subcategory);
    /* A category switched off stays on an expense that already had it. */
    const usable = sub && (sub.active || already?.subcategoryCode === sub.code) ? sub : undefined;
    const sent = [...new Set(x.files)].slice(0, 10);
    const [mine, [held]] = await Promise.all([
      sent.length ? db.select({ id: attachments.id }).from(attachments).where(and(inArray(attachments.id, sent), isNull(attachments.parentId), eq(attachments.uploadedById, user.id))) : [],
      db.select({ n: sql<number>`count(*)::int` }).from(attachments).where(and(eq(attachments.parentType, "expense_entry"), eq(attachments.parentId, id ?? ""), eq(attachments.status, "available"))),
    ]);
    const problems = expenseProblems(x, usable, await today(), mine.length + Number(held?.n ?? 0));
    if (problems.length) return { ok: false, error: problems[0].message, code: "validation", fieldErrors: problems };
    if (id) {
      const locked = await lockRefusal(id, { amountPaise: x.amountPaise!, company: x.company });
      if (locked) return err(locked, "conflict");
    }
    let assignment: typeof expenseAssignments.$inferSelect | undefined;
    if (!id && x.assignmentId) {
      [assignment] = await db.select().from(expenseAssignments).where(eq(expenseAssignments.id, x.assignmentId));
      if (!assignment || assignment.status !== "pending") return err("Somebody already answered that payment. Close the form and look again.", "conflict");
      if (!(await inDepartment(user.id, assignment.department))) return err(`That payment was given to ${assignment.department}.`, "not_permitted");
      if (expenseCompanyOfTally(assignment.tallyCompany) !== x.company) return err("That payment was made by the other company. Choose its company.", "validation");
    }
    if (x.forEmployeeId && !(await db.select({ id: employees.id }).from(employees).where(eq(employees.id, x.forEmployeeId))).length) return err("That person is not in HRMS.", "not_found");

    const text = (s: string) => s.trim() || null;
    const values = {
      expenseDate: x.date,
      company: x.company,
      department: text(x.department ?? ""),
      subcategoryCode: x.subcategory,
      amountPaise: x.amountPaise!,
      description: text(x.description),
      payee: text(x.payee),
      forEmployeeId: x.forEmployeeId || null,
      billNo: text(x.billNo),
      paidBy: x.paidBy,
      paymentReference: x.paidBy === "unpaid" ? null : text(x.reference),
      separateFromSimilar: x.separate,
    };
    if (!x.separate) {
      const similar = await similarExpenses({ id, date: values.expenseDate, amountPaise: values.amountPaise, billNo: values.billNo });
      if (similar.length) return { ok: false, code: "duplicate", error: `The same amount on the same day is already entered: ${similar.join("; ")}.`, detail: similar };
    }

    const saved = await db.transaction(async (tx) => {
      let row: typeof expenseEntries.$inferSelect;
      if (id) {
        const [now] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, id)).for("update");
        if (now.status === "cancelled") return null;
        [row] = await tx.update(expenseEntries).set({ ...values, status: "submitted", statusReason: null, statusById: null, statusAt: null, updatedAt: new Date() }).where(eq(expenseEntries.id, id)).returning();
        const changed = (Object.keys(values) as Array<keyof typeof values>).filter((k) => now[k] !== values[k]);
        await audit(tx, user, "expense.correct", id, Object.fromEntries(changed.map((k) => [k, now[k]])), { no: row.entryNo, ...Object.fromEntries(changed.map((k) => [k, values[k]])) });
      } else {
        const [made] = await tx.insert(expenseEntries).values({ id: `exp_${randomUUID().slice(0, 12)}`, requestKey: x.requestKey, enteredById: user.id, ...values }).onConflictDoNothing({ target: expenseEntries.requestKey }).returning();
        /* The same press arriving twice at once: the other one saved it. */
        if (!made) return (await tx.select().from(expenseEntries).where(and(eq(expenseEntries.requestKey, x.requestKey), eq(expenseEntries.enteredById, user.id))))[0] ?? null;
        row = made;
        await audit(tx, user, "expense.enter", row.id, null, { no: row.entryNo, ...values });
        if (assignment) {
          const [taken] = await tx
            .update(expenseAssignments)
            .set({ status: "submitted", expenseId: row.id, answeredById: user.id, answeredAt: new Date() })
            .where(and(eq(expenseAssignments.id, assignment.id), eq(expenseAssignments.status, "pending")))
            .returning({ id: expenseAssignments.id });
          /* Somebody else in the department answered it a moment ago: nothing of this save stands. */
          if (!taken) throw new Error("ASSIGNMENT_TAKEN");
        }
      }
      if (mine.length)
        await tx
          .update(attachments)
          .set({ parentType: "expense_entry", parentId: row.id, updatedAt: new Date() })
          .where(and(inArray(attachments.id, mine.map((m) => m.id)), isNull(attachments.parentId), eq(attachments.uploadedById, user.id)));
      return row;
    });
    if (!saved) return err("This expense was cancelled. Enter it again if it is still right.", "conflict");
    refresh();
    return ok({ id: saved.id }, `${entryLabel(saved.entryNo)} saved`);
  } catch (e) {
    if (e instanceof Error && e.message === "ASSIGNMENT_TAKEN") return err("Somebody in your department answered that payment a moment ago. Close the form and look again.", "conflict");
    return fromThrown(e);
  }
}

/** Moves an expense that is not cancelled to `status`, with its reason. Null: already cancelled. */
async function move(who: Who, id: string, status: "returned" | "cancelled", action: string, reason: string) {
  const row = await db.transaction(async (tx) => {
    const [now] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, id)).for("update");
    if (!now || now.status === "cancelled") return null;
    await tx.update(expenseEntries).set({ status, statusReason: reason, statusById: who.id, statusAt: new Date(), updatedAt: new Date() }).where(eq(expenseEntries.id, id));
    await audit(tx, who, action, id, { status: now.status }, { no: now.entryNo, amountPaise: now.amountPaise, reason });
    return now;
  });
  refresh();
  return row;
}

export async function cancelExpense(id: string, reason: string): Promise<Result> {
  try {
    const user = await requireUser();
    if (reason.trim().length < 3) return err("Say why it is cancelled.");
    const [e] = await db.select({ by: expenseEntries.enteredById }).from(expenseEntries).where(eq(expenseEntries.id, id));
    if (e?.by !== user.id) return err("Only the person who entered an expense can cancel it.", "not_permitted");
    const locked = await lockRefusal(id, { cancelling: true });
    if (locked) return err(locked, "conflict");
    const row = await move(user, id, "cancelled", "expense.cancel", reason.trim());
    return row ? ok(undefined, `${entryLabel(row.entryNo)} cancelled`) : err("It is already cancelled.", "conflict");
  } catch (e) {
    return fromThrown(e);
  }
}

/** The Accounts desk sends one back to whoever entered it, who is told why. */
export async function returnExpense(id: string, reason: string): Promise<Result> {
  try {
    const ctx = await requireCapability("payment.record");
    if (!(await expenseDesk(ctx.user)).mayReturn || !(await canSeeExpense(ctx.user, id))) return err("Expenses are not on your account.", "not_permitted");
    if (reason.trim().length < 3) return err("Say what has to be corrected.");
    const locked = await lockRefusal(id);
    if (locked) return err(locked, "conflict");
    const row = await move({ id: ctx.user.id, role: ctx.authorisedBy, app: ctx.authorisedIn }, id, "returned", "expense.return", reason.trim());
    if (!row) return err("It is cancelled.", "conflict");
    const href = await myExpensesLink(row.enteredById, id);
    await notifyEvent("orders.expense.returned", {
      to: { enterer: row.enteredById },
      message: {
        kind: "warn",
        title: `Correct your expense ${entryLabel(row.entryNo)}`,
        body: `${money(row.amountPaise)}. ${reason.trim()}`,
        ...(href ? { href } : { general: true as const }),
      },
      actorId: ctx.user.id,
    });
    return ok(undefined, `${entryLabel(row.entryNo)} sent back`);
  } catch (e) {
    return fromThrown(e);
  }
}

export type SubcategoryRuleInput = { departments: string[]; billRequired: boolean; descriptionRequired: boolean; active: boolean };

/** Accounts → Expenses → Categories: who may use one, and what it asks for. Expenses already entered are not re-judged. */
export async function setExpenseRule(code: string, r: SubcategoryRuleInput): Promise<Result> {
  try {
    const ctx = await requireCapability("payment.confirm");
    if (!(await expenseDesk(ctx.user)).maySetUp) return err("Expenses are not on your account.", "not_permitted");
    const departments = Object.keys(EXPENSE_AREAS).filter((a) => r.departments.includes(a));
    if (!departments.length) return err("Choose at least one department, or switch it off.");
    const set = { departments, billRequired: !!r.billRequired, descriptionRequired: !!r.descriptionRequired, active: !!r.active };
    const done = await db.transaction(async (tx) => {
      const [was] = await tx.select().from(expenseSubcategories).where(eq(expenseSubcategories.code, code)).for("update");
      if (!was) return null;
      await tx.update(expenseSubcategories).set(set).where(eq(expenseSubcategories.code, code));
      await tx.insert(auditLog).values({
        id: `aud_${randomUUID().slice(0, 12)}`,
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "expense.category.rule",
        entityType: "expense_subcategory",
        entityId: code,
        beforeState: { departments: was.departments, billRequired: was.billRequired, descriptionRequired: was.descriptionRequired, active: was.active },
        afterState: { name: was.name, ...set },
      });
      return was;
    });
    refresh();
    return done ? ok(undefined, `${done.name} saved`) : err("That category is not there.", "not_found");
  } catch (e) {
    return fromThrown(e);
  }
}
