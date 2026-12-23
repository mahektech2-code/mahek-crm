# Customer status: Lost / Dead

<!-- Read AGENTS.md first. Requirements 13.3-13.6 and 14. -->

**Five customer statuses, one list.** `lib/customer-status.ts` is the only place
the set and what each CLOSES is written: `active` and `inactive` are calculated
(`recomputeInactivity`, nobody types them); `deactivated`, `lost` and `dead` are
decisions. Automatic calculation reads past none of the three and writes none of
them (`engines/inactivity.ts`); the party sheet cannot undo them
(`status_decided_at` is set by every decision).

**Lost and Dead are CUSTOMER statuses and are separate from a lead's lost/dead**
(`lead_stage`, the lead trash). Nothing here touches those flows or columns.

**A request is a row, and a status changes only on approval.**
`customer_status_requests` (kind `lost` / `reactivate_lost` / `dead`; status
`pending` / `approved` / `rejected` / `withdrawn`; one pending per customer and
kind). `services/customer-status-request-service.ts` is the one place who may do
what is decided; the actions are thin doors.

- Lost: the account's own salesman (or an Admin) asks; the customer's Sales
  Manager (his team: the seat holder, or the salesman's `reports_to`) or an Admin
  decides. Direct customers only (not leads, not third-party).
- Lost -> back: the salesman, the team's manager or an Admin asks; the team's
  manager or an Admin decides; approval sets `active` and `recomputeInactivity`
  places them honestly.
- Dead: a team manager (or Admin) asks; ONLY an Admin decides, with remarks
  required; the outstanding is recorded on the request and shown on the screen.
  Dead is never reopened: nothing brings it back, the existing deactivation
  decision refuses it, the ERP activate/deactivate actions refuse it.
- Every raise and decision is audited (`customer.lost_requested` ...) and
  notified (`customers.status_request.raised` / `.decided`).
- The **Lost Review** list (`lostReview`, on /crm/status-requests) is read-only:
  `lostReview.afterDays` / `lostReview.afterCycles` (0 = off). It never writes.

**What each status closes (13.4 / 14).** Lost and Dead stop sales follow-up and
KEEP payment recovery: the Call Log keeps only the `paymentOverdue` reason for
them (`QueueCandidate.paymentOnly`); collections worklists and payment reminders
never filtered on these statuses and still include them. Only Dead blocks NEW
ORDERS (`blocksNewOrders`): refused in the CRM call save, the handset
`handleOrder` (rejection `not_permitted`, sentence `DEAD_NO_NEW_ORDERS`) and the
ERP order hub. Payments and visits still work. Pickers, price lists, targets,
marketing and analytics that meant "live customer" now exclude all three closed
statuses; payment-matching and the collections code were left on purpose.

## One resolver, six words (requirement 13.1 / 13.2 / 13.6)

`engines/customer-status.ts` (`resolveCustomerStatus`, pure) is the ONLY place
Active / At Risk / Inactive is decided; `lib/customer-status.ts` is the only
place the six words, their order (`DISPLAY_STATUSES`) and their tones
(`STATUS_TONE`; Lost / Deactivated / Dead are never green) are written. The CRM
and Accounts lists and records, quick view, call log, command centre,
top-customers analytics, territory map, ERP party list and the handset all read
them.

- **Direct customers with enough history only** (a MEASURED cycle and an
  INVOICED order). Anyone else - default cycle, never invoiced, lead,
  third-party - is plain Active, never At Risk / Inactive.
- **The clock is the last INVOICED order** (`lastInvoicedOrderDates`, the same
  definition as conversion). A pending, uninvoiced, cancelled, duplicate or
  fully returned order neither restores Active nor resets the clock. The Call
  Log's quieting still reads `last_order_date` (last PLACED); that is a
  different question and is untouched.
- **At Risk / Inactive at** 150/200 (Predictable), 175/250 (Variable), 200/300
  (Unpredictable) % of the representative cycle, Admin settings
  `customerStatus.atRiskPct.*` / `inactivePct.*` (checkConsistency: At Risk
  before Inactive). No predictability label yet but a measured cycle = the
  Variable row (reported as a question). The old `inactive.cycleMultiplier` /
  `health.*CycleMultiplier` keys stay readable and still drive the Call Log's
  "gone quiet" line and the owner's retention report; they no longer decide the
  customer status.
- **At Risk is a display word, never in the `customer_status` enum.** The enum
  stays active / inactive / deactivated / lost / dead, so the queue, the
  inactive watch and every closed-status rule behave exactly as before; only
  `Inactive` writes `status = 'inactive'` and a watch row. The word lives in the
  derived cache `customers.status_word` (with `reorder_due_on` /
  `reorder_state`), written by `recomputeInactivity` (after an order change,
  and the nightly sweep) and only where it MOVED, bumping `updated_at` so a
  handset pull carries it. `customerStatusLabel` (TS) and `STATUS_LABEL_SQL`
  agree: closed statuses win, third-party is Active, stored `inactive` is
  Inactive, `status_word = 'At Risk'` adds At Risk.
- **Legacy words**: Dormant -> Inactive, Closed -> Deactivated (`toDisplayStatus`);
  "New" is a relationship stage and "Slow payer" a flag, neither a status.
- **Reorder date** (`reorderFor`): last placed order + measured cycle; "due"
  from that day, "overdue" a whole cycle later - the Call Log's own
  `orderDue` / `orderOverdueFullCycle` rule (a test sweeps both).
