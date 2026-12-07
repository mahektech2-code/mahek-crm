"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { canOpenModule } from "@/lib/access";
import { canFor } from "@/lib/access-control";
import { answerTallyBill, checkTallyBill, confirmBills, sendBackBills, startBills, tallyBillPreview } from "@/lib/erp/screens/sales";
import { linkTallyItem, linkTallyParty } from "@/lib/services/tally-bill-service";
import { err, fromThrown, ok, type Result } from "@/lib/result";

/* ---------------------------------------------------------------------------
 * Accounts → Bills to make in Tally: Start, Confirm bill, Send back.
 *
 * Whoever holds the page may do all three — it is granted like any Accounts
 * page — and it is asked again here, because a hidden button is not a
 * permission. Every rule about the bill itself is the ERP's (`confirmBills`
 * runs Bill it's own checks).
 * ------------------------------------------------------------------------- */

async function biller() {
  const user = await requireUser();
  if (!(await canOpenModule(user.id, "accounts.tally-bills"))) return null;
  return user;
}

const REFUSED = "Bills to make in Tally is not on your account.";

function refresh() {
  revalidatePath("/accounts", "layout");
  revalidatePath("/erp", "layout");
}

export async function startBillAction(requestIds: string[]): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    const res = await startBills(user, requestIds);
    if (res.ok) refresh();
    return res;
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Confirm, either way: `mode` is the tab the person was on — `tally` creates
 * the voucher, `hand` records one they made in Tally themselves, with why.
 */
export async function confirmBillAction(
  requestIds: string[],
  input: { mode: "tally" | "hand"; invoiceNo: string; invoiceDate: string; invoiceFile?: string | null; handReason?: string | null; handReasonOther?: string | null },
): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    const res = await confirmBills(user, requestIds, {
      mode: input.mode,
      invoiceNo: input.invoiceNo,
      invoiceDate: input.invoiceDate,
      invoiceFile: input.invoiceFile ?? "",
      handReason: input.handReason ?? "",
      handReasonOther: input.handReasonOther ?? "",
    });
    if (res.ok) refresh();
    return res;
  } catch (e) {
    return fromThrown(e);
  }
}

/** Check Tally: settle a send that got no answer — records the bill if Tally has it, frees it if not. */
export async function checkTallyBillAction(requestIds: string[]): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    const res = await checkTallyBill(user, requestIds);
    if (res.ok) refresh();
    return res;
  } catch (e) {
    return fromThrown(e);
  }
}

/** Tally can't be asked: the person looked on the office PC and says whether the bill is there. */
export async function answerTallyBillAction(requestIds: string[], verdict: "in" | "out"): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    if (verdict !== "in" && verdict !== "out") return err("Say whether the bill is in Tally.", "rule_violation");
    const res = await answerTallyBill(user, requestIds, verdict);
    if (res.ok) refresh();
    return res;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function sendBackBillAction(requestIds: string[], reason: string): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    const res = await sendBackBills(user, requestIds, reason);
    if (res.ok) refresh();
    return res;
  } catch (e) {
    return fromThrown(e);
  }
}

/** What Confirm would send to Tally — the names it would use and the ones still to link. Reads only. */
export async function tallyBillPreviewAction(requestIds: string[]): Promise<Result<Awaited<ReturnType<typeof tallyBillPreview>>>> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    return ok(await tallyBillPreview(requestIds, await canFor(user, "payment.confirm")));
  } catch (e) {
    return fromThrown(e);
  }
}

/** Link a product to the Tally stock item its bill lines carry — once, for every bill after. */
export async function linkTallyItemAction(productId: string, itemName: string): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    return await linkTallyItem(user.id, productId, itemName.trim());
  } catch (e) {
    return fromThrown(e);
  }
}

/** Link a customer to the Tally party ledger its bills are made out to. */
export async function linkTallyPartyAction(customerId: string, ledgerName: string): Promise<Result> {
  try {
    const user = await biller();
    if (!user) return err(REFUSED, "not_permitted");
    return await linkTallyParty(user.id, customerId, ledgerName.trim());
  } catch (e) {
    return fromThrown(e);
  }
}
