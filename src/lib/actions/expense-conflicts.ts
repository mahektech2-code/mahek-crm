"use server";

import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, expenseAiReads, expenseAiRejections, expenseConflictMessages, expenseConflicts, expenseEntries, expensePaymentsElsewhere, users, type ExpenseConflict, type User } from "@/db/schema";
import { requireCapability } from "@/lib/access-control";
import { returnExpense, saveExpense } from "@/lib/actions/expense-entries";
import { assignPayment, matchPayment } from "@/lib/actions/expense-matching";
import { syncTallyFromAccounts } from "@/lib/actions/tally";
import { requireUser } from "@/lib/auth";
import { CONFLICT_KINDS, isConflictKind, type ConflictAction, type ConflictKind, type ConflictProposal } from "@/lib/engines/expense-ai";
import { entryLabel } from "@/lib/engines/expense-entries";
import { parseSourceKey } from "@/lib/engines/expense-matching";
import { money } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { draftConflict, readPayments, readPaymentsSoon } from "@/lib/services/expense-ai-service";
import { conflictLink, tellConflict } from "@/lib/services/expense-conflict-notify";
import { canSeeExpense, expenseDesk } from "@/lib/services/expense-entry-service";
import { conflictFacts, conflictSides, matchesView, type Sides } from "@/lib/services/expense-matches-service";
import { assignmentsForUser, takenOfSources } from "@/lib/services/expense-matching-service";

/* ---------------------------------------------------------------------------
 * MATCHES AND CONFLICTS, WRITTEN (docs/agents/expenses.md, AI matching).
 * A person presses every match; it goes through `matchPayment`, which checks
 * both sides again. A conflict is a conversation: settling one records what
 * was decided, and only its own named buttons touch an expense or a match.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

function refresh() {
  readPaymentsSoon();
  try {
    revalidatePath("/accounts/expenses");
    revalidatePath("/hq/expenses");
  } catch {
    /* no request context */
  }
}

async function audit(ex: Tx | typeof db, user: Pick<User, "id">, action: string, entityType: string, id: string, before: unknown, after_: unknown) {
  await ex.insert(auditLog).values({ id: newId("aud"), actorId: user.id, action, entityType, entityId: id, beforeState: before, afterState: after_ });
}

async function deskUser(power: "expense.match" | "payment.record") {
  const ctx = await requireCapability(power);
  const desk = await expenseDesk(ctx.user);
  return (power === "expense.match" ? desk.mayMatch : desk.mayReturn) ? ctx.user : null;
}

/* ------------------------------------------------------------------ matches */

export type SuggestedMatch = { key: string; expenses: Array<{ id: string; amountPaise: number }> };

async function applyOne(m: SuggestedMatch): Promise<Result<{ ids: string[] }>> {
  const ids: string[] = [];
  for (const e of m.expenses) {
    const r = await matchPayment({ expenseId: e.id, key: m.key, amountPaise: e.amountPaise, via: "suggestion" });
    if (!r.ok) return ids.length ? err(`${ids.length} of ${m.expenses.length} matched, then: ${r.error}`, r.code) : r;
    ids.push(r.data.id);
  }
  return ok({ ids });
}

/** Accounts say yes to one suggestion: every expense in it, in order. The allocations come back so it can be undone. */
export async function matchSuggested(m: SuggestedMatch): Promise<Result<{ ids: string[] }>> {
  try {
    if (!m.expenses.length || m.expenses.length > 10) return err("Nothing to match.");
    const r = await applyOne(m);
    return r.ok ? ok(r.data, `${money(m.expenses.reduce((s, e) => s + e.amountPaise, 0))} matched`) : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/** "Match the N strong ones": those the person was shown that are still strong now, one after the other. */
export async function matchStrong(keys: string[]): Promise<Result<{ ids: string[]; refused: string[] }>> {
  try {
    if (!(await deskUser("expense.match"))) return err("Only somebody with Edit on Accounts › Expenses matches them.", "not_permitted");
    const shown = new Set(keys.slice(0, 200));
    const strong = (await matchesView()).ready.filter((r) => r.strength === "strong" && shown.has(r.key));
    if (!strong.length) return err("None of them is a strong match any more. Look again.", "conflict");
    const ids: string[] = [];
    const refused: string[] = [];
    let n = 0;
    for (const s of strong) {
      const r = await applyOne({ key: s.key, expenses: s.expenses.map(({ id, amountPaise }) => ({ id, amountPaise })) });
      if (r.ok) {
        n++;
        ids.push(...r.data.ids);
      }
      else refused.push(`${money(s.leftPaise)}, ${s.paidTo ?? s.label}: ${r.error}`);
    }
    if (!n) return err(refused[0], "conflict");
    return ok({ ids, refused }, `${n} matched${refused.length ? `, ${refused.length} not` : ""}`);
  } catch (e) {
    return fromThrown(e);
  }
}

/** "Not a match": this payment and these expenses are not suggested together again. */
export async function rejectSuggestion(key: string, expenseIds: string[]): Promise<Result> {
  try {
    const user = await deskUser("expense.match");
    if (!user) return err("Only somebody with Edit on Accounts › Expenses decides a match.", "not_permitted");
    if (parseSourceKey(key)?.source !== "tally" || !expenseIds.length || expenseIds.length > 10) return err("That suggestion is not there.", "not_found");
    const real = await db.select({ id: expenseEntries.id }).from(expenseEntries).where(inArray(expenseEntries.id, expenseIds));
    if (!real.length) return err("That expense is not there.", "not_found");
    await db.transaction(async (tx) => {
      await tx.insert(expenseAiRejections).values(real.map((r) => ({ paymentKey: key, expenseId: r.id, byId: user.id }))).onConflictDoNothing();
      await tx.delete(expenseAiReads).where(eq(expenseAiReads.paymentKey, key));
      for (const r of real) await audit(tx, user, "expense.suggestion.reject", "expense_entry", r.id, null, { payment: key });
    });
    refresh();
    return ok(undefined, "It will not be suggested again");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Petty Cash or HRMS counts this payment already: it needs no expense, and nothing can be matched to it. */
export async function countedElsewhere(key: string): Promise<Result> {
  try {
    const user = await deskUser("expense.match");
    if (!user) return err("Only somebody with Edit on Accounts › Expenses decides this.", "not_permitted");
    const row = (await matchesView()).none.find((r) => r.key === key);
    if (!row) return err("That payment is matched, or with a department. Look again.", "conflict");
    if (!row.draft?.warning) return err("Nothing in Petty Cash or HRMS is this payment.", "rule_violation");
    const countedIn = row.draft.evidence.map((e) => e.label).join(", ").slice(0, 300);
    const saved = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
      if ((await takenOfSources([key], tx)).get(key)?.usedPaise) return false;
      await tx.insert(expensePaymentsElsewhere).values({ paymentKey: key, amountPaise: row.absPaise, countedIn, byId: user.id });
      await audit(tx, user, "expense.payment.elsewhere", "expense_payment", key, null, { amountPaise: row.absPaise, countedIn });
      return true;
    });
    if (!saved) return err("Something was matched to that payment a moment ago.", "conflict");
    refresh();
    return ok(undefined, "Marked as counted already");
  } catch (e) {
    return fromThrown(e);
  }
}

export async function undoElsewhere(key: string): Promise<Result> {
  try {
    const user = await deskUser("expense.match");
    if (!user) return err("Only somebody with Edit on Accounts › Expenses decides this.", "not_permitted");
    const [gone] = await db.delete(expensePaymentsElsewhere).where(eq(expensePaymentsElsewhere.paymentKey, key)).returning();
    if (!gone) return err("It was undone already.", "conflict");
    await audit(db, user, "expense.payment.elsewhereUndo", "expense_payment", key, { amountPaise: gone.amountPaise, countedIn: gone.countedIn }, null);
    refresh();
    return ok(undefined, "It needs an expense again");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Sync now: Tally is read if this person may, then whatever is new is read by AI. */
export async function syncAndRead(): Promise<Result> {
  try {
    if (!(await deskUser("payment.record"))) return err("Expenses are not on your account.", "not_permitted");
    const tally = await syncTallyFromAccounts();
    const read = readPayments();
    read.catch((e) => console.error("Expense AI: read failed:", e instanceof Error ? e.message : e));
    /* A long first read goes on by itself; nobody watches a button for it. */
    const r = await Promise.race([read, new Promise<null>((done) => setTimeout(() => done(null), 45_000))]);
    try {
      revalidatePath("/accounts/expenses");
    } catch {
      /* no request context */
    }
    const said = !r ? "Still reading the payments. More will appear in a minute." : r.read ? `${r.read} payment${r.read === 1 ? "" : "s"} read` : "Nothing new to read";
    return ok(undefined, tally.ok ? said : `${said}. Tally itself was not read: ${tally.error}`);
  } catch (e) {
    return fromThrown(e);
  }
}

/** Payments given to the departments they look like, each with AI's draft waiting for its people. */
export async function askDepartments(items: Array<{ key: string; department: string; subcategory: string | null }>): Promise<Result<{ refused: string[] }>> {
  try {
    if (!items.length || items.length > 100) return err("Tick up to 100 payments.");
    const refused: string[] = [];
    for (const x of items) {
      const r = await assignPayment({ ...x, note: "" });
      if (!r.ok) {
        if (r.code === "not_permitted") return r;
        refused.push(`${x.department}: ${r.error}`);
      }
    }
    const n = items.length - refused.length;
    if (!n) return err(refused[0]);
    return ok({ refused }, `${n} asked${refused.length ? `, ${refused.length} not` : ""}`);
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * IS THIS YOURS? → YES. The draft becomes their expense as it stands. Whatever
 * the form would have asked for (a bill, a reason for going over a limit) is
 * refused here the same way, and the screen opens the form with it filled in.
 */
export async function confirmDraft(assignmentId: string, requestKey: string): Promise<Result<{ id: string }>> {
  try {
    const user = await requireUser();
    const a = (await assignmentsForUser(user)).find((x) => x.id === assignmentId);
    if (!a) return err("Somebody already answered that payment.", "conflict");
    const d = a.draft;
    if (d?.warning) return err(d.warning, "rule_violation");
    const subcategory = a.subcategory ?? d?.subcategory ?? null;
    if (!subcategory) return err("Say what it was for first.", "validation");
    return await saveExpense(null, {
      requestKey,
      date: a.paidOn,
      company: a.company,
      department: a.department,
      subcategory,
      amountPaise: a.amountPaise,
      description: d?.description ?? a.narration ?? "",
      payee: d?.payee ?? "",
      forEmployeeId: null,
      billNo: "",
      paidBy: a.isCash ? "petty_cash" : "bank",
      reference: a.reference ?? "",
      files: [],
      separate: false,
      assignmentId: a.id,
    });
  } catch (e) {
    return fromThrown(e);
  }
}

/* ---------------------------------------------------------------- conflicts */

export type ConflictTo = { who: "accounts" | "founders" } | { who: "enterer" } | { who: "person"; userId: string };
export type ConflictInput = { paymentKey: string | null; expenseId: string | null; kind: string; to: ConflictTo };

/** Accounts and founders raise one about anything; anybody else about an expense they may open. */
async function mayRaise(user: User, x: { paymentKey: string | null; expenseId: string | null }): Promise<boolean> {
  const sides = await conflictSides(user);
  return sides.accounts || sides.founder || (!x.paymentKey && !!x.expenseId && (await canSeeExpense(user, x.expenseId)));
}

/** Who it goes to: a side, or one person who can sign in. */
async function resolveTo(to: ConflictTo, enteredById: string | null): Promise<{ withWho: "person" | "accounts" | "founders"; assigneeId: string | null; name: string } | null> {
  if (to.who === "accounts") return { withWho: "accounts", assigneeId: null, name: "the Accounts team" };
  if (to.who === "founders") return { withWho: "founders", assigneeId: null, name: "the founders" };
  const id = to.who === "person" ? to.userId : enteredById;
  if (!id) return null;
  const [u] = await db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.id, id), eq(users.active, true)));
  return u ? { withWho: "person", assigneeId: u.id, name: u.name } : null;
}

/** The message AI would send, for the person to change before it goes. */
export async function draftConflictMessage(x: ConflictInput): Promise<Result<{ message: string; proposal: ConflictProposal; byModel: boolean }>> {
  try {
    const user = await requireUser();
    if (!isConflictKind(x.kind)) return err("Say what is wrong.");
    if (!(await mayRaise(user, x))) return err("That is not on your account.", "not_permitted");
    const facts = await conflictFacts({ ...x, kind: x.kind, to: "a colleague" });
    if (!facts) return err("That payment or expense is not there any more.", "not_found");
    const to = await resolveTo(x.to, facts.enteredById);
    return ok(await draftConflict({ ...facts, to: to ? (to.withWho === "person" ? "the colleague who may know" : to.name) : "a colleague" }));
  } catch (e) {
    return fromThrown(e);
  }
}

const say = (ex: Tx | typeof db, conflictId: string, kind: "message" | "event", body: string, byId: string) => ex.insert(expenseConflictMessages).values({ id: newId("ecm"), conflictId, kind, body: body.slice(0, 2000), byId });

export async function raiseConflict(x: ConflictInput & { message: string; proposal?: ConflictProposal | null }): Promise<Result<{ id: string }>> {
  try {
    const user = await requireUser();
    if (!isConflictKind(x.kind)) return err("Say what is wrong.");
    const message = x.message.trim();
    if (message.length < 5) return err("Write what they should look at.");
    if (!(await mayRaise(user, x))) return err("That is not on your account.", "not_permitted");
    const facts = await conflictFacts({ ...x, kind: x.kind, to: "" });
    if (!facts) return err("That payment or expense is not there any more.", "not_found");
    const to = await resolveTo(x.to, facts.enteredById);
    if (!to) return err("Choose who settles it.");
    const id = newId("ecf");
    const made = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(expenseConflicts)
        .values({ id, paymentKey: x.paymentKey, expenseId: x.expenseId, title: facts.title, amountPaise: facts.payment ? Math.max(0, facts.paymentLeftPaise) : facts.expense!.amountPaise, kind: x.kind, withWho: to.withWho, assigneeId: to.assigneeId, raisedById: user.id })
        .onConflictDoNothing()
        .returning();
      if (!row) return null;
      await say(tx, id, "message", message, user.id);
      await audit(tx, user, "expense.conflict.raise", "expense_conflict", id, null, { kind: x.kind, amountPaise: row.amountPaise, about: row.title, with: to.withWho });
      return row;
    });
    if (!made) return err("There is already an open conflict about this. Reply on that one.", "conflict");
    await tellConflict(made, `${CONFLICT_KINDS[x.kind]}: ${money(made.amountPaise)}`, `${user.name}: ${message}`, user.id);
    proposeSoon(id);
    refresh();
    return ok({ id }, `Sent to ${to.name}`);
  } catch (e) {
    return fromThrown(e);
  }
}

type Open = { c: ExpenseConflict; sides: Sides; mine: boolean };

/** The conflict, if this person is one of its people. */
async function openConflict(user: User, id: string): Promise<Open | null> {
  const [c] = await db.select().from(expenseConflicts).where(eq(expenseConflicts.id, id));
  if (!c) return null;
  const sides = await conflictSides(user);
  const mine = c.withWho === "person" && c.assigneeId === user.id;
  return sides.accounts || sides.founder || mine || c.raisedById === user.id ? { c, sides, mine } : null;
}

/** AI looks again at what to do, after the response: somebody has said something new. */
function proposeSoon(id: string) {
  try {
    after(async () => {
      try {
        const [c] = await db.select().from(expenseConflicts).where(eq(expenseConflicts.id, id));
        if (!c || c.status !== "open") return;
        const thread = await db
          .select({ by: users.name, body: expenseConflictMessages.body })
          .from(expenseConflictMessages)
          .leftJoin(users, eq(users.id, expenseConflictMessages.byId))
          .where(and(eq(expenseConflictMessages.conflictId, id), eq(expenseConflictMessages.kind, "message")))
          .orderBy(expenseConflictMessages.at);
        const facts = await conflictFacts({ paymentKey: c.paymentKey, expenseId: c.expenseId, kind: c.kind as ConflictKind, to: "the Accounts team", thread: thread.map((t) => ({ by: t.by ?? "Somebody", body: t.body })) });
        if (!facts) return;
        const { proposal } = await draftConflict(facts);
        await db.update(expenseConflicts).set({ proposal }).where(and(eq(expenseConflicts.id, id), eq(expenseConflicts.status, "open")));
      } catch (e) {
        console.error("Expense conflict: proposal failed:", e instanceof Error ? e.message : e);
      }
    });
  } catch {
    /* No request: the proposal waits for the next reply. */
  }
}

/** A reply. The person it was with answering hands it back to Accounts, who can act on what they said. */
export async function replyConflict(id: string, body: string): Promise<Result> {
  try {
    const user = await requireUser();
    const said = body.trim();
    if (said.length < 2) return err("Write a reply.");
    const open = await openConflict(user, id);
    if (!open) return err("That conflict is not on your account.", "not_permitted");
    if (open.c.status !== "open") return err("It is already settled.", "conflict");
    const now = await db.transaction(async (tx) => {
      const [c] = await tx.select().from(expenseConflicts).where(eq(expenseConflicts.id, id)).for("update");
      if (c.status !== "open") return null;
      await say(tx, id, "message", said, user.id);
      if (!(c.withWho === "person" && c.assigneeId === user.id)) return c;
      const [back] = await tx.update(expenseConflicts).set({ withWho: "accounts", assigneeId: null, withSince: new Date() }).where(eq(expenseConflicts.id, id)).returning();
      return back;
    });
    if (!now) return err("It was settled a moment ago.", "conflict");
    await tellConflict(now, `Reply about ${money(now.amountPaise)}`, `${user.name}: ${said}`, user.id);
    proposeSoon(id);
    refresh();
    return ok(undefined, open.mine ? "Sent to Accounts" : "Sent");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Handed to somebody else, with why. Accounts and founders only. */
export async function handConflict(id: string, to: ConflictTo, note: string): Promise<Result> {
  try {
    const user = await requireUser();
    const open = await openConflict(user, id);
    if (!open || (!open.sides.accounts && !open.sides.founder)) return err("Only Accounts or a founder hands a conflict on.", "not_permitted");
    const [e] = open.c.expenseId ? await db.select({ by: expenseEntries.enteredById }).from(expenseEntries).where(eq(expenseEntries.id, open.c.expenseId)) : [];
    const target = await resolveTo(to, e?.by ?? null);
    if (!target) return err("Choose who it goes to.");
    if (target.withWho === open.c.withWho && target.assigneeId === open.c.assigneeId) return err(`It is already with ${target.name}.`, "conflict");
    const moved = await db.transaction(async (tx) => {
      const [c] = await tx.update(expenseConflicts).set({ withWho: target.withWho, assigneeId: target.assigneeId, withSince: new Date() }).where(and(eq(expenseConflicts.id, id), eq(expenseConflicts.status, "open"))).returning();
      if (!c) return null;
      if (note.trim()) await say(tx, id, "message", note.trim(), user.id);
      await say(tx, id, "event", `Handed to ${target.name}`, user.id);
      await audit(tx, user, "expense.conflict.hand", "expense_conflict", id, { with: open.c.withWho }, { with: target.withWho });
      return c;
    });
    if (!moved) return err("It is already settled.", "conflict");
    await tellConflict(moved, `${CONFLICT_KINDS[moved.kind as ConflictKind]}: ${money(moved.amountPaise)}`, note.trim() ? `${user.name}: ${note.trim()}` : `${user.name} asks you to settle this.`, user.id);
    if (note.trim()) proposeSoon(id);
    refresh();
    return ok(undefined, `Handed to ${target.name}`);
  } catch (e) {
    return fromThrown(e);
  }
}

async function settle(user: User, c: ExpenseConflict, note: string): Promise<boolean> {
  const done = await db.transaction(async (tx) => {
    const [row] = await tx.update(expenseConflicts).set({ status: "settled", settledById: user.id, settledAt: new Date(), settledNote: note }).where(and(eq(expenseConflicts.id, c.id), eq(expenseConflicts.status, "open"))).returning();
    if (!row) return null;
    await say(tx, c.id, "event", `Settled: ${note}`, user.id);
    await audit(tx, user, "expense.conflict.settle", "expense_conflict", c.id, { status: "open" }, { amountPaise: c.amountPaise, about: c.title, reason: note });
    return row;
  });
  if (!done) return false;
  const told = [...new Set([c.raisedById, c.assigneeId])].filter((id): id is string => !!id && id !== user.id);
  const to = await Promise.all(
    told.map(async (userId) => {
      const [u] = await db.select().from(users).where(eq(users.id, userId));
      const sides = u ? await expenseDesk(u) : null;
      const href = sides?.opens ? conflictLink.accounts(c.id) : await conflictLink.person(userId, c.id);
      return { userId, kind: "success" as const, title: `Settled: ${money(c.amountPaise)}`, body: `${c.title}. ${user.name}: ${note}`.slice(0, 600), ...(href ? { href } : { general: true as const }) };
    }),
  );
  if (to.length) await notifyEvent("orders.expense.conflictSettled", { to: { raiser: to }, message: { title: "", body: "", general: true }, actorId: user.id });
  return true;
}

/** One with the founders is theirs to settle; any other is Accounts', a founder's, or whoever raised it. */
const maySettle = (o: Open, userId: string) => o.sides.founder || (o.c.withWho !== "founders" && (o.sides.accounts || o.c.raisedById === userId));

export async function settleConflict(id: string, note: string): Promise<Result> {
  try {
    const user = await requireUser();
    if (note.trim().length < 3) return err("Say how it was settled.");
    const open = await openConflict(user, id);
    if (!open || !maySettle(open, user.id)) return err(open?.c.withWho === "founders" ? "It is with the founders now. They settle it." : "That conflict is not yours to settle.", "not_permitted");
    if (!(await settle(user, open.c, note.trim()))) return err("It is already settled.", "conflict");
    refresh();
    return ok(undefined, "Settled");
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * The named ways out. `match` and `difference` make the match and settle it;
 * `correct` sends the expense back to whoever entered it and keeps the
 * conflict open until it comes back right; `tally` leaves it with Accounts,
 * because only a person can correct Tally.
 */
export async function actOnConflict(id: string, action: Exclude<ConflictAction, "ask" | "founders">, note: string): Promise<Result> {
  try {
    const user = await requireUser();
    const open = await openConflict(user, id);
    if (!open || !open.sides.accounts) return err("Only Accounts do this.", "not_permitted");
    const { c } = open;
    if (c.status !== "open") return err("It is already settled.", "conflict");
    if (c.withWho === "founders" && !open.sides.founder) return err("It is with the founders now. They settle it.", "not_permitted");
    const why = note.trim();
    if (action === "tally") {
      if (why.length < 5) return err("Say what has to be corrected in Tally.");
      await db.transaction(async (tx) => {
        await tx.update(expenseConflicts).set({ withWho: "accounts", assigneeId: null, withSince: new Date() }).where(eq(expenseConflicts.id, id));
        await say(tx, id, "event", `To be corrected in Tally: ${why}`, user.id);
      });
      refresh();
      return ok(undefined, "Kept with Accounts until Tally is corrected");
    }
    if (!c.expenseId) return err("No expense is part of this conflict.", "rule_violation");
    if (action === "correct") {
      if (why.length < 3) return err("Say what has to be corrected.");
      const back = await returnExpense(c.expenseId, why);
      if (!back.ok) return back;
      const [e] = await db.select({ by: expenseEntries.enteredById, no: expenseEntries.entryNo }).from(expenseEntries).where(eq(expenseEntries.id, c.expenseId));
      await db.transaction(async (tx) => {
        await tx.update(expenseConflicts).set({ withWho: "person", assigneeId: e.by, withSince: new Date() }).where(eq(expenseConflicts.id, id));
        await say(tx, id, "event", `${entryLabel(e.no)} sent back to be corrected: ${why}`, user.id);
      });
      refresh();
      return back;
    }
    if (!c.paymentKey) return err("No payment is part of this conflict.", "rule_violation");
    const f = await conflictFacts({ paymentKey: c.paymentKey, expenseId: c.expenseId, kind: c.kind as ConflictKind, to: "" });
    if (!f?.payment || !f.expense) return err("That payment or expense is not there any more.", "not_found");
    const [pay, exp] = [f.paymentLeftPaise, f.expenseLeftPaise];
    const diff = Math.abs(pay - exp);
    if (action === "difference") {
      if (!diff) return err("There is no difference now. Match them as they are.", "conflict");
      if (why.length < 5) return err("Say what the difference is.");
      if (diff > f.allowancePaise) return err(`${money(diff)} is more than Accounts may record on this payment (${money(f.allowancePaise)}). Match it from the expense and ask an administrator for the difference.`, "rule_violation");
    }
    const first = await matchPayment({ expenseId: c.expenseId, key: c.paymentKey, amountPaise: Math.min(pay, exp), via: "hand" });
    if (!first.ok) return first;
    if (action === "difference") {
      const second = await matchPayment({ expenseId: c.expenseId, key: c.paymentKey, amountPaise: diff, kind: pay < exp ? "adjust_expense" : "adjust_bank", reason: why });
      if (!second.ok) return err(`Matched, but the difference was not recorded: ${second.error}`, second.code);
    }
    await settle(user, c, action === "difference" ? `Matched, with a difference of ${money(diff)}: ${why}` : why || "Matched as they are");
    refresh();
    return ok(undefined, "Matched and settled");
  } catch (e) {
    return fromThrown(e);
  }
}

/** A founder accepts an expense whose category asks for a bill nobody has. */
export async function acceptWithoutBill(expenseId: string, reason: string): Promise<Result> {
  try {
    const user = await requireUser();
    if (!(await conflictSides(user)).founder) return err("Only a founder accepts an expense without its bill.", "not_permitted");
    if (reason.trim().length < 3) return err("Say why no bill is needed.");
    const done = await db.transaction(async (tx) => {
      const [e] = await tx.select().from(expenseEntries).where(eq(expenseEntries.id, expenseId)).for("update");
      if (!e || e.status !== "submitted" || e.billWaivedAt) return null;
      await tx.update(expenseEntries).set({ billWaivedAt: new Date(), billWaivedById: user.id, billWaivedReason: reason.trim(), updatedAt: new Date() }).where(eq(expenseEntries.id, expenseId));
      await audit(tx, user, "expense.bill.waive", "expense_entry", expenseId, null, { no: e.entryNo, amountPaise: e.amountPaise, reason: reason.trim() });
      return e;
    });
    if (!done) return err("It is cancelled, sent back, or already accepted.", "conflict");
    for (const c of await db.select().from(expenseConflicts).where(and(eq(expenseConflicts.expenseId, expenseId), eq(expenseConflicts.kind, "no_bill"), eq(expenseConflicts.status, "open")))) await settle(user, c, `Accepted without a bill: ${reason.trim()}`);
    refresh();
    return ok(undefined, `${entryLabel(done.entryNo)} accepted without a bill`);
  } catch (e) {
    return fromThrown(e);
  }
}
