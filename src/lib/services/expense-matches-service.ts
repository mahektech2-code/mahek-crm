import "server-only";
import { and, asc, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { expenseAiReads, expenseAiRejections, expenseAllocations, expenseConflictMessages, expenseConflicts, expenseEntries, expensePaymentsElsewhere, users, type User } from "@/db/schema";
import { canFor } from "@/lib/access-control";
import { aiAvailable } from "@/lib/ai-model";
import { founderAccess } from "@/lib/command-centre/access";
import { getConfig } from "@/lib/config/store";
import { compareSides, CONFLICT_KINDS, splitPayment, type CompareRow, type ConflictKind, type ExpenseDraft, type Strength } from "@/lib/engines/expense-ai";
import { entryLabel } from "@/lib/engines/expense-entries";
import { adjustAllowance, parseSourceKey, tallyKey } from "@/lib/engines/expense-matching";
import type { ConflictFacts } from "@/lib/services/expense-ai-service";
import { expenseDesk, expensesByIds, expenseRules } from "@/lib/services/expense-entry-service";
import { matchFloor, paymentRows, takenOfSources, tallyOutLines, withSettlement, type PaymentRow } from "@/lib/services/expense-matching-service";
import { shortDate } from "@/lib/format";
import { today } from "@/lib/recompute";

/* ---------------------------------------------------------------------------
 * MATCHES AND CONFLICTS, READ (docs/agents/expenses.md, AI matching). What AI
 * stored is laid over the payments and expenses as they stand NOW: a pair one
 * side of which has moved since is not offered. Writes are
 * `actions/expense-conflicts.ts`; a match itself is `matchPayment`, as ever.
 * ------------------------------------------------------------------------- */

export type MatchShow = "ready" | "none" | "asked" | "matched";
type Paid = { key: string; label: string; paidTo: string | null; narration: string | null; account: string; date: string; company: string; absPaise: number; leftPaise: number };

export type ReadyMatch = Paid & {
  strength: Strength;
  confidence: number;
  reason: string;
  byAi: boolean;
  compare: CompareRow[];
  /** The expenses it would be matched to, and how much of it each takes. */
  expenses: Array<{ id: string; no: string; label: string; payee: string | null; amountPaise: number; enteredBy: string; department: string | null; files: number }>;
};
export type Unexplained = Paid & { reason: string | null; byAi: boolean; draft: ExpenseDraft | null; subcategoryName: string | null; refusedBy: string | null; askable: boolean };
export type AskedPayment = Paid & { department: string; note: string | null };
export type DoneMatch = Paid & { allocations: Array<{ id: string; no: string; expenseId: string; amountPaise: number; by: string | null; at: Date }>; elsewhere: { countedIn: string; by: string | null; at: Date } | null };

const paidOf = (r: PaymentRow): Paid => ({ key: r.key, label: r.label, paidTo: r.paidTo, narration: r.narration, account: r.account, date: r.date, company: r.company, absPaise: r.absPaise, leftPaise: r.leftPaise });

/** Accounts → Expenses → Matches. */
export async function matchesView() {
  const [floor, to, config, ai] = await Promise.all([matchFloor(), today(), getConfig(), aiAvailable()]);
  const { rows, expenses } = floor ? await paymentRows({ from: floor, to }) : { rows: [] as PaymentRow[], expenses: [] };
  const keys = rows.map((r) => r.key);
  const [reads, refused, open, rules, done, [last], elsewhere] = await Promise.all([
    keys.length ? db.select().from(expenseAiReads).where(inArray(expenseAiReads.paymentKey, keys)) : [],
    keys.length ? db.select().from(expenseAiRejections).where(inArray(expenseAiRejections.paymentKey, keys)) : [],
    db.select({ key: expenseConflicts.paymentKey, expenseId: expenseConflicts.expenseId }).from(expenseConflicts).where(eq(expenseConflicts.status, "open")),
    expenseRules(true),
    db
      .select({ a: expenseAllocations, no: expenseEntries.entryNo, by: users.name })
      .from(expenseAllocations)
      .innerJoin(expenseEntries, eq(expenseEntries.id, expenseAllocations.expenseId))
      .leftJoin(users, eq(users.id, expenseAllocations.confirmedById))
      .where(and(eq(expenseAllocations.status, "active"), eq(expenseAllocations.source, "tally")))
      .orderBy(desc(expenseAllocations.createdAt)),
    db.select({ at: sql<string | null>`max(${expenseAiReads.readAt})::text` }).from(expenseAiReads),
    db.select({ key: expensePaymentsElsewhere.paymentKey, countedIn: expensePaymentsElsewhere.countedIn, at: expensePaymentsElsewhere.at, by: users.name }).from(expensePaymentsElsewhere).leftJoin(users, eq(users.id, expensePaymentsElsewhere.byId)),
  ]);
  const counted = new Map(elsewhere.map(({ key, ...e }) => [key, e]));
  const read = new Map(reads.map((r) => [r.paymentKey, r]));
  const no = new Set(refused.map((r) => `${r.paymentKey}#${r.expenseId}`));
  const stuck = new Set(open.flatMap((o) => (o.key ? [o.key] : [])));
  const stuckExpense = new Set(open.flatMap((o) => (o.expenseId ? [o.expenseId] : [])));
  const live = new Map(expenses.map((e) => [e.id, e]));
  const names = new Map(rules.map((r) => [r.code, r.name]));
  const details = new Map((await expensesByIds([...new Set(reads.flatMap((r) => r.expenseIds))])).map((e) => [e.id, e]));

  const ready: ReadyMatch[] = [];
  const none: Unexplained[] = [];
  const asked: AskedPayment[] = [];
  const matched: DoneMatch[] = [];
  const allocs = new Map<string, DoneMatch["allocations"]>();
  for (const { a, no: entry, by } of done) {
    const key = tallyKey(a.tallyCompany!, a.tallyVoucherGuid!, a.tallyLedgerGuid!);
    allocs.set(key, [...(allocs.get(key) ?? []), { id: a.id, no: entryLabel(entry), expenseId: a.expenseId, amountPaise: a.amountPaise, by, at: a.createdAt }]);
  }
  for (const r of rows) {
    if (allocs.has(r.key) || counted.has(r.key)) matched.push({ ...paidOf(r), allocations: allocs.get(r.key) ?? [], elsewhere: counted.get(r.key) ?? null });
    if (r.state === "matched" || stuck.has(r.key)) continue;
    const x = read.get(r.key);
    const pair = x?.outcome === "match" ? x.expenseIds.flatMap((id) => (live.has(id) && details.has(id) && !no.has(`${r.key}#${id}`) && !stuckExpense.has(id) ? [{ e: live.get(id)!, d: details.get(id)! }] : [])) : [];
    if (x && pair.length && pair.length === x.expenseIds.length) {
      const takes = new Map(splitPayment(r.leftPaise, pair.map((p) => p.e)).map((t) => [t.id, t.amountPaise]));
      const total = pair.reduce((s, p) => s + p.e.leftPaise, 0);
      ready.push({
        ...paidOf(r),
        /* The amounts are looked at again now, not as they stood when it was read. */
        strength: x.strength === "strong" && total !== r.leftPaise ? "likely" : (x.strength as Strength),
        confidence: x.confidence,
        reason: x.reason,
        byAi: !!x.model && x.model !== "entered",
        compare: compareSides({ ...r, subcategoryName: r.subcategory ? (names.get(r.subcategory) ?? null) : null }, pair.map(({ e, d }) => ({ ...d, leftPaise: e.leftPaise }))),
        expenses: pair.flatMap(({ e, d }) => (takes.has(e.id) ? [{ id: e.id, no: e.label, label: d.subcategoryName, payee: d.payee, amountPaise: takes.get(e.id)!, enteredBy: d.enteredBy, department: d.department, files: d.files }] : [])),
      });
    } else if (r.state === "assigned") asked.push({ ...paidOf(r), department: r.assignment!.department, note: r.assignment!.note });
    else {
      const draft = x?.draft ?? null;
      const sub = draft?.subcategory ?? r.subcategory;
      none.push({
        ...paidOf(r),
        reason: x?.outcome === "draft" ? x.reason : null,
        byAi: x?.outcome === "draft" && !!x.model,
        draft,
        subcategoryName: sub ? (names.get(sub) ?? null) : null,
        refusedBy: r.state === "returned" ? `${r.assignment!.department}: ${r.assignment!.returnReason ?? "not theirs"}` : null,
        askable: r.state === "unmatched" || r.state === "returned",
      });
    }
  }
  const rank: Record<Strength, number> = { strong: 0, likely: 1, weak: 2 };
  ready.sort((a, b) => rank[a.strength] - rank[b.strength] || b.date.localeCompare(a.date));
  return { ready, none, asked, matched: matched.slice(0, 200), elsewhere: [...counted.keys()], counts: { ready: ready.length, none: none.length, asked: asked.length, matched: matched.length }, readAt: last?.at ? new Date(last.at).toISOString() : null, ai: ai && config["expenses.aiMatching"] };
}
export type MatchesView = Awaited<ReturnType<typeof matchesView>>;

/* ---------------------------------------------------------------- conflicts */

/** Which side of a conflict somebody stands on. A founder is asked as HQ asks it. */
export type Sides = { accounts: boolean; founder: boolean };
export async function conflictSides(user: User): Promise<Sides> {
  const [desk, hq, decides] = await Promise.all([expenseDesk(user), founderAccess().catch(() => null), canFor(user, "expense.founder")]);
  return { accounts: desk.mayReturn, founder: !!hq && hq.user.id === user.id && hq.allowed.includes("expenses") && decides };
}

const raiser = alias(users, "conflict_raiser");
const assignee = alias(users, "conflict_assignee");
const settler = alias(users, "conflict_settler");

export type ConflictView = Awaited<ReturnType<typeof conflictRows>>[number];
async function conflictRows(where: SQL | undefined, limit = 200) {
  const rows = await db
    .select({ c: expenseConflicts, raisedBy: raiser.name, assignee: assignee.name, settledBy: settler.name, no: expenseEntries.entryNo, department: expenseEntries.department })
    .from(expenseConflicts)
    .leftJoin(raiser, eq(raiser.id, expenseConflicts.raisedById))
    .leftJoin(assignee, eq(assignee.id, expenseConflicts.assigneeId))
    .leftJoin(settler, eq(settler.id, expenseConflicts.settledById))
    .leftJoin(expenseEntries, eq(expenseEntries.id, expenseConflicts.expenseId))
    .where(where)
    .orderBy(sql`${expenseConflicts.status} = 'settled'`, asc(expenseConflicts.withSince))
    .limit(limit);
  const said = rows.length
    ? await db
        .select({ m: expenseConflictMessages, by: users.name })
        .from(expenseConflictMessages)
        .leftJoin(users, eq(users.id, expenseConflictMessages.byId))
        .where(inArray(expenseConflictMessages.conflictId, rows.map((r) => r.c.id)))
        .orderBy(expenseConflictMessages.at)
    : [];
  return rows.map(({ c, raisedBy, assignee: person, settledBy, no, department }) => ({
    ...c,
    department,
    kindLabel: CONFLICT_KINDS[c.kind as ConflictKind] ?? c.kind,
    raisedBy,
    settledBy,
    withLabel: c.withWho === "person" ? (person ?? "Somebody no longer here") : c.withWho === "founders" ? "Founders" : "Accounts",
    expenseNo: no ? entryLabel(no) : null,
    thread: said.filter((s) => s.m.conflictId === c.id).map((s) => ({ id: s.m.id, kind: s.m.kind, body: s.m.body, by: s.by, byId: s.m.byId, at: s.m.at })),
  }));
}

/** Every conflict, open first and longest waiting at the top. The caller has checked they are Accounts or HQ. */
export const allConflicts = () => conflictRows(undefined);
/** The open ones waiting on this person, or that they raised. */
export const myConflicts = (userId: string) => conflictRows(and(eq(expenseConflicts.status, "open"), sql`(${expenseConflicts.raisedById} = ${userId} or (${expenseConflicts.withWho} = 'person' and ${expenseConflicts.assigneeId} = ${userId}))`));
export const openConflictCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(expenseConflicts).where(eq(expenseConflicts.status, "open")))[0]?.n ?? 0;

/** Everybody who can sign in, to hand a conflict to by name. */
export const conflictPeople = () => db.select({ id: users.id, name: users.name }).from(users).where(eq(users.active, true)).orderBy(users.name);

/** The payment and the expense of a conflict as they stand now, for the message, the proposal and the sums. */
export async function conflictFacts(x: { paymentKey: string | null; expenseId: string | null; kind: ConflictKind; to: string; thread?: ConflictFacts["thread"] }): Promise<(ConflictFacts & { title: string; paymentLeftPaise: number; expenseLeftPaise: number; enteredById: string | null }) | null> {
  const source = x.paymentKey ? parseSourceKey(x.paymentKey) : null;
  if (x.paymentKey && source?.source !== "tally") return null;
  const [[line], [entry], use, config] = await Promise.all([
    source?.source === "tally" ? tallyOutLines({ keys: [source] }) : Promise.resolve([]),
    x.expenseId ? expensesByIds([x.expenseId]).then(withSettlement) : Promise.resolve([]),
    x.paymentKey ? takenOfSources([x.paymentKey]) : new Map<string, { usedPaise: number; adjustedPaise: number }>(),
    getConfig(),
  ]);
  if ((!line && !entry) || (x.expenseId && !entry)) return null;
  const used = x.paymentKey ? use.get(x.paymentKey) : undefined;
  const paymentLeftPaise = line ? line.absPaise - (used?.usedPaise ?? 0) : 0;
  const expenseLeftPaise = entry ? entry.settlement.leftPaise : 0;
  return {
    kind: x.kind,
    to: x.to,
    thread: x.thread ?? [],
    title: line ? `${line.narration || line.paidTo || "Payment with no note"}, ${line.account}, ${shortDate(line.date)}` : `${entryLabel(entry!.no)} · ${entry!.subcategoryName}${entry!.payee ? `, ${entry!.payee}` : ""}`,
    payment: line ? { amountPaise: paymentLeftPaise, date: line.date, paidTo: line.paidTo, narration: line.narration } : null,
    expense: entry ? { label: entryLabel(entry.no), amountPaise: expenseLeftPaise || entry.amountPaise, date: entry.date, payee: entry.payee, what: entry.subcategoryName, enteredBy: entry.enteredBy, hasBill: entry.files > 0, description: entry.description } : null,
    allowancePaise: line ? Math.max(0, adjustAllowance(line.absPaise, config["expenses.adjustPercent"], config["expenses.adjustCapPaise"]) - (used?.adjustedPaise ?? 0)) : 0,
    paymentLeftPaise,
    expenseLeftPaise,
    enteredById: entry?.enteredById ?? null,
  };
}

/* ----------------------------------------------------------------- founders */

const SOON = 86_400_000;

/** HQ → Expenses: a month's money out, how much of it is explained, and what waits for a founder. */
export async function founderExpenses(month: string) {
  const [day, config, floor] = await Promise.all([today(), getConfig(), matchFloor()]);
  const last = `${month}-${String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).padStart(2, "0")}`;
  const to = last < day ? last : day;
  const [{ rows }, conflicts, view, unbilled] = await Promise.all([
    paymentRows({ from: `${month}-01`, to }),
    allConflicts(),
    matchesView(),
    /* Paid in full, and only the bill is missing. */
    db
      .select({ id: expenseEntries.id })
      .from(expenseEntries)
      .innerJoin(expenseAllocations, and(eq(expenseAllocations.expenseId, expenseEntries.id), eq(expenseAllocations.status, "active")))
      .where(and(eq(expenseEntries.status, "submitted"), sql`${expenseEntries.billWaivedAt} is null`, isNotNull(expenseEntries.subcategoryCode)))
      .groupBy(expenseEntries.id)
      .then((ids) => expensesByIds(ids.map((i) => i.id)))
      .then(withSettlement),
  ]);
  const keys = new Set(rows.map((r) => r.key));
  const open = conflicts.filter((c) => c.status === "open");
  const openKeys = new Set(open.flatMap((c) => (c.paymentKey ? [c.paymentKey] : [])));
  const taken = keys.size
    ? await db
        .select({ a: expenseAllocations, department: expenseEntries.department })
        .from(expenseAllocations)
        .innerJoin(expenseEntries, eq(expenseEntries.id, expenseAllocations.expenseId))
        .where(and(eq(expenseAllocations.status, "active"), eq(expenseAllocations.source, "tally"), inArray(sql`${expenseAllocations.tallyCompany} || '|' || ${expenseAllocations.tallyVoucherGuid} || '|' || ${expenseAllocations.tallyLedgerGuid}`, [...keys].map((k) => k.slice(2)))))
    : [];
  /* Whose it is, as near as anything says: the expense argued about, the one suggested, then AI's draft. */
  const drafts = new Map<string, string | null>([
    ...view.none.map((n) => [n.key, n.draft?.department ?? null] as const),
    ...view.ready.map((n) => [n.key, n.expenses[0].department] as const),
    ...open.flatMap((c) => (c.paymentKey && c.department ? [[c.paymentKey, c.department] as const] : [])),
  ]);
  const elsewhere = new Set(view.elsewhere);
  const byDept = new Map<string, { department: string; paidPaise: number; matchedPaise: number; conflictPaise: number; n: number }>();
  const add = (name: string | null, part: { paidPaise?: number; matchedPaise?: number; conflictPaise?: number; n?: number }) => {
    const k = name?.trim() || "Not known yet";
    const d = byDept.get(k) ?? { department: k, paidPaise: 0, matchedPaise: 0, conflictPaise: 0, n: 0 };
    d.paidPaise += part.paidPaise ?? 0;
    d.matchedPaise += part.matchedPaise ?? 0;
    d.conflictPaise += part.conflictPaise ?? 0;
    d.n += part.n ?? 0;
    byDept.set(k, d);
  };
  for (const { a, department } of taken) if (a.kind !== "adjust_expense") add(department, { paidPaise: a.amountPaise, matchedPaise: a.amountPaise, n: 1 });
  for (const r of rows) if (elsewhere.has(r.key)) add("Counted in Petty Cash or HRMS", { paidPaise: r.absPaise, matchedPaise: r.absPaise, n: 1 });
  for (const r of rows) if (r.leftPaise > 0) add(r.assignment?.department ?? drafts.get(r.key) ?? null, { paidPaise: r.leftPaise, conflictPaise: openKeys.has(r.key) ? r.leftPaise : 0, n: r.usedPaise ? 0 : 1 });
  const sum = (list: PaymentRow[], of: (r: PaymentRow) => number) => list.reduce((s, r) => s + of(r), 0);
  const conflictPaise = sum(rows.filter((r) => openKeys.has(r.key)), (r) => r.leftPaise);
  const paidPaise = sum(rows, (r) => r.absPaise);
  const matchedPaise = sum(rows, (r) => r.usedPaise);
  const wait = config["expenses.conflictEscalateDays"];
  return {
    month,
    since: floor,
    totals: { paidPaise, n: rows.length, matchedPaise, conflictPaise, waitingPaise: Math.max(0, paidPaise - matchedPaise - conflictPaise) },
    departments: [...byDept.values()].sort((a, b) => b.paidPaise - a.paidPaise),
    conflicts: open,
    /* Nobody has explained them, nobody was asked, and they are past the days a conflict would wait. */
    unknown: view.none.filter((n) => !n.draft?.warning && Date.parse(day) - Date.parse(n.date) >= wait * SOON).sort((a, b) => b.leftPaise - a.leftPaise).slice(0, 10),
    unbilled: unbilled.filter((e) => e.billRequired && !e.files && e.settlement.leftPaise === 0 && e.settlement.payment === "paid").map((e) => ({ id: e.id, no: entryLabel(e.no), date: e.date, amountPaise: e.amountPaise, payee: e.payee, what: e.subcategoryName, enteredBy: e.enteredBy, department: e.department })),
    ready: view.counts.ready,
    escalateDays: wait,
  };
}
export type FounderExpenses = Awaited<ReturnType<typeof founderExpenses>>;
