import { requireUser } from "@/lib/auth";
import { calendarDate } from "@/lib/business-date";
import { expenseTotals, type ExpenseApp, MY_EXPENSES_PATH } from "@/lib/engines/expense-entries";
import { expenseDesk, expenseDetail, expenseFormKit, expenseList, expenseRules, hasExpenseTeam, returnedToMe, type ExpenseFilter } from "@/lib/services/expense-entry-service";
import { ExpensesScreen } from "./expenses-screen";

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);
const day = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

/**
 * MY EXPENSES in whichever app mounts it, and the Accounts desk's list of
 * everybody's (`desk`). The app's own layout has asked whether this person
 * holds it; what they see here is theirs, their team's, or — for the desk,
 * whose module its route has checked — everyone's.
 */
export async function ExpensesPage({ app, desk = false, searchParams }: { app: ExpenseApp; desk?: boolean; searchParams: Promise<Params> }) {
  const [user, sp] = await Promise.all([requireUser(), searchParams]);
  const today = calendarDate(new Date());
  const team = !desk && (await hasExpenseTeam(user));
  const tab = desk ? (one(sp.tab) === "categories" ? "categories" : "all") : one(sp.tab) === "team" && team ? "team" : "mine";
  const f: ExpenseFilter = {
    from: day(one(sp.from)) ?? `${today.slice(0, 7)}-01`,
    to: day(one(sp.to)) ?? today,
    company: one(sp.company) || undefined,
    department: one(sp.department) || undefined,
    category: one(sp.category) || undefined,
    show: one(sp.show) || undefined,
    q: one(sp.q) || undefined,
  };
  const open = one(sp.open);
  const [rows, returned, kit, powers, detail, rules] = await Promise.all([
    tab === "categories" ? [] : expenseList(user, desk ? "all" : tab === "team" ? "team" : "mine", f),
    tab === "mine" ? returnedToMe(user.id) : [],
    expenseFormKit(user),
    expenseDesk(user),
    open ? expenseDetail(user, open) : null,
    tab === "categories" ? expenseRules(true) : null,
  ]);
  const SHOW = 300;
  return (
    <ExpensesScreen
      key={tab}
      base={desk ? "/accounts/expenses" : MY_EXPENSES_PATH[app]}
      tab={tab}
      hasTeam={team}
      viewerId={user.id}
      today={today}
      filter={f}
      rows={rows.slice(0, SHOW)}
      more={Math.max(0, rows.length - SHOW)}
      totals={expenseTotals(rows)}
      returned={returned}
      kit={kit}
      mayReturn={desk && powers.mayReturn}
      maySetUp={desk && powers.maySetUp}
      detail={detail}
      rules={rules}
    />
  );
}
