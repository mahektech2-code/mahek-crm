/**
 * Runs the journey tests against mahekone_test, never against the database the
 * developer is looking at. Node's test runner is invoked directly so there is
 * no test framework to install.
 */
import { execFileSync } from "node:child_process";
import { filesForShard, shardFromArgv } from "./integration-shards.mjs";

process.env.NODE_ENV = "test";

const dev = process.env.DATABASE_URL;
if (!dev) {
  console.error("DATABASE_URL is not set — copy .env.example to .env.local first.");
  process.exit(1);
}
const testUrl = dev.replace(/\/[^/?]+(\?|$)/, "/mahekone_test$1");

/*
 * ONE FILE PER PROCESS, one after the other.
 *
 * There is one database, and every suite truncates the same tables in its
 * `before` hook. Two of them overlapping is not a test failure anybody can
 * read: it comes out as `duplicate key value violates unique constraint
 * "users_email_key"`, deadlocks, and a different number of failures on every
 * run — 103, 126, 139 passing out of 242, from a suite where each file on its
 * own is green.
 *
 * This used to be one invocation with `--test-concurrency=1` and the same
 * intent written in a comment. The flag did not survive the trip: passed after
 * `--test` through `tsx`, it reached the script rather than Node, so the
 * runner went on parallelising files while the comment said it did not. A loop
 * cannot be misread by an argument parser.
 *
 * Every file is run even after one fails, because "journeys failed" and
 * "journeys and accounts both failed" are different sizes of problem and
 * stopping at the first hides which one you have.
 */
const files = [
  /* FIRST, because it is the cheapest and it explains the others. A table whose
     declared columns are not in the database takes down every test that touches
     it with "column … does not exist", and eleven journey failures is a worse
     place to start reading than one sentence naming the table. */
  "src/lib/mbos-columns.test.ts",
  // Third-party shops: orders and payments as activity only, no buying cycle or automatic status.
  "src/lib/third-party-activity.test.ts",
  "src/lib/distributor-pending.test.ts",
  // A lead converts on its first INVOICED order; New / Regular Customer from the invoiced count.
  "src/lib/invoiced-conversion.test.ts",
  // Buying predictability (derived from invoiced orders only).
  "src/lib/buying-predictability.test.ts",
  // Customer Lost / Dead (13.3, 13.5, 13.6).
  "src/lib/customer-lost-dead.test.ts",
  // Deactivation and do-not-contact are decided by the requester's manager or an admin.
  "src/lib/deactivation-approval.test.ts",
  "src/lib/customer-status-resolver.test.ts",
  "src/lib/classification-permission.test.ts",
  "src/lib/customer-merge.test.ts",
  "src/lib/mbos-lead-handlers.test.ts",
  "src/lib/lead-visit-manager-screens.test.ts",
  "src/lib/lead-handset-tombstones.test.ts",
  "src/lib/journeys.test.ts",
  // Who is told by default: the one who must act, never every manager.
  "src/lib/notification-recipients.db.test.ts",
  "src/lib/lead-verify-after-approval.test.ts",
  // The call panel: area, transport name and standing instructions, and which source answered.
  "src/lib/customer-dispatch-facts.integration.test.ts",
  // "Similar Party Names Found": which parties a pick could be mistaken for, and only those it may see.
  "src/lib/party-lookalike.integration.test.ts",
  // The HR team keeps the expense policy in HRMS; an HRMS manager may not write it.
  "src/lib/expense-policy-access.integration.test.ts",
  "src/lib/cost-calculator.integration.test.ts",
  // The common expense: entered once, unpaid allowed, sent back and corrected, seen by the right people.
  "src/lib/expense-entries.integration.test.ts",
  // Matching: payments to expenses, part payments, claims, and asking a department about a payment.
  "src/lib/expense-matching.integration.test.ts",
  // What AI suggests about those payments, asking departments, and conflicts from raising to settling.
  "src/lib/expense-ai.integration.test.ts",
  "src/lib/access/hr-ticks.integration.test.ts",
  // Limits: monthly allowances, going past them, and who approves.
  "src/lib/expense-limits.integration.test.ts",
  // Tally's bank and cash line by line, both companies, on a fake Tally; and what a ledger is for, confirmed.
  "src/lib/tally/money-lines.integration.test.ts",
  // What that copy suggests: receipts, supplier payments, expenses, regular bills and the cash position.
  "src/lib/tally-suggestions.integration.test.ts",
  // The Tasks app: closing with proof, transfers with consent, a manager's move.
  "src/lib/tasks/tasks.integration.test.ts",
  // The Studio: posters only for your own book, recipes that redraw, bulk skips
  // said in words, and an upload published only by somebody given approval.
  "src/lib/studio/studio.integration.test.ts",
  // My posters with the forwarding history in its table: one row per poster or started-list recipient, never twice; scope and removed records.
  "src/lib/studio/history.integration.test.ts",
  // Upload & Bulk Forward: upload checks, recipients in scope, per-recipient status, and a cancel that never unsends.
  "src/lib/studio/forward.integration.test.ts",
  // The WhatsApp Inbox on a fake Kapso: the company number judged from Kapso, signed webhooks stored once, CRM names, window/DND refusals, one press of Send = one message.
  "src/lib/studio/inbox.integration.test.ts",
  // The Studio Timeline: one permanent row per recipient per act, provider status only from Kapso, scoped reads and history API.
  "src/lib/studio/timeline.integration.test.ts",
  // The Inbox scoped to the CRM's ownership, explicit-only, bulk-forward outcomes, and the (off) Org Chart approval routing.
  "src/lib/studio/inbox-scope.integration.test.ts",
  // Direct action calls, the weekly limit across the CRM and the Studio, and the manual refresh's neutral answer and minimum interval.
  "src/lib/studio/inbox-audit.integration.test.ts",
  // A poster sent as the approved template where WhatsApp takes nothing else: no chat yet, a closed window, the placeholder chat folding into Kapso's, every other safeguard.
  "src/lib/studio/inbox-template.integration.test.ts",
  // Sending an uploaded poster: past fifty, only the ticked, failures and unanswered sends, deactivated, and STOP.
  "src/lib/studio/forward-send.integration.test.ts",
  // Product Sharing: the approved product_sharing template with each person's name and the product, every safeguard, Failed and delivered, and the plain forward unchanged.
  "src/lib/studio/product-share.integration.test.ts",
  // The Locker: register scope, renewals that supersede, one reminder digest;
  // the vault's dual control, audit-before-plaintext, tamper and break-glass rules.
  "src/lib/locker/register.integration.test.ts",
  "src/lib/locker/vault.integration.test.ts",
  // Routines: one task a day per routine, changed only by its setter or a manager.
  "src/lib/tasks/routines.integration.test.ts",
  "src/lib/tasks/audiences.integration.test.ts",
  "src/lib/tasks/automations.integration.test.ts",
  "src/lib/tasks/permissions.integration.test.ts",
  "src/lib/tasks/lists.integration.test.ts",
  "src/lib/tasks/covers.integration.test.ts",
  // Meetings: who may add a suggested task, two Adds make one, Undo, the queue after a failed re-read.
  "src/lib/meetings/meetings.integration.test.ts",
  "src/lib/crm-accounts-impact.test.ts",
  // Expense reimbursements settle one month each: the payment, its limit, and the migration.
  "src/lib/expense-payout-months.test.ts",
  // An issued credit note cancelled; a manual payout corrected while unpaid.
  "src/lib/accounts-corrections.test.ts",
  // Add CN: raised by a clerk, approved by an admin, numbered by Tally.
  "src/lib/credit-note-raise.integration.test.ts",
  "src/lib/order-decisions-impact.test.ts",
  // Correcting a promise, complaint, reminder or opportunity; cancelling and withdrawing.
  "src/lib/crm-edit-actions.test.ts",
  // Edit/delete from the page that lists it: a sample request before dispatch,
  // a close/reopen request withdrawn, an office-entered expense, reported payments on bills.
  "src/lib/edit-delete-gaps.test.ts",
  // An edit or a CSV re-import keeps every field it was not given.
  "src/lib/customer-field-preservation.integration.test.ts",
  // Only the collector, or whoever handles the customer, marks a receipt deposited or bounced.
  "src/lib/mbos-receipt-marking.test.ts",
  // Adding a customer from Accounts, and it reaching every app on its own.
  "src/lib/customer-create.test.ts",
  // Converting a lead straight to a customer from Accounts — the bypass.
  "src/lib/lead-bypass.test.ts",
  // A lead is raised inside the salesman's own area, and lands there.
  "src/lib/lead-territory.test.ts",
  // A lead raised on the web is under its owner's Org Chart manager at once.
  "src/lib/lead-web-sales-manager.test.ts",
  // A refused handset record is held for the office, not left on the phone.
  "src/lib/mbos-held.test.ts",
  "src/lib/lead-scope.test.ts",
  // Manager authority: the managers above a leaver work their leads; ownership never moves.
  "src/lib/manager-authority.test.ts",
  // Editing a field order before approval, and asking to change it after.
  "src/lib/order-change.test.ts",
  // "Add another order" on a customer record: judged against the exact pending order clicked.
  "src/lib/add-another-order.test.ts",
  // A TeleCRM TO is editable by its taker until Accounts decide it, refused on the server after.
  "src/lib/my-order-edit.test.ts",
  // The products on an order: the one reading every CRM screen shares.
  "src/lib/order-products.test.ts",
  // A field payment's remainder is on account once, not twice.
  "src/lib/mbos-payment-on-account.test.ts",
  // Money at the edges of a field sync: a settled bill named, the overdue
  // block, the order's financial year, ordered-not-billed, receipt decisions.
  "src/lib/mbos-money-edges.test.ts",
  // A reminder is due on a real day, not in the past, and only its people move it.
  "src/lib/reminder-guards.test.ts",
  // The ERP: access, powers, working location and the masters.
  "src/lib/erp/erp-foundation.test.ts",
  "src/lib/erp/erp-designations.test.ts",
  "src/lib/erp/erp-purchase.test.ts",
  // Inventory Accuracy Control: a requirement waits for a blind count; a red
  // flag is recounted by somebody else; stock moves only through an approved
  // adjustment; missing records and the daily cycle count.
  "src/lib/erp/erp-stock-check.test.ts",
  // Stock adjusted by hand from its row, and the stock inquiry.
  "src/lib/erp/erp-stock-adjust.test.ts",
  // Empty drums, scrap sale and vendor-returnable drums: the PRD's acceptance
  // tests — FIFO allocation, strict separation, receivables matched from
  // Petty Cash/Bank, corrections approved by somebody else.
  "src/lib/erp/erp-scrap.test.ts",
  "src/lib/erp/erp-drum-stock.test.ts",
  "src/lib/erp/erp-drum-acceptance.test.ts",
  "src/lib/erp/erp-returns.test.ts",
  // Can photos and look-alike can groups: grouping by name never moves a can
  // somebody placed, photos are capped and taken off without deleting.
  "src/lib/erp/erp-can-groups.test.ts",
  "src/lib/erp/erp-uoms.test.ts",
  // Purchase and production, department by department.
  "src/lib/erp/erp-departments.test.ts",
  "src/lib/erp/erp-production.test.ts",
  // The factory floor app: one key posts once, stock refuses at the step,
  // full packing batches only, loading checked but never dispatched.
  "src/lib/factory/factory.test.ts",
  // SFG QC → refill → box ids → the dispatch desk's scan, override and
  // Do Verified → tracing a box, a lot and an order both ways.
  "src/lib/erp/erp-traceability.test.ts",
  "src/lib/erp/erp-sales.test.ts",
  "src/lib/erp/erp-logistics.test.ts",
  "src/lib/erp/erp-porter.test.ts",
  // Customer order tracking: one link per order, every step recorded once, holds, documents, messages.
  "src/lib/erp/erp-order-tracking.test.ts",
  "src/lib/erp/erp-money.test.ts",
  // Who holds the company's cash, which cash it is, and passing it between people.
  "src/lib/erp/erp-cash-people.test.ts",
  // A name stored as text becomes an account id only through the person directory, and never by a guess.
  "src/lib/person-ids-backfill.test.ts",
  // Accounts → Bank statement management: upload, import only what is new,
  // match each line to what explains it, and the PDF's seven days.
  "src/lib/bank-statements.test.ts",
  "src/lib/erp/erp-book.test.ts",
  // An administrator corrects or cancels an invoice: every figure rebuilt,
  // stock that left stays out, money on account, nobody else may.
  "src/lib/erp/invoice-correction.test.ts",
  // The Order Hub, Option A: Accounts approve the TO, duplicates, editing until Bill it.
  "src/lib/erp/order-hub-accounts.test.ts",
  // One catalogue on every order form: held products through Accounts, retired ones not offered.
  "src/lib/shared-catalogue.test.ts",
  "src/lib/erp/erp-scale.test.ts",
  "src/lib/erp/erp-ai.test.ts",
  "src/lib/erp/erp-ai-reading.test.ts",
  // The HRMS restructure: tabs open with their screen, a head reaches their
  // team and office only, and the audit's fixes hold.
  "src/lib/hrms/integration/restructure.test.ts",
  // Every HRMS delete says what it takes with it, is refused bare, and does
  // what its report said once confirmed.
  "src/lib/hrms/integration/impact.test.ts",
  // The workday clock: punch in, breaks, idle, claims, the lock and a holiday
  // worked as extra.
  "src/lib/hrms/integration/workday.test.ts",
  "src/lib/hrms/integration/row-gaps.test.ts",
  // Salary advance requests: the limit by service, three desks each a
  // different person, paying writes the advance; My HR reads it back.
  "src/lib/hrms/integration/advances.test.ts",
  // Exits: clearance from the asset register, HR prepares and accounts pays,
  // shown recoveries never deducted, settling ends the employment; the nominee.
  "src/lib/hrms/integration/exits.test.ts",
  // Payroll runs as cycles: who is in which cycle, calculate / check / approve
  // by three different people, the bank file only once approved, reopening
  // with a reason, paying closes the claims it settled.
  "src/lib/hrms/integration/payroll-runs.test.ts",
  // HR verification gates payroll for a record signed up in HRMS; the audit trail
  // cannot be edited or deleted.
  "src/lib/hrms/integration/payroll-gate.test.ts",
  // Aadhaar, PAN and bank numbers sealed at rest: the backfill, every read that
  // still needs the number, the sign-up and edit forms, and the HR sheet sync.
  "src/lib/hrms/integration/id-seal.test.ts",
  // Statutory rates by version: Admin drafts, HR reviews, the Owner approves, from the
  // first of a month no approved payroll has reached; the settings no longer save them.
  "src/lib/hrms/integration/statutory.test.ts",
  // The admin sets a Basic and PF / ESIC eligibility from a month; payroll works PF on it.
  "src/lib/hrms/integration/salary-structure.test.ts",
  // Company cash the ERP handed a person: shown with their advances, a line on the exit statement, settling waits.
  "src/lib/hrms/integration/erp-cash.test.ts",
  // Leaving from the employee's side: resign, HR accepts, the approved statement is theirs to read, and questions.
  "src/lib/hrms/integration/resignation.test.ts",
  // Bonus: HR adds, the Owner approves, accounts pays.
  "src/lib/hrms/integration/bonus.test.ts",
  // The field app's final scores and kilometres, imported by source id; importing again adds nothing.
  "src/lib/hrms/integration/sales-import.test.ts",
  // The PRD scorecards: weights per role, attendance and tasks from their sources, results with evidence, an appeal.
  "src/lib/hrms/integration/scorecard.test.ts",
  // The employee record page: HR sees all, a manager their team without IDs
  // or pay; a reveal needs a reason and is logged without the number; HR's
  // tick lapses when a fact changes; an employee's address change waits for
  // HR; nominee shares never pass 100%; documents; the reminder.
  "src/lib/hrms/integration/employee-record.test.ts",
  // Policies: HR publishes versions, an employee it applies to acknowledges
  // once with their own record, a new version asks again, HR sees who has not.
  "src/lib/hrms/integration/policies.test.ts",
  // HR's attendance register: cells and Paid days as payroll counts them, a
  // correction kept beside the punch, the day off worked, the monthly lock.
  "src/lib/hrms/integration/attendance-register.test.ts",
  "src/lib/hrms/integration/attendance-grace.test.ts",
  // Hire: identity is the phone, gating is enforced, an override is a named
  // act, an interviewer's scope is narrow, and the record is append-only.
  "src/lib/hire/integration/core.test.ts",
  // The Onboarding & Training PRD: compensation approval, documents and the
  // background check, employment documents and courier, provisioning,
  // assets acknowledged by the employee, retraining and the track complete.
  "src/lib/hire/integration/onboarding.test.ts",
  // The call assistant: learning from logged calls, reading with no model,
  // and the save writing back what the call was really logged as.
  "src/lib/call-intel.test.ts",
  // "They called us", completed: the opportunity answer and its worklist, next
  // actions handed to the people they belong to, the ERP/ledger snapshot read
  // by the server, and the history drawing what a call recorded.
  "src/lib/they-called-us.test.ts",
  // The visit assistant: scope, no model, the switch, and the visit writing
  // back what it was really saved as.
  "src/lib/visit-intel.test.ts",
  // A task with a form: assigned on the dashboard, answered on the handset,
  // and every salesman's answers read back side by side.
  "src/lib/task-campaigns.test.ts",
  "src/lib/accounts.test.ts",
  // Vendor payouts: the purchase register as payouts, payment days, invoices.
  "src/lib/vendor-payouts.test.ts",
  // The Website CMS: what is saved stays saved, publishing is atomic and honest about the live site, and the server refuses who may not.
  "src/lib/website-cms/website-cms.test.ts",
  // The review workflow's tables: what the migration itself enforces, whatever code writes the row.
  "src/lib/website-cms/review-schema.test.ts",
  // The review workflow itself, called as people with different grants: who may assign, edit, submit, decide and publish, and what an approval covers.
  "src/lib/website-cms/review-workflow.test.ts",
  // What the Website screens SHOW: where assignments are enforced, an editor's lists, counts and entry points are their own work and nobody else's.
  "src/lib/website-cms/review-visibility.test.ts",
  // Who is TOLD what: each step's recipient, wording and link, that nobody else is told, that a broken bell changes nothing, and the launcher tile and hourly sweep.
  "src/lib/website-cms/review-notifications.test.ts",
  "src/lib/bill-paging.test.ts",
  // A call's own reminder is folded onto the call in the All view.
  "src/lib/timeline-fold.test.ts",
  "src/lib/feedback.test.ts",
  // Fixing a report: what it needs, the issue, Claude, and closing once live.
  "src/lib/feedback-fix-flow.test.ts",
  // The bell, one app at a time: the SQL and the browser agree on the app.
  "src/lib/notification-apps.db.test.ts",
  // Who an event reaches: a slot switched off, people added, the access and active checks.
  "src/lib/notify-event.db.test.ts",
  "src/lib/mcp/access-live.db.test.ts",
  // Hiring through the AI connector: every Hire role, what each sees, and the fields that never leave.
  "src/lib/mcp/hire-tools.db.test.ts",
  // The connector's "why" answers are the app's own: list place, dues, score.
  "src/lib/mcp/explain.db.test.ts",
  // The three permanent tools, through the real endpoint: same access, record and previews as the tool they name.
  "src/lib/mcp/gateway.db.test.ts",
  // A field document tagged to named salesmen: who gets it, who loses it, and
  // the file past a megabyte that the old server-action upload refused.
  "src/lib/document-tagging.test.ts",
  "src/lib/activity-location.test.ts",
  "src/lib/salesman-day.test.ts",
  /* Home time: the trail against the home pin, into the hours. */
  "src/lib/home-time.integration.test.ts",
  // Activity history: MBOS visits are the record, the old app's sheet its past.
  "src/lib/activity-history.test.ts",
  // The server's end-of-day punch-out reminder: found, claimed, sent once.
  "src/lib/punch-out-reminders.test.ts",
  "src/lib/positions-endpoint.test.ts",
  "src/lib/field-book.test.ts",
  "src/lib/leads-list.test.ts",
  "src/lib/outstanding-import.test.ts",
  "src/lib/monthly-targets.test.ts",
  "src/lib/performance.test.ts",
  "src/lib/owner-dashboard.test.ts",
  "src/lib/founder-dashboard.test.ts",
  // HQ notes: edited and deleted by their author only, the audit log never rewritten.
  "src/lib/founder-notes.test.ts",
  "src/lib/expense-policy.test.ts",
  "src/lib/travel-on-visit.test.ts",
  // An expense and every file behind it: several per claim, one that uploaded
  // before the claim existed, who can open them, and the Decide dialog's read.
  "src/lib/expense-attachments.test.ts",
  "src/lib/day-evidence.test.ts",
  "src/lib/check-in-gate.test.ts",
  "src/lib/credential-issue.test.ts",
  "src/lib/whatsapp-api.test.ts",
  "src/lib/whatsapp-automation.test.ts",
  "src/lib/wati-backfill.test.ts",
  "src/lib/lead-trash.test.ts",
  "src/lib/lead-twins.test.ts",
  "src/lib/account-identity.test.ts",
  "src/lib/change-password.test.ts",
  // 2FA on the web: codes that work once, the try limit, a lost phone, the admin reset.
  "src/lib/two-factor.integration.test.ts",
  "src/lib/otp.test.ts",
  "src/lib/either-identifier.test.ts",
  "src/lib/one-account-per-employee.test.ts",
  "src/lib/website-access-save.test.ts",
  "src/lib/access-candidates.test.ts",
  "src/lib/access-leftovers.test.ts",
  "src/lib/access/access-screens-backfill.test.ts",
  "src/lib/access/screen-access-switch.test.ts",
  "src/lib/access/tab-grants.integration.test.ts",
  // 0372: Purchases' three tabs become three pages and nobody's access moves.
  "src/lib/access/erp-purchases-split.integration.test.ts",
  "src/lib/access/erp-ticks-everywhere.integration.test.ts",
  // Purchase actions need the page's Edit or Delete tick, on the list and at the server.
  "src/lib/erp/erp-purchase-ticks.integration.test.ts",
  // Lot testing, Bills and Drum labels as desks: buckets, waiting, the group bill, the label print log.
  "src/lib/erp/erp-purchase-desks.integration.test.ts",
  // Lot testing on the factory phone: the ERP's queue, Record test, evidence, Verify — under the ERP's own access.
  "src/lib/factory/lot-test.integration.test.ts",
  // Reached transporter from the factory phone: the department, the 500 m check, the pin, the retry, the desk's answer.
  "src/lib/factory/reach.integration.test.ts",
  "src/lib/storage-fallback.test.ts",
  "src/lib/relationship-handover.test.ts",
  "src/lib/seat-mirrors.test.ts",
  // The people at a customer: the list and the columns it mirrors cannot
  // disagree, a column written directly is folded in, and the full edit form.
  "src/lib/customer-contacts.integration.test.ts",
  "src/lib/place-master.test.ts",
  "src/lib/place-tree-filters.test.ts",
  "src/lib/territory-requests.test.ts",
  // Outstation tours: asked with nights, approved for an advance, ended early,
  // proposed from the office — and back down on the bootstrap and the delta.
  "src/lib/outstation-tours.test.ts",
  // HR schedules, changes, cancels and back-dates a salesman's tour.
  "src/lib/hr-tour-scheduler.test.ts",
  // Outstation tour money: food from HR's times, claim rules, advances and settlement.
  "src/lib/tour-expense.test.ts",
  // Who a holiday reaches — company, state, city, named — on the right phones.
  "src/lib/holidays.test.ts",
  // Price lists: the engines are pure and the reader is pinned against the
  // four real documents, so what is left for a database is publishing,
  // superseding, the hierarchy through the real service, and the refusal.
  "src/lib/price-lists.integration.test.ts",
  // Lists made here rather than read in: the editor's sheet becomes exactly
  // its rates, publishing stores the PDF read back cell by cell, and the
  // price desk is Accounts and the Founder Dashboard — not a sales manager.
  "src/lib/price-sheets.integration.test.ts",
  // The price-list bug fixes (Oct 2026): writes and versions, resolution and
  // variance, the editor and the PDF import, and the handset/ERP price checks.
  "src/lib/price-fix-a.integration.test.ts",
  "src/lib/price-fix-b.integration.test.ts",
  "src/lib/price-fix-c.integration.test.ts",
  "src/lib/price-fix-d.integration.test.ts",
  // Price books: a change edited, checked, approved by somebody else and put
  // live on its date — maker-checker, the second approver, the instruction.
  "src/lib/price-books.integration.test.ts",
  // One price list per shop, and leaving shops out of a list.
  "src/lib/price-one-list.integration.test.ts",
  "src/lib/price-today.integration.test.ts",
  // Watch: every order line against the book revision live on its own date.
  "src/lib/price-watch.integration.test.ts",
  // A PDF you already have, brought in as a change on its book, and read by three readers.
  "src/lib/price-imports.integration.test.ts",
  // Overrides: a special price with dates, applied through the shop's agreed
  // list on the days it starts and ends; a request approved as one.
  "src/lib/price-overrides.integration.test.ts",
  "src/lib/sample-logistics.test.ts",
  "src/lib/enquiries.test.ts",
  // The enquiry desk's edits and removals: entered by hand, corrected over the
  // submission, own notes, follow-ups moved and cancelled, spam as a stage.
  "src/lib/enquiry-edits.test.ts",
  // A website enquiry becomes a lead by hand, through the one writer, and only
  // the people granted the calling desk can work it: the four forms that may,
  // the atomic link, assignment and who sees an unowned lead, and the
  // migration that keeps the desk from reaching every existing CRM user.
  "src/lib/lead-from-enquiry.test.ts",
  // Change owner: everybody listed, Unassigned a real choice, the desk rule unchanged.
  "src/lib/lead-owner-choices.test.ts",
  // The telecaller's calling desk itself: three calls, Ready for Prospect, and
  // that asking for a Prospect is not being one.
  "src/lib/lead-calling-desk.test.ts",
  "src/lib/lead-call-followup.test.ts",
  "src/lib/lead-prospect-conversion.test.ts",
  // The calling desk's voice assistant: that it writes only a draft, refuses
  // outside its scope before reading anything, and that Call 1/2/3 voice
  // proposals save and narrow through the unmodified existing path.
  "src/lib/lead-call-intel.test.ts",
  // The lead intake form's voice assistant: that it only reads, refuses outside
  // its permission and module before reading anything, and that the form's own
  // captureLead is still the only way a lead is made.
  "src/lib/intake-intel.test.ts",
  // The Manager verification dialog's voice assistant: that it reads and writes
  // one audit draft only, belongs to the CRM Sales Manager workspace, asks lead.verify
  // before reading, and that verifyProspect is still the only way a lead is verified.
  "src/lib/verify-intel.test.ts",
  // The Convert to Prospect dialog's voice assistant: that it reads and writes one audit
  // draft only, belongs to the CRM Sales Manager workspace, asks lead.work before reading,
  // never replaces a value the salesman entered, and that convertProspect is still the only
  // writer of the converted values.
  "src/lib/convert-intel.test.ts",
  // Lead Management → Lost: the module gate, the list narrowed by the same
  // scope every other lead list runs through, stage-at-loss read off the
  // closing transition rather than guessed, and the next-action/nurture-task
  // cleanup touching only the lead and the tasks it is actually about.
  "src/lib/lead-lost.test.ts",
  // Resuming a PARKED lead: judged from the rung the park came from rather than
  // from a rung `on_hold` does not have — with the target's gate, §24 and the
  // manager rules for stepping backwards all still applying, from the console
  // and from the handset.
  "src/lib/lead-resume-hold.test.ts",
  // The four worklists that left the navigation as screens and live on as VIEWS
  // of the lead list — suspect decisions, on hold, nobody working these,
  // handovers: each one definition, the count on the desk line equal to the list
  // it opens, parity with the old readers, and the sales-seat scope for handovers.
  "src/lib/lead-worklist-views.test.ts",
  // Reversing a Lost lead, from the Sales Manager's door and the Telecaller's,
  // over one shared implementation: the same row and id, the loss kept in the
  // history, a failed verification asked again, a lead lost at Call 3 callable
  // again with every call kept, one reopen from two simultaneous requests, and
  // the ladder's gates still applying to what comes back.
  "src/lib/lead-reopen.test.ts",
  // All Leads → Change stage → Lost: the reason the modal now sends, validated
  // by the server, a mixed batch reported by name, and a bulk loss reversed by
  // the existing reopen with its history intact.
  "src/lib/lead-bulk-lost.test.ts",
  // All Leads -> Change stage -> On hold: the answers a park demands, per-lead owners, ended leads refused.
  "src/lib/lead-bulk-hold.test.ts",
  // A lead still at the old new/contacted stage moves to Suspect once it has a
  // funnel sales type; every other off-ladder move is still refused.
  "src/lib/lead-move-to-suspect.test.ts",
  // Dead Leads: a Lost lead made permanently dead by its Org Chart manager and
  // read-only for ever — eligibility, approver routing (missing / inactive
  // manager refused, never re-routed), duplicates, who may decide, rejection
  // leaving the lead alone, and the database + server + handset locks.
  "src/lib/lead-dead.test.ts",
  // Paid freight from the order sheet rides the nightly: it runs, reports what it wrote, and a second night writes nothing.
  "src/lib/nightly-paid-freight.integration.test.ts",
  // Several selected Lost leads: every one goes for approval, one bell message.
  "src/lib/bulk-dead-requests.test.ts",
  // …and the imports that could meet one: skipped, said so, and the rest carries on.
  "src/lib/lead-dead-imports.test.ts",
  // The Telecaller-owned Qualification workflow, Prospect to Sample/Trial.
  "src/lib/telecaller-qualification.test.ts",
  // Intake: what they want, in words or from the catalogue — and never the Calling Desk Product answer.
  "src/lib/lead-intake-product.test.ts",
  "src/lib/lead-source-scope.test.ts",
  // A fresh CRM/Sales grant made through the CLI, the provisioning endpoint
  // or the back-office bulk provision must not carry an offByDefault module
  // (the calling desk, the Sales Manager seat) along for free — and an
  // administrator's automatic reach into the desk must survive that fix.
  "src/lib/services/app-provisioning.test.ts",
  // The Sales Manager lead pipeline: reads counted in SQL, every mutation
  // persisted, the distributor track, and authorisation — including the one
  // place read scope and write scope disagree, pinned rather than fixed.
  "src/lib/sales-manager-pipeline.test.ts",
  // A "Login as …" link opens one session, however often it is submitted.
  "src/lib/impersonation-token.test.ts",
  // The same screens mounted in the CRM: one scope (sales_manager_id) for what
  // is drawn and for what may be done to it, admin sees all, owner-only and
  // unassigned leads are nobody's, and no other screen's scope moved.
  "src/lib/crm-sales-manager.test.ts",
  // Verification follows lead.sales_manager_id: the seat holder verifies, at any CRM level.
  "src/lib/lead-verifier-seat.test.ts",
  // A verifying call's readiness answer moves the lead through the stage engine; GST validation and the manager review are never overridden.
  "src/lib/lead-readiness-move.test.ts",
  // Qualification: the Salesman collects, the Sales Manager validates GST and reviews.
  "src/lib/qualification-flow.test.ts",
  // The consolidated Qualification review (each question once) and the optional verification call that follows its save.
  "src/lib/consolidated-review-call.test.ts",
  // Step 1 of the Sales Manager's verification: the 14 items read-only, the call FIRST, confirm opens Qualification, reject sends it back to the owner.
  "src/lib/prospect-review-flow.test.ts",
  "src/lib/lead-submit-flow.test.ts",
  "src/lib/lead-flow-audit.test.ts",
  // A lead the Sales Manager raised herself is approved by the person Mahek designates.
  "src/lib/self-raised-approver.test.ts",
  // Who verifies a Prospect on each of the three workflows, kept apart: a Telecaller's lead,
  // a Sales Manager's own, and everything a salesman or a seat already routes.
  "src/lib/telecaller-verifier-routing.test.ts",
  // The third verifier: a lead a Salesman raised or holds goes to the person
  // `leads.fieldVerifierEmail` names, by the seat the Sales Manager already has.
  "src/lib/field-verifier-routing.test.ts",
  // Editing a SKU end to end: a rename keeps the old name as an alias and survives a re-import; the ERP packing row.
  "src/lib/catalogue-edit.test.ts",
  // Turning a sign-in off and clearing a saved key, through the impact modal: refused until confirmed, and the report names what moves.
  "src/lib/impact/admin-removals.test.ts",
  // Saving where a salesman works can hand him the shops in those places — only the count shown, only with customer.reassign.
  "src/lib/area-handover.test.ts",
  // A journey day can name several cities: `city` stays the primary, `cities` the full ordered list; a single city is stored as it always was.
  "src/lib/journey-multi-city.test.ts",
  // Narrowing where a salesman works says what it leaves outside, per state, and Save refuses a missing or stale yes — a district, a town or a typed city.
  "src/lib/where-they-work-outside.test.ts",
  "src/lib/org-chart-verification.test.ts",
  // A lead still at the legacy `new` / `contacted` stage converts to Prospect once the desk
  // gives it a sales type: it is relabelled as the Suspect it is, not refused as off-ladder.
  "src/lib/convert-legacy-stage.test.ts",
  // A lead's owner is respected: a Sales Manager's lead is not a Telecaller's.
  "src/lib/lead-owner-visibility.test.ts",
  "src/lib/sales-manager-desk-queues.test.ts",
  // The dashboard reads its four figures from `queueProgress`, which must stay
  // exactly equal to what `getQueue` would have said. That equivalence is only
  // checkable against a real book, so it lives here rather than in the pure set.
  "src/lib/queue-progress.test.ts",
  // The queue ranks calls by a cached median now. If the cache and the
  // subquery it replaced ever disagree, the calling list silently reorders.
  "src/lib/typical-order-cache.test.ts",
  // The sheet projection and the cycle recompute run together every thirty
  // minutes. That a pass over an unchanged book writes no tuple is only
  // checkable against a real database — `xmin` is the witness — so it lives
  // here, and it will regress silently the moment anything stops comparing.
  "src/lib/projection-idempotence.test.ts",
  // The same question one layer up, in the SYNC rather than the projection:
  // re-reading an unchanged tab must write no staging row. It also pins the
  // three things a difference-based withdrawal could break — a real change
  // landing, a row that left being marked, and a row the sheet takes back.
  "src/lib/staging-idempotence.test.ts",
  // Raw SQL returns bigint and numeric as NUMBERS (src/db/index.ts), and an
  // account is one payroll row: the two bugs behind a Cost and return screen
  // that concatenated salaries and listed one salesman twice.
  "src/lib/numbers-from-sql.test.ts",
  // WhatsApp's Read level is refused by the actions, from either app, and a
  // grant made before the level existed is still Write.
  "src/lib/whatsapp-read-write.test.ts",
  // Suites that were written but never added to this list, so they had not run
  // since they landed (found by the 2026-11-25 audit). All green when added.
  "src/lib/associate-sales-manager-team.test.ts",
  "src/lib/lead-followup.test.ts",
  "src/lib/lead-intake-gst.test.ts",
  "src/lib/lead-stage-selection.test.ts",
  "src/lib/leads-activity-ownership.test.ts",
  "src/lib/qualification-review-journey.test.ts",
  "src/lib/salesman-lead-routing-priority.test.ts",
  "src/lib/unlimited-calls-check-visits.test.ts",
  "src/lib/mbos-todos.test.ts",
];

/*
 * `--shard i/N` runs one balanced slice of the list above — see
 * integration-shards.mjs. Each shard is its own CI job with its own database,
 * and within it the files still run one after the other. Without the flag
 * every file runs, exactly as before.
 */
let shard = null;
try {
  shard = shardFromArgv(process.argv.slice(2));
} catch (e) {
  console.error(`${e.message}
Usage: run-integration.mjs [--shard i/N]`);
  process.exit(2);
}
const selected = shard ? filesForShard(files, shard) : files;
if (shard) {
  console.log(`Shard ${shard.index}/${shard.count}: ${selected.length} of ${files.length} suites.`);
}

let failed = 0;
for (const file of selected) {
  try {
    execFileSync("npx", ["tsx", "--conditions=react-server", "--test", file], {
      stdio: "inherit",
      env: { ...process.env, NODE_ENV: "test", DATABASE_URL: testUrl },
    });
  } catch {
    failed++;
    console.error(`\n--- ${file} FAILED ---\n`);
  }
}

if (failed) {
  console.error(`${failed} of ${selected.length} integration suites failed.`);
  process.exit(1);
}
