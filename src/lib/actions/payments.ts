"use server";

import { revalidatePath } from "next/cache";
import {
  confirmAsMatch,
  confirmReceipt,
  correctReceipt,
  amendConfirmedReceipt,
  receiptForEdit,
  type ReceiptForEdit,
  holdReceipt,
  matchesForEntry,
  recordReceipt,
  rejectReceipt,
  reverseReceipt,
  type ConfirmAllocation,
  type ReceiptCorrection,
  type ReceiptMatchView,
  type RecordReceiptInput,
} from "@/lib/services/receipt-service";
import { err, fromThrown, type Result } from "@/lib/result";
import { receiptHint } from "@/lib/engines/tally-receipts";
import { money, shortDate } from "@/lib/format";
import { receiptRules, unenteredFor } from "@/lib/services/tally-receipts-service";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { paymentReceipts } from "@/db/schema";
import { checkCapability, requireCapability } from "@/lib/access-control";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";

/**
 * Thin over the service, which owns the capability checks. Whether a receipt
 * is believed on the way in, and who may confirm one afterwards, are decided
 * there — a disabled button is a courtesy, not a permission.
 */
function refresh() {
  try {
    // Money moving touches the accounts queue, the collections screens and
    // every place outstanding is shown.
    revalidatePath("/accounts/payments");
    revalidatePath("/accounts/record");
    revalidatePath("/accounts/ledger");
    revalidatePath("/apps");
    revalidatePath("/crm/payments");
    revalidatePath("/crm/bills");
    revalidatePath("/crm/dashboard");
    revalidatePath("/crm/customers/[id]", "page");
  } catch {
    /* no request context — nothing cached to invalidate */
  }
}

/** What Tally received from this customer instead, if anything. A Tally copy that cannot be read never stops a payment. */
async function tallyHintFor(input: RecordReceiptInput) {
  try {
    if (!(await checkCapability("payment.confirm")).allowed) return null;
    const [unentered, rules] = await Promise.all([unenteredFor(input.customerId), receiptRules()]);
    return receiptHint(unentered, { amountPaise: input.amount, receivedAt: input.receivedAt }, rules);
  } catch {
    return null;
  }
}

export async function recordReceiptAction(
  input: RecordReceiptInput,
  /** From a screen that showed what Tally received: the reason for a different amount, if there is one. */
  tally?: { differs: string },
): Promise<Result<{ receiptId: string; status: string; onAccount: number }>> {
  try {
    if (tally) {
      const hint = await tallyHintFor(input);
      const why = tally.differs.trim();
      if (hint && why.length < 5) {
        return err(`Tally received ${money(hint.receipt.amountPaise)} on ${shortDate(hint.receipt.date)}. Use that amount, or say why this one is different.`, "rule_violation", [
          { field: "differs", message: "Say why it is different." },
        ]);
      }
      if (hint) input = { ...input, note: [input.note, `Tally has ${money(hint.receipt.amountPaise)} on ${shortDate(hint.receipt.date)}: ${why}`].filter(Boolean).join(". ") };
    }
    const r = await recordReceipt(input);
    if (r.ok) refresh();
    return r.ok
      ? {
          ...r,
          data: {
            receiptId: r.data.receiptId,
            status: r.data.status,
            onAccount: r.data.onAccount,
          },
        }
      : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * `allocation` is what accounts changed in the review drawer, and omitting it
 * keeps whatever the receipt already carries — which is what confirming has
 * always meant, so every existing caller behaves exactly as before.
 */
export async function confirmReceiptAction(
  receiptId: string,
  allocation?: ConfirmAllocation,
): Promise<Result> {
  try {
    const r = await confirmReceipt(receiptId, allocation);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Fix a mistyped amount, date, mode or reference on a receipt nobody has
 * decided yet — instead of rejecting it ("never arrived") and recording it
 * again. Who may, and what moves, is `correctReceipt`'s.
 */
/**
 * Edit a payment that has already counted — what Accounts record themselves.
 * The original is reversed and a corrected one recorded in one step; see
 * `amendConfirmedReceipt`.
 */
/** What the Edit payment dialog opens with. */
export async function receiptForEditAction(receiptId: string): Promise<Result<ReceiptForEdit>> {
  try {
    return await receiptForEdit(receiptId);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function amendReceiptAction(
  receiptId: string,
  correction: ReceiptCorrection,
  reason: string,
): Promise<Result> {
  try {
    const r = await amendConfirmedReceipt(receiptId, correction, reason);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function correctReceiptAction(
  receiptId: string,
  correction: ReceiptCorrection,
  reason: string,
): Promise<Result> {
  try {
    const r = await correctReceipt(receiptId, correction, reason);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Park it while accounts look for the money in the bank statement.
 *
 * The customer comes off the collections worklist entirely — no calls, no
 * reminder messages — and stays off until this is approved or rejected. The
 * reason is required by the service, not just by the form: a telecaller whose
 * customer has gone quiet needs to be able to read why.
 */
export async function holdReceiptAction(
  receiptId: string,
  reason: string,
): Promise<Result> {
  try {
    const r = await holdReceipt(receiptId, reason);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * What somebody has already written down that looks like the money being
 * entered from the bank statement.
 *
 * A read, deliberately shaped as an action rather than an endpoint: it is
 * asked once, from a form, about one customer, and it carries a capability
 * check with it.
 */
export async function matchesForEntryAction(
  customerId: string,
  entry: { amount: number; receivedAt: string; mode: string; reference: string | null },
): Promise<Result<ReceiptMatchView[]>> {
  try {
    return { ok: true, data: await matchesForEntry(customerId, entry) };
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * The bank entry IS money somebody already reported — confirm that one rather
 * than writing a second.
 *
 * `confirmAmount` is the amount typed back by the person doing it, checked in
 * the service against the receipt. Merging two records of money is not a thing
 * to do on a stray click, and a check that lives only in the dialog is not a
 * check.
 */
export async function confirmAsMatchAction(input: {
  receiptId: string;
  confirmAmount: number;
  reference?: string;
  receivedAt?: string;
  mode?: string;
  allocation?: ConfirmAllocation;
}): Promise<Result> {
  try {
    const r = await confirmAsMatch(input);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Taking back money that had counted.
 *
 * Separate from rejection on purpose — see `reverseReceipt`. A rejected
 * payment never arrived; a reversed one arrived and then failed, and the two
 * read differently on a statement somebody may have to defend to a customer.
 */
export async function reverseReceiptAction(
  receiptId: string,
  reason: string,
  confirmation?: ImpactConfirmation,
): Promise<Result> {
  try {
    /*
     * The person saw which bills are owed again and what the outstanding
     * becomes — checked here rather than in `reverseReceipt`, which the bank
     * reconcile's returned-cheque path also calls with its own door.
     *
     * Only a CONFIRMED receipt with a reason reaches the check: every other
     * case is one the service already answers (no reason, already reversed,
     * never counted), and answering those first keeps its words.
     */
    await requireCapability("payment.confirm");
    if (reason.trim()) {
      const [receipt] = await db
        .select({ status: paymentReceipts.status })
        .from(paymentReceipts)
        .where(eq(paymentReceipts.id, receiptId));
      if (receipt?.status === "confirmed") {
        const refusal = await confirmImpact("accounts-receipt-reverse", receiptId, confirmation);
        if (refusal) return refusal;
      }
    }
    const r = await reverseReceipt(receiptId, reason);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function rejectReceiptAction(
  receiptId: string,
  reason: string,
): Promise<Result> {
  try {
    const r = await rejectReceipt(receiptId, reason);
    if (r.ok) refresh();
    return r.ok ? { ok: true, data: undefined, message: r.message } : r;
  } catch (e) {
    return fromThrown(e);
  }
}
