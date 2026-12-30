"use server";

import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/access-control";
import {
  cancelCreditNote,
  issueCreditNote,
  refuseCreditNote,
} from "@/lib/services/credit-note-service";
import {
  approveCreditNote,
  cnCustomer,
  creditNoteParty,
  raiseCreditNote,
  rejectCreditNote,
  searchCnCustomers,
  type RaiseInput,
} from "@/lib/services/credit-note-raise-service";
import { linkTallyParty } from "@/lib/services/tally-bill-service";
import { applyOnAccount, onAccountLedger, type OnAccountEntry } from "@/lib/services/on-account-service";
import type { ConfirmAllocation } from "@/lib/services/receipt-service";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";
import { err, fromThrown, ok, type Result } from "@/lib/result";

/* ---------------------------------------------------------------------------
 * Writes for the Accounts app's own screens.
 *
 * Order approval and receipt confirmation already have theirs in
 * `actions/orders.ts` and `actions/payments.ts`. This file holds the three the
 * new screens added: issuing a credit note, refusing one, and pointing money
 * on account at a bill.
 *
 * Every one of them returns the shared Result rather than throwing, and every
 * one re-checks its capability in the service — a disabled button is a
 * courtesy, not a permission.
 * ------------------------------------------------------------------------- */

/** Both queues, the ledger and today's figures all move when one of these lands. */
function refreshAccounts() {
  revalidatePath("/accounts", "layout");
}

export async function issueCreditNoteAction(input: {
  complaintId: string;
  amount: number;
  reference?: string;
}): Promise<Result<{ receiptId: string }>> {
  try {
    const result = await issueCreditNote(input);
    if (result.ok) refreshAccounts();
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

/* Add CN: a clerk raises, an approver sends it to Tally or rejects it. */

async function answered<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await run());
  } catch (e) {
    return fromThrown(e);
  }
}

export async function searchCnCustomersAction(query: string) {
  return answered(() => searchCnCustomers(query));
}

export async function cnCustomerAction(customerId: string) {
  return answered(() => cnCustomer(customerId));
}

export async function creditNotePartyAction(complaintId: string) {
  return answered(() => creditNoteParty(complaintId));
}

async function written<T>(run: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    const result = await run();
    if (result.ok) refreshAccounts();
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function raiseCreditNoteAction(input: RaiseInput) {
  return written(() => raiseCreditNote(input));
}

export async function approveCreditNoteAction(complaintId: string) {
  return written(() => approveCreditNote(complaintId));
}

export async function rejectCreditNoteAction(complaintId: string, reason: string) {
  return written(() => rejectCreditNote(complaintId, reason));
}

export async function linkCreditNotePartyAction(customerId: string, ledger: string) {
  return written(async () => {
    const ctx = await requireCapability("creditnote.issue");
    return linkTallyParty(ctx.user.id, customerId, ledger);
  });
}

export async function refuseCreditNoteAction(
  complaintId: string,
  reason: string,
): Promise<Result> {
  try {
    const result = await refuseCreditNote(complaintId, reason);
    if (result.ok) refreshAccounts();
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Take an issued credit note back. The capability first, then the reason —
 * asked before the impact modal, as every reasoned cancel is — then the
 * confirmation against what the person was shown, then the write.
 */
export async function cancelCreditNoteAction(
  complaintId: string,
  reason: string,
  confirmation?: ImpactConfirmation,
): Promise<Result> {
  try {
    await requireCapability("creditnote.issue");
    if (!reason.trim()) {
      return err("Say why the credit note is being cancelled.", "validation", [
        { field: "reason", message: "A reason is required." },
      ]);
    }
    const refused = await confirmImpact("accounts-creditnote-cancel", complaintId, confirmation);
    if (refused) return refused;
    const result = await cancelCreditNote(complaintId, reason);
    if (result.ok) refreshAccounts();
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

/** What is held for one customer and what has been applied, for the On account dialog. */
export async function onAccountLedgerAction(customerId: string): Promise<Result<OnAccountEntry[]>> {
  try {
    return ok(await onAccountLedger(customerId));
  } catch (e) {
    return fromThrown(e);
  }
}

export async function applyOnAccountAction(
  customerId: string,
  how?: ConfirmAllocation,
): Promise<Result<{ applied: number; bills: string[] }>> {
  try {
    const result = await applyOnAccount(customerId, how);
    if (result.ok) refreshAccounts();
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Run the bill import.
 *
 * `owner` is required and cannot be defaulted: the sheet's only ownership
 * column names a sales channel rather than a person, so a customer created by
 * the projection needs somebody's book to land in. Guessing it — the signed-in
 * user, say — would quietly assign a thousand customers to whoever pressed the
 * button.
 */
export async function runBillImportAction(
  ownerEmail: string,
): Promise<Result<{ ran: string[] }>> {
  try {
    const ctx = await requireCapability("sheet.import");
    /* Once the ERP takes the orders this import has nothing to bring in: the
       order tab writes no customers, orders or bills, so the button is refused
       with the reason rather than run to a quiet "nothing had changed". */
    const { getConfig } = await import("@/lib/config/store");
    if ((await getConfig())["erp.orders.live"]) {
      const { ORDER_TABS_RETIRED } = await import("@/lib/engines/sheet-retirement");
      return { ok: false, error: ORDER_TABS_RETIRED, code: "rule_violation" };
    }
    if (!ownerEmail.trim()) {
      return {
        ok: false,
        error: "Choose whose book new customers land in.",
        code: "validation",
        fieldErrors: [{ field: "owner", message: "Pick an owner first." }],
      };
    }

    const { runJob } = await import("@/lib/jobs");
    const results = await runJob("project-sheet", ctx.user.id, {
      owner: ownerEmail.trim(),
      bills: true,
    });

    refreshAccounts();
    const touched = results.reduce((a, r) => a + r.recordsAffected, 0);
    return {
      ok: true,
      data: { ran: results.map((r) => `${r.job}: ${r.detail}`) },
      message:
        touched > 0
          ? `Import finished — ${touched.toLocaleString("en-IN")} records touched`
          : "Import finished — nothing had changed since the last run",
    };
  } catch (e) {
    return fromThrown(e);
  }
}
