import { PAYMENT_STATES, type Settlement } from "@/lib/engines/expense-matching";

/* ---------------------------------------------------------------------------
 * THE COMMON EXPENSE — pure rules, read by the form and asked again by the
 * server. See docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

export const EXPENSE_COMPANIES = { mahek: "Mahek Marketing India", melody: "Melody Marketing" } as const;
export type ExpenseCompany = keyof typeof EXPENSE_COMPANIES;
export const isExpenseCompany = (v: string): v is ExpenseCompany => Object.hasOwn(EXPENSE_COMPANIES, v);

/** How it was paid, as the person entering it says. Never proof that it was. */
export const PAID_BY = {
  unpaid: "Not paid yet",
  bank: "Company bank",
  petty_cash: "Petty cash",
  employee: "I paid it myself",
} as const;
export type PaidBy = keyof typeof PAID_BY;
export const isPaidBy = (v: string): v is PaidBy => Object.hasOwn(PAID_BY, v);

/** The "Position" column of Mahek's category workbook. */
export const EXPENSE_AREAS = { production: "Production", sales: "Sales", hr: "HR", logistics: "Logistics", accounts: "Accounts", admin: "Administration" } as const;
export type ExpenseArea = keyof typeof EXPENSE_AREAS;

/**
 * HRMS departments are words somebody typed; the workbook has six. Null is a
 * department the workbook has no word for, and it is offered every category
 * rather than none.
 */
export function areaOf(department: string | null | undefined): ExpenseArea | null {
  const d = (department ?? "").toLowerCase();
  if (!d.trim()) return null;
  if (/account|financ/.test(d)) return "accounts";
  if (/\bhr\b|human/.test(d)) return "hr";
  if (/logist|dispatch|transport/.test(d)) return "logistics";
  if (/sales|marketing|crm|telecall/.test(d)) return "sales";
  if (/product|factory|mixing|filling|pack|store|warehouse|godown|quality|\bqc\b/.test(d)) return "production";
  if (/admin|management|director/.test(d)) return "admin";
  return null;
}

export type SubcategoryRule = {
  code: string;
  name: string;
  categoryCode: string;
  category: string;
  departments: string[];
  billRequired: boolean;
  descriptionRequired: boolean;
  guidance: string | null;
};

export function mayUse(sub: Pick<SubcategoryRule, "departments">, department: string | null | undefined): boolean {
  const area = areaOf(department);
  return !area || !sub.departments.length || sub.departments.includes(area);
}

export type ExpenseInput = {
  requestKey: string;
  date: string;
  company: string;
  department: string | null;
  subcategory: string;
  amountPaise: number | null;
  description: string;
  payee: string;
  forEmployeeId: string | null;
  billNo: string;
  paidBy: string;
  reference: string;
  /** Files already on the expense plus those just uploaded. */
  files: string[];
  /** The person was shown a similar expense and says this is another one. */
  separate: boolean;
  /** Entered for a payment Accounts gave the department (Payments to match). */
  assignmentId?: string | null;
  /** The Tally payment the person says this is, shown to them as they typed. Accounts still confirm it. */
  paymentKey?: string | null;
  /** Why it is worth going past the month's limit: asked only when it does. */
  overLimitReason?: string | null;
  /** Already spent before anybody could approve it. */
  emergency?: boolean;
};

export type Problem = { field: string; message: string };

/** Everything wrong with it, for the form to mark. `sub` is undefined where the code names none in use. */
export function expenseProblems(x: ExpenseInput, sub: SubcategoryRule | undefined, today: string, fileCount: number): Problem[] {
  const out: Problem[] = [];
  const no = (field: string, message: string) => out.push({ field, message });
  if (!x.amountPaise || x.amountPaise <= 0 || !Number.isSafeInteger(x.amountPaise)) no("amount", "Enter the amount.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(x.date) || Number.isNaN(Date.parse(x.date))) no("date", "Choose the date it was spent.");
  else if (x.date > today) no("date", "The date cannot be after today.");
  if (!isExpenseCompany(x.company)) no("company", "Choose the company.");
  if (!isPaidBy(x.paidBy)) no("paidBy", "Say how it was paid.");
  if (!sub) no("subcategory", "Choose what it was for.");
  else {
    if (!mayUse(sub, x.department)) no("subcategory", `${sub.name} is not used by ${x.department}.`);
    if (sub.descriptionRequired && x.description.trim().length < 5) no("description", `${sub.name} needs a description.`);
    if (sub.billRequired && fileCount < 1) no("files", `${sub.name} needs its bill.`);
  }
  return out;
}

/**
 * Could these be one expense entered twice? The same amount on the same day,
 * unless both carry a bill number and the numbers differ.
 */
export function looksSame(a: { date: string; amountPaise: number; billNo: string | null }, b: { date: string; amountPaise: number; billNo: string | null }): boolean {
  const key = (s: string | null) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const [x, y] = [key(a.billNo), key(b.billNo)];
  return a.date === b.date && a.amountPaise === b.amountPaise && (!x || !y || x === y);
}

export const entryLabel = (no: number) => `EX-${no}`;

/**
 * The one word a person reads beside an expense. Without `s` (nothing read of
 * its payments yet) it says only what the entry itself says.
 */
export function statusOf(
  e: { status: string; paidBy: string },
  s?: Pick<Settlement, "payment" | "verification" | "paidPaise">,
  /** The latest request to go past a monthly limit, if there is one. */
  approval?: string | null,
): { label: string; tone: "neutral" | "warn" | "danger" | "muted" | "success" } {
  if (e.status === "cancelled") return { label: "Cancelled", tone: "muted" };
  if (e.status === "returned") return { label: "Needs correcting", tone: "danger" };
  if (s?.verification === "review") return { label: "Payment to recheck", tone: "danger" };
  if (approval === "pending") return { label: "Waiting for approval", tone: "warn" };
  if (approval === "rejected") return { label: "Over limit, refused", tone: "danger" };
  if (e.paidBy === "employee") {
    if (s?.verification !== "verified") return { label: "Not checked yet", tone: "neutral" };
    return { label: PAYMENT_STATES[s.payment], tone: s.payment === "reimbursed" ? "success" : "warn" };
  }
  if (s?.verification === "verified") return { label: "Verified", tone: "success" };
  if (s?.payment === "paid") return { label: "Paid, bill missing", tone: "warn" };
  if (s?.payment === "partial") return { label: "Partly paid", tone: "warn" };
  if (e.paidBy === "unpaid") return { label: "Not paid yet", tone: "warn" };
  return { label: "Not checked yet", tone: "neutral" };
}

export type ExpenseTotals = { n: number; paise: number; unpaidPaise: number; employeePaise: number; returned: number };
export function expenseTotals(rows: Array<{ status: string; paidBy: string; amountPaise: number }>): ExpenseTotals {
  const t: ExpenseTotals = { n: 0, paise: 0, unpaidPaise: 0, employeePaise: 0, returned: 0 };
  for (const r of rows) {
    if (r.status === "cancelled") continue;
    t.n++;
    t.paise += r.amountPaise;
    if (r.paidBy === "unpaid") t.unpaidPaise += r.amountPaise;
    if (r.paidBy === "employee") t.employeePaise += r.amountPaise;
    if (r.status === "returned") t.returned++;
  }
  return t;
}

/** Where each app shows My expenses. */
export const MY_EXPENSES_PATH = { accounts: "/accounts/my-expenses", crm: "/crm/my-expenses", erp: "/erp/my-expenses", sales: "/sales/my-expenses", hrms: "/hrms/my-expenses" } as const;
export type ExpenseApp = keyof typeof MY_EXPENSES_PATH;
/** The same screen outside any one app, for somebody whose apps have none: HQ, Hire, Factory, Tasks. */
export const ANY_APP_EXPENSES = "/my-expenses";
