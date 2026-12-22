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
