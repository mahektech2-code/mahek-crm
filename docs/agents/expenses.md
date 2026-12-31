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
tasks, and with `desk` at `/accounts/expenses` (`accounts.expenses`). `/my-expenses` is the same
screen outside every app (`app="any"`), linked from the launcher, for HQ, Hire,
Factory and Tasks, which have none; it is not `AppFrame`, because it is opened
on phones, so it brings its own `ToastProvider`. The list
is the same whichever app it is opened in: an expense belongs to a person and
a department, never to the app it was typed in.

**Who may do what.** Seen by whoever entered it, everybody above them on the
org chart, and the desk; its bill is read under the same question
(`canSeeExpense`). Changed and cancelled only by whoever entered it. The desk
sends it BACK with a reason (`payment.record`), and never edits it. Category
rules are `expense.setup`.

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

**ACCOUNTS CONFIRM EVERY MATCH** (`expense.match`). Suggestions only rank:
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

## Limits and approvals (step 4, December 2026)

**A LIMIT IS NOT A BUDGET (PRD §6).** `expense_limits` is the Admin's monthly
allowance for an HRMS department: for one main category, or (category null)
the department as a whole. Going past it needs somebody's approval. Accounts'
financial budget is a separate reporting figure that needs no approval and is
not built yet; never make one field do both. `amount_paise` null is "no
limit", which is not the same as zero. Set by Accounts with `expense.setup`
on the desk, or a platform administrator (Accounts → Expenses → Limits).

**NEVER EDITED, NEVER STORED AS A BALANCE.** Each setting is a row from a month
on; the latest row for a month wins, and a change needs a reason. The balance
is `limitLedger` (pure, `engines/expense-limits.ts`), worked out from every
setting and every expense each time it is read. So a correction to an old
month restates every month after it, and nothing can drift. The rules:
- Unused amounts carry forward for `carry_months` when that is on. The oldest
  is used first, and each keeps the expiry it got in its own month.
  `expense_limit_extensions` lets an Admin keep one longer.
- Spending past everything becomes next month's deficit, which never expires.
- A month with no limit carries nothing in or out.

**USAGE** (`usageOf`, the same CASE in `usedByMonth`): counted by
`expense_date`, from the moment it is entered. A claim Accounts accepted
counts at `accepted_paise`, and a cancelled expense counts nothing. There is
no separate reservation: an expense may be entered before it is paid, so a
planned spend entered unpaid IS the reservation.

**GOING PAST ONE** (`saveExpense`): `breachesFor` measures every limit the
expense touches, leaving the expense itself out. If there is an extra, the
save is refused with `detail.overLimit` until the person gives a reason (and
may tick "Already spent", the emergency). One `expense_approvals` row then
covers every breach, for the largest extra, with the breaches and the route
snapshotted. It is measured again inside the transaction under an advisory
lock on the department, so two saves at once cannot both slip under. A
correction supersedes the open request and is measured afresh. An approved
request covering at least the same extra in the same month needs nothing new.
Cancelling withdraws it.

**WHO APPROVES** (`routeApproval`, from `orgManagerMap`): the person's manager.
It goes to the Admin level instead (Accounts with `expense.setup` on the
desk, or a platform administrator; any one of them suffices) when:
- they have no manager;
- the manager is themselves Admin-level;
- the extra is above `expenses.managerApprovalCapPaise` (0 = no ceiling).

Nobody decides their own. Admin-level approvers also see requests routed to
nobody, so a broken org chart never strands one. The decisions are Approve,
Refuse (with a reason) or Send back (with a reason, which returns the same
expense for correction). Approval never means paid: matching still decides
that. `expenses.approvalReminderHours` drives the hourly
`expense-approval-reminders` job, which claims each reminder by moving
`reminded_at` first.

**A MATCHING DIFFERENCE PAST ACCOUNTS' ALLOWANCE** is an approval of kind
`adjustment` holding the match to make. A platform administrator (never the
one who asked) approves it, and `applyMatch` records it with the cap waived;
every other rule is still checked.

**Not built yet:** the financial budget and dashboards (step 5); moving HRMS
claims onto this form.

## Enter from Tally, and Regular bills (24 December 2026)

Payments to match offers "Enter from Tally": the expense Tally's payment looks
like (category from what its ledger is for), entered AND matched to that
payment in one step, singly or ticked together. The bill can be added later —
only on this path; an expense typed by hand still follows the bill rule.

Regular bills (`engines/regular-bills.ts`, tables `regular_bills`,
`regular_bill_alerts`) are ledgers of the `expenses.regularBillCategories`
paid in each of the last three months, or added by hand. Taking one off is
remembered. The hourly job `regular-bills` tells Accounts from 10 am, once per
bill, month and state (event `orders.regularBill.look`), when one is late,
short of its usual number, or above usual by `expenses.regularBillHigherPercent`.

## AI matching, conflicts and bill reading (31 December 2026)

**IT IS READ AHEAD, AND IT ONLY SUGGESTS.** `services/expense-ai-service.ts`
reads every Tally payment nothing explains yet, eight to a call, and keeps the
answer in `expense_ai_reads`: the expenses it paid, or a DRAFT of the expense
nobody entered. It runs after each read of Tally, after an expense or match
changes (`readPaymentsSoon`, after the response), and hourly (`expense-ai`).
A payment is asked about again only when its `fingerprint` changes (the
payment, the expenses it could be, the records beside it), so a quiet hour
costs nothing. The owner's rule stands: Accounts confirm every match, through
`matchPayment`, which checks both sides again.

**THE ARITHMETIC IS NEVER THE MODEL'S.** It picks numbers from a list we wrote
and each pick is checked against it. `strengthOf` (pure, `engines/expense-ai.ts`)
calls a match STRONG only when the model is sure enough
(`expenses.aiStrongConfidence`), the amounts are equal to the paisa, something
besides the amount agrees, and nothing else fits as well. "Match the N strong
ones" takes only those, and only the ones the person was shown. `matchesView`
lays the stored answer over today's rows, so a suggestion one side of which has
moved is not offered. With no key, no credit or `expenses.aiMatching` off,
`ruleMatch` and the ledger's purpose answer instead and the screen says so.
"Not a match" is `expense_ai_rejections`, and that pair is never suggested
again.

**COUNTED SOMEWHERE ELSE ALREADY.** A cash payment Petty Cash has, or field
expenses HRMS paid back, would be counted twice as an expense. The draft says so
(`warning`), it is left out of "Ask for N", one press cannot enter it, and
"Counted already" records `expense_payments_elsewhere`. `takenOfSources` counts
that as all of the payment used, which is the one place that keeps every screen
and `matchPayment` agreeing.

**DRAFTS REACH A DEPARTMENT ONLY WHEN ACCOUNTS ASK IT** (`askDepartments`, an
assignment as before). Its people see "Is this yours?" with the draft filled in.
"Yes, enter it" is `confirmDraft` → `saveExpense`, so bills and limits refuse it
exactly as the form would, and the form then opens filled in.

**TALLY'S NOTES ARE ON THE EXPENSE LINE, not the bank line**, for most of the
office's vouchers. `tallyOutLines` reads every line of the voucher; reading only
the bank's left 97 of 113 payments looking as if they had no note.

**WHILE TYPING AN EXPENSE**, `findPayment` says whether Tally already has a
payment of exactly that amount. Only payments booked to an EXPENSE ledger,
unexplained and with nobody: whoever types an amount must not learn of a salary
or a supplier from it. "Yes, this is it" (`paymentKey`) writes a `submitted`
assignment, a hint that makes the match strong, never a match.

**A BILL FILLS THE FORM** (`/api/expenses/bill-read`, `readExpenseBill`): only
the uploader's own file, before it belongs to an expense, only into boxes nobody
typed in, each marked "From the bill" until it is changed.

**A CONFLICT IS A CONVERSATION WITH ONE HOLDER** (`expense_conflicts`,
`expense_conflict_messages`; `actions/expense-conflicts.ts`). It is with a
person, Accounts or the founders. A person's answer hands it back to Accounts.
Past `expenses.conflictEscalateDays` it goes to the founders, once, and then
only they settle it. One open conflict per payment and expense, and a payment in
conflict is not suggested. Its named ways out go through the ordinary actions
(match, record a difference within the allowance, send the expense back); Tally
is corrected by a person in Tally. AI writes a message the sender may change and
proposes what to do; a proposal the sums do not allow is replaced by the rules'.

**HQ › EXPENSES** (`/hq/expenses`, `founder.expenses`): the month's payments, how
much is explained, department by department, conflicts with the founders,
payments nobody entered past those same days, and expenses paid but missing
their compulsory bill. Only a founder accepts one without its bill
(`bill_waived_*`), and it then counts as explained everywhere.

**AN ERROR HERE IS NEVER THE SAVE'S ERROR.** Reading runs after the response and
logs its own failures; nothing waits for a model except the two buttons that say
so (Write it for me, Sync now) and the bill.

## Who may do what (31 December 2026)

Accounts › Expenses has its own ticks in Manage access. **Access** sends an
expense back and asks a department. **Edit** (`expense.match`) matches and
unmatches payments, records a difference, enters an expense from Tally and
settles Accounts' conflicts. **Delete** (`expense.setup`) sets the categories
and limits and approves what goes over one. They used to come with Edit on
Payments to confirm, a different screen nobody thought to look at; 0482 gave
the new ticks to everybody who held that. On HQ › Expenses, **Edit**
(`expense.founder`) settles a conflict sent to the founders and accepts an
expense without its bill.
