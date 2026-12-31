"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, auditLog, employees, expenseApprovals, expenseAssignments, expenseEntries, expenseSubcategories, type User } from "@/db/schema";
import { listUserApps } from "@/lib/access";
import { requireCapability } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { entryLabel, EXPENSE_AREAS, expenseProblems, isExpenseCompany, type ExpenseInput } from "@/lib/engines/expense-entries";
import { departmentOfUser } from "@/lib/erp/money";
import { money } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { readPaymentsSoon } from "@/lib/services/expense-ai-service";
import { canSeeExpense, expenseDesk, expenseRules, myExpensesHome, myExpensesLink, similarExpenses } from "@/lib/services/expense-entry-service";
import { inDepartment, lockRefusal, payableLine, paymentsLike, takenOfSources, tallyOutLines } from "@/lib/services/expense-matching-service";
import { expenseCompanyOfTally, parseSourceKey } from "@/lib/engines/expense-matching";
import { ledgerRoles } from "@/lib/services/tally-read-service";
import { matchPayment } from "@/lib/actions/expense-matching";
import { firstDay, type Breach, type Route } from "@/lib/engines/expense-limits";
import { breachesFor, namesOf, routeFor } from "@/lib/services/expense-limits-service";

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
  /* What AI said about the payments may no longer hold. */
  readPaymentsSoon();
  try {
    revalidatePath("/accounts/expenses");
  } catch {
    /* no request context */
  }
}

/** New (`id` null) or a correction by whoever entered it. A correction of one sent back submits it again. */
export async function saveExpense(id: string | null, x: ExpenseInput): Promise<Result<{ id: string }>> {
  return save(id, x, false);
}

/** `billLater`: Accounts entered it from a payment already in Tally, so a missing bill does not refuse it. The expense still says the bill is missing. */
async function save(id: string | null, x: ExpenseInput, billLater: boolean): Promise<Result<{ id: string }>> {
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
    const problems = expenseProblems(x, usable, await today(), billLater ? 1 : mine.length + Number(held?.n ?? 0));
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

    /* "Tally already has it: this one." Only a hint for Accounts, so one that no longer holds is dropped, not refused. */
    const said = !id && !assignment && x.paymentKey ? await payableLine(x.paymentKey, { company: x.company, amountPaise: x.amountPaise! }) : null;
    const saidFor = said ? x.department?.trim() || (await departmentOfUser(user.id)) || "No department" : null;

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

    /* THE MONTH'S LIMITS (docs/agents/expenses.md, Limits and approvals). Past
       one, the extra needs approving: the person says why first, and it goes
       up the org chart. Measured again inside the transaction, under a lock on
       the department, so two saves at once cannot both slip under it. */
    const measure = (ex?: Tx) => breachesFor({ department: values.department, subcategoryCode: values.subcategoryCode, date: values.expenseDate, amountPaise: values.amountPaise, excludeId: id }, ex);
    const overBy = async (ex?: Tx) => {
      const m = await measure(ex);
      if (!m.extraPaise || !id) return m;
      /* A correction already approved for at least this much in the same month needs nothing new. */
      const [cover] = await (ex ?? db)
        .select({ extra: expenseApprovals.extraPaise })
        .from(expenseApprovals)
        .where(and(eq(expenseApprovals.expenseId, id), eq(expenseApprovals.kind, "spend"), eq(expenseApprovals.status, "approved"), eq(expenseApprovals.month, firstDay(m.month))))
        .orderBy(desc(expenseApprovals.version))
        .limit(1);
      return cover && cover.extra >= m.extraPaise ? { ...m, extraPaise: 0, breaches: [] as Breach[] } : m;
    };
    const first = await overBy();
    let overReason = x.overLimitReason?.trim() ?? "";
    if (first.extraPaise && !overReason && id) {
      const [earlier] = await db
        .select({ reason: expenseApprovals.reason })
        .from(expenseApprovals)
        .where(and(eq(expenseApprovals.expenseId, id), eq(expenseApprovals.kind, "spend")))
        .orderBy(desc(expenseApprovals.version))
        .limit(1);
      overReason = earlier?.reason ?? "";
    }
    let route: Route | null = null;
    if (first.extraPaise) {
      route = await routeFor(user.id, first.extraPaise);
      if (overReason.length < 3) return overLimitRefusal(first, route);
    }

    let asked: { id: string; extraPaise: number; label: string } | null = null;
    const saved = await db.transaction(async (tx) => {
      let row: typeof expenseEntries.$inferSelect;
      let measured = first;
      if (values.department) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"expense-limit|" + values.department.toLowerCase()}))`);
        measured = await overBy(tx);
        if (measured.extraPaise && !route) throw new OverLimitNow(measured, await routeFor(user.id, measured.extraPaise));
      }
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
        if (said)
          await tx
            .insert(expenseAssignments)
            .values({
              id: `eas_${randomUUID().slice(0, 12)}`, tallyCompany: said.company, tallyVoucherGuid: said.voucherGuid, tallyLedgerGuid: said.ledgerGuid, amountPaise: said.absPaise, paidOn: said.date,
              department: saidFor!, status: "submitted", expenseId: row.id, answeredById: user.id, answeredAt: new Date(),
            })
            .onConflictDoNothing();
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
      /* A correction replaces whatever was still asked; a new request if it is still past a limit. */
      await tx
        .update(expenseApprovals)
        .set({ status: "superseded" })
        .where(and(eq(expenseApprovals.expenseId, row.id), eq(expenseApprovals.kind, "spend"), inArray(expenseApprovals.status, ["pending", "correction"])));
      if (measured.extraPaise && route) {
        const [{ v }] = await tx.select({ v: sql<number>`coalesce(max(${expenseApprovals.version}), 0)::int` }).from(expenseApprovals).where(eq(expenseApprovals.expenseId, row.id));
        const approvalId = `eap_${randomUUID().slice(0, 12)}`;
        await tx.insert(expenseApprovals).values({
          id: approvalId,
          kind: "spend",
          expenseId: row.id,
          version: v + 1,
          extraPaise: measured.extraPaise,
          emergency: Boolean(x.emergency),
          reason: overReason,
          month: firstDay(measured.month),
          breaches: measured.breaches,
          route: route.route,
          routeWhy: route.why,
          approverIds: route.approverIds,
          requestedById: user.id,
        });
        await audit(tx, user, "expense.approval.request", row.id, null, { no: row.entryNo, approval: approvalId, version: v + 1, extraPaise: measured.extraPaise, emergency: Boolean(x.emergency), reason: overReason, route: route.route });
        asked = { id: approvalId, extraPaise: measured.extraPaise, label: entryLabel(row.entryNo) };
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
    const request = asked as { id: string; extraPaise: number; label: string } | null;
    if (request && route) {
      const to = await Promise.all(
        route.approverIds.map(async (userId) => {
          const href = await myExpensesHome(userId);
          return {
            userId,
            kind: x.emergency ? ("warn" as const) : ("info" as const),
            title: `Approve ${money(request.extraPaise)} over the limit: ${request.label}`,
            body: `${user.name}${x.emergency ? " has already spent it" : ""}: ${overReason}`,
            ...(href ? { href } : { general: true as const }),
          };
        }),
      );
      if (to.length) await notifyEvent("orders.expense.approvalNeeded", { to: { approvers: to }, message: { title: "", body: "", general: true }, actorId: user.id });
      return ok({ id: saved.id }, `${request.label} saved. ${money(request.extraPaise)} over the limit waits for approval.`);
    }
    return ok({ id: saved.id }, `${entryLabel(saved.entryNo)} saved`);
  } catch (e) {
    if (e instanceof OverLimitNow) return overLimitRefusal(e.measured, e.route);
    if (e instanceof Error && e.message === "ASSIGNMENT_TAKEN") return err("Somebody in your department answered that payment a moment ago. Close the form and look again.", "conflict");
    return fromThrown(e);
  }
}

/** Something entered a moment ago took the month past its limit between the check and the save. */
class OverLimitNow extends Error {
  constructor(
    readonly measured: { breaches: Breach[]; extraPaise: number },
    readonly route: Route,
  ) {
    super("OVER_LIMIT_NOW");
  }
}

/** The answer that asks the person why: what it goes past, by how much, and who will be asked. */
async function overLimitRefusal(m: { breaches: Breach[]; extraPaise: number }, route: Route) {
  const approvers = await namesOf(route.approverIds);
  return {
    ok: false as const,
    code: "rule_violation" as const,
    error: `This is ${money(m.extraPaise)} over the month's limit (${m.breaches.map((b) => b.scope).join("; ")}). Say why, and it goes to ${approvers.length ? approvers.join(" or ") : "an administrator"} to approve.`,
    detail: { overLimit: { extraPaise: m.extraPaise, breaches: m.breaches, approvers, why: route.why } },
  };
}

/** While an expense is being typed: the payment Tally already has for exactly this amount, if one is still unexplained. */
export async function findPayment(x: { company: string; amountPaise: number; date: string }): Promise<Result<Array<{ key: string; label: string; cash: boolean }>>> {
  try {
    const user = await requireUser();
    if (!(await listUserApps(user.id)).length) return err("No app is on your account.", "not_permitted");
    if (!Number.isSafeInteger(x.amountPaise) || x.amountPaise <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(x.date) || Number.isNaN(Date.parse(x.date)) || !isExpenseCompany(x.company)) return ok([]);
    return ok(await paymentsLike({ ...x, company: x.company }));
  } catch (e) {
    return fromThrown(e);
  }
}

/** Moves an expense that is not cancelled to `status`, with its reason. Null: already cancelled. */
async function move(who: Who, id: string, status: "returned" | "cancelled", action: string, reason: string) {
  const row = await db.transaction(async (tx) => {
    const [now] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, id)).for("update");
    if (!now || now.status === "cancelled") return null;
    await tx.update(expenseEntries).set({ status, statusReason: reason, statusById: who.id, statusAt: new Date(), updatedAt: new Date() }).where(eq(expenseEntries.id, id));
    /* Cancelled: nothing is left to approve. */
    if (status === "cancelled") await tx.update(expenseApprovals).set({ status: "withdrawn" }).where(and(eq(expenseApprovals.expenseId, id), inArray(expenseApprovals.status, ["pending", "correction"])));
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

export type FromTallyInput = { key: string; subcategory?: string | null; department?: string | null; payee?: string; description?: string; separate?: boolean; overLimitReason?: string };

/**
 * PAYMENTS TO MATCH → ENTER FROM TALLY. Tally has the payment, so the expense
 * is written from it and matched to it in one press. What the ledger is for
 * says the category; the bill can be added later. Pressed twice it is one
 * expense: the payment is its request key.
 */
export async function enterExpenseFromTally(x: FromTallyInput): Promise<Result<{ id: string }>> {
  try {
    const ctx = await requireCapability("expense.match");
    if (!(await expenseDesk(ctx.user)).mayMatch) return err("Only somebody with Edit on Accounts › Expenses enters them from Tally.", "not_permitted");
    const source = parseSourceKey(x.key);
    const [line] = source?.source === "tally" ? await tallyOutLines({ keys: [source] }) : [];
    if (!line) return err("That payment is not in Tally any more. Reload and look again.", "not_found");
    const left = line.absPaise - ((await takenOfSources([x.key])).get(x.key)?.usedPaise ?? 0);
    if (left <= 0) return err("That payment is already matched.", "conflict");
    const role = (await ledgerRoles(line.company)).find((l) => l.guid === line.otherGuid)?.role;
    const subcategory = x.subcategory || role?.subcategory || "";
    const said = [line.paidTo, line.narration].filter(Boolean).join(": ");
    const base = `tally|${x.key}`;
    const earlier = await db.select({ key: expenseEntries.requestKey, status: expenseEntries.status, by: expenseEntries.enteredById }).from(expenseEntries).where(sql`starts_with(${expenseEntries.requestKey}, ${base})`);
    const live = earlier.find((e) => e.status !== "cancelled");
    if (live && live.by !== ctx.user.id) return err("Somebody else has entered this payment. Match it to their expense instead.", "conflict");
    const saved = await save(
      null,
      {
        requestKey: live?.key ?? (earlier.length ? `${base}#${earlier.length}` : base),
        date: line.date,
        company: expenseCompanyOfTally(line.company),
        department: x.department?.trim() || null,
        subcategory,
        amountPaise: left,
        description: (x.description?.trim() || said).slice(0, 500),
        payee: (x.payee?.trim() || line.narration || line.paidTo || "").slice(0, 200),
        forEmployeeId: null,
        billNo: "",
        paidBy: line.isCash ? "petty_cash" : "bank",
        reference: line.reference ?? "",
        files: [],
        separate: !!x.separate,
        overLimitReason: x.overLimitReason ?? null,
        emergency: true,
      },
      true,
    );
    if (!saved.ok) return saved;
    const matched = await matchPayment({ expenseId: saved.data.id, key: x.key, amountPaise: left, via: "suggestion" });
    if (!matched.ok) return { ...matched, error: `The expense is entered, but not matched: ${matched.error}` };
    return ok({ id: saved.data.id }, `${saved.message?.split(" saved")[0] ?? "Expense"} entered from Tally and matched`);
  } catch (e) {
    return fromThrown(e);
  }
}

/** The ticked ones, one after the other. One that is refused says why and does not stop the rest. */
export async function enterExpensesFromTally(keys: string[]): Promise<Result<{ entered: number; refused: Array<{ key: string; why: string }> }>> {
  try {
    const all = [...new Set(keys)];
    if (!all.length || all.length > 100) return err("Tick up to 100 payments.");
    const refused: Array<{ key: string; why: string }> = [];
    for (const key of all) {
      const r = await enterExpenseFromTally({ key });
      if (r.ok) continue;
      if (r.code === "not_permitted") return r;
      refused.push({ key, why: r.error });
    }
    const entered = all.length - refused.length;
    if (!entered) return err(refused[0].why, "rule_violation");
    return ok({ entered, refused }, `${entered} expense${entered === 1 ? "" : "s"} entered and matched${refused.length ? `. ${refused.length} not entered` : ""}`);
  } catch (e) {
    return fromThrown(e);
  }
}

export type SubcategoryRuleInput = { departments: string[]; billRequired: boolean; descriptionRequired: boolean; active: boolean };

/** Accounts → Expenses → Categories: who may use one, and what it asks for. Expenses already entered are not re-judged. */
export async function setExpenseRule(code: string, r: SubcategoryRuleInput): Promise<Result> {
  try {
    const ctx = await requireCapability("expense.setup");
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
