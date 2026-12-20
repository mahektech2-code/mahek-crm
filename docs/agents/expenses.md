# The common expense (every department)

<!-- Read AGENTS.md first. Loaded only when needed. -->

**ONE EXPENSE RECORD FOR EVERY DEPARTMENT (Dec 2026).** `expense_entries` says
what was spent, for what, by whom and when. Decided with the user on 21
December 2026 from the Expense Management PRD: Petty Cash (`erp_money_txns`)
and Tally stay the record of money MOVING, and this is never a second one.
Rules `lib/engines/expense-entries.ts` (pure), reads
`services/expense-entry-service.ts`, writes `actions/expense-entries.ts`. Not
to be confused with `actions/expenses.ts` and `services/expense-service.ts`,
which are the FIELD salesmen's expenses, with their own policy and phone.

**AN EXPENSE IS ENTERED WHEN IT IS INCURRED, paid or not.** That reverses
"entered when it is PAID" for the expense, not for Petty Cash, whose rows are
payments and keep that rule. `paid_by` (unpaid, bank, petty_cash, employee) is
what the person SAID. No screen calls it paid on that word: the status reads
"Not checked yet".

**The month is `expense_date`**, when it was spent, never when it was typed.

**ONE SCREEN, MOUNTED IN FIVE APPS.** `components/expenses/expenses-page.tsx`
at `MY_EXPENSES_PATH` (Accounts, CRM, ERP, Sales, HRMS), always open like My
tasks, and with `desk` at `/accounts/expenses` (`accounts.expenses`). The list
is the same whichever app it is opened in: an expense belongs to a person and
a department, never to the app it was typed in.

**Who may do what.** Seen by whoever entered it, everybody above them on the
org chart, and the desk; its bill is read under the same question
(`canSeeExpense`). Changed and cancelled only by whoever entered it. The desk
sends it BACK with a reason (`payment.record`), and never edits it. Category
rules are `payment.confirm`.

**The category rules are the workbook's.** `departments` is its "Position"
column; `areaOf` reads HRMS's free-text department into those six words, and a
department it has no word for is offered everything rather than nothing. The
workbook has NO "bill compulsory" column, so every `bill_required` shipped
false and Accounts turn them on at Accounts → Expenses → Categories.

**Entered twice is asked, not refused.** The same amount on the same day, in
this table or in Petty Cash, stops the save until the person says it is a
separate one; two different bill numbers are two expenses. The message gives
the number, never whose it is. `request_key` makes a double tap one row.

**Not built yet, in this order:** matching to Tally and petty cash with part
payments and the verified lock; limits and approvals; dashboards. Until the
matching, HRMS's Pay › Expenses is still what payroll pays back, so an expense
somebody paid themselves is NOT reimbursed by entering it here.
