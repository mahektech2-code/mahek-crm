import "server-only";
import { and, asc, desc, eq, gte, inArray, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { attachments, auditLog, employees, erpMoneyTxns, expenseCategories, expenseEntries, expenseSubcategories, users, type User } from "@/db/schema";
import { canOpenModule, listUserApps } from "@/lib/access";
import { canFor } from "@/lib/access-control";
import { ANY_APP_EXPENSES, entryLabel, looksSame, MY_EXPENSES_PATH, type ExpenseApp, type SubcategoryRule } from "@/lib/engines/expense-entries";
import { departmentOfUser, hrmsDepartments } from "@/lib/erp/money";
import { orgManagerMap } from "@/lib/tasks/service";
import { teamBelow } from "@/lib/tasks/rules";

/* ---------------------------------------------------------------------------
 * THE COMMON EXPENSE, READ. One table, three readers: the person who entered
 * it, everybody above them on the org chart, and the Accounts desk. Writes are
 * `lib/actions/expense-entries.ts`. See docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

export type ExpenseDesk = { opens: boolean; mayReturn: boolean; mayMatch: boolean; maySetUp: boolean };

/** What the Accounts desk lets this person do. */
export async function expenseDesk(user: User): Promise<ExpenseDesk> {
  const opens = await canOpenModule(user.id, "accounts.expenses");
  return { opens, mayReturn: opens && (await canFor(user, "payment.record")), mayMatch: opens && (await canFor(user, "expense.match")), maySetUp: opens && (await canFor(user, "expense.setup")) };
}

export async function expenseRules(all = false): Promise<Array<SubcategoryRule & { active: boolean }>> {
  return db
    .select({
      code: expenseSubcategories.code,
      name: expenseSubcategories.name,
      categoryCode: expenseCategories.code,
      category: expenseCategories.name,
      departments: expenseSubcategories.departments,
      billRequired: expenseSubcategories.billRequired,
      descriptionRequired: expenseSubcategories.descriptionRequired,
      guidance: expenseSubcategories.guidance,
      active: expenseSubcategories.active,
    })
    .from(expenseSubcategories)
    .innerJoin(expenseCategories, eq(expenseCategories.code, expenseSubcategories.categoryCode))
    .where(all ? undefined : and(eq(expenseSubcategories.active, true), eq(expenseCategories.active, true)))
    .orderBy(expenseCategories.sort, expenseSubcategories.sort);
}

/** What the Add expense form offers this person. */
export async function expenseFormKit(user: User) {
  const [rules, departments, myDepartment, people] = await Promise.all([
    expenseRules(),
    hrmsDepartments(),
    departmentOfUser(user.id),
    db.select({ id: employees.id, name: employees.name }).from(employees).where(eq(employees.status, "active")).orderBy(asc(employees.name)),
  ]);
  return { rules, departments, myDepartment, people };
}
export type ExpenseFormKit = Awaited<ReturnType<typeof expenseFormKit>>;

export type ExpenseFilter = { from: string; to: string; company?: string; department?: string; category?: string; show?: string; q?: string };
export type ExpenseReach = "mine" | "team" | "all";

const enterer = alias(users, "expense_enterer");
const decider = alias(users, "expense_decider");

const columns = {
  id: expenseEntries.id,
  no: expenseEntries.entryNo,
  date: expenseEntries.expenseDate,
  company: expenseEntries.company,
  department: expenseEntries.department,
  subcategory: expenseEntries.subcategoryCode,
  subcategoryName: expenseSubcategories.name,
  category: expenseCategories.name,
  amountPaise: expenseEntries.amountPaise,
  description: expenseEntries.description,
  payee: expenseEntries.payee,
  forEmployeeId: expenseEntries.forEmployeeId,
  forEmployee: employees.name,
  billNo: expenseEntries.billNo,
  paidBy: expenseEntries.paidBy,
  reference: expenseEntries.paymentReference,
  status: expenseEntries.status,
  statusReason: expenseEntries.statusReason,
  statusBy: decider.name,
  enteredById: expenseEntries.enteredById,
  enteredBy: enterer.name,
  /* Not asked for once a founder accepted it without one. */
  billRequired: sql<boolean>`(${expenseSubcategories.billRequired} and ${expenseEntries.billWaivedAt} is null)`,
  billWaivedReason: expenseEntries.billWaivedReason,
  acceptedPaise: expenseEntries.acceptedPaise,
  acceptedReason: expenseEntries.acceptedReason,
  acceptedAt: expenseEntries.acceptedAt,
  files: sql<number>`(select count(*)::int from attachments a where a.parent_type::text = 'expense_entry' and a.parent_id = ${expenseEntries.id} and a.status = 'available')`,
};

const rowsWhere = (where: SQL | undefined) =>
  db
    .select(columns)
    .from(expenseEntries)
    .innerJoin(expenseSubcategories, eq(expenseSubcategories.code, expenseEntries.subcategoryCode))
    .innerJoin(expenseCategories, eq(expenseCategories.code, expenseSubcategories.categoryCode))
    .innerJoin(enterer, eq(enterer.id, expenseEntries.enteredById))
    .leftJoin(decider, eq(decider.id, expenseEntries.statusById))
    .leftJoin(employees, eq(employees.id, expenseEntries.forEmployeeId))
    .where(where)
    .orderBy(desc(expenseEntries.expenseDate), desc(expenseEntries.entryNo));
export type ExpenseRow = Awaited<ReturnType<typeof rowsWhere>>[number];

/** Everybody below this person on the org chart. */
const below = async (user: User) => [...teamBelow(await orgManagerMap(), user.id)];
export const hasExpenseTeam = async (user: User) => (await below(user)).length > 0;

/** The caller has already decided the person may read `all`. */
export async function expenseList(user: User, reach: ExpenseReach, f: ExpenseFilter): Promise<ExpenseRow[]> {
  const q = f.q?.trim().toLowerCase();
  const like = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const team = reach === "team" ? await below(user) : [];
  if (reach === "team" && !team.length) return [];
  return rowsWhere(
    and(
      reach === "mine" ? eq(expenseEntries.enteredById, user.id) : reach === "team" ? inArray(expenseEntries.enteredById, team) : undefined,
      gte(expenseEntries.expenseDate, f.from),
      lte(expenseEntries.expenseDate, f.to),
      f.company ? eq(expenseEntries.company, f.company) : undefined,
      f.department ? eq(expenseEntries.department, f.department) : undefined,
      f.category ? eq(expenseSubcategories.categoryCode, f.category) : undefined,
      f.show === "unpaid" || f.show === "employee" ? and(eq(expenseEntries.paidBy, f.show), ne(expenseEntries.status, "cancelled")) : undefined,
      f.show === "returned" || f.show === "cancelled" ? eq(expenseEntries.status, f.show) : undefined,
      like
        ? or(
            ...[expenseEntries.payee, expenseEntries.description, expenseEntries.billNo, expenseEntries.paymentReference, expenseSubcategories.name, enterer.name, employees.name].map((c) => sql`lower(${c}) like ${like}`),
            sql`${expenseEntries.entryNo}::text = ${q!.replace(/^ex-?/, "")}`,
          )
        : undefined,
    ),
  );
}

/** These expenses, for a caller that has already decided who may read them. */
export const expensesByIds = async (ids: string[]): Promise<ExpenseRow[]> => (ids.length ? rowsWhere(inArray(expenseEntries.id, ids)) : []);

/** Expenses sent back to this person, whatever month they belong to. */
export const returnedToMe = (userId: string) => rowsWhere(and(eq(expenseEntries.enteredById, userId), eq(expenseEntries.status, "returned")));

/** Whether this person may open one expense, and so its bill. */
export async function canSeeExpense(user: User, id: string): Promise<boolean> {
  const [e] = await db.select({ by: expenseEntries.enteredById }).from(expenseEntries).where(eq(expenseEntries.id, id));
  if (!e) return false;
  return e.by === user.id || (await expenseDesk(user)).opens || (await below(user)).includes(e.by);
}

export async function expenseDetail(user: User, id: string) {
  if (!(await canSeeExpense(user, id))) return null;
  const [[row], files, history] = await Promise.all([
    rowsWhere(eq(expenseEntries.id, id)),
    db
      .select({ id: attachments.id, name: attachments.filename, type: attachments.contentType })
      .from(attachments)
      .where(and(eq(attachments.parentType, "expense_entry"), eq(attachments.parentId, id), eq(attachments.status, "available")))
      .orderBy(attachments.uploadedAt),
    db
      .select({ action: auditLog.action, by: users.name, at: auditLog.at, after: auditLog.afterState })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorId))
      .where(and(eq(auditLog.entityType, "expense_entry"), eq(auditLog.entityId, id)))
      .orderBy(desc(auditLog.at)),
  ]);
  return row ? { ...row, fileList: files, history: history.map((h) => ({ ...h, reason: (h.after as { reason?: string } | null)?.reason ?? null })) } : null;
}
export type ExpenseDetail = NonNullable<Awaited<ReturnType<typeof expenseDetail>>>;

/**
 * What is already entered that this could be: other expenses, and petty cash
 * paid on the same day. Says the number, the date and the amount, never whose.
 */
export async function similarExpenses(x: { id: string | null; date: string; amountPaise: number; billNo: string | null }): Promise<string[]> {
  const [entries, cash] = await Promise.all([
    db
      .select({ no: expenseEntries.entryNo, billNo: expenseEntries.billNo })
      .from(expenseEntries)
      .where(and(eq(expenseEntries.expenseDate, x.date), eq(expenseEntries.amountPaise, x.amountPaise), ne(expenseEntries.status, "cancelled"), x.id ? ne(expenseEntries.id, x.id) : undefined)),
    db
      .select({ no: erpMoneyTxns.txnNo, billNo: erpMoneyTxns.invoiceNo })
      .from(erpMoneyTxns)
      .where(and(eq(erpMoneyTxns.kind, "expense"), eq(erpMoneyTxns.status, "active"), eq(erpMoneyTxns.txnDate, x.date), eq(erpMoneyTxns.amountPaise, x.amountPaise))),
  ]);
  const same = (r: { billNo: string | null }) => looksSame({ ...x }, { date: x.date, amountPaise: x.amountPaise, billNo: r.billNo });
  const said = (what: string, billNo: string | null) => `${what}${billNo ? `, bill ${billNo}` : ""}`;
  return [...entries.filter(same).map((r) => said(entryLabel(r.no), r.billNo)), ...cash.filter(same).map((r) => said(`Petty cash ${r.no}`, r.billNo))];
}

/** My expenses in an app this person holds, with nothing opened. */
export async function myExpensesHome(userId: string): Promise<string | null> {
  const held = await listUserApps(userId);
  const app = (Object.keys(MY_EXPENSES_PATH) as ExpenseApp[]).find((a) => held.includes(a));
  return app ? MY_EXPENSES_PATH[app] : held.length ? ANY_APP_EXPENSES : null;
}

/** My expenses in an app this person holds, for a notification to open. */
export async function myExpensesLink(userId: string, entryId: string): Promise<string | null> {
  const held = await listUserApps(userId);
  const app = (Object.keys(MY_EXPENSES_PATH) as ExpenseApp[]).find((a) => held.includes(a));
  return app ? `${MY_EXPENSES_PATH[app]}?open=${entryId}` : held.length ? `${ANY_APP_EXPENSES}?open=${entryId}` : null;
}
