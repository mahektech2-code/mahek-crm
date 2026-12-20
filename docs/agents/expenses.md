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

## Matching (step 3, December 2026)

**WHAT PAID AN EXPENSE IS AN ALLOCATION, NEVER A FLAG.** `expense_allocations`
says how much of one expense one payment covers. A payment is a Tally bank or
cash line going out, keyed by company + voucher GUID + the bank ledger's GUID
(never the line number: Tally may reorder a voucher's lines), or a Petty Cash
row (`erp_money_txns`). Many to many: one transporter payment settles five
bills, one bill is paid in three instalments. Neither side is ever taken past
its amount. Both remainders are checked again inside the transaction, which
holds the expense row `for update` and a `pg_advisory_xact_lock` on the
payment's key, so two people matching the same payment at once cannot exceed
it. Rules: `engines/expense-matching.ts` (pure). Reads:
`services/expense-matching-service.ts`. Writes: `actions/expense-matching.ts`.

**ACCOUNTS CONFIRM EVERY MATCH** (`payment.confirm`). Suggestions only rank:
the department entered it for this payment > same UTR > bill number in the
narration > same amount > payee words > the Tally ledger's purpose > days
apart, each with its reason on the screen. Nothing is matched, and nothing is
verified, by itself.

**THREE STATES, KEPT APART (PRD §11), ALL DERIVED ON READ** (`settlementOf`):
- **payment**: not paid / partly / paid. For a claim: to pay back / partly /
  paid back.
- **verification**: a company-paid expense is verified once confirmed matches
  cover all of it and its bill rule is met. A claim is verified when Accounts
  accept it (`accepted_paise`, with a reason when less than claimed).
- **review**: an active match whose payment was cancelled, removed or reduced
  at source since.

Verified, or a claim accepted, is **locked**: no change, cancel or send-back
for anybody (`lockRefusal`). A wrong match is **reversed** with a reason,
never edited or deleted. While matches stand, the enterer may not cancel or
change the company, nor take the amount below what is paid.

**A SMALL DIFFERENCE IS RECORDED, NOT HIDDEN.** `adjust_expense` covers the
bank paying less than the expense; `adjust_bank` covers a charge on top. All
adjustments on one bank line together are held to `min(expenses.adjustPercent
% × the bank amount, expenses.adjustCapPaise)` (2% and ₹100). Anything larger
is refused, naming the Admin Head; that approval arrives with step 4.

**PAYMENTS TO MATCH** (Accounts → Expenses, second tab) lists Tally money out
from `expenses.matchFrom`. Blank means from the day the first expense was
entered, because older payments are not missing entries. By default it shows
only payments Tally books to an expense ledger or an unnamed one. Supplier,
customer and salary payments, and transfers between our own accounts (a
voucher that also pays INTO one of our accounts), appear only with "Every kind
of payment". Petty Cash rows are matched from an expense's page, but are
never listed as missing, because a Petty Cash expense row is already an
expense entry of its own.

**A PAYMENT WITH NO EXPENSE GOES TO A DEPARTMENT** (`expense_assignments`,
`payment.record`). Everybody whose HRMS link puts them in that department is
told (`orders.expense.assigned`) and sees it at the top of My expenses. They
can **Enter it** (the form starts from the bank's amount, date and company, and
`saveExpense` takes the assignment in the same transaction; first answer
wins), point at **an expense already entered**, or say **Not ours** with a
reason and a suggested department (`orders.expense.assignmentReturned` tells
whoever gave it out). A reassignment moves the same row; the audit log keeps
the history. It is **resolved** when Accounts match it, and goes back to
**submitted** if that match is undone.

**PAYING BACK A CLAIM.** Accounts accept it, then match the bank or Petty Cash
payment that paid it back. The employee is told at each step
(`orders.expense.claimChecked`, `orders.expense.paidBack`). Until claims move
here from HRMS (a later step), HRMS Pay › Expenses is still where payroll pays
claims back, and the form says so. Match a payback here only when Accounts
paid it directly. Never match one that payroll also pays.

**Not built yet:** limits and approvals (step 4, including the Admin Head's
approval of a larger difference); dashboards (step 5); moving HRMS claims onto
this form.
