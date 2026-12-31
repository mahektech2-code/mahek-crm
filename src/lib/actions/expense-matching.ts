"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, auditLog, expenseAllocations, expenseApprovals, expenseAssignments, expenseEntries, expenseSubcategories } from "@/db/schema";
import { requireCapability } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { getConfig } from "@/lib/config/store";
import { entryLabel } from "@/lib/engines/expense-entries";
import { adjustAllowance, expenseCompanyOfTally, isAllocationKind, matchRefusal, parseSourceKey, settlementOf, settles, type AllocationKind } from "@/lib/engines/expense-matching";
import { hrmsDepartments } from "@/lib/erp/money";
import { money, shortDate } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { readPaymentsSoon } from "@/lib/services/expense-ai-service";
import { canSeeExpense, expenseDesk, myExpensesHome, myExpensesLink } from "@/lib/services/expense-entry-service";
import { departmentPeople, inDepartment, pettyCashOut, tallyOutLines, takenOfSources } from "@/lib/services/expense-matching-service";
import { mayDecide, platformAdminIds } from "@/lib/services/expense-limits-service";

/* ---------------------------------------------------------------------------
 * MATCHING, WRITTEN. Accounts confirm every match — nothing is matched by
 * itself — and a match is never edited: a wrong one is reversed with a reason.
 * Both sides' remaining amounts are checked again inside the transaction,
 * holding the expense row and an advisory lock on the payment, so two people
 * matching the same payment at once cannot together take it past its amount.
 * Nothing here writes to Tally or moves money in Petty Cash.
 * See "Matching" in docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type Desk = Awaited<ReturnType<typeof requireCapability>>;

async function audit(tx: Tx, ctx: { user: { id: string }; authorisedBy?: Desk["authorisedBy"] | null; authorisedIn?: Desk["authorisedIn"] | null }, action: string, entityType: string, id: string, before: unknown, after: unknown) {
  await tx.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: ctx.user.id,
    actorRole: ctx.authorisedBy ?? null,
    actorApp: ctx.authorisedIn ?? null,
    action,
    entityType,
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

async function deskWho(power: "expense.match" | "payment.record") {
  const ctx = await requireCapability(power);
  const desk = await expenseDesk(ctx.user);
  return (power === "expense.match" ? desk.mayMatch : desk.mayReturn) ? ctx : null;
}

/** What an expense has been paid, read inside a transaction that already holds its row. */
async function settlementIn(tx: Tx, e: typeof expenseEntries.$inferSelect) {
  const [[sub], [files], allocs] = await Promise.all([
    tx.select({ billRequired: expenseSubcategories.billRequired }).from(expenseSubcategories).where(eq(expenseSubcategories.code, e.subcategoryCode)),
    tx.select({ n: sql<number>`count(*)::int` }).from(attachments).where(and(eq(attachments.parentType, "expense_entry"), eq(attachments.parentId, e.id), eq(attachments.status, "available"))),
    tx.select().from(expenseAllocations).where(and(eq(expenseAllocations.expenseId, e.id), eq(expenseAllocations.status, "active"))),
  ]);
  return { allocs, settlement: settlementOf(e, allocs, !sub?.billRequired || !!e.billWaivedAt || Number(files?.n ?? 0) > 0) };
}

export type MatchInput = { expenseId: string; key: string; amountPaise: number; kind?: AllocationKind; reason?: string | null; via?: "suggestion" | "hand" | "assignment" };

/** Accounts confirm that this payment (or this much of it) settles this expense. */
export async function matchPayment(m: MatchInput): Promise<Result<{ id: string }>> {
  try {
    const ctx = await deskWho("expense.match");
    if (!ctx) return err("Only somebody with Edit on Accounts › Expenses matches them.", "not_permitted");
    return await applyMatch(ctx, m, {});
  } catch (e) {
    return fromThrown(e);
  }
}

type MatchCtx = { user: { id: string }; authorisedBy?: Desk["authorisedBy"] | null; authorisedIn?: Desk["authorisedIn"] | null };

/**
 * The match itself. `waiveCap`: an administrator approved this difference past
 * Accounts' own allowance — every other rule still holds. `confirmedById`: who
 * in Accounts asked for it, when somebody else is writing it.
 */
async function applyMatch(ctx: MatchCtx, m: MatchInput, opts: { waiveCap?: boolean; confirmedById?: string }): Promise<Result<{ id: string }>> {
  {
    const kind = m.kind ?? "payment";
    if (!isAllocationKind(kind)) return err("Choose what the amount is.");
    const source = parseSourceKey(m.key);
    if (!source) return err("That payment is not there.", "not_found");
    const via = m.via === "suggestion" || m.via === "assignment" ? m.via : "hand";
    const cfg = await getConfig();

    const done = await db.transaction(async (tx) => {
      const [e] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, m.expenseId)).for("update");
      if (!e) return err("That expense is not there.", "not_found");
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${m.key}))`);
      const [{ allocs, settlement }, use] = await Promise.all([settlementIn(tx, e), takenOfSources([m.key], tx)]);
      let absPaise = 0;
      let live = false;
      let label = "";
      if (source.source === "tally") {
        if (expenseCompanyOfTally(source.company) !== e.company) return err("That payment is the other company's.", "conflict");
        const [line] = await tallyOutLines({ keys: [source] }, tx);
        if (line) [absPaise, live, label] = [line.absPaise, true, `${line.account}, ${line.date}`];
      } else {
        const [cash] = await pettyCashOut({ ids: [source.txnId] }, tx);
        if (cash) [absPaise, live, label] = [cash.absPaise, cash.status === "active", `Petty Cash ${cash.no}`];
      }
      if (allocs.some((a) => a.kind === kind && (a.source === "tally" ? `t|${a.tallyCompany}|${a.tallyVoucherGuid}|${a.tallyLedgerGuid}` : `p|${a.moneyTxnId}`) === m.key))
        return err("This payment is already matched to it that way. Undo that match to change the amount.", "conflict");
      const u = use.get(m.key) ?? { usedPaise: 0, adjustedPaise: 0 };
      const refusal = matchRefusal({
        kind,
        amountPaise: m.amountPaise,
        reason: m.reason ?? null,
        expense: { status: e.status, paidBy: e.paidBy, acceptedAt: e.acceptedAt, leftPaise: settlement.leftPaise, locked: settlement.locked },
        source: { absPaise, usedPaise: u.usedPaise, adjustedPaise: u.adjustedPaise, live, isPettyCash: source.source === "petty_cash" },
        allowancePaise: opts.waiveCap ? Number.MAX_SAFE_INTEGER : adjustAllowance(absPaise, cfg["expenses.adjustPercent"], cfg["expenses.adjustCapPaise"]),
      });
      if (refusal) return err(refusal, "rule_violation");
      const id = `eal_${randomUUID().slice(0, 12)}`;
      await tx.insert(expenseAllocations).values({
        id,
        expenseId: e.id,
        kind,
        source: source.source,
        ...(source.source === "tally" ? { tallyCompany: source.company, tallyVoucherGuid: source.voucherGuid, tallyLedgerGuid: source.ledgerGuid } : { moneyTxnId: source.txnId }),
        amountPaise: m.amountPaise,
        reason: m.reason?.trim() || null,
        via,
        confirmedById: opts.confirmedById ?? ctx.user.id,
      });
      if (source.source === "tally")
        await tx
          .update(expenseAssignments)
          .set({ status: "resolved" })
          .where(
            and(
              eq(expenseAssignments.tallyCompany, source.company),
              eq(expenseAssignments.tallyVoucherGuid, source.voucherGuid),
              eq(expenseAssignments.tallyLedgerGuid, source.ledgerGuid),
              eq(expenseAssignments.expenseId, e.id),
              eq(expenseAssignments.status, "submitted"),
            ),
          );
      await audit(tx, ctx, "expense.match", "expense_entry", e.id, null, { no: e.entryNo, allocation: id, kind, amountPaise: m.amountPaise, payment: label, reason: m.reason?.trim() || null, via });
      const paidNow = settlement.paidPaise + (settles({ kind, amountPaise: m.amountPaise, status: "active" }) ? m.amountPaise : 0);
      return ok({ id, e, paidNow, eligible: settlement.eligiblePaise });
    });
    if (!done.ok) return done;
    const { e, paidNow, eligible } = done.data;
    if (e.paidBy === "employee" && kind === "payment") {
      const href = await myExpensesLink(e.enteredById, e.id);
      await notifyEvent("orders.expense.paidBack", {
        to: { enterer: e.enteredById },
        message: {
          kind: "success",
          title: paidNow >= eligible ? `${entryLabel(e.entryNo)} is paid back` : `${money(m.amountPaise)} of ${entryLabel(e.entryNo)} paid back`,
          body: paidNow >= eligible ? `${money(eligible)} in all.` : `${money(eligible - paidNow)} still to come.`,
          ...(href ? { href } : { general: true as const }),
        },
        actorId: ctx.user.id,
      });
    }
    refresh();
    return ok({ id: done.data.id }, `${money(m.amountPaise)} matched to ${entryLabel(e.entryNo)}`);
  }
}

/**
 * A DIFFERENCE PAST ACCOUNTS' OWN ALLOWANCE (PRD §9.5): Accounts ask, an
 * administrator decides. Nothing is recorded until it is approved, and then
 * it is recorded exactly as asked, with every other rule checked again.
 */
export async function askAdjustmentApproval(m: MatchInput): Promise<Result> {
  try {
    const ctx = await deskWho("expense.match");
    if (!ctx) return err("Only somebody with Edit on Accounts › Expenses records a difference.", "not_permitted");
    const kind = m.kind ?? "payment";
    if (kind === "payment") return err("Only a difference needs approving.");
    if ((m.reason?.trim().length ?? 0) < 3) return err("Say what the difference is.");
    if (!Number.isInteger(m.amountPaise) || m.amountPaise <= 0) return err("Enter the difference.");
    if (!parseSourceKey(m.key)) return err("That payment is not there.", "not_found");
    const [e] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, m.expenseId));
    if (!e) return err("That expense is not there.", "not_found");
    const approvers = (await platformAdminIds()).filter((id) => id !== ctx.user.id);
    const id = `eap_${randomUUID().slice(0, 12)}`;
    const ask = { expenseId: m.expenseId, key: m.key, amountPaise: m.amountPaise, kind, reason: m.reason!.trim(), via: m.via ?? "hand" };
    await db.transaction(async (tx) => {
      const [{ v }] = await tx.select({ v: sql<number>`coalesce(max(${expenseApprovals.version}), 0)::int` }).from(expenseApprovals).where(eq(expenseApprovals.expenseId, e.id));
      await tx.insert(expenseApprovals).values({
        id,
        kind: "adjustment",
        expenseId: e.id,
        version: v + 1,
        extraPaise: m.amountPaise,
        reason: ask.reason,
        month: `${e.expenseDate.slice(0, 7)}-01`,
        route: "admin",
        routeWhy: "A difference past what Accounts may record themselves.",
        approverIds: approvers,
        adjustment: ask,
        requestedById: ctx.user.id,
      });
      await audit(tx, ctx, "expense.adjust.request", "expense_entry", e.id, null, { no: e.entryNo, approval: id, amountPaise: m.amountPaise, kind, reason: ask.reason });
    });
    const to = await Promise.all(
      approvers.map(async (userId) => {
        const href = await myExpensesHome(userId);
        return { userId, kind: "info" as const, title: `Approve a ${money(m.amountPaise)} difference on ${entryLabel(e.entryNo)}`, body: ask.reason, ...(href ? { href } : { general: true as const }) };
      }),
    );
    if (to.length) await notifyEvent("orders.expense.approvalNeeded", { to: { approvers: to }, message: { title: "", body: "", general: true }, actorId: ctx.user.id });
    refresh();
    return ok(undefined, approvers.length ? "Sent to an administrator to approve" : "Asked — but no administrator other than you can approve it");
  } catch (e) {
    return fromThrown(e);
  }
}

/** An administrator approves (the difference is then recorded) or refuses, with why. Never their own request. */
export async function decideAdjustment(approvalId: string, approve: boolean, reason: string): Promise<Result> {
  try {
    const user = await requireUser();
    const [a] = await db.select().from(expenseApprovals).where(eq(expenseApprovals.id, approvalId));
    if (!a || a.kind !== "adjustment") return err("That request is not there.", "not_found");
    if (!(await mayDecide(user, a))) return err(a.requestedById === user.id ? "Nobody approves their own request." : "Only an administrator decides this.", "not_permitted");
    if (!approve && reason.trim().length < 3) return err("Say why it is refused.");
    if (a.status !== "pending") return err("It is already decided.", "conflict");
    const ask = a.adjustment as MatchInput;
    const ctx: MatchCtx = { user };
    if (approve) {
      const made = await applyMatch(ctx, ask, { waiveCap: true, confirmedById: a.requestedById });
      if (!made.ok) return made;
    }
    const [moved] = await db
      .update(expenseApprovals)
      .set({ status: approve ? "approved" : "rejected", decidedById: user.id, decidedAt: new Date(), decisionReason: reason.trim() || null })
      .where(and(eq(expenseApprovals.id, a.id), eq(expenseApprovals.status, "pending")))
      .returning({ id: expenseApprovals.id });
    if (!moved) return err("Somebody decided it a moment ago.", "conflict");
    await db.transaction((tx) => audit(tx, ctx, approve ? "expense.adjust.approve" : "expense.adjust.reject", "expense_entry", a.expenseId, { status: "pending" }, { approval: a.id, amountPaise: a.extraPaise, reason: reason.trim() || null }));
    await notifyEvent("orders.expense.adjustmentDecided", {
      to: { requester: a.requestedById },
      message: { kind: approve ? "success" : "warn", title: approve ? `${money(a.extraPaise)} difference approved and recorded` : `${money(a.extraPaise)} difference refused`, body: reason.trim() || `By ${user.name}.`, href: "/accounts/expenses?open=" + a.expenseId },
      actorId: user.id,
    });
    refresh();
    return ok(undefined, approve ? "Approved and recorded" : "Refused");
  } catch (e) {
    return fromThrown(e);
  }
}

/** A wrong match undone, with why. The expense and the payment are untouched; both are open again for what it covered. */
export async function reverseMatch(allocationId: string, reason: string): Promise<Result> {
  try {
    const ctx = await deskWho("expense.match");
    if (!ctx) return err("Only somebody with Edit on Accounts › Expenses undoes a match.", "not_permitted");
    if (reason.trim().length < 5) return err("Say why the match was wrong.");
    const done = await db.transaction(async (tx) => {
      const [a] = await tx.select().from(expenseAllocations).where(eq(expenseAllocations.id, allocationId)).for("update");
      if (!a || a.status !== "active") return null;
      const [e] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, a.expenseId)).for("update");
      await tx.update(expenseAllocations).set({ status: "reversed", reversedReason: reason.trim(), reversedById: ctx.user.id, reversedAt: new Date() }).where(eq(expenseAllocations.id, a.id));
      if (a.source === "tally")
        await tx
          .update(expenseAssignments)
          .set({ status: "submitted" })
          .where(and(eq(expenseAssignments.tallyCompany, a.tallyCompany!), eq(expenseAssignments.tallyVoucherGuid, a.tallyVoucherGuid!), eq(expenseAssignments.tallyLedgerGuid, a.tallyLedgerGuid!), eq(expenseAssignments.expenseId, a.expenseId), eq(expenseAssignments.status, "resolved")));
      await audit(tx, ctx, "expense.unmatch", "expense_entry", a.expenseId, { allocation: a.id, kind: a.kind, amountPaise: a.amountPaise }, { no: e.entryNo, amountPaise: a.amountPaise, reason: reason.trim() });
      return e;
    });
    refresh();
    return done ? ok(undefined, `Match on ${entryLabel(done.entryNo)} undone`) : err("That match is already undone.", "conflict");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Accounts check a claim the employee paid themselves: all of it, or less with the reason the rest is refused. */
export async function acceptClaim(expenseId: string, acceptedPaise: number, reason: string): Promise<Result> {
  try {
    const ctx = await deskWho("expense.match");
    if (!ctx) return err("Only somebody with Edit on Accounts › Expenses checks a claim.", "not_permitted");
    const done = await db.transaction(async (tx) => {
      const [e] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, expenseId)).for("update");
      if (!e) return err("That expense is not there.", "not_found");
      if (e.paidBy !== "employee") return err("Only an expense the employee paid is a claim to check. A company payment is verified by matching it.", "rule_violation");
      if (e.status !== "submitted") return err(e.status === "returned" ? "It is waiting to be corrected." : "It is cancelled.", "conflict");
      if (e.acceptedAt) return err("This claim is already checked.", "conflict");
      if (!Number.isSafeInteger(acceptedPaise) || acceptedPaise < 0 || acceptedPaise > e.amountPaise) return err(`Accept between ₹0 and ${money(e.amountPaise)}.`);
      if (acceptedPaise < e.amountPaise && reason.trim().length < 5) return err("Say why the rest is not paid back.");
      const why = acceptedPaise < e.amountPaise ? reason.trim() : null;
      await tx.update(expenseEntries).set({ acceptedPaise, acceptedReason: why, acceptedById: ctx.user.id, acceptedAt: new Date(), updatedAt: new Date() }).where(eq(expenseEntries.id, e.id));
      await audit(tx, ctx, "expense.accept", "expense_entry", e.id, null, { no: e.entryNo, amountPaise: e.amountPaise, acceptedPaise, reason: why });
      return ok(e);
    });
    if (!done.ok) return done;
    const e = done.data;
    const href = await myExpensesLink(e.enteredById, e.id);
    await notifyEvent("orders.expense.claimChecked", {
      to: { enterer: e.enteredById },
      message: {
        kind: acceptedPaise < e.amountPaise ? "warn" : "success",
        title: acceptedPaise < e.amountPaise ? `${money(acceptedPaise)} of ${entryLabel(e.entryNo)} accepted` : `${entryLabel(e.entryNo)} accepted`,
        body: acceptedPaise < e.amountPaise ? `${money(e.amountPaise - acceptedPaise)} is not paid back: ${reason.trim()}` : `${money(acceptedPaise)} will be paid back.`,
        ...(href ? { href } : { general: true as const }),
      },
      actorId: ctx.user.id,
    });
    refresh();
    return ok(undefined, `${entryLabel(e.entryNo)} checked`);
  } catch (e) {
    return fromThrown(e);
  }
}

export type AssignInput = { key: string; department: string; subcategory: string | null; note: string };

/** A payment in Tally with no expense behind it, given to a department to enter. Its people are told. */
export async function assignPayment(x: AssignInput): Promise<Result> {
  try {
    const ctx = await deskWho("payment.record");
    if (!ctx) return err("Expenses are not on your account.", "not_permitted");
    const source = parseSourceKey(x.key);
    if (source?.source !== "tally") return err("Only a Tally payment is given to a department.", "not_found");
    const department = (await hrmsDepartments()).find((d) => d.toLowerCase() === x.department.trim().toLowerCase());
    if (!department) return err("Choose a department from HRMS.");
    const people = await departmentPeople(department);
    if (!people.length) return err(`Nobody in ${department} has an account linked to HRMS, so nobody would see it.`);
    if (x.subcategory && !(await db.select({ c: expenseSubcategories.code }).from(expenseSubcategories).where(eq(expenseSubcategories.code, x.subcategory))).length) return err("That category is not there.");

    const done = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${x.key}))`);
      const [[line], use] = await Promise.all([tallyOutLines({ keys: [source] }, tx), takenOfSources([x.key], tx)]);
      if (!line) return err("That payment is no longer in Tally.", "not_found");
      if ((use.get(x.key)?.usedPaise ?? 0) >= line.absPaise) return err("That payment is already fully matched.", "conflict");
      const on = and(eq(expenseAssignments.tallyCompany, source.company), eq(expenseAssignments.tallyVoucherGuid, source.voucherGuid), eq(expenseAssignments.tallyLedgerGuid, source.ledgerGuid), ne(expenseAssignments.status, "withdrawn"));
      const [was] = await tx.select().from(expenseAssignments).where(on).for("update");
      if (was && (was.status === "submitted" || was.status === "resolved")) return err("The department already entered this one. Match it, or undo that first.", "conflict");
      const values = { department, subcategoryCode: x.subcategory || null, note: x.note.trim() || null, status: "pending", returnReason: null, suggestedDepartment: null, answeredById: null, answeredAt: null, assignedById: ctx.user.id, assignedAt: new Date() };
      const id = was?.id ?? `eas_${randomUUID().slice(0, 12)}`;
      if (was) await tx.update(expenseAssignments).set(values).where(eq(expenseAssignments.id, id));
      else await tx.insert(expenseAssignments).values({ id, tallyCompany: source.company, tallyVoucherGuid: source.voucherGuid, tallyLedgerGuid: source.ledgerGuid, amountPaise: line.absPaise, paidOn: line.date, ...values });
      await audit(tx, ctx, "expense.assign", "expense_assignment", id, was ? { department: was.department, status: was.status } : null, { department, amountPaise: line.absPaise, paidOn: line.date, note: values.note });
      return ok(line);
    });
    if (!done.ok) return done;
    const line = done.data;
    const to = await Promise.all(
      people.map(async (userId) => {
        const href = await myExpensesHome(userId);
        return {
          userId,
          kind: "info",
          title: `Enter a payment: ${money(line.absPaise)}`,
          body: `Accounts found ${money(line.absPaise)} paid on ${shortDate(line.date)} from ${line.account}${x.note.trim() ? `: ${x.note.trim()}` : ""}. Enter the expense, or say it is not your department's.`,
          ...(href ? { href } : { general: true as const }),
        };
      }),
    );
    await notifyEvent("orders.expense.assigned", { to: { department: to }, message: { title: "", body: "", general: true }, actorId: ctx.user.id });
    refresh();
    return ok(undefined, `Given to ${department}`);
  } catch (e) {
    return fromThrown(e);
  }
}

/** Accounts take a payment back from a department: it was not an expense after all, or they found it themselves. */
export async function withdrawAssignment(id: string): Promise<Result> {
  try {
    const ctx = await deskWho("payment.record");
    if (!ctx) return err("Expenses are not on your account.", "not_permitted");
    const done = await db.transaction(async (tx) => {
      const [a] = await tx.select().from(expenseAssignments).where(eq(expenseAssignments.id, id)).for("update");
      if (!a || (a.status !== "pending" && a.status !== "returned")) return null;
      await tx.update(expenseAssignments).set({ status: "withdrawn" }).where(eq(expenseAssignments.id, id));
      await audit(tx, ctx, "expense.assign.withdraw", "expense_assignment", id, { status: a.status, department: a.department }, { status: "withdrawn" });
      return a;
    });
    refresh();
    return done ? ok(undefined, "Taken back") : err("It was already answered.", "conflict");
  } catch (e) {
    return fromThrown(e);
  }
}

export type AssignmentAnswer = { notOurs: string; suggestedDepartment?: string | null } | { expenseId: string };

/** The department answers: not ours (with why), or it is this expense, already entered. Entering a new one is `saveExpense` with the assignment. */
export async function answerAssignment(id: string, answer: AssignmentAnswer): Promise<Result> {
  try {
    const user = await requireUser();
    const done = await db.transaction(async (tx) => {
      const [a] = await tx.select().from(expenseAssignments).where(eq(expenseAssignments.id, id)).for("update");
      if (!a || a.status !== "pending") return err("Somebody already answered this one.", "conflict");
      if (!(await inDepartment(user.id, a.department))) return err(`It was given to ${a.department}.`, "not_permitted");
      if ("notOurs" in answer) {
        if (answer.notOurs.trim().length < 5) return err("Say why it is not your department's.");
        const suggested = answer.suggestedDepartment?.trim() || null;
        await tx.update(expenseAssignments).set({ status: "returned", returnReason: answer.notOurs.trim(), suggestedDepartment: suggested, answeredById: user.id, answeredAt: new Date() }).where(eq(expenseAssignments.id, id));
        await audit(tx, { user }, "expense.assign.return", "expense_assignment", id, { status: "pending" }, { status: "returned", reason: answer.notOurs.trim(), suggestedDepartment: suggested });
        return ok(a);
      }
      const [e] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, answer.expenseId)).for("update");
      if (!e || !(await canSeeExpense(user, e.id))) return err("That expense is not one you can see.", "not_found");
      if (e.status !== "submitted") return err("That expense is not sent in.", "conflict");
      if (e.company !== expenseCompanyOfTally(a.tallyCompany)) return err("That expense is the other company's.", "conflict");
      await tx.update(expenseAssignments).set({ status: "submitted", expenseId: e.id, answeredById: user.id, answeredAt: new Date() }).where(eq(expenseAssignments.id, id));
      await audit(tx, { user }, "expense.assign.link", "expense_assignment", id, { status: "pending" }, { status: "submitted", expense: entryLabel(e.entryNo) });
      return ok(a);
    });
    if (!done.ok) return done;
    if ("notOurs" in answer && done.data.assignedById)
      await notifyEvent("orders.expense.assignmentReturned", {
        to: { assigner: done.data.assignedById },
        message: {
          kind: "warn",
          title: `${done.data.department}: not our payment`,
          body: `${money(done.data.amountPaise)} paid on ${done.data.paidOn}. ${answer.notOurs.trim()}${answer.suggestedDepartment ? ` Try ${answer.suggestedDepartment}.` : ""}`,
          href: "/accounts/expenses?tab=payments&show=every",
        },
        actorId: user.id,
      });
    refresh();
    return ok(undefined, "notOurs" in answer ? "Sent back to Accounts" : "Accounts will match it");
  } catch (e) {
    return fromThrown(e);
  }
}
