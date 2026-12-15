"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { ErpNotPermitted, erpContext, previewRefusal, requireErpForm, requireErpTickWrite, requireErpWrite, type ErpContext } from "@/lib/erp/access";
import type { Tick } from "@/lib/erp/action-ticks";
import * as L from "@/lib/erp/logistics";
import * as F from "@/lib/erp/freight-bills";
import * as C from "@/lib/erp/transporter-calls";
import type { ImpactConfirmation } from "@/lib/impact/types";

/* ---------------------------------------------------------------------------
 * The Logistics desk's writes. Every one re-checks the Logistics screen
 * (`transport`) — a server action is a URL — except the LR upload, which the
 * dispatch team may do from the Dispatch desk too, because collecting the LRs
 * is their job and attaching them is logistics'.
 * ------------------------------------------------------------------------- */

function refused(e: unknown): Result<never> {
  if (e instanceof ErpNotPermitted) return err(e.message, "not_permitted");
  return fromThrown(e);
}

function touched() {
  revalidatePath("/erp/transport", "layout");
  revalidatePath("/erp");
}

async function run<T>(fn: (ctx: ErpContext) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    const ctx = await requireErpWrite("transport");
    const res = await fn(ctx);
    touched();
    return res;
  } catch (e) {
    return refused(e);
  }
}

/** `run`, refused first without the page's Edit or Delete tick (`requireErpTickWrite`). */
async function runTick<T>(tick: Tick, fn: (ctx: ErpContext) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    await requireErpTickWrite("transport", tick);
  } catch (e) {
    return refused(e);
  }
  return run(fn);
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 500) : []);

export async function erpLogisticsDue(transportIds: string[], due: string) {
  return run((ctx) => L.setTransportDue(ctx, ids(transportIds), due));
}

export async function erpLogisticsAtTransport(transportIds: string[], packages?: Record<string, number | null>) {
  return run((ctx) => L.markAtTransport(ctx, ids(transportIds), packages));
}

/** The desk's answer to a loader's "send to supervisor" from a transporter's godown. */
export async function erpLogisticsReachAsk(requestId: string, decision: "pin_and_mark" | "mark" | "dismiss") {
  if (typeof requestId !== "string" || !requestId) return err("Pick the ask to answer.", "rule_violation");
  if (decision !== "pin_and_mark" && decision !== "mark" && decision !== "dismiss") return err("Choose what to do with it.", "rule_violation");
  return run((ctx) => L.resolveReachRequest(ctx, requestId, decision));
}

export async function erpLogisticsPackages(transportId: string, packages: number | null) {
  return run((ctx) => L.setPackages(ctx, transportId, packages));
}

/** The dispatch team's upload: the Logistics screen or the Dispatch desk opens it. */
export async function erpLogisticsUploadLrs(items: L.LrInput[]) {
  try {
    const ctx = await erpContext();
    if (ctx.viewingAs) return err(previewRefusal(ctx.viewingAs), "not_permitted");
    const screen = ctx.screens.has("transport") ? "transport" : "dispatch";
    const checked = await requireErpWrite(screen);
    const res = await L.uploadLrs(checked, Array.isArray(items) ? items : []);
    /* The photos are read after the answer, so ten of them never hold the upload up. */
    if (res.ok && res.data.ids.length) {
      const newIds = res.data.ids;
      const job = async () => {
        const { readStoredLrs } = await import("@/lib/erp/lr-upload-read");
        await readStoredLrs(checked, newIds).catch((e) => console.error("[logistics] reading uploads failed:", e instanceof Error ? e.message : e));
      };
      try {
        after(job);
      } catch {
        await job();
      }
    }
    touched();
    revalidatePath("/erp/dispatch");
    return res;
  } catch (e) {
    return refused(e);
  }
}

/**
 * Reads an LR photo or PDF the person just uploaded into the row's fields —
 * a suggestion, nothing saved. Open to whoever may upload LRs.
 */
export async function erpLogisticsReadLr(fileId: string) {
  try {
    const ctx = await erpContext();
    if (ctx.viewingAs) return err(previewRefusal(ctx.viewingAs), "not_permitted");
    const screen = ctx.screens.has("transport") ? "transport" : "dispatch";
    const checked = await requireErpWrite(screen);
    if (typeof fileId !== "string" || !fileId) return err("No file to read.", "validation");
    const { readUploadedLr } = await import("@/lib/erp/lr-upload-read");
    return await readUploadedLr(checked, fileId);
  } catch (e) {
    return refused(e);
  }
}

export async function erpLogisticsEditLr(lrId: string, input: L.LrInput, opts?: { notify?: boolean }) {
  return runTick("edit", (ctx) => L.editLr(ctx, lrId, input, { notify: opts?.notify === true }));
}

/** The LR behind an On the road card, for its Edit dialog. A read, so nothing is revalidated. */
export async function erpLogisticsLrForEdit(lrId: string): Promise<Result<L.UploadedLr>> {
  try {
    await requireErpWrite("transport");
    if (typeof lrId !== "string" || !lrId) return err("No LR named.", "validation");
    const lr = await L.lrForEdit(lrId);
    return lr ? ok(lr) : err("That LR is not on the desk.", "not_found");
  } catch (e) {
    return refused(e);
  }
}

export async function erpLogisticsVoidLr(lrId: string, reason: string, confirmation?: ImpactConfirmation) {
  return runTick("delete", (ctx) => L.voidLr(ctx, lrId, reason, confirmation));
}

export async function erpLogisticsAttach(lrId: string, transportIds: string[], opts: { expectedOn?: string | null; notify?: boolean; nextCallOn?: string | null }) {
  return run((ctx) => L.attachLr(ctx, lrId, ids(transportIds), opts ?? {}));
}

export async function erpLogisticsDetach(transportId: string, reason: string) {
  return runTick("delete", (ctx) => L.detachLr(ctx, transportId, reason));
}

export async function erpLogisticsUpdate(transportIds: string[], input: L.ConsignmentUpdate) {
  return runTick("edit", (ctx) => L.updateConsignment(ctx, ids(transportIds), input ?? {}));
}

export async function erpLogisticsIssue(transportIds: string[], input: { issue: string; note?: string | null; expectedOn?: string | null; notify?: boolean; customerReason?: string | null }) {
  return run((ctx) => L.raiseIssue(ctx, ids(transportIds), input));
}

export async function erpLogisticsClearIssue(transportIds: string[], note: string) {
  return runTick("edit", (ctx) => L.clearIssue(ctx, ids(transportIds), note ?? ""));
}

export async function erpLogisticsDelivered(transportIds: string[], input: { date: string; receivedBy?: string | null; proof?: string | null; note?: string | null; notify?: boolean; signedCopyId?: string | null }) {
  return run((ctx) => L.markDelivered(ctx, ids(transportIds), input));
}

/* ---- delivery proof on the Documents desk (0301) ---- */

export async function erpLogisticsSetKind(lrId: string, kind: "lr" | "signed_copy") {
  return runTick("edit", (ctx) => L.setLrKind(ctx, String(lrId ?? ""), kind));
}

export async function erpLogisticsReplaceFile(lrId: string, fileId: string) {
  return runTick("edit", (ctx) => L.replaceLrFile(ctx, String(lrId ?? ""), String(fileId ?? "")));
}

export async function erpLogisticsClearDuplicate(lrId: string) {
  return runTick("edit", (ctx) => L.clearDuplicate(ctx, String(lrId ?? "")));
}

export async function erpLogisticsDiscardDuplicate(lrId: string) {
  return runTick("delete", (ctx) => L.discardDuplicate(ctx, String(lrId ?? "")));
}

export async function erpLogisticsAttachReady(pairs: { lrId: string; transportIds: string[]; kind?: "lr" | "signed_copy"; date?: string | null; receivedBy?: string | null }[], opts: { notify?: boolean } = {}) {
  const clean = (Array.isArray(pairs) ? pairs : []).map((p) => ({ lrId: String(p?.lrId ?? ""), transportIds: ids(p?.transportIds), kind: p?.kind === "signed_copy" ? ("signed_copy" as const) : ("lr" as const), date: typeof p?.date === "string" ? p.date : null, receivedBy: typeof p?.receivedBy === "string" ? p.receivedBy : null })).filter((p) => p.lrId && p.transportIds.length);
  return run((ctx) => L.attachReady(ctx, clean, { notify: opts?.notify }));
}

export async function erpLogisticsDeliveredBy(transportIds: string[], transporter: string) {
  return run((ctx) => L.setDeliveredBy(ctx, ids(transportIds), String(transporter ?? "")));
}

export async function erpLogisticsReopen(transportId: string, reason: string, confirmation?: ImpactConfirmation) {
  return runTick("delete", (ctx) => L.reopen(ctx, transportId, reason ?? "", confirmation));
}

export async function erpLogisticsTransporter(input: Parameters<typeof L.saveTransporter>[1]) {
  return run((ctx) => L.saveTransporter(ctx, input));
}

export async function erpLogisticsMessageSent(messageId: string) {
  return run((ctx) => L.markMessageSent(ctx, messageId));
}

export async function erpLogisticsMessageSkip(messageId: string) {
  return run((ctx) => L.skipMessage(ctx, messageId));
}

export async function erpLogisticsMessageRetry(messageId: string) {
  return run((ctx) => L.retryMessage(ctx, messageId));
}

/* ---- transport expenses (the Transportation Expense PRD) ---- */

/** Reads for the add-bill form: holding the Logistics screen is enough, and nothing is written. */
async function readFor<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    const ctx = await erpContext();
    if (!ctx.screens.has("transport")) return err("You do not hold Logistics.", "not_permitted");
    return ok(await fn());
  } catch (e) {
    return refused(e);
  }
}

/** Every order line that left on this vehicle that day. */
export async function erpFreightVehicleLines(vehicleNo: string, dispatchOn: string, billId?: string | null) {
  return readFor(async () => F.withSheetExtras(await F.vehicleLines(String(vehicleNo ?? ""), String(dispatchOn ?? ""), billId ? String(billId) : null)));
}

/** The lines of a dispatch that has no vehicle number. */
export async function erpFreightDispatchLines(orderIds: string[]) {
  return readFor(async () => F.withSheetExtras(await F.linesByIds(ids(orderIds))));
}

/** Dispatched lines of these order numbers — a dispatch that left on another vehicle. */
export async function erpFreightOrderLines(orderNos: number[], billId?: string | null) {
  return readFor(async () => F.withSheetExtras(await F.linesOfOrders(Array.isArray(orderNos) ? orderNos.map(Number) : [], billId ? String(billId) : null)));
}

export async function erpFreightBillSave(input: F.FreightBillInput) {
  return run((ctx) => F.saveFreightBill(ctx, { ...input, orderIds: ids(input?.orderIds) }));
}

/** Several bills at once, each saved on its own; the answer is per row. */
export async function erpFreightBillsSave(inputs: F.FreightBillInput[]) {
  return run((ctx) => F.saveFreightBills(ctx, (Array.isArray(inputs) ? inputs : []).map((i) => ({ ...i, orderIds: ids(i?.orderIds) }))));
}

export async function erpFreightBillResplit(billId: string) {
  return runTick("edit", (ctx) => F.resplitFreightBill(ctx, String(billId ?? "")));
}

/** Correct a pending bill's Amount on Bill, with a reason; its split is recalculated. Same permission as entering a bill. */
export async function erpFreightBillAmount(billId: string, amountPaise: number | null, reason: string) {
  return run((ctx) => F.editFreightBillAmount(ctx, String(billId ?? ""), amountPaise == null ? null : Number(amountPaise), String(reason ?? "")));
}

export async function erpFreightBillPay(billId: string, payment: F.PaymentFields) {
  return runTick("edit", (ctx) => F.markFreightBillPaid(ctx, String(billId ?? ""), payment ?? { paidOn: "", mode: "" }));
}

/** A manager moves a paid bill back to pending, with a reason. */
/** Several bills paid in one go — one payment per transporter. */
export async function erpFreightBillsPay(payments: F.BatchPayment[]) {
  return runTick("edit", (ctx) => F.markFreightBillsPaid(ctx, (Array.isArray(payments) ? payments : []).map((p) => ({ ...p, billIds: ids(p?.billIds) }))));
}

export async function erpFreightBillUnpay(billId: string, reason: string) {
  return runTick("delete", (ctx) => F.undoFreightBillPayment(ctx, String(billId ?? ""), String(reason ?? "")));
}

export async function erpFreightBillDelete(billId: string, reason: string) {
  return runTick("delete", (ctx) => F.deleteFreightBill(ctx, String(billId ?? ""), String(reason ?? "")));
}

export async function erpLogisticsMergeTransporter(fromId: string, intoId: string, confirmation?: ImpactConfirmation) {
  return runTick("edit", (ctx) => L.mergeTransporter(ctx, String(fromId ?? ""), String(intoId ?? ""), confirmation));
}

/** One call to a transporter, covering every LR it carries for us — the calling window's save. */
export async function erpLogisticsLogCall(input: C.CallInput) {
  return run((ctx) => C.logTransporterCall(ctx, input && typeof input === "object" ? input : ({} as C.CallInput)));
}

/** The calling window's history. A read, so a preview may open it. */
export async function erpLogisticsCallHistory(transporter: string): Promise<Result<C.CallHistory>> {
  try {
    await requireErpForm("transport");
    return ok(await C.transporterCallHistory(typeof transporter === "string" ? transporter : ""));
  } catch (e) {
    return refused(e);
  }
}
