# Correcting and cancelling sales invoices (December 2026)

Admin Console → Invoices (`/admin/invoices`). The client's words: only Admin may
edit or cancel an invoice, at any stage, including after dispatch; a reason is
mandatory; every change keeps the old value, the new value, who and when.

**Who.** `invoice.correct`, held by the PLATFORM administrator alone
(`requirePlatformAdminUser`), checked in the action, in the impact kind and on
the pages. No level of Accounts or of the ERP holds it. The ERP's own Change
invoice, Undo billing, Change GST and Replace invoice PDF work only UNTIL the
invoice is approved (`finalInvoice` in `screens/sales.ts`): before that it is
still being made, after that it is a correction.

**Where.** Links appear only for holders: ERP Orders, Order details and the
Invoice tab; the row menu on Accounts › Sales bills and Sales Dashboard ›
Invoices. The history (`CorrectionList`) is on the ERP Invoice tab, in every
opened bill, on the console and on Accounts › Tally › Corrected invoices.

**What is corrected.** A ref is `erp:<order no>` (the WHOLE invoice: every ERP
order that party has on that number) or `bill:<id>` for a bill with no ERP
order, where only the header and the amount can change. ERP lines are corrected
in place, then `syncBookOrders` rebuilds the order and bill rows — the same rows,
so nothing is duplicated — and the ordinary recompute functions rebuild
outstanding, statuses, buying cycle, follow-up and salesmen's figures, for both
customers when the customer changed. Never write a figure by hand here.

**Stock does not move.** Goods that left stay out until a customer return.
`erp_orders.dispatched_qty_cans` keeps what physically left when the billed
quantity changes later: stock, logistics, tracing and returns read
`coalesce(dispatched_qty_cans, qty_cans)`, billing reads `qty_cans`. A product
swapped after dispatch cancels the old line (it keeps its batches) and adds a
new one with 0 dispatched. Cancelling after dispatch sets lines to `Cancel` and
KEEPS their details and batches, so the goods can still be returned; that return
raises no credit note, because the sale is already gone.

**Money is never lost.** On a cancel or a change of customer, what was received
stays with the customer who paid it, on account. On a reduction only the excess
over the new total moves, newest confirmed first. Settlements assumed by an
import (`sheet_import`) were never money and never become credit. An issued
credit note has to be cancelled first.

**A cancelled number is spent.** `cancelledInvoiceNumbers` refuses it in `doBill`,
Change invoice, corrections and the next Tally number. A number merely edited
away from is free, once Tally no longer holds it.

**GST.** When Tally shows a live IRN or e-way bill and the change touches what is
on paper, the admin must say the e-invoice was cancelled on the portal or a GST
credit note was issued, with its reference. It is stored on the correction.

**Tally is never written to.** A correction stays `pending` until the half-hourly
read agrees (`tallyStillToDo`), judged only by a read that STARTED after the
correction, then becomes `done`. A later correction of the same invoice
supersedes the earlier one but still wants the first number gone. The Tally
comparison marks these rows "Corrected here" so nobody recreates the bill.

**Customers.** The tracking link of a cancelled invoice says it was cancelled and
serves no PDF; on a change of customer the old link opens nothing. No message is
sent by itself.

**Phones.** A changed bill is resent. A cancelled or moved one is a
`customer_bills` tombstone, withheld when the same pull resends the bill
(`withoutResent`). An installed app from before December 2026 ignores that
tombstone until it is updated.

Table `invoice_corrections` (0475); engine `lib/engines/invoice-correction.ts`;
service `lib/services/invoice-correction-service.ts`; tests
`lib/erp/invoice-correction.test.ts`.
