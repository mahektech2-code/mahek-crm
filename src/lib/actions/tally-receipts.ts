"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, paymentReceipts, tallyReceiptReviews } from "@/db/schema";
import { canOpenModule } from "@/lib/access";
import { requireCapability } from "@/lib/access-control";
import type { Capability } from "@/lib/capability-matrix";
import type { TallyReceipt } from "@/lib/engines/tally-receipts";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { recordReceipt, type RecordReceiptInput } from "@/lib/services/receipt-service";
import { enteredForKey, receiptByKey, receiptEntry, unenteredFor, type ReceiptEntry } from "@/lib/services/tally-receipts-service";

/* ---------------------------------------------------------------------------
 * ACCOUNTS → TALLY → RECEIPTS, WRITTEN. A person enters every payment; Tally
 * only fills the form in. Nothing here writes to Tally.
 * ------------------------------------------------------------------------- */

async function desk(power: Capability) {
  const ctx = await requireCapability(power);
  return (await canOpenModule(ctx.user.id, "accounts.tally")) ? ctx : null;
}
const NOT_YOURS = "Tally is not on your account.";

function refresh() {
  try {
    revalidatePath("/accounts", "layout");
  } catch {
    /* no request context */
  }
}

/** What the Enter dialog opens with. */
export async function openTallyReceipt(key: string, customerId?: string): Promise<Result<ReceiptEntry>> {
  try {
    if (!(await desk("payment.record"))) return err(NOT_YOURS, "not_permitted");
    const entry = await receiptEntry(key, customerId);
    return entry ? ok(entry) : err("That receipt is not in Tally any more. Reload and look again.", "not_found");
  } catch (e) {
    return fromThrown(e);
  }
}

export type EnterReceiptInput = { key: string; customerId: string; amountPaise: number; receivedAt: string; mode: string; reference: string; instrumentDate?: string } & Pick<RecordReceiptInput, "allocation" | "order" | "selectedBillIds" | "custom">;

/**
 * Enters the payment Tally received: confirmed, and against that company's bills
 * only, whichever way the person says. It carries the Tally receipt it came from, so two people
 * pressing at once enter it once, and it is matched to it whatever changes.
 */
export async function enterTallyReceipt(x: EnterReceiptInput): Promise<Result<{ receiptId: string }>> {
  try {
    if (!(await desk("payment.confirm"))) return err(NOT_YOURS, "not_permitted");
    const entry = await receiptEntry(x.key, x.customerId);
    if (!entry) return err("That receipt is not in Tally any more. Reload and look again.", "not_found");
    if (entry.waiting) return err("This payment is already reported here and waiting to be confirmed. Confirm that one instead.", "conflict");
    if (entry.status !== "missing") return err("Somebody has entered this payment already. Reload and look again.", "conflict");
    const madeFrom = enteredForKey(x.key);
    /* Entered before and reversed since: this is a new entry, not a retry of that one. */
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(paymentReceipts)
      .where(and(sql`starts_with(${paymentReceipts.idempotencyKey}, ${madeFrom})`, inArray(paymentReceipts.status, ["reversed", "rejected"])));
    const r = await recordReceipt({
      customerId: x.customerId,
      amount: x.amountPaise,
      receivedAt: x.receivedAt,
      mode: x.mode,
      reference: x.reference.trim() || undefined,
      instrumentDate: x.instrumentDate || undefined,
      note: `Entered from Tally: ${entry.tally.party}`,
      allocation: x.allocation,
      order: x.order,
      selectedBillIds: x.selectedBillIds,
      custom: x.custom,
      onlyBillIds: entry.bills.map((b) => b.id),
      source: "accounts",
      idempotencyKey: n ? `${madeFrom}#${n}` : madeFrom,
    });
    if (!r.ok) return r;
    refresh();
    return ok({ receiptId: r.data.receiptId }, r.message);
  } catch (e) {
    return fromThrown(e);
  }
}

/** Looked at, and left as it is: it stops asking until either amount changes. */
export async function leaveTallyReceipt(key: string, reason: string): Promise<Result> {
  try {
    const ctx = await desk("payment.record");
    if (!ctx) return err(NOT_YOURS, "not_permitted");
    if (reason.trim().length < 5) return err("Say why, so nobody has to look again.");
    const row = await receiptByKey(key);
    if (!row?.tally) return err("That receipt is not in Tally any more. Reload and look again.", "not_found");
    const [company, voucherGuid, ledgerGuid] = key.split("|");
    const set = { reason: reason.trim(), tallyPaise: row.tally.amountPaise, mahekPaise: row.ours.reduce((a, o) => a + o.amountPaise, 0), reviewedById: ctx.user.id, reviewedAt: new Date() };
    await db.transaction(async (tx) => {
      await tx.insert(tallyReceiptReviews).values({ company, voucherGuid, ledgerGuid, ...set }).onConflictDoUpdate({ target: [tallyReceiptReviews.company, tallyReceiptReviews.voucherGuid, tallyReceiptReviews.ledgerGuid], set });
      await tx.insert(auditLog).values({ id: `aud_${randomUUID().slice(0, 12)}`, actorId: ctx.user.id, actorRole: ctx.authorisedBy, actorApp: ctx.authorisedIn, action: "tally.receipt.leave", entityType: "tally_receipt", entityId: key, beforeState: { status: row.status }, afterState: { party: row.tally!.party, date: row.tally!.date, reason: set.reason, tallyPaise: set.tallyPaise, mahekPaise: set.mahekPaise } });
    });
    refresh();
    return ok(undefined, "Left as it is");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Undoes `leaveTallyReceipt`: the receipt is listed again. */
export async function lookAgainAtReceipt(key: string): Promise<Result> {
  try {
    const ctx = await desk("payment.record");
    if (!ctx) return err(NOT_YOURS, "not_permitted");
    const [company, voucherGuid, ledgerGuid] = key.split("|");
    const gone = await db.transaction(async (tx) => {
      const [was] = await tx.delete(tallyReceiptReviews).where(and(eq(tallyReceiptReviews.company, company), eq(tallyReceiptReviews.voucherGuid, voucherGuid), eq(tallyReceiptReviews.ledgerGuid, ledgerGuid))).returning();
      if (was) await tx.insert(auditLog).values({ id: `aud_${randomUUID().slice(0, 12)}`, actorId: ctx.user.id, actorRole: ctx.authorisedBy, actorApp: ctx.authorisedIn, action: "tally.receipt.look_again", entityType: "tally_receipt", entityId: key, beforeState: { reason: was.reason }, afterState: null });
      return was;
    });
    refresh();
    return gone ? ok(undefined, "Listed again") : err("It is already listed.", "conflict");
  } catch (e) {
    return fromThrown(e);
  }
}

/** This customer's Tally receipts nobody has entered, for the check while a payment is typed. Never in the way: no answer is an empty list. */
export async function tallyReceiptsWaiting(customerId: string): Promise<TallyReceipt[]> {
  try {
    await requireCapability("payment.confirm");
    return await unenteredFor(customerId);
  } catch {
    return [];
  }
}
