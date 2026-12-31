import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, expenseApprovals, expenseCategories, expenseEntries, expenseLimitExtensions, expenseLimits, expenseSubcategories, users, type User } from "@/db/schema";
import { isPlatformAdmin } from "@/lib/access-control";
import { calendarDate } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { entryLabel } from "@/lib/engines/expense-entries";
import {
  extraNeeded,
  limitIn,
  limitLedger,
  monthOf,
  requestExtra,
  routeApproval,
  type ApprovalState,
  type Breach,
  type LimitRevision,
  type Month,
  type MonthLedger,
  type Route,
} from "@/lib/engines/expense-limits";
import { departmentOfUser, hrmsDepartments } from "@/lib/erp/money";
import { today } from "@/lib/recompute";
import { expenseDesk } from "@/lib/services/expense-entry-service";
import { orgManagerMap } from "@/lib/tasks/service";

/* ---------------------------------------------------------------------------
 * MONTHLY LIMITS AND APPROVALS, READ. docs/agents/expenses.md, "Limits and
 * approvals". The balance of a limit is never stored: it is worked out from
 * the limit's settings and the expenses every time it is asked for.
 * ------------------------------------------------------------------------- */

type Ex = Pick<typeof db, "execute" | "select">;
const rowsOf = <T>(r: unknown) => Array.from(r as Iterable<T>);
const norm = (d: string) => d.trim().toLowerCase();
const isoMonth = (d: string): Month => d.slice(0, 7);

export type Scope = { department: string; categoryCode: string | null };

/** Every setting of one limit, oldest first. */
async function revisionsOf(s: Scope, ex: Ex = db): Promise<LimitRevision[]> {
  const rows = await ex
    .select()
    .from(expenseLimits)
    .where(and(sql`lower(trim(${expenseLimits.department})) = ${norm(s.department)}`, s.categoryCode ? eq(expenseLimits.categoryCode, s.categoryCode) : sql`${expenseLimits.categoryCode} is null`))
    .orderBy(expenseLimits.effectiveFrom, expenseLimits.setAt);
  return rows.map((r) => ({ amountPaise: r.amountPaise, carryForward: r.carryForward, carryMonths: r.carryMonths, effectiveFrom: isoMonth(r.effectiveFrom), setAt: r.setAt.getTime() }));
}

async function extensionsOf(s: Scope, ex: Ex = db): Promise<Map<Month, Month>> {
  const rows = await ex
    .select()
    .from(expenseLimitExtensions)
    .where(and(sql`lower(trim(${expenseLimitExtensions.department})) = ${norm(s.department)}`, s.categoryCode ? eq(expenseLimitExtensions.categoryCode, s.categoryCode) : sql`${expenseLimitExtensions.categoryCode} is null`))
    .orderBy(expenseLimitExtensions.setAt);
  return new Map(rows.map((r) => [isoMonth(r.fromMonth), isoMonth(r.expiresMonth)]));
}

/**
 * What a department spent month by month against one limit: an accepted
 * claim at what was accepted, a cancelled expense at nothing (`usageOf`).
 */
async function usedByMonth(s: Scope, excludeId: string | null, ex: Ex = db): Promise<Map<Month, number>> {
  const rows = rowsOf<{ m: string; paise: string | number }>(
    await ex.execute(sql`
      select to_char(e.expense_date, 'YYYY-MM') as m,
             sum(case when e.status = 'cancelled' then 0
                      when e.paid_by = 'employee' and e.accepted_paise is not null then e.accepted_paise
                      else e.amount_paise end) as paise
        from expense_entries e
        join expense_subcategories s on s.code = e.subcategory_code
       where lower(trim(e.department)) = ${norm(s.department)}
         and (${s.categoryCode}::text is null or s.category_code = ${s.categoryCode})
         and (${excludeId}::text is null or e.id <> ${excludeId})
       group by 1`),
  );
  return new Map(rows.map((r) => [r.m, Number(r.paise)]));
}

export async function scopeLedger(s: Scope, upTo: Month, excludeId: string | null = null, ex: Ex = db): Promise<{ revisions: LimitRevision[]; months: MonthLedger[] }> {
  const revisions = await revisionsOf(s, ex);
  if (!revisions.length) return { revisions, months: [] };
  const [used, ext] = await Promise.all([usedByMonth(s, excludeId, ex), extensionsOf(s, ex)]);
  return { revisions, months: limitLedger(revisions, used, upTo, ext) };
}

async function categoryOf(subcategoryCode: string, ex: Ex = db) {
  const [r] = await ex
    .select({ code: expenseCategories.code, name: expenseCategories.name })
    .from(expenseSubcategories)
    .innerJoin(expenseCategories, eq(expenseCategories.code, expenseSubcategories.categoryCode))
    .where(eq(expenseSubcategories.code, subcategoryCode));
  return r ?? null;
}

/**
 * EVERY LIMIT this expense would go past, with what it would need approving.
 * The expense itself is left out of what is already used, so a correction is
 * measured as if entered afresh.
 */
export async function breachesFor(x: { department: string | null; subcategoryCode: string; date: string; amountPaise: number; excludeId: string | null }, ex: Ex = db): Promise<{ breaches: Breach[]; extraPaise: number; month: Month }> {
  const month = monthOf(x.date);
  if (!x.department?.trim()) return { breaches: [], extraPaise: 0, month };
  const cat = await categoryOf(x.subcategoryCode, ex);
  const scopes: Array<Scope & { label: string }> = [
    ...(cat ? [{ department: x.department, categoryCode: cat.code, label: `${x.department.trim()} · ${cat.name}` }] : []),
    { department: x.department, categoryCode: null, label: `${x.department.trim()}, all categories` },
  ];
  const breaches: Breach[] = [];
  for (const s of scopes) {
    const { months } = await scopeLedger(s, month, x.excludeId, ex);
    const m = months.find((l) => l.month === month);
    if (!m?.limited) continue;
    const extra = extraNeeded(m.availablePaise, x.amountPaise);
    if (extra > 0) breaches.push({ scope: s.label, limitPaise: m.effectivePaise, usedPaise: m.usedPaise, availablePaise: m.availablePaise, extraPaise: extra });
  }
  return { breaches, extraPaise: requestExtra(breaches), month };
}

/**
 * THE ADMIN-LEVEL APPROVERS: Accounts who set the expense rules
 * (`expense.setup`, Delete on the Expenses desk) and platform administrators —
 * either one approves (PRD §7.2). Read off the grants, never a name.
 */
export async function adminApproverIds(): Promise<string[]> {
  const people = await db
    .selectDistinct({ id: users.id, role: users.role, name: users.name, active: users.active })
    .from(users)
    .leftJoin(appAccess, and(eq(appAccess.userId, users.id), inArray(appAccess.app, ["accounts", "admin"])))
    .where(and(eq(users.active, true), sql`(${appAccess.id} is not null or ${users.role} = 'admin')`));
  const out: string[] = [];
  for (const p of people) {
    const u = p as unknown as User;
    if ((await isPlatformAdmin(u)) || (await expenseDesk(u)).maySetUp) out.push(p.id);
  }
  return out.sort();
}

/** Platform administrators: who approves a difference past Accounts' own allowance. */
export async function platformAdminIds(): Promise<string[]> {
  const people = await db
    .selectDistinct({ id: users.id, role: users.role })
    .from(users)
    .innerJoin(appAccess, and(eq(appAccess.userId, users.id), eq(appAccess.app, "admin")))
    .where(eq(users.active, true));
  const out: string[] = [];
  for (const p of people) if (await isPlatformAdmin(p)) out.push(p.id);
  return out.sort();
}

/** Who approves this person's extra, as the org chart and the settings stand now. */
export async function routeFor(requesterId: string, extraPaise: number, admins?: string[]): Promise<Route> {
  const [managers, cfg, adminIds] = await Promise.all([orgManagerMap(), getConfig(), admins ? Promise.resolve(admins) : adminApproverIds()]);
  return routeApproval({ requesterId, managerId: managers.get(requesterId) ?? null, adminApproverIds: adminIds, extraPaise, managerCapPaise: cfg["expenses.managerApprovalCapPaise"] });
}

export async function namesOf(ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...ids]));
  const by = new Map(rows.map((r) => [r.id, r.name]));
  return ids.map((id) => by.get(id) ?? "Someone");
}

/** Whether this person may decide this request: one of those it was routed to, or an Admin-level approver — never the person who asked. */
export async function mayDecide(user: { id: string }, a: { approverIds: string[]; requestedById: string; kind: string }, adminIds?: string[]): Promise<boolean> {
  if (a.requestedById === user.id) return false;
  if (a.kind === "adjustment") return (await platformAdminIds()).includes(user.id);
  if (a.approverIds.includes(user.id)) return true;
  return (adminIds ?? (await adminApproverIds())).includes(user.id);
}

/** The latest spend request on each expense — what its approval badge says. */
export async function approvalStates(ids: readonly string[]): Promise<Map<string, ApprovalState>> {
  if (!ids.length) return new Map();
  const rows = await db
    .selectDistinctOn([expenseApprovals.expenseId], { id: expenseApprovals.expenseId, status: expenseApprovals.status })
    .from(expenseApprovals)
    .where(and(inArray(expenseApprovals.expenseId, [...ids]), eq(expenseApprovals.kind, "spend")))
    .orderBy(expenseApprovals.expenseId, desc(expenseApprovals.version), desc(expenseApprovals.requestedAt));
  return new Map(rows.map((r) => [r.id, r.status as ApprovalState]));
}

const approvalSelect = {
  a: expenseApprovals,
  no: expenseEntries.entryNo,
  date: expenseEntries.expenseDate,
  amountPaise: expenseEntries.amountPaise,
  department: expenseEntries.department,
  description: expenseEntries.description,
  payee: expenseEntries.payee,
  paidBy: expenseEntries.paidBy,
  subcategory: expenseSubcategories.name,
  by: users.name,
};

function viewOf(r: { a: typeof expenseApprovals.$inferSelect; no: number | null; date: string; amountPaise: number; department: string | null; description: string | null; payee: string | null; paidBy: string; subcategory: string; by: string }) {
  return {
    id: r.a.id,
    kind: r.a.kind as "spend" | "adjustment",
    expenseId: r.a.expenseId,
    label: entryLabel(r.no ?? 0),
    version: r.a.version,
    status: r.a.status as ApprovalState,
    extraPaise: r.a.extraPaise,
    emergency: r.a.emergency,
    reason: r.a.reason,
    breaches: (r.a.breaches ?? []) as Breach[],
    route: r.a.route as "manager" | "admin",
    routeWhy: r.a.routeWhy,
    requestedBy: r.by,
    requestedAt: r.a.requestedAt.toISOString(),
    requestedOn: calendarDate(r.a.requestedAt),
    decidedAt: r.a.decidedAt?.toISOString() ?? null,
    decisionReason: r.a.decisionReason,
    date: r.date,
    amountPaise: r.amountPaise,
    department: r.department,
    what: [r.subcategory, r.description].filter(Boolean).join(" · "),
    payee: r.payee,
    paidBy: r.paidBy,
  };
}
export type ApprovalView = ReturnType<typeof viewOf> & { mayDecide?: boolean; decidedBy?: string | null };

/**
 * WAITING ON THIS PERSON: requests routed to them, and — for an Admin-level
 * approver — every request routed to Admin or to nobody, so a broken org chart
 * never leaves one stranded. Never their own.
 */
export async function approvalsForUser(user: User): Promise<ApprovalView[]> {
  const [admins, platform] = await Promise.all([adminApproverIds(), platformAdminIds()]);
  const isAdmin = admins.includes(user.id);
  const isPlatform = platform.includes(user.id);
  const rows = await db
    .select(approvalSelect)
    .from(expenseApprovals)
    .innerJoin(expenseEntries, eq(expenseEntries.id, expenseApprovals.expenseId))
    .innerJoin(expenseSubcategories, eq(expenseSubcategories.code, expenseEntries.subcategoryCode))
    .innerJoin(users, eq(users.id, expenseApprovals.requestedById))
    .where(
      and(
        eq(expenseApprovals.status, "pending"),
        sql`${expenseApprovals.requestedById} <> ${user.id}`,
        sql`(
          (${expenseApprovals.kind} = 'spend' and (${user.id} = any(${expenseApprovals.approverIds})
             or (${isAdmin} and (${expenseApprovals.route} = 'admin' or cardinality(${expenseApprovals.approverIds}) = 0))))
          or (${expenseApprovals.kind} = 'adjustment' and ${isPlatform}))`,
      ),
    )
    .orderBy(expenseApprovals.requestedAt);
  return rows.map((r) => ({ ...viewOf(r), mayDecide: true }));
}

/** Every request ever made about one expense, newest first. */
export async function approvalsOfExpense(expenseId: string, viewer: User): Promise<ApprovalView[]> {
  const decider = sql<string | null>`(select name from users d where d.id = ${expenseApprovals.decidedById})`;
  const rows = await db
    .select({ ...approvalSelect, decidedBy: decider })
    .from(expenseApprovals)
    .innerJoin(expenseEntries, eq(expenseEntries.id, expenseApprovals.expenseId))
    .innerJoin(expenseSubcategories, eq(expenseSubcategories.code, expenseEntries.subcategoryCode))
    .innerJoin(users, eq(users.id, expenseApprovals.requestedById))
    .where(eq(expenseApprovals.expenseId, expenseId))
    .orderBy(desc(expenseApprovals.requestedAt));
  const admins = rows.some((r) => r.a.status === "pending") ? await adminApproverIds() : [];
  return Promise.all(rows.map(async (r) => ({ ...viewOf(r), decidedBy: r.decidedBy, mayDecide: r.a.status === "pending" && (await mayDecide(viewer, r.a, admins)) })));
}

/** Pending requests whose reminder is due. */
export async function approvalsToRemind(hours: number, now: Date) {
  if (hours <= 0) return [];
  const due = new Date(now.getTime() - hours * 3_600_000);
  return db
    .select({ a: expenseApprovals, no: expenseEntries.entryNo })
    .from(expenseApprovals)
    .innerJoin(expenseEntries, eq(expenseEntries.id, expenseApprovals.expenseId))
    .where(and(eq(expenseApprovals.status, "pending"), sql`coalesce(${expenseApprovals.remindedAt}, ${expenseApprovals.requestedAt}) <= ${due.toISOString()}::timestamptz`));
}

export type LimitLine = {
  department: string;
  categoryCode: string | null;
  category: string;
  setting: LimitRevision | null;
  history: Array<LimitRevision & { reason: string | null; by: string | null; on: string }>;
  month: MonthLedger | null;
  pendingPaise: number;
};

/**
 * EVERY LIMIT, as it stands in one month: the setting in force, what carried
 * in, what an earlier month overspent, used, available, and what is waiting
 * for approval. Departments with none set are simply absent.
 */
export async function limitsOverview(month: Month, onlyDepartment?: string | null): Promise<LimitLine[]> {
  const rows = await db
    .select({ l: expenseLimits, category: expenseCategories.name, by: users.name })
    .from(expenseLimits)
    .leftJoin(expenseCategories, eq(expenseCategories.code, expenseLimits.categoryCode))
    .leftJoin(users, eq(users.id, expenseLimits.setById))
    .where(onlyDepartment ? sql`lower(trim(${expenseLimits.department})) = ${norm(onlyDepartment)}` : undefined)
    .orderBy(expenseLimits.effectiveFrom, expenseLimits.setAt);
  const scopes = new Map<string, { department: string; categoryCode: string | null; category: string; history: LimitLine["history"] }>();
  for (const r of rows) {
    const k = `${norm(r.l.department)}|${r.l.categoryCode ?? ""}`;
    const s = scopes.get(k) ?? { department: r.l.department.trim(), categoryCode: r.l.categoryCode, category: r.category ?? "All categories", history: [] };
    s.history.push({ amountPaise: r.l.amountPaise, carryForward: r.l.carryForward, carryMonths: r.l.carryMonths, effectiveFrom: isoMonth(r.l.effectiveFrom), setAt: r.l.setAt.getTime(), reason: r.l.reason, by: r.by, on: calendarDate(r.l.setAt) });
    scopes.set(k, s);
  }
  const pending = rowsOf<{ d: string; c: string | null; paise: string | number }>(
    await db.execute(sql`
      select lower(trim(e.department)) as d, s.category_code as c, sum(a.extra_paise) as paise
        from expense_approvals a
        join expense_entries e on e.id = a.expense_id
        join expense_subcategories s on s.code = e.subcategory_code
       where a.status = 'pending' and a.kind = 'spend' and to_char(a.month, 'YYYY-MM') = ${month}
       group by 1, 2`),
  );
  const out: LimitLine[] = [];
  for (const s of scopes.values()) {
    const { months } = await scopeLedger(s, month);
    const pendingPaise = pending.filter((p) => p.d === norm(s.department) && (s.categoryCode === null || p.c === s.categoryCode)).reduce((t, p) => t + Number(p.paise), 0);
    out.push({ ...s, setting: limitIn(s.history, month), month: months.find((m) => m.month === month) ?? null, pendingPaise });
  }
  return out.sort((a, b) => a.department.localeCompare(b.department) || (a.categoryCode === null ? -1 : b.categoryCode === null ? 1 : a.category.localeCompare(b.category)));
}

/** The limits screen's lists: HRMS departments and the main categories. */
export async function limitKit() {
  const [departments, categories, t] = await Promise.all([
    hrmsDepartments(),
    db.select({ code: expenseCategories.code, name: expenseCategories.name }).from(expenseCategories).where(eq(expenseCategories.active, true)).orderBy(expenseCategories.sort, expenseCategories.name),
    today(),
  ]);
  return { departments, categories, month: monthOf(t) };
}

/** This person's own department this month, for My expenses. Null: no department, or no limit set for it. */
export async function myDepartmentLimits(user: User): Promise<{ department: string; month: Month; lines: LimitLine[] } | null> {
  const department = await departmentOfUser(user.id);
  if (!department) return null;
  const month = monthOf(await today());
  const lines = await limitsOverview(month, department);
  return lines.length ? { department, month, lines } : null;
}
