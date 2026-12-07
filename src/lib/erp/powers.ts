/* ---------------------------------------------------------------------------
 * The ERP's special powers (PRD §5.4), as data.
 *
 * The source hard-codes these against the AppSheet admin role and three email
 * addresses. Here each is a named power granted to a person
 * (`erp_user_powers`). An ERP ADMINISTRATOR — the admin level on the `erp`
 * grant, or a platform admin — holds every power without a row, the same way
 * an administrator holds every capability in `access-control.ts`.
 *
 * PURE and client-safe: the Settings screen lists what the account can do,
 * and every screen hides the columns a power reveals, so the browser needs
 * the names. Enforcement is `lib/erp/access.ts`, on the server.
 * ------------------------------------------------------------------------- */

export const ERP_POWERS = [
  "viewPurchaseMoney",
  "viewCost",
  "viewSalesRate",
  "viewSalesAmounts",
  "verifyTest",
  "verifyPurchase",
  "reopenPurchase",
  "purchaseBuyer",
  "approvePurchaseOrder",
  "lostStock",
  "customerStatus",
  "approveParty",
  "verifyOrders",
  "productionCheck",
  "editOrders",
  "requestBill",
  "checkInvoices",
  "decideRequests",
  "employeeAdmin",
  "approveSfgQc",
  "dispatchOverride",
  "stockControl",
  "scrapSale",
  "scrapAccounts",
  "scrapApprove",
  "returnApprove",
  "returnQc",
  "approveMoney",
] as const;

export type ErpPower = (typeof ERP_POWERS)[number];

export const ERP_POWER_LABEL: Record<ErpPower, { label: string; source: string }> = {
  viewPurchaseMoney: {
    label: "See purchase money",
    source: "Rates, GST, amounts and bill status on purchases (admin and the office in the source).",
  },
  viewCost: {
    label: "See cost and margin",
    source: "Costing on batches, fills, packing and stock, and margin on order lines (admin in the source).",
  },
  viewSalesRate: {
    label: "See sales rate",
    source: "The rate on taken orders (admin and two office accounts in the source).",
  },
  viewSalesAmounts: {
    label: "See sales amounts",
    source: "Discount, amount and final amount on orders and order details (admin and the office in the source).",
  },
  verifyTest: {
    label: "Verify quality tests",
    source: "Do Verify / Do Not Verified on a purchase test, which creates the register row (the CEO in the source).",
  },
  verifyPurchase: {
    label: "Set a purchase to Purchase Verified",
    source: "The only status the verifier sets on the purchase register (the CEO in the source).",
  },
  reopenPurchase: {
    label: "Set a verified purchase back to Pending",
    source: "“Do Pending” on the purchase register (admin in the source).",
  },
  purchaseBuyer: {
    label: "Decide how a requirement is bought (the buyer)",
    source: "Buyer decision: for an item whose purchase rule is “Buyer decides”, chooses direct purchase or quotations, per requirement.",
  },
  approvePurchaseOrder: {
    label: "Approve purchase orders",
    source: "Approves or sends back a purchase order before it can go to the vendor. Nobody approves a PO they raised themselves, unless they are an ERP administrator.",
  },
  lostStock: {
    label: "Write off to Item Lost Record",
    source: "Pick the reserved Item Lost Record godown on any form (the CEO in the source).",
  },
  customerStatus: {
    label: "Activate or deactivate customers",
    source: "Do Active, Do Deactive and Do Pending Party (admin and the office in the source).",
  },
  approveParty: {
    label: "Approve orders from pending customers",
    source: "“Approved By Admin” on a taken order (admin in the source).",
  },
  verifyOrders: {
    label: "Verify orders (back office)",
    source: "Checks an entered order against what the customer asked for — Verified, or sent back for correction with a reason — before production can mark it Ready. Told when an order's goods are Ready to bill (new in MahekOne: Order-to-Delivery PRD step 2).",
  },
  productionCheck: {
    label: "Production Head checks (Order Hub and MRP)",
    source: "Makes the Production Head's check of a new TO — duplicate, product, quantity — and clears an approved order for production against materials and capacity, or holds it (new in MahekOne: the Order Hub).",
  },
  editOrders: {
    label: "Edit orders before billing",
    source: "Edit order on the Orders screen: goods, cans, rates, discounts, the parties, the transporter and the dispatch day, until the order is billed. The Production Head edits orders through their own check; this gives the same Edit order to somebody else — the accounts desk that bills — without the Production Head's MRP check (new in MahekOne, Nov 2026).",
  },
  requestBill: {
    label: "Request bills from Accounts",
    source: "Request bill on a Ready order: Accounts make the bill in Tally and confirm it with the invoice number on their Bills to make in Tally page, and only then is the order billed. Also withdraws a request Accounts have not started. Nobody in the ERP enters a Tally invoice number for a new bill any more (new in MahekOne, Dec 2026).",
  },
  checkInvoices: {
    label: "Check invoices before dispatch",
    source: "Independently approves or rejects the Tally invoice against the order — customer, goods, quantity, invoice number, rate and discount. Dispatch waits for approval. Nobody checks a bill they entered themselves, unless they are an ERP administrator (new in MahekOne: Order-to-Delivery PRD step 6).",
  },
  decideRequests: {
    label: "Decide customer requests",
    source: "Accept or reject complaints and credit-note requests (admin and the CEO in the source).",
  },
  employeeAdmin: {
    label: "Administer the ERP's godowns and their staff",
    source: "Registering godowns and the staff who work at each (admin in the source, who also kept the employee directory). Giving ERP powers is NOT part of it: only a platform administrator changes access, on the Admin Console.",
  },
  approveSfgQc: {
    label: "Approve or reject SFG QC",
    source: "Decides an SFG lot's quality check. Only an Approved lot can be filled into cans or drums (new in MahekOne: Mahek Plus filled any lot).",
  },
  dispatchOverride: {
    label: "Approve dispatch overrides; reject or return boxes",
    source: "Lets a box whose product or pack size does not match the order go anyway, with a reason, and marks boxes rejected or returned. Nobody approves their own override request unless they are an ERP administrator.",
  },
  stockControl: {
    label: "Adjust stock, resolve discrepancies and approve adjustments",
    source: "Adjusts stock by hand from any row of Stock on hand (Add or Remove, with a reason). Inventory Accuracy Control: is notified of every red-flagged count, resolves it, and approves or rejects a stock adjustment. A red flag never holds a purchase. Nobody approves an adjustment they asked for, unless they are an ERP administrator (new in MahekOne).",
  },
  scrapSale: {
    label: "Sell scrap and return vendor drums",
    source: "Records scrap sales (empty Mahek-owned drums are taken oldest first) and returnable drum outwards to suppliers, records non-drum scrap, and classifies an empty drum whose ownership is unknown — the Production Head (new in MahekOne).",
  },
  scrapAccounts: {
    label: "Record scrap buyers' receipts and match them to scrap sales",
    source: "Records money received from scrap buyers and matches it, in part or in full, to their scrap sales — the accountant. Production cannot mark a sale paid (new in MahekOne).",
  },
  scrapApprove: {
    label: "Approve drum corrections and adjustments",
    source: "Approves opening drum stock, drum write-offs, ownership changes, out-of-limit weights and the cancellation of a drum entry, a scrap sale or a return. Nobody approves a correction they asked for, unless they are an ERP administrator (new in MahekOne).",
  },
  returnApprove: {
    label: "Approve material returns",
    source: "Approves a purchase return (which issues its debit note) and a customer return's credit note, confirms or reverses a goods return outward, and cancels a return. Nobody approves a return they raised, unless they are an ERP administrator; above the owner-approval limit the owner approves it too (new in MahekOne).",
  },
  returnQc: {
    label: "Decide returned material (QC)",
    source: "Decides what happens to a customer return in quarantine — reuse, rework, chemical scrap or waste — completes a rework and records a waste disposal (new in MahekOne).",
  },
  approveMoney: {
    label: "Accountant for Petty Cash",
    source: "Approves or sends back expenses, petty cash and bills against advances, settles advances, cancels any transaction, sets up the bank and cash accounts, and imports and matches bank statements. Nobody approves what they entered themselves, unless they are an ERP administrator (new in MahekOne).",
  },
};

export function isErpPower(v: string): v is ErpPower {
  return (ERP_POWERS as readonly string[]).includes(v);
}
