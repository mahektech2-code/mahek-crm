import { requireUser } from "@/lib/auth";
import { calendarDate } from "@/lib/business-date";
import { ANY_APP_EXPENSES, expenseTotals, type ExpenseApp, MY_EXPENSES_PATH } from "@/lib/engines/expense-entries";
import { expenseDesk, expenseDetail, expenseFormKit, expenseList, expenseRules, hasExpenseTeam, returnedToMe, type ExpenseFilter } from "@/lib/services/expense-entry-service";
import { assignmentsForUser, expenseMatching, expensesForPayment, paymentsToMatch, withSettlement, type PaymentFilter } from "@/lib/services/expense-matching-service";
import { addDays, nowMs } from "@/lib/format";
import { getConfig } from "@/lib/config/store";
import { allConflicts, conflictPeople, matchesView, myConflicts, openConflictCount } from "@/lib/services/expense-matches-service";
import { approvalsForUser, approvalsOfExpense, limitKit, limitsOverview, myDepartmentLimits } from "@/lib/services/expense-limits-service";
import { regularBillChoices, regularBillsList } from "@/lib/services/regular-bills-service";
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
export async function ExpensesPage({ app, desk = false, searchParams }: { app: ExpenseApp | "any"; desk?: boolean; searchParams: Promise<Params> }) {
  const [user, sp] = await Promise.all([requireUser(), searchParams]);
  const today = calendarDate(new Date());
  const team = !desk && (await hasExpenseTeam(user));
  const asked = one(sp.tab);
  const tab = desk ? (asked === "matches" || asked === "conflicts" || asked === "categories" || asked === "payments" || asked === "regular" || asked === "limits" ? asked : "all") : asked === "team" && team ? "team" : "mine";
  const wantMonth = one(sp.month);
  const month = wantMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(wantMonth) ? wantMonth : today.slice(0, 7);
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
  const payKey = tab === "payments" ? (one(sp.pay) ?? null) : null;
  const pf: PaymentFilter = { from: day(one(sp.from)) ?? addDays(today, -30), to: f.to, company: f.company, show: f.show, q: f.q, all: one(sp.all) };
  const listed = tab === "matches" || tab === "conflicts" || tab === "categories" || tab === "payments" || tab === "regular" || tab === "limits" ? [] : await expenseList(user, desk ? "all" : tab === "team" ? "team" : "mine", f);
  const settled = (await withSettlement(listed)).filter((r) =>
    f.show === "verified" ? r.settlement.verification === "verified" : f.show === "review" ? r.settlement.verification === "review" : f.show === "partial" ? r.settlement.paidPaise > 0 && r.settlement.leftPaise > 0 : f.show === "approval" ? r.approval === "pending" : true,
  );
  const [returned, kit, powers, detail, rules, payments, pay, assignments, mine, inbox, history, limits, ownLimits] = await Promise.all([
    tab === "mine" ? returnedToMe(user.id) : [],
    expenseFormKit(user),
    expenseDesk(user),
    open ? expenseDetail(user, open) : null,
    tab === "categories" ? expenseRules(true) : null,
    tab === "payments" ? paymentsToMatch(pf) : null,
    payKey ? expensesForPayment(payKey) : null,
    desk ? [] : assignmentsForUser(user),
    desk ? [] : expenseList(user, "mine", { from: addDays(today, -120), to: today }).then((r) => r.filter((e) => e.status === "submitted")),
    tab === "mine" || tab === "all" ? approvalsForUser(user) : [],
    open ? approvalsOfExpense(open, user) : [],
    tab === "limits" ? Promise.all([limitsOverview(month), limitKit()]).then(([lines, k]) => ({ lines, kit: k, month })) : null,
    tab === "mine" ? myDepartmentLimits(user) : null,
  ]);
  const bills = tab === "regular" || tab === "payments" ? await regularBillsList() : null;
  const regular = tab === "regular" && bills ? { ...bills, choices: await regularBillChoices(bills.rows) } : null;
  const [matches, conflicts, openConflicts, people, config] = await Promise.all([
    tab === "matches" ? matchesView() : null,
    tab === "conflicts" ? allConflicts() : tab === "mine" ? myConflicts(user.id) : [],
    desk ? openConflictCount() : 0,
    tab === "matches" || tab === "conflicts" || (desk && open) ? conflictPeople() : [],
    getConfig(),
  ]);
  const matching = detail ? await expenseMatching(user, detail) : null;
  const rows = settled;
  const SHOW = 300;
  return (
    <ExpensesScreen
      key={tab}
      base={desk ? "/accounts/expenses" : app === "any" ? ANY_APP_EXPENSES : MY_EXPENSES_PATH[app]}
      tab={tab}
      hasTeam={team}
      viewerId={user.id}
      today={today}
      filter={f}
      rows={rows.slice(0, SHOW)}
      more={Math.max(0, rows.length - SHOW)}
      totals={expenseTotals(rows)}
      matching={matching}
      payments={payments ? { data: payments, filter: pf, pay, payKey } : null}
      matches={matches}
      conflicts={{ rows: conflicts, open: openConflicts, picked: one(sp.c) ?? null, escalateDays: config["expenses.conflictEscalateDays"], nowMs: nowMs() }}
      people={people}
      readsBills={config["expenses.aiMatching"]}
      regular={regular}
      regularKeys={bills ? bills.rows.map((r) => r.key) : []}
      assignments={assignments}
      mineOpen={mine}
      returned={returned}
      kit={kit}
      mayReturn={desk && powers.mayReturn}
      mayMatch={desk && powers.mayMatch}
      maySetUp={desk && powers.maySetUp}
      detail={detail}
      approvalHistory={detail ? history : []}
      inbox={inbox}
      limits={limits}
      ownLimits={ownLimits}
      rules={rules}
    />
  );
}
