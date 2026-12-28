import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { orderTraceCode } from "../trace-links";
import { db } from "@/db";
import { listedTransporterName, transporterChoices } from "../transporter-rename";
import {
  bills,
  complaints,
  erpOrders,
  erpCustomerReturns,
  erpDebitNotes,
  erpPurchaseReturns,
  erpReturnReplacements,
  erpReturnDispositions,
  erpReturnOutwards,
  erpReworkOrders,
  erpScrapEntries,
  erpSfgEntries,
  erpWasteDisposals,
} from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { err, fieldErr, okVoid, type Result } from "@/lib/result";
import { createComplaint } from "@/lib/services/complaint-create";
import type { ErpContext } from "../access";
import { bindErpFiles } from "../attachments";
import { approvedSfgLots, boxItem, canItem, postGood, settle, sfgDensity, sfgLotOption, sourceFill, unwindInspection, type InspectedReturn } from "../return-inspection";
import { bookBillRef } from "../book";
import { scrapLeft, scrapStock } from "../drums";
import { confirmImpact } from "@/lib/impact/registry";
import { readConfirmation } from "@/lib/impact/types";
import {
  CHEMICAL_SCRAP,
  CUSTOMER_RETURN_REASONS,
  CUSTOMER_STAGE_LABEL,
  DISPOSITIONS,
  VENDOR_RETURN_REASONS,
  VENDOR_STAGE_LABEL,
  approvalRefusal,
  approvalSteps,
  complaintCategoryFor,
  creditNoteWord,
  customerReturnLabel,
  customerReturnRefusal,
  customerReturnStage,
  debitNoteLabel,
  dispositionByLabel,
  dispositionLabel,
  dispositionRefusal,
  purchaseReturnLabel,
  quarantineLeft,
  transportSplit,
  inspectionPlan,
  PACKING_SCRAP,
  DAMAGE_REASONS,
  DAMAGE_FAULTS,
  reasonByLabel,
  reasonLabel,
  returnLitres,
  returnOutwardLabel,
  returnValue,
  reworkFigures,
  reworkLabel,
  reworkLotCode,
  returnableQty,
  toStockQty,
  vendorReturnRefusal,
  vendorReturnStage,
  wasteLabel,
  type Disposition,
} from "../engines/returns";
import { erpLink } from "../registry";
import { lineOption, lotOption, moveReturnUnits, realBatches, returnableLines, returnableLots, valuedQty } from "../returns";
import { erpAudit, erpId, nextNumber, num, paise, stampLine, text, type ScreenModule } from "../server";
import { newFormIn } from "../lazy-forms";
import type { LoadScope } from "../window";
import { fgRates, lockLot, packBatchCosting, rmLots, sfgRates } from "../stock";
import type { ActionSpec, ColSpec, FieldSpec, ListRow, RowField, StatSpec } from "../ui";
import { fd, impactPart, inr, nf } from "../ui";
import { godownIdByName, godownOptions, inTx, refuse, today, type Tx } from "./common";

/** "+ round off ₹0.38", where a note's total was rounded to the rupee (`lib/bill-round.ts`) — so the sum on the screen adds up. */
function roundOffWords(amount: unknown, tax: unknown, total: unknown): string {
  const off = Number(total) - Number(amount) - Number(tax);
  if (!Number.isFinite(off) || off === 0) return "";
  return off > 0 ? ` + round off ${inr(off)}` : ` − round off ${inr(-off)}`;
}

/* ---------------------------------------------------------------------------
 * MATERIAL RETURNS — two screens, seven tabs.
 *
 *   Supplier returns · Purchase returns · Debit notes · Return outward
 *   Customer returns · Returns · Quarantine & QC · Rework · Waste disposal
 *
 * Financial documents adjust the ledger; physical transactions adjust stock.
 * A debit note and a credit note move no stock. A confirmed return outward is
 * an outflow of its raw-material lot (`rmLots`). A customer return waits in
 * quarantine — on its own record, outside every saleable stock — until QC
 * posts it into the EXISTING FG, packing, SFG (through a rework) and scrap
 * ledgers, or to waste. Nothing is deleted: a confirmed document is cancelled
 * or reversed with a reason, and the original stays.
 * ------------------------------------------------------------------------- */

type Row = Record<string, unknown>;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const approves = (ctx: ErpContext) => ctx.administrator || ctx.powers.has("returnApprove");
const decidesQc = (ctx: ErpContext) => ctx.administrator || ctx.powers.has("returnQc");
const seesMoney = (ctx: ErpContext) => ctx.administrator || ctx.powers.has("viewPurchaseMoney") || ctx.powers.has("returnApprove");
const ownerLimit = async () => Number((await getConfig())["erp.returns.ownerApprovalPaise"] ?? 0);
const VENDOR_REASON_LABELS = VENDOR_RETURN_REASONS.map((r) => r.label);
const CUSTOMER_REASON_LABELS = CUSTOMER_RETURN_REASONS.map((r) => r.label);
const why = (b: boolean, reason: string) => (b ? "" : reason);
/** Whoever approves or inspects returns takes them in. */
const receives = (ctx: ErpContext) => approves(ctx) || decidesQc(ctx);

/* ====================================================================
 * VENDOR RETURNS
 * ================================================================== */

export type VendorRow = {
  id: string;
  no: number;
  date: string;
  status: string;
  purchaseId: string;
  supplierId: string;
  supplier: string;
  rm: string;
  item: string;
  lot: string;
  pr: number;
  bill: string | null;
  qty: number;
  unit: string;
  stockQty: number;
  rate: number | null;
  gstBp: number;
  amount: number | null;
  tax: number | null;
  total: number | null;
  reason: string;
  remarks: string | null;
  needsOwner: boolean;
  approvedById: string | null;
  approver: string | null;
  approvedAt: Date | null;
  ownerApprover: string | null;
  ownerApprovedAt: Date | null;
  note: string | null;
  cancelReason: string | null;
  requesterId: string | null;
  requester: string | null;
  createdAt: Date;
  dnId: string | null;
  dnNo: number | null;
  dnTotal: number | null;
  outId: string | null;
  outNo: number | null;
  outStatus: string | null;
  outGodown: string | null;
  outDate: string | null;
};

/** Exported for the impact report (`impact/kinds/erp-returns.ts`), which reads the rows the acts read. */
export async function vendorRows(where = sql`true`, ex: Tx | typeof db = db): Promise<VendorRow[]> {
  const rows = (await ex.execute(sql`
    select r.id, r.return_no as no, r.return_date::text as date, r.status, r.purchase_id as "purchaseId", r.supplier_id as "supplierId",
           s.name as supplier, r.raw_material_id as rm, m.name as item, r.lot_no as lot, r.pr_number as pr, p.bill_number as bill,
           r.quantity::float8 as qty, r.unit, r.stock_qty::float8 as "stockQty", r.rate_paise::float8 as rate, r.gst_bp as "gstBp",
           r.amount_paise::float8 as amount, r.tax_paise::float8 as tax, r.total_paise::float8 as total, r.reason_code as reason,
           r.remarks, r.needs_owner as "needsOwner", r.approved_by_id as "approvedById", ua.name as approver, r.approved_at as "approvedAt",
           uo.name as "ownerApprover", r.owner_approved_at as "ownerApprovedAt", r.decision_note as note, r.cancel_reason as "cancelReason",
           r.created_by_id as "requesterId", uc.name as requester, r.created_at as "createdAt",
           dn.id as "dnId", dn.note_no as "dnNo", dn.total_paise::float8 as "dnTotal",
           o.id as "outId", o.outward_no as "outNo", o.status as "outStatus", og.name as "outGodown", o.dispatch_date::text as "outDate"
      from erp_purchase_returns r
      join erp_suppliers s on s.id = r.supplier_id
      join erp_raw_materials m on m.id = r.raw_material_id
      join erp_purchases p on p.id = r.purchase_id
      left join users ua on ua.id = r.approved_by_id
      left join users uo on uo.id = r.owner_approved_by_id
      left join users uc on uc.id = r.created_by_id
      left join erp_debit_notes dn on dn.purchase_return_id = r.id and dn.status = 'issued'
      left join erp_return_outwards o on o.purchase_return_id = r.id and o.status <> 'cancelled'
      left join erp_godowns og on og.id = o.godown_id
     where ${where}
     order by r.created_at desc
  `)) as unknown as VendorRow[];
  return rows.map((r) => ({ ...r, no: Number(r.no), pr: Number(r.pr), dnNo: r.dnNo == null ? null : Number(r.dnNo), outNo: r.outNo == null ? null : Number(r.outNo) }));
}

const vStage = (r: VendorRow) =>
  vendorReturnStage({ status: r.status, needsOwner: r.needsOwner, ownerApproved: !!r.ownerApprovedAt }, r.outStatus ? { status: r.outStatus } : null);

/** Issues the debit note an approved return generates — in the approval's own transaction. */
async function issueDebitNote(tx: Tx, ctx: ErpContext, r: VendorRow): Promise<number> {
  const [lot] = (await tx.execute(sql`select rate_paise::float8 as rate, gst_bp as "gstBp", bill_number as bill from erp_purchases where id = ${r.purchaseId}`)) as unknown as { rate: number | null; gstBp: number; bill: string | null }[];
  const v = returnValue({ qty: r.qty, ratePaise: lot?.rate == null ? null : Number(lot.rate), gstBp: Number(lot?.gstBp ?? r.gstBp) });
  if (!v || v.totalPaise <= 0) refuse(err("This lot has no purchase rate yet, so a debit note cannot be written. Rate the lot on the purchase register first.", "rule_violation"));
  const noteNo = await nextNumber(tx, "debitNote");
  await tx.insert(erpDebitNotes).values({
    id: erpId("edn"),
    noteNo,
    noteDate: today(),
    purchaseReturnId: r.id,
    supplierId: r.supplierId,
    purchaseId: r.purchaseId,
    prNumber: r.pr,
    billNumber: lot?.bill ?? null,
    lotNo: r.lot,
    rawMaterialId: r.rm,
    quantity: r.qty,
    unit: r.unit,
    ratePaise: Number(lot!.rate),
    gstBp: Number(lot!.gstBp),
    amountPaise: v!.amountPaise,
    taxPaise: v!.taxPaise,
    totalPaise: v!.totalPaise,
    reasonCode: r.reason,
    createdById: ctx.actor.id,
  });
  await tx.update(erpPurchaseReturns).set({ ratePaise: Number(lot!.rate), gstBp: Number(lot!.gstBp), amountPaise: v!.amountPaise, taxPaise: v!.taxPaise, totalPaise: v!.totalPaise, updatedAt: new Date() }).where(eq(erpPurchaseReturns.id, r.id));
  return noteNo;
}

function vendorActions(ctx: ErpContext, r: VendorRow, stockGodowns: string[], carriers: string[]): ActionSpec[] {
  const stage = vStage(r);
  const can = approves(ctx);
  const own = r.requesterId === ctx.user.id && !ctx.administrator;
  const out: ActionSpec[] = [];
  if (stage !== "cancelled" && stage !== "rejected") out.push({ id: "edit", l: "Edit", loadsForm: true, why: vendorEditRefusal(ctx, r) });
  if (stage === "awaiting_approval") {
    out.push({
      id: "approve",
      l: r.needsOwner ? "Approve (the owner approves next)" : "Approve and issue debit note",
      primary: true,
      why: !can ? "Approving a return needs the returns power" : own ? "Somebody other than whoever raised it approves it" : "",
      confirm: r.needsOwner
        ? `Approve ${purchaseReturnLabel(r.no)}? It is above the owner-approval limit, so the owner approves it next before the debit note is issued.`
        : `Approve ${purchaseReturnLabel(r.no)} and issue its debit note to ${r.supplier}? The debit note moves no stock.`,
    });
  }
  if (stage === "awaiting_owner")
    out.push({ id: "ownerApprove", l: "Owner approval · issue debit note", primary: true, why: why(ctx.administrator, "Only the owner (an ERP administrator) gives the second approval"), confirm: `Give the owner's approval to ${purchaseReturnLabel(r.no)} and issue its debit note?` });
  if (stage === "awaiting_approval" || stage === "awaiting_owner")
    out.push({ id: "reject", l: "Reject the return", why: why(can, "Rejecting a return needs the returns power"), prompt: { title: `Reject ${purchaseReturnLabel(r.no)}`, sub: "Nothing has moved: no debit note, no stock.", submit: "Reject the return", fields: [{ k: "note", l: "Why", t: "area", req: true }] } });
  if (stage === "to_dispatch")
    out.push({
      id: "prepareOutward",
      l: "Prepare goods return outward",
      primary: true,
      why: stockGodowns.length ? "" : "None of this lot is in stock at any godown now",
      prompt: {
        title: `Goods return outward · ${purchaseReturnLabel(r.no)}`,
        sub: `${nf(r.qty)} ${r.unit} of ${r.item} (lot ${r.lot}) going back to ${r.supplier}. Stock does not move until the dispatch is confirmed.`,
        submit: "Save outward",
        init: { date: today(), godown: stockGodowns[0] ?? "" },
        fields: [
          { k: "godown", l: "From godown", t: "select", req: true, opts: stockGodowns },
          { k: "date", l: "Dispatch date", t: "date", req: true },
          { k: "transporter", l: "Transporter", t: "select", opts: carriers, hint: "From ERP → Logistics → Transporters." },
          { k: "vehicle", l: "Vehicle number", t: "text" },
          { k: "lr", l: "LR / transport details", t: "text" },
          { k: "packing", l: "Packing details", t: "text", hint: "Drums, cans, bags…" },
          { k: "note", l: "Note", t: "area" },
          { k: "file", l: "Supporting document", t: "photo" },
        ],
      },
    });
  if (r.outStatus === "draft") {
    out.push({ id: "confirmOutward", l: "Confirm dispatch", primary: true, why: why(can || ctx.level === "manager", "A manager or somebody who approves returns confirms the dispatch"), confirm: `Confirm ${returnOutwardLabel(r.outNo!)} left ${r.outGodown}? ${nf(r.stockQty)} ${r.unit === "Pcs" ? "Pcs" : "L"} of lot ${r.lot} comes out of stock now.` });
    out.push({ id: "cancelOutward", l: "Cancel outward", why: why(can || ctx.level === "manager", "A manager or somebody who approves returns cancels it"), prompt: { title: "Cancel the outward", sub: "It was never confirmed, so no stock moved.", submit: "Cancel outward", fields: [{ k: "reason", l: "Why", t: "area", req: true }] }, impact: { kind: "erp-return-outward-cancel", id: r.id } });
  }
  if (r.outStatus === "confirmed")
    out.push({ id: "reverseOutward", l: "Reverse the dispatch", why: why(can, "Reversing a confirmed dispatch needs the returns power"), prompt: { title: `Reverse ${returnOutwardLabel(r.outNo!)}`, sub: "The goods came back or the dispatch was recorded by mistake. The stock comes back to the lot; the outward is kept, marked cancelled.", submit: "Reverse", fields: [{ k: "reason", l: "Why", t: "area", req: true }] }, impact: { kind: "erp-return-outward-reverse", id: r.id } });
  if (stage !== "cancelled" && stage !== "rejected" && stage !== "dispatched")
    out.push({
      id: "cancel",
      l: "Cancel return",
      why: can || (own && r.status === "pending") ? "" : "Cancelling an approved return needs the returns power",
      prompt: { title: `Cancel ${purchaseReturnLabel(r.no)}`, sub: r.dnId ? `Debit note ${debitNoteLabel(r.dnNo!)} is cancelled with it, and kept.` : "Nothing has moved yet.", submit: "Cancel return", fields: [{ k: "reason", l: "Why", t: "area", req: true }] },
      impact: { kind: "erp-vendor-return", id: r.id },
    });
  if (r.dnId) out.push({ id: "openDn", l: `Open ${debitNoteLabel(r.dnNo!)}`, href: erpLink("debitNotes", { open: r.dnId }) });
  return out;
}

async function vendorForm(ctx: ErpContext) {
  const lots = (await returnableLots()).filter((l) => l.returnable > 0 && l.onShelf > 0);
  const opt = (l: (typeof lots)[number]) => lotOption(l);
  const fill = (f: (l: (typeof lots)[number]) => string) => ({ by: ["lot"], map: Object.fromEntries(lots.map((l) => [opt(l), f(l)])) });
  const money = seesMoney(ctx);
  const header: FieldSpec[] = [
    { k: "lot", l: "Original GRN lot", t: "select", req: true, opts: lots.map(opt), hint: "Lots with stock still on a shelf and something left to return.", wide: true },
    { k: "vendor", l: "Supplier", t: "text", readOnly: true, fillBy: fill((l) => l.supplier) },
    { k: "grn", l: "GRN", t: "text", readOnly: true, fillBy: fill((l) => `${l.grn ?? `PR ${l.prNumber}`} · ${l.purchaseDate}`) },
    { k: "invoice", l: "Purchase invoice", t: "text", readOnly: true, fillBy: fill((l) => l.billNumber ?? "Bill not recorded") },
    { k: "material", l: "Material · batch", t: "text", readOnly: true, fillBy: fill((l) => `${l.item} · ${l.lotNo}`) },
    { k: "original", l: "Original quantity", t: "text", readOnly: true, fillBy: fill((l) => `${nf(l.quantity)} ${l.unit}`) },
    { k: "available", l: "Available to return", t: "text", readOnly: true, fillBy: fill((l) => `${nf(l.returnable)} ${l.unit} · ${nf(l.onShelf)} ${l.unit === "Pcs" ? "Pcs" : "L"} on the shelf`) },
    ...(money ? [{ k: "rate", l: "Purchase rate", t: "text" as const, readOnly: true, fillBy: fill((l) => (l.ratePaise == null ? "No rate yet" : `${inr(l.ratePaise)} / ${l.unit} + ${l.gstBp / 100}% GST`)) }] : []),
    { k: "date", l: "Return date", t: "date", req: true, sec: "The return" },
    { k: "qty", l: "Return quantity", t: "num", req: true, min: 0.001, hint: "Kept in the lot's purchase unit (Kg, Litre or Pcs); type it in any unit of that kind.", qtyUnit: fill((l) => l.unit) },
    { k: "reason", l: "Return reason", t: "select", req: true, opts: VENDOR_REASON_LABELS },
    { k: "remarks", l: "Remarks", t: "area", mic: true, wide: true },
    { k: "photo", l: "Photo / document", t: "photo" },
  ];
  return { screen: "vendorReturns", id: "new", title: "Raise a purchase return", sub: "Against the original GRN lot. Approval issues the debit note.", submit: "Raise return", header, init: { date: today() } };
}

/**
 * Why a purchase return cannot be edited, or "". Raising needs only the
 * screen, so whoever raised it corrects it, as does somebody who approves
 * returns — the people who may also cancel it. Only while it waits for its
 * first approval: from then on the approval, the debit note and the outward
 * were all decided on what it said.
 */
function vendorEditRefusal(ctx: ErpContext, r: VendorRow): string {
  if (r.requesterId !== ctx.user.id && !approves(ctx)) return "Only whoever raised it or somebody who approves returns edits it";
  if (r.status !== "pending" || r.approvedAt) return r.status === "approved" ? "It has been approved — cancel it and raise a new one instead" : "It is closed";
  if (r.dnId) return "Its debit note has been issued — cancel it and raise a new one instead";
  if (r.outId) return "Its goods return outward has been prepared — cancel it and raise a new one instead";
  return "";
}

async function vendorEditForm(ctx: ErpContext, id: string) {
  const [r] = await vendorRows(sql`r.id = ${id}`);
  if (!r) return null;
  const lot = (await returnableLots()).find((l) => l.purchaseId === r.purchaseId);
  const money = seesMoney(ctx);
  const header: FieldSpec[] = [
    { k: "material", l: "Original GRN lot", t: "text", readOnly: true, wide: true, hint: "The lot stays: to return another, cancel this and raise a new one." },
    { k: "vendor", l: "Supplier", t: "text", readOnly: true },
    { k: "available", l: "Available to return", t: "text", readOnly: true },
    ...(money ? [{ k: "rate", l: "Purchase rate", t: "text" as const, readOnly: true }] : []),
    { k: "date", l: "Return date", t: "date", req: true, sec: "The return" },
    { k: "qty", l: "Return quantity", t: "num", req: true, min: 0.001, hint: "Kept in the lot's purchase unit (Kg, Litre or Pcs); type it in any unit of that kind.", qtyUnit: { base: r.unit } },
    { k: "reason", l: "Return reason", t: "select", req: true, opts: VENDOR_REASON_LABELS },
    { k: "remarks", l: "Remarks", t: "area", mic: true, wide: true },
    { k: "photo", l: "Add a photo / document", t: "photo" },
  ];
  const left = lot ? returnableQty(lot.quantity, lot.returned - r.qty) : r.qty;
  return {
    screen: "vendorReturns",
    id: "edit",
    recordId: r.id,
    title: `Edit ${purchaseReturnLabel(r.no)}`,
    sub: "Editable while it waits for approval. Nothing has moved yet.",
    submit: "Save changes",
    header,
    init: {
      material: `${r.lot} · ${r.item} · PR ${r.pr}`,
      vendor: r.supplier,
      available: lot ? `${nf(left)} ${r.unit} · ${nf(lot.onShelf)} ${r.unit === "Pcs" ? "Pcs" : "L"} on the shelf` : "—",
      rate: lot?.ratePaise == null ? "No rate yet" : `${inr(lot.ratePaise)} / ${r.unit} + ${lot.gstBp / 100}% GST`,
      date: r.date,
      qty: String(r.qty),
      reason: reasonLabel(r.reason, "vendor"),
      remarks: r.remarks ?? "",
    },
  };
}

async function editVendorReturn(ctx: ErpContext, h: Record<string, string>, id: string | undefined): Promise<Result<unknown>> {
  if (!id) return err("Choose the return to edit.", "not_found");
  const qty = num(h.qty);
  if (qty == null) return fieldErr("qty", "Enter the quantity to return.");
  const reason = reasonByLabel(h.reason ?? "", "vendor");
  if (!reason) return fieldErr("reason", "Choose a reason.");
  const date = text(h.date);
  if (!date) return fieldErr("date", "Enter the return date.");
  const limit = await ownerLimit();
  let before: Record<string, unknown> = {};
  let after: Record<string, unknown> = {};
  const res = await inTx(async (tx) => {
    await tx.select({ id: erpPurchaseReturns.id }).from(erpPurchaseReturns).where(eq(erpPurchaseReturns.id, id)).for("update");
    const [r] = await vendorRows(sql`r.id = ${id}`, tx);
    if (!r) return err("That return is gone.", "not_found");
    const refusal = vendorEditRefusal(ctx, r);
    if (refusal) return err(`${refusal}.`, refusal.startsWith("Only") ? "not_permitted" : "conflict");
    const lot = (await returnableLots(tx)).find((l) => l.purchaseId === r.purchaseId);
    if (!lot) return err("Its GRN lot is no longer on the register.", "not_found");
    const stockQty = toStockQty(qty, lot.unit, lot.density);
    if (stockQty == null) return fieldErr("qty", "This kg lot has no density, so its stock in litres is unknown. Set the density on the register first.");
    /* What is left to return, with this return's own quantity given back first. */
    const onShelfPurchase = lot.unit === "Kg" && lot.density ? r3(lot.onShelf * lot.density) : lot.onShelf;
    const over = vendorReturnRefusal({ qty, returnable: returnableQty(lot.quantity, lot.returned - r.qty), onShelf: onShelfPurchase });
    if (over) return fieldErr("qty", over);
    const v = returnValue({ qty, ratePaise: lot.ratePaise, gstBp: lot.gstBp });
    const needsOwner = approvalSteps(v?.totalPaise ?? null, limit) === 2;
    before = { date: r.date, qty: r.qty, reason: r.reason, remarks: r.remarks, total: r.total };
    after = { date, qty, reason, remarks: text(h.remarks), total: v?.totalPaise ?? null };
    await tx
      .update(erpPurchaseReturns)
      .set({
        returnDate: date,
        quantity: qty,
        stockQty,
        ratePaise: lot.ratePaise,
        gstBp: lot.gstBp,
        amountPaise: v?.amountPaise ?? null,
        taxPaise: v?.taxPaise ?? null,
        totalPaise: v?.totalPaise ?? null,
        reasonCode: reason,
        remarks: text(h.remarks),
        needsOwner,
        updatedAt: new Date(),
      })
      .where(eq(erpPurchaseReturns.id, id));
    await bindErpFiles(tx as unknown as typeof db, [text(h.photo)], "erp_vendor_return", id, ctx.actor.id);
    return okVoid(`${purchaseReturnLabel(r.no)} saved — it still waits for approval`);
  });
  if (res.ok) await erpAudit(ctx, "erp.purchaseReturn.edit", "erp_purchase_return", id, before, after);
  return res;
}

const vendorReturns: ScreenModule = {
  key: "vendorReturns",
  async load(ctx, s) {
    const [rows, lots, carriers] = await Promise.all([vendorRows(), rmLots(), transporterChoices()]);
    const stockAt = (lot: string) => lots.filter((l) => l.lotNo === lot && l.stock > 0).map((l) => l.godown);
    const money = seesMoney(ctx);
    const cols: ColSpec[] = [
      { k: "no", l: "Return", t: "mono" },
      { k: "stage", l: "Stage", t: "s" },
      { k: "supplier", l: "Supplier", t: "b" },
      { k: "item", l: "Material", t: "t" },
      { k: "lot", l: "Batch", t: "mono" },
      { k: "qty", l: "Quantity", t: "n" },
      { k: "unit", l: "Unit", t: "t" },
      ...(money ? [{ k: "total", l: "Debit value", t: "m" as const }] : []),
      { k: "reason", l: "Reason", t: "t" },
      { k: "date", l: "Date", t: "d" },
      { k: "f", l: "Flags", t: "f" },
    ];
    return {
      spec: {
        screen: "vendorReturns",
        cols,
        hidden: money ? [] : [{ l: "Debit value", power: "viewPurchaseMoney" }],
        groups: ["stage", "supplier"],
        chips: "stage",
        stats: [
          { l: "Returns" },
          { l: "Suppliers", kind: "distinct", k: "supplier" },
          { l: "Debit value", kind: "sum", k: "total", missing: "without a rate" },
          { l: "Awaiting approval", where: { k: "stage", in: ["Awaiting approval"] }, tone: "warn" },
          { l: "To dispatch", where: { k: "stage", in: ["Debit note issued · to dispatch"] }, tone: "info" },
          { l: "Owner approval", where: { flag: "ownerApproval" }, tone: "danger" },
        ],
        filters: ["supplier", "item", "reason", "qty", "total"],
        sortDefault: ["date", -1],
        ...(await newFormIn(s, () => vendorForm(ctx))),
        newLabel: "New purchase return",
        noDataLine: "No purchase returns. Raise one against a defective or wrong GRN lot.",
      },
      rows: rows.map((r): ListRow => {
        const stage = vStage(r);
        const fields: RowField[] = [
          { l: "Supplier", v: r.supplier },
          { l: "GRN · PR", v: `PR ${r.pr}` },
          { l: "Purchase invoice", v: r.bill ?? "Bill not recorded" },
          { l: "Material · batch", v: `${r.item} · ${r.lot}` },
          { l: "Return quantity", v: `${nf(r.qty)} ${r.unit} (${nf(r.stockQty)} ${r.unit === "Pcs" ? "Pcs" : "L"} of stock)` },
          { l: "Reason", v: reasonLabel(r.reason, "vendor") },
          ...(r.remarks ? [{ l: "Remarks", v: r.remarks }] : []),
          ...(money && r.total != null ? [{ l: "Value", v: `${inr(r.amount)} + GST ${inr(r.tax)}${roundOffWords(r.amount, r.tax, r.total)} = ${inr(r.total)}`, der: true }] : []),
          { l: "Approval", v: r.approvedAt ? `${r.approver ?? "—"} · ${stampLine(null, r.approvedAt).replace(/^Created /, "")}${r.needsOwner ? (r.ownerApprovedAt ? ` · owner ${r.ownerApprover}` : " · owner approval still needed") : ""}` : r.status === "pending" ? "Waiting" : "—" },
          { l: "Debit note", v: r.dnNo ? `${debitNoteLabel(r.dnNo)} · ${inr(r.dnTotal)} · moves no stock` : "Not issued" },
          { l: "Goods return outward", v: r.outNo ? `${returnOutwardLabel(r.outNo)} · ${r.outStatus === "confirmed" ? `confirmed, left ${r.outGodown} on ${fd(r.outDate)} — stock reduced` : `prepared at ${r.outGodown}, not confirmed — stock unchanged`}` : "Not prepared" },
          ...(r.note ? [{ l: "Decision note", v: r.note }] : []),
          ...(r.cancelReason ? [{ l: "Cancelled because", v: r.cancelReason }] : []),
        ];
        return {
          id: r.id,
          v: { no: purchaseReturnLabel(r.no), stage: VENDOR_STAGE_LABEL[stage], supplier: r.supplier, item: r.item, lot: r.lot, qty: r.qty, unit: r.unit, total: r.total, reason: reasonLabel(r.reason, "vendor"), date: r.date },
          flags: [...(r.needsOwner && !r.ownerApprovedAt && r.status === "approved" ? ["ownerApproval"] : []), ...(r.rate == null && r.status === "pending" ? ["noRate"] : [])],
          title: `${purchaseReturnLabel(r.no)} · ${r.item}`,
          header: `${r.supplier} · lot ${r.lot} · ${VENDOR_STAGE_LABEL[stage]}`,
          fields,
          actions: vendorActions(ctx, r, stockAt(r.lot), carriers),
          by: stampLine(r.requester, r.createdAt),
          panel: { kind: "returnFlow", data: { steps: ["Purchase return", "Approval", "Debit note", "Return outward", "Confirmed · stock minus"], step: stage === "awaiting_approval" || stage === "awaiting_owner" ? 1 : stage === "to_dispatch" ? 3 : stage === "outward_drafted" ? 3 : stage === "dispatched" ? 5 : 0, stopped: stage === "cancelled" || stage === "rejected" ? VENDOR_STAGE_LABEL[stage] : null } },
        };
      }),
    };
  },
  forms: {
    async new(ctx, h) {
      const lots = await returnableLots();
      const lot = lots.find((l) => lotOption(l) === h.lot);
      if (!lot) return fieldErr("lot", "Choose the GRN lot the material came on.");
      const qty = num(h.qty);
      if (qty == null) return fieldErr("qty", "Enter the quantity to return.");
      const reason = reasonByLabel(h.reason ?? "", "vendor");
      if (!reason) return fieldErr("reason", "Choose a reason.");
      const stockQty = toStockQty(qty, lot.unit, lot.density);
      if (stockQty == null) return fieldErr("qty", "This kg lot has no density, so its stock in litres is unknown. Set the density on the register first.");
      /* On the shelf, in the PURCHASE unit, so it compares with the quantity typed. */
      const onShelfPurchase = lot.unit === "Kg" && lot.density ? r3(lot.onShelf * lot.density) : lot.onShelf;
      const refusal = vendorReturnRefusal({ qty, returnable: lot.returnable, onShelf: onShelfPurchase });
      if (refusal) return fieldErr("qty", refusal);
      const v = returnValue({ qty, ratePaise: lot.ratePaise, gstBp: lot.gstBp });
      const needsOwner = approvalSteps(v?.totalPaise ?? null, await ownerLimit()) === 2;
      const id = erpId("epr");
      const res = await inTx(async (tx) => {
        const returnNo = await nextNumber(tx, "purchaseReturn");
        await tx.insert(erpPurchaseReturns).values({
          id,
          returnNo,
          returnDate: text(h.date) ?? today(),
          purchaseId: lot.purchaseId,
          supplierId: lot.supplierId,
          rawMaterialId: lot.rawMaterialId,
          lotNo: lot.lotNo,
          prNumber: lot.prNumber,
          quantity: qty,
          unit: lot.unit,
          stockQty,
          ratePaise: lot.ratePaise,
          gstBp: lot.gstBp,
          amountPaise: v?.amountPaise ?? null,
          taxPaise: v?.taxPaise ?? null,
          totalPaise: v?.totalPaise ?? null,
          reasonCode: reason,
          remarks: text(h.remarks),
          needsOwner,
          createdById: ctx.actor.id,
        });
        await bindErpFiles(tx as unknown as typeof db, [text(h.photo)], "erp_vendor_return", id, ctx.actor.id);
        return okVoid(`${purchaseReturnLabel(returnNo)} raised — it waits for approval. Nothing has moved yet.`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseReturn.create", "erp_purchase_return", id, null, { lot: lot.lotNo, qty, unit: lot.unit, reason, total: v?.totalPaise ?? null, needsOwner });
      return res;
    },
    edit: (ctx, h, _l, id) => editVendorReturn(ctx, h, id),
  },
  formLoaders: { edit: vendorEditForm },
  actions: {
    async approve(ctx, id) {
      return decideVendor(ctx, id, 1);
    },
    async ownerApprove(ctx, id) {
      return decideVendor(ctx, id, 2);
    },
    async reject(ctx, id, v) {
      if (!approves(ctx)) return err("Rejecting a return needs the returns power.", "not_permitted");
      const note = text(v.note);
      if (!note) return fieldErr("note", "Say why");
      const [r] = await vendorRows(sql`r.id = ${id}`);
      if (!r || r.status === "cancelled" || r.status === "rejected") return err("That return is not waiting for a decision.", "conflict");
      if (r.dnId) return err("A debit note has been issued — cancel the return instead.", "conflict");
      await db.update(erpPurchaseReturns).set({ status: "rejected", decisionNote: note, approvedById: ctx.actor.id, approvedAt: new Date(), updatedAt: new Date() }).where(eq(erpPurchaseReturns.id, id));
      await erpAudit(ctx, "erp.purchaseReturn.reject", "erp_purchase_return", id, { status: r.status }, { status: "rejected", note });
      return okVoid(`${purchaseReturnLabel(r.no)} rejected`);
    },
    async prepareOutward(ctx, id, v) {
      const godownId = await godownIdByName(text(v.godown));
      if (!godownId) return fieldErr("godown", "Choose the godown the goods leave from.");
      const date = text(v.date);
      if (!date) return fieldErr("date", "Enter the dispatch date.");
      const carrier = await listedTransporterName(db, text(v.transporter));
      if (!carrier.ok) return fieldErr("transporter", carrier.error);
      const outId = erpId("ero");
      const res = await inTx(async (tx) => {
        const [r] = await vendorRows(sql`r.id = ${id}`, tx);
        if (!r || vStage(r) !== "to_dispatch") return err("This return is not ready for its goods to go: it needs approval and a debit note first.", "conflict");
        const outwardNo = await nextNumber(tx, "returnOutward");
        try {
          await tx.insert(erpReturnOutwards).values({
            id: outId,
            outwardNo,
            purchaseReturnId: r.id,
            supplierId: r.supplierId,
            rawMaterialId: r.rm,
            lotNo: r.lot,
            godownId,
            quantity: r.qty,
            unit: r.unit,
            stockQty: r.stockQty,
            packing: text(v.packing),
            transporter: carrier.name,
            vehicleNo: text(v.vehicle),
            lrNo: text(v.lr),
            dispatchDate: date,
            note: text(v.note),
            createdById: ctx.actor.id,
          });
        } catch {
          return refuse(err("An outward for this return already exists.", "conflict"));
        }
        await bindErpFiles(tx as unknown as typeof db, [text(v.file)], "erp_vendor_return", outId, ctx.actor.id);
        return okVoid(`${returnOutwardLabel(outwardNo)} prepared. Stock moves when the dispatch is confirmed.`);
      });
      if (res.ok) await erpAudit(ctx, "erp.returnOutward.create", "erp_return_outward", outId, null, { return: id, godownId, date });
      return res;
    },
    async confirmOutward(ctx, id) {
      if (!approves(ctx) && ctx.level !== "manager") return err("A manager or somebody who approves returns confirms the dispatch.", "not_permitted");
      let label = "";
      const res = await inTx(async (tx) => {
        const [o] = await tx.select().from(erpReturnOutwards).where(and(eq(erpReturnOutwards.purchaseReturnId, id), eq(erpReturnOutwards.status, "draft"))).for("update");
        if (!o) return err("There is no unconfirmed outward on this return.", "conflict");
        /* Both spellings the ERP locks raw-material lots under, then the stock read again under the locks. */
        await lockLot(tx, "rm", o.lotNo, o.godownId);
        await lockLot(tx, "Purchase", o.lotNo, o.godownId);
        const have = (await rmLots(tx)).find((l) => l.lotNo === o.lotNo && l.godownId === o.godownId)?.stock ?? 0;
        if (have + 1e-9 < Number(o.stockQty)) return err(`Only ${nf(have)} of lot ${o.lotNo} is at that godown now — the outward needs ${nf(Number(o.stockQty))}. Stock never goes negative.`, "rule_violation");
        await tx.update(erpReturnOutwards).set({ status: "confirmed", confirmedById: ctx.actor.id, confirmedAt: new Date() }).where(eq(erpReturnOutwards.id, o.id));
        label = returnOutwardLabel(o.outwardNo);
        return okVoid(`${label} confirmed — ${nf(Number(o.stockQty))} ${o.unit === "Pcs" ? "Pcs" : "L"} of lot ${o.lotNo} is out of stock`);
      });
      if (res.ok) await erpAudit(ctx, "erp.returnOutward.confirm", "erp_purchase_return", id, { status: "draft" }, { status: "confirmed", outward: label });
      return res;
    },
    async cancelOutward(ctx, id, v) {
      if (!approves(ctx) && ctx.level !== "manager") return err("A manager or somebody who approves returns cancels it.", "not_permitted");
      const reason = text(v.reason);
      if (!reason) return fieldErr("reason", "Say why");
      const refusal = await confirmImpact("erp-return-outward-cancel", id, readConfirmation(v));
      if (refusal) return refusal;
      const done = await db
        .update(erpReturnOutwards)
        .set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: new Date() })
        .where(and(eq(erpReturnOutwards.purchaseReturnId, id), eq(erpReturnOutwards.status, "draft")))
        .returning({ id: erpReturnOutwards.id });
      if (!done.length) return err("There is no unconfirmed outward on this return.", "conflict");
      await erpAudit(ctx, "erp.returnOutward.cancel", "erp_return_outward", done[0].id, { status: "draft" }, { status: "cancelled", reason });
      return okVoid("Outward cancelled — nothing had moved");
    },
    async reverseOutward(ctx, id, v) {
      if (!approves(ctx)) return err("Reversing a confirmed dispatch needs the returns power.", "not_permitted");
      const reason = text(v.reason);
      if (!reason || reason.length < 10) return fieldErr("reason", "Say why (10 characters or more)");
      const refusal = await confirmImpact("erp-return-outward-reverse", id, readConfirmation(v));
      if (refusal) return refusal;
      const done = await db
        .update(erpReturnOutwards)
        .set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: new Date() })
        .where(and(eq(erpReturnOutwards.purchaseReturnId, id), eq(erpReturnOutwards.status, "confirmed")))
        .returning({ id: erpReturnOutwards.id, lot: erpReturnOutwards.lotNo, qty: erpReturnOutwards.stockQty });
      if (!done.length) return err("There is no confirmed outward on this return.", "conflict");
      await erpAudit(ctx, "erp.returnOutward.reverse", "erp_return_outward", done[0].id, { status: "confirmed" }, { status: "cancelled", reason });
      return okVoid(`Dispatch reversed — ${nf(Number(done[0].qty))} of lot ${done[0].lot} is back in stock`);
    },
    async cancel(ctx, id, v) {
      const reason = text(v.reason);
      if (!reason) return fieldErr("reason", "Say why");
      const refusal = await confirmImpact("erp-vendor-return", id, readConfirmation(v));
      if (refusal) return refusal;
      let before = "";
      const res = await inTx(async (tx) => {
        const [r] = await vendorRows(sql`r.id = ${id}`, tx);
        if (!r) return err("That return is gone.", "not_found");
        const own = r.requesterId === ctx.user.id && r.status === "pending";
        if (!approves(ctx) && !own) return err("Cancelling an approved return needs the returns power.", "not_permitted");
        if (r.status === "cancelled" || r.status === "rejected") return err("That return is already closed.", "conflict");
        if (r.outStatus === "confirmed") return err("Its goods have left — reverse the dispatch first, then cancel the return.", "conflict");
        before = r.status;
        const now = new Date();
        await tx.update(erpPurchaseReturns).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: now, updatedAt: now }).where(eq(erpPurchaseReturns.id, id));
        await tx.update(erpDebitNotes).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: now }).where(and(eq(erpDebitNotes.purchaseReturnId, id), eq(erpDebitNotes.status, "issued")));
        await tx.update(erpReturnOutwards).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: now }).where(and(eq(erpReturnOutwards.purchaseReturnId, id), eq(erpReturnOutwards.status, "draft")));
        return okVoid(`${purchaseReturnLabel(r.no)} cancelled${r.dnNo ? ` with ${debitNoteLabel(r.dnNo)}` : ""} — both are kept, marked cancelled`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseReturn.cancel", "erp_purchase_return", id, { status: before }, { status: "cancelled", reason });
      return res;
    },
  },
};

/** The first approval, or the owner's. The last one needed issues the debit note in the same transaction. */
async function decideVendor(ctx: ErpContext, id: string, step: 1 | 2): Promise<Result<unknown>> {
  let noteNo: number | null = null;
  const res = await inTx(async (tx) => {
    const [r] = await vendorRows(sql`r.id = ${id}`, tx);
    if (!r) return err("That return is gone.", "not_found");
    const stage = vStage(r);
    if (step === 1 && stage !== "awaiting_approval") return err("This return is not waiting for its first approval.", "conflict");
    if (step === 2 && stage !== "awaiting_owner") return err("This return is not waiting for the owner.", "conflict");
    const refusal = approvalRefusal({ step, actorId: ctx.actor.id, requesterId: r.requesterId, firstApproverId: r.approvedById, administrator: ctx.administrator, hasPower: ctx.powers.has("returnApprove") });
    if (refusal) return err(refusal, "not_permitted");
    const now = new Date();
    /* The limit is read again: the value may have been unknown when it was raised. */
    const [lot] = (await tx.execute(sql`select rate_paise::float8 as rate, gst_bp as "gstBp" from erp_purchases where id = ${r.purchaseId}`)) as unknown as { rate: number | null; gstBp: number }[];
    const v = returnValue({ qty: r.qty, ratePaise: lot?.rate == null ? null : Number(lot.rate), gstBp: Number(lot?.gstBp ?? r.gstBp) });
    const needsOwner = approvalSteps(v?.totalPaise ?? null, await ownerLimit()) === 2;
    if (step === 1) {
      await tx.update(erpPurchaseReturns).set({ status: "approved", approvedById: ctx.actor.id, approvedAt: now, needsOwner, updatedAt: now }).where(eq(erpPurchaseReturns.id, id));
      if (needsOwner) return okVoid(`${purchaseReturnLabel(r.no)} approved — above the owner-approval limit, so the owner approves it next`);
    } else {
      await tx.update(erpPurchaseReturns).set({ ownerApprovedById: ctx.actor.id, ownerApprovedAt: now, updatedAt: now }).where(eq(erpPurchaseReturns.id, id));
    }
    noteNo = await issueDebitNote(tx, ctx, r);
    return okVoid(`${purchaseReturnLabel(r.no)} approved and ${debitNoteLabel(noteNo)} issued to ${r.supplier}. No stock has moved — prepare the goods return outward next.`);
  });
  if (res.ok) await erpAudit(ctx, step === 1 ? "erp.purchaseReturn.approve" : "erp.purchaseReturn.ownerApprove", "erp_purchase_return", id, null, { step, debitNote: noteNo == null ? null : debitNoteLabel(noteNo) });
  return res;
}

/* ------------------------------------------------------------ debit notes */

const debitNotes: ScreenModule = {
  key: "debitNotes",
  async load(ctx) {
    const rows = (await db.execute(sql`
      select dn.id, dn.note_no as no, dn.note_date::text as date, dn.status, s.name as supplier, dn.bill_number as bill, dn.pr_number as pr,
             r.id as "returnId", r.return_no as "returnNo", m.name as item, dn.lot_no as lot, dn.quantity::float8 as qty, dn.unit,
             dn.rate_paise::float8 as rate, dn.gst_bp as "gstBp", dn.amount_paise::float8 as amount, dn.tax_paise::float8 as tax,
             dn.total_paise::float8 as total, dn.reason_code as reason, u.name as "by", dn.created_at as "createdAt", dn.cancel_reason as "cancelReason"
        from erp_debit_notes dn
        join erp_suppliers s on s.id = dn.supplier_id
        join erp_purchase_returns r on r.id = dn.purchase_return_id
        join erp_raw_materials m on m.id = dn.raw_material_id
        left join users u on u.id = dn.created_by_id
       order by dn.created_at desc
    `)) as unknown as Row[];
    const money = seesMoney(ctx);
    return {
      spec: {
        screen: "debitNotes",
        cols: [
          { k: "no", l: "Debit note", t: "mono" },
          { k: "status", l: "Status", t: "s" },
          { k: "date", l: "Date", t: "d" },
          { k: "supplier", l: "Supplier", t: "b" },
          { k: "item", l: "Material", t: "t" },
          { k: "lot", l: "Batch", t: "mono" },
          { k: "qty", l: "Quantity", t: "n" },
          ...(money ? [{ k: "total", l: "Total", t: "m" as const }] : []),
          { k: "ret", l: "Return", t: "mono" },
        ],
        hidden: money ? [] : [{ l: "Amounts", power: "viewPurchaseMoney" }],
        groups: ["supplier", "status"],
        chips: "status",
        stats: [
          { l: "Debit notes", where: { k: "status", in: ["Issued"] } },
          { l: "Suppliers", kind: "distinct", k: "supplier" },
          { l: "Total debited", kind: "sum", k: "total", where: { k: "status", in: ["Issued"] } },
          { l: "Cancelled", where: { k: "status", in: ["Cancelled"] }, tone: "muted" },
        ],
        filters: ["supplier", "item", "qty", "total"],
        readOnly: true,
        sortDefault: ["date", -1],
        noDataLine: "No debit notes. One is issued when a purchase return is approved.",
      },
      rows: rows.map((r): ListRow => ({
        id: String(r.id),
        v: { no: debitNoteLabel(Number(r.no)), status: r.status === "issued" ? "Issued" : "Cancelled", date: String(r.date), supplier: String(r.supplier), item: String(r.item), lot: String(r.lot), qty: Number(r.qty), total: Number(r.total), ret: purchaseReturnLabel(Number(r.returnNo)) },
        flags: [],
        title: `${debitNoteLabel(Number(r.no))} · ${r.supplier}`,
        header: `${fd(String(r.date))} · against ${purchaseReturnLabel(Number(r.returnNo))} · a financial adjustment: no stock moves`,
        fields: [
          { l: "Supplier", v: String(r.supplier) },
          { l: "Original GRN · PR", v: `PR ${r.pr}` },
          { l: "Original purchase invoice", v: r.bill ? String(r.bill) : "Bill not recorded" },
          { l: "Purchase return", v: purchaseReturnLabel(Number(r.returnNo)) },
          { l: "Material · batch", v: `${r.item} · ${r.lot}` },
          { l: "Quantity", v: `${nf(Number(r.qty))} ${r.unit}` },
          ...(money
            ? [
                { l: "Rate", v: `${inr(Number(r.rate))} / ${r.unit}` },
                { l: "Tax", v: `${Number(r.gstBp) / 100}% · ${inr(Number(r.tax))}` },
                { l: "Total debit amount", v: `${inr(Number(r.amount))} + ${inr(Number(r.tax))}${roundOffWords(r.amount, r.tax, r.total)} = ${inr(Number(r.total))}`, der: true },
              ]
            : []),
          { l: "Return reason", v: reasonLabel(String(r.reason), "vendor") },
          { l: "Payables", v: r.status === "issued" ? "Reduces the supplier's unpaid purchase payout on Accounts → Cash flow → Payables." : "Cancelled — no longer reduces the payout." },
          ...(r.cancelReason ? [{ l: "Cancelled because", v: String(r.cancelReason) }] : []),
        ],
        actions: [{ id: "openReturn", l: `Open ${purchaseReturnLabel(Number(r.returnNo))}`, href: erpLink("vendorReturns", { open: String(r.returnId) }) }],
        by: stampLine(r.by as string | null, r.createdAt as Date),
      })),
    };
  },
};

/* --------------------------------------------------------- return outwards */

const returnOutwards: ScreenModule = {
  key: "returnOutwards",
  async load(ctx) {
    const rows = (await db.execute(sql`
      select o.id, o.outward_no as no, o.status, o.purchase_return_id as "returnId", r.return_no as "returnNo", s.name as supplier, m.name as item,
             o.lot_no as lot, g.name as godown, o.quantity::float8 as qty, o.unit, o.stock_qty::float8 as "stockQty", o.packing, o.transporter,
             o.vehicle_no as vehicle, o.lr_no as lr, o.dispatch_date::text as date, o.note, o.cancel_reason as "cancelReason",
             uc.name as confirmer, o.confirmed_at as "confirmedAt", u.name as "by", o.created_at as "createdAt"
        from erp_return_outwards o
        join erp_purchase_returns r on r.id = o.purchase_return_id
        join erp_suppliers s on s.id = o.supplier_id
        join erp_raw_materials m on m.id = o.raw_material_id
        join erp_godowns g on g.id = o.godown_id
        left join users uc on uc.id = o.confirmed_by_id
        left join users u on u.id = o.created_by_id
       order by o.created_at desc
    `)) as unknown as Row[];
    const word = (s: string) => (s === "confirmed" ? "Confirmed" : s === "draft" ? "Draft" : "Cancelled");
    return {
      spec: {
        screen: "returnOutwards",
        cols: [
          { k: "no", l: "Outward", t: "mono" },
          { k: "status", l: "Status", t: "s" },
          { k: "date", l: "Dispatch", t: "d" },
          { k: "supplier", l: "Supplier", t: "b" },
          { k: "item", l: "Material", t: "t" },
          { k: "lot", l: "Batch", t: "mono" },
          { k: "qty", l: "Quantity", t: "n" },
          { k: "godown", l: "From", t: "t" },
          { k: "transporter", l: "Transporter", t: "t" },
        ],
        hidden: [],
        groups: ["status", "supplier"],
        chips: "status",
        godownKey: "godown",
        stats: [
          { l: "Outwards" },
          { l: "Suppliers", kind: "distinct", k: "supplier" },
          { l: "Draft", where: { k: "status", in: ["Draft"] }, tone: "warn" },
          { l: "Confirmed", where: { k: "status", in: ["Confirmed"] }, tone: "success" },
        ],
        filters: ["supplier", "item", "transporter", "qty"],
        sortDefault: ["date", -1],
        noDataLine: "No return outwards. Stock leaves only when one is confirmed.",
      },
      rows: rows.map((r): ListRow => {
        const status = String(r.status);
        const can = approves(ctx) || ctx.level === "manager";
        const actions: ActionSpec[] = [];
        if (status === "draft") {
          actions.push({ id: "confirm", l: "Confirm dispatch", primary: true, why: why(can, "A manager or somebody who approves returns confirms the dispatch"), confirm: `Confirm ${returnOutwardLabel(Number(r.no))} left ${r.godown}? ${nf(Number(r.stockQty))} ${String(r.unit) === "Pcs" ? "Pcs" : "L"} of lot ${r.lot} comes out of stock now.` });
          actions.push({ id: "cancel", l: "Cancel outward", why: why(can, "A manager or somebody who approves returns cancels it"), prompt: { title: "Cancel the outward", submit: "Cancel outward", fields: [{ k: "reason", l: "Why", t: "area", req: true }] }, impact: { kind: "erp-return-outward-cancel", id: String(r.returnId) } });
        }
        if (status === "confirmed")
          actions.push({ id: "reverse", l: "Reverse the dispatch", why: why(approves(ctx), "Reversing a confirmed dispatch needs the returns power"), prompt: { title: "Reverse the dispatch", sub: "The stock comes back to the lot; the outward is kept, marked cancelled.", submit: "Reverse", fields: [{ k: "reason", l: "Why", t: "area", req: true }] }, impact: { kind: "erp-return-outward-reverse", id: String(r.returnId) } });
        actions.push({ id: "openReturn", l: `Open ${purchaseReturnLabel(Number(r.returnNo))}`, href: erpLink("vendorReturns", { open: String(r.returnId) }) });
        return {
          id: String(r.returnId),
          v: { no: returnOutwardLabel(Number(r.no)), status: word(status), date: String(r.date), supplier: String(r.supplier), item: String(r.item), lot: String(r.lot), qty: Number(r.qty), godown: String(r.godown), transporter: (r.transporter as string | null) ?? "" },
          flags: [],
          title: `${returnOutwardLabel(Number(r.no))} · ${r.supplier}`,
          header: `${r.item} · lot ${r.lot} · ${status === "confirmed" ? "stock reduced" : status === "draft" ? "stock not yet reduced" : "cancelled"}`,
          fields: [
            { l: "Supplier", v: String(r.supplier) },
            { l: "Purchase return", v: purchaseReturnLabel(Number(r.returnNo)) },
            { l: "Material · batch", v: `${r.item} · ${r.lot}` },
            { l: "Quantity", v: `${nf(Number(r.qty))} ${r.unit}` },
            { l: "From godown", v: String(r.godown) },
            ...(r.packing ? [{ l: "Packing", v: String(r.packing) }] : []),
            { l: "Transporter · vehicle", v: [r.transporter, r.vehicle].filter(Boolean).join(" · ") || "—" },
            ...(r.lr ? [{ l: "LR / transport details", v: String(r.lr) }] : []),
            { l: "Dispatch date", v: fd(String(r.date)) },
            ...(r.confirmedAt ? [{ l: "Confirmed", v: `${r.confirmer ?? "—"} · ${stampLine(null, r.confirmedAt as Date).replace(/^Created /, "")}` }] : []),
            ...(r.note ? [{ l: "Note", v: String(r.note) }] : []),
            ...(r.cancelReason ? [{ l: "Cancelled because", v: String(r.cancelReason) }] : []),
          ],
          actions,
          by: stampLine(r.by as string | null, r.createdAt as Date),
        };
      }),
    };
  },
  actions: {
    confirm: (ctx, id, v) => vendorReturns.actions!.confirmOutward(ctx, id, v),
    cancel: (ctx, id, v) => vendorReturns.actions!.cancelOutward(ctx, id, v),
    reverse: (ctx, id, v) => vendorReturns.actions!.reverseOutward(ctx, id, v),
  },
};

/* ====================================================================
 * CUSTOMER RETURNS
 * ================================================================== */

export type CustomerRow = {
  id: string;
  no: number;
  date: string;
  status: string;
  customerId: string;
  customer: string;
  orderId: string;
  orderNo: number;
  billNo: string | null;
  batchCodeId: string | null;
  skuId: string;
  sku: string;
  fgId: string | null;
  fg: string | null;
  formulationId: string | null;
  lotFrom: "fg" | "pack";
  lot: string;
  qty: number;
  unit: string;
  litres: number;
  cansPerBox: number;
  millilitres: number;
  boxType: string | null;
  ratePaise: number | null;
  discountBp: number | null;
  gstBp: number;
  total: number | null;
  reason: string;
  remarks: string | null;
  transporter: string | null;
  vehicle: string | null;
  lr: string | null;
  transportPaise: number;
  transportNote: string | null;
  received: number | null;
  receivedGodownId: string | null;
  receivedGodown: string | null;
  receiver: string | null;
  receivedAt: Date | null;
  needsOwner: boolean;
  approvedAt: Date | null;
  approver: string | null;
  ownerApprovedAt: Date | null;
  complaintId: string | null;
  cnStatus: string | null;
  cnAmount: number | null;
  cnReference: string | null;
  cancelReason: string | null;
  note: string | null;
  requesterId: string | null;
  requester: string | null;
  createdAt: Date;
};

export type DecisionRow = { id: string; returnId: string; kind: Disposition; qty: number; litres: number; godown: string | null; scrapKg: number | null; status: string; note: string | null; by: string | null; at: Date; reworkNo: number | null; reworkStatus: string | null; wasteNo: number | null; wasteStatus: string | null;
  /* the inspection a reuse records */
  damagedBoxes: number; damagedCans: number; spoiledLitres: number; damageReason: string | null; fault: string | null; heldQty: number; needsQc: boolean; qcPassedAt: Date | null;
  /** Replacements still waiting for stock. */
  pending: number; pendingText: string | null; lossPaise: number };

export async function customerRows(where = sql`true`, ex: Tx | typeof db = db): Promise<CustomerRow[]> {
  const rows = (await ex.execute(sql`
    select r.id, r.return_no as no, r.return_date::text as date, r.status, r.customer_id as "customerId", c.name as customer,
           r.order_id as "orderId", o.order_no as "orderNo", o.tally_bill_no as "billNo", r.batch_code_id as "batchCodeId",
           r.sku_id as "skuId", p.name as sku, r.finished_good_id as "fgId", fg.name as fg, fg.formulation_id as "formulationId",
           r.lot_from as "lotFrom", r.lot_code as lot, r.quantity::float8 as qty, r.unit, r.litres::float8 as litres,
           coalesce(p.cans_per_box, 1) as "cansPerBox", coalesce(fg.millilitres, 0) as millilitres,
           pk.box_type as "boxType", r.rate_paise::float8 as "ratePaise", r.discount_bp as "discountBp", r.gst_bp as "gstBp",
           r.total_paise::float8 as total, r.reason_code as reason, r.customer_remarks as remarks, r.transporter, r.vehicle_no as vehicle, r.lr_no as lr,
           r.transport_cost_paise::float8 as "transportPaise", r.transport_note as "transportNote",
           r.received_qty::float8 as received, r.received_godown_id as "receivedGodownId", rg.name as "receivedGodown", ur.name as receiver,
           r.received_at as "receivedAt", r.needs_owner as "needsOwner", r.approved_at as "approvedAt", ua.name as approver,
           r.owner_approved_at as "ownerApprovedAt", r.complaint_id as "complaintId", cm.cn_status as "cnStatus",
           cm.cn_amount::float8 as "cnAmount", cm.cn_reference as "cnReference", r.cancel_reason as "cancelReason", r.decision_note as note,
           r.created_by_id as "requesterId", uc.name as requester, r.created_at as "createdAt"
      from erp_customer_returns r
      join customers c on c.id = r.customer_id
      join erp_orders o on o.id = r.order_id
      join products p on p.id = r.sku_id
      left join finished_goods fg on fg.id = r.finished_good_id
      left join erp_product_packing pk on pk.product_id = r.sku_id
      left join erp_godowns rg on rg.id = r.received_godown_id
      left join users ur on ur.id = r.received_by_id
      left join users ua on ua.id = r.approved_by_id
      left join users uc on uc.id = r.created_by_id
      left join complaints cm on cm.id = r.complaint_id
     where ${where}
     order by r.created_at desc
  `)) as unknown as CustomerRow[];
  return rows.map((r) => ({ ...r, no: Number(r.no), orderNo: Number(r.orderNo), cansPerBox: Number(r.cansPerBox) || 1, millilitres: Number(r.millilitres) || 0, transportPaise: Number(r.transportPaise) || 0 }));
}

export async function decisionRows(where = sql`true`, ex: Tx | typeof db = db): Promise<DecisionRow[]> {
  return (await ex.execute(sql`
    select d.id, d.customer_return_id as "returnId", d.kind, d.quantity::float8 as qty, d.litres::float8 as litres, g.name as godown,
           d.scrap_kg::float8 as "scrapKg", d.status, d.note, u.name as by, d.decided_at as at,
           w.rework_no as "reworkNo", w.status as "reworkStatus", x.waste_no as "wasteNo", x.status as "wasteStatus",
           d.damaged_boxes as "damagedBoxes", d.damaged_cans as "damagedCans", d.spoiled_litres::float8 as "spoiledLitres", d.damage_reason as "damageReason", d.fault,
           d.held_qty::float8 as "heldQty", d.needs_qc as "needsQc", d.qc_passed_at as "qcPassedAt",
           coalesce(rp.pending, 0)::int as pending, rp.text as "pendingText", coalesce(rp.loss, 0)::float8 as "lossPaise"
      from erp_return_dispositions d
      left join erp_godowns g on g.id = d.godown_id
      left join users u on u.id = d.decided_by_id
      left join erp_rework_orders w on w.disposition_id = d.id
      left join erp_waste_disposals x on x.disposition_id = d.id
      left join lateral (
        select count(*) filter (where p.status = 'pending') as pending,
               string_agg(p.quantity::float8 || case p.kind when 'box' then ' box' when 'can' then ' can' else ' L thinner' end, ', ') filter (where p.status = 'pending') as text,
               sum(p.scrapped_cost_paise) filter (where p.status <> 'reversed') as loss
          from erp_return_replacements p where p.disposition_id = d.id
      ) rp on true
     where ${where}
     order by d.decided_at
  `)) as unknown as DecisionRow[];
}

const cStage = (r: CustomerRow, ds: DecisionRow[]) =>
  customerReturnStage({ status: r.status, received: r.received, disposed: ds.filter((d) => d.status === "active").reduce((a, d) => a + d.qty, 0) });

/** Waiting for stock, waiting for QC on what was refilled, or nothing. */
const holdOf = (d: DecisionRow): "pending" | "qc" | null => (d.status !== "active" ? null : d.pending > 0 ? "pending" : d.heldQty > 0 && d.needsQc && !d.qcPassedAt ? "qc" : null);

const damageLine = (d: DecisionRow) =>
  [d.damagedBoxes ? `${d.damagedBoxes} torn box` : "", d.damagedCans ? `${d.damagedCans} damaged can` : "", d.spoiledLitres ? `${nf(d.spoiledLitres)} L thinner spoiled` : "", d.damageReason ?? "", d.fault ? `fault: ${d.fault}` : ""].filter(Boolean).join(" · ");

export const decisionLine = (d: DecisionRow, unit: string) =>
  `${dispositionLabel(d.kind)} · ${nf(d.qty)} ${unit}${d.godown ? ` · ${d.godown}` : ""}${d.scrapKg ? ` · ${nf(d.scrapKg)} kg` : ""}${d.reworkNo ? ` · ${reworkLabel(d.reworkNo)}` : ""}${d.wasteNo ? ` · ${wasteLabel(d.wasteNo)}` : ""} · ${fd(d.at.toISOString?.() ?? String(d.at))}${damageLine(d) ? ` · ${damageLine(d)}` : ""}${holdOf(d) === "pending" ? ` · replacement pending (${d.pendingText})` : holdOf(d) === "qc" ? ` · ${nf(d.heldQty)} ${unit} awaiting QC` : ""}${d.status === "reversed" ? " · reversed" : ""}`;

const inspected = (r: CustomerRow): InspectedReturn => ({ id: r.id, no: r.no, orderId: r.orderId, skuId: r.skuId, fgId: r.fgId, formulationId: r.formulationId, lotFrom: r.lotFrom, lot: r.lot, cansPerBox: r.cansPerBox, millilitres: r.millilitres });

/** What the credit note is worth: what ARRIVED, at the rate the return was recorded at. */
const receivedValue = (r: CustomerRow, received: number) =>
  returnValue({ qty: valuedQty(r, received), ratePaise: r.ratePaise == null ? null : Number(r.ratePaise), gstBp: Number(r.gstBp), discountBp: r.discountBp })?.totalPaise ?? null;

/** The credit's value as it stands: on the received quantity once there is one, frozen once it is raised. */
const creditTotal = (r: CustomerRow) => (r.complaintId || r.received == null ? r.total : receivedValue(r, r.received));

/** The two boxes under Transporter, on the raise and the edit alike. */
const TRANSPORT_FIELDS: FieldSpec[] = [
  { k: "transportCost", l: "Transport cost (₹)", t: "num", min: 0, def: "0", hint: "What bringing it back cost; 0 if nothing. Part of the product cost of what is reused or reworked, a loss on what is scrapped or wasted. Not on the credit note." },
  { k: "transportNote", l: "Transport note", t: "area", mic: true, wide: true },
];

/** The typed transport cost in paise: blank is 0, and below 0 is refused. */
function transportPaise(v: string | undefined): number | null {
  if (text(v) == null) return 0;
  const n = paise(v);
  return n == null || n < 0 ? null : n;
}

const unallocatedDays = async () => Number((await getConfig())["erp.returns.unallocatedDays"] ?? 180);

async function customerForm() {
  const lines = (await returnableLines(undefined, { unallocatedDays: await unallocatedDays() })).filter((l) => l.sent - l.returned > 0);
  const noLot = lines.filter((l) => l.lotCode == null).map((l) => lineOption(l));
  const batches = noLot.length ? await realBatches() : new Map<string, string[]>();
  const productOf = (l: (typeof lines)[number]) => `${l.sku} · ${l.lotCode ?? "no lot allocated"}`;
  /* Keyed on the product box, not the line: the product's batches once, however many lines went out with no lot. */
  const batchMap = Object.fromEntries(lines.filter((l) => l.lotCode == null).map((l) => [productOf(l), batches.get(l.finishedGoodId ?? "") ?? []]));
  const opt = (l: (typeof lines)[number]) => lineOption(l);
  const fill = (f: (l: (typeof lines)[number]) => string) => ({ by: ["line"], map: Object.fromEntries(lines.map((l) => [opt(l), f(l)])) });
  const unitOf = (l: (typeof lines)[number]) => (l.lotFrom === "pack" ? "boxes" : "cans");
  return {
    screen: "customerReturns",
    id: "new",
    title: "Record a customer return",
    sub: "Against the dispatched order line. Received material goes into quarantine.",
    submit: "Record return",
    init: { date: today() },
    header: [
      {
        k: "line",
        l: "Original order line and lot",
        t: "select",
        req: true,
        typed: "Type the order number, customer or product",
        opts: lines.map(opt),
        hint: "Lines that went out with something not already returned — with their lot, or with no lot allocated (older and sheet orders).",
        wide: true,
      },
      { k: "customer", l: "Customer", t: "text", readOnly: true, fillBy: fill((l) => l.customer) },
      { k: "invoice", l: "Sales invoice", t: "text", readOnly: true, fillBy: fill((l) => l.billNo ?? `${orderTraceCode(l.orderNo)} (no Tally bill number)`) },
      { k: "outward", l: "Goods outward", t: "text", readOnly: true, fillBy: fill((l) => (l.dispatchDate ? `Dispatched ${fd(l.dispatchDate)} from ${l.godown}` : `From ${l.godown} · dispatch not recorded`)) },
      { k: "product", l: "Product · batch", t: "text", readOnly: true, fillBy: fill(productOf) },
      ...(noLot.length
        ? [
            {
              k: "batch",
              l: "Batch on the returned cans",
              t: "select" as const,
              typed: "Type the batch printed on the can",
              optsBy: { by: "product", map: batchMap },
              hint: "No lot was allocated on this line: read the batch off the returned cans and pick it. Only batches of this product are listed.",
              when: { k: "line", in: noLot },
              reqWhen: { k: "line", in: noLot },
            },
          ]
        : []),
      { k: "sent", l: "Sent · already returned", t: "text", readOnly: true, fillBy: fill((l) => `${nf(l.sent)} ${unitOf(l)} · ${nf(l.returned)} returned`) },
      { k: "date", l: "Return date", t: "date", req: true, sec: "The return" },
      { k: "qty", l: "Return quantity", t: "num", req: true, min: 1, hint: "Whole cans, or whole boxes on a boxed line.", qtyUnit: fill(unitOf) },
      { k: "reason", l: "Return reason", t: "select", req: true, opts: CUSTOMER_REASON_LABELS },
      { k: "remarks", l: "Customer remarks", t: "area", mic: true, wide: true },
      { k: "transporter", l: "Transporter", t: "select", opts: await transporterChoices(), sec: "Transport", hint: "From ERP → Logistics → Transporters." },
      ...TRANSPORT_FIELDS,
      { k: "vehicle", l: "Vehicle number", t: "text" },
      { k: "lr", l: "LR / transport details", t: "text" },
      { k: "photo", l: "Photo / document", t: "photo" },
    ] as FieldSpec[],
  };
}

/** Approved SFG lots by the godown they are at, for one formulation. */
type SfgChoices = Map<string, Record<string, string[]>>;

async function sfgChoicesFor(rows: CustomerRow[]): Promise<SfgChoices> {
  const out: SfgChoices = new Map();
  for (const f of new Set(rows.flatMap((r) => (r.formulationId ? [r.formulationId] : [])))) {
    const map: Record<string, string[]> = {};
    for (const l of await approvedSfgLots(f, db)) (map[l.godown] ??= []).push(sfgLotOption(l));
    out.set(f, map);
  }
  return out;
}

/** What the inspection asks when the decision is "Reusable as is". */
function inspectionFields(r: CustomerRow, sfg: SfgChoices): FieldSpec[] {
  const reuse = { k: "kind", eq: "Reusable as is" };
  return [
    ...(r.lotFrom === "pack" ? [{ k: "tornBoxes", l: "Torn boxes", t: "num" as const, min: 0, def: "0", when: reuse }] : []),
    { k: "damagedCans", l: "Damaged cans", t: "num", min: 0, def: "0", when: reuse },
    { k: "spoiledLitres", l: "Spoiled thinner (litres)", t: "num", min: 0, def: "0", when: reuse, hint: "Replaced from an approved SFG lot and scrapped as chemical, in kg by its density." },
    { k: "sfgLot", l: "Replacement thinner from SFG lot", t: "select", when: reuse, optsBy: { by: "godown", map: (r.formulationId && sfg.get(r.formulationId)) || {} }, hint: "Needed where thinner is spoiled." },
    { k: "damageReason", l: "What happened", t: "select", opts: [...DAMAGE_REASONS], when: reuse, hint: "Needed where anything is damaged." },
    { k: "fault", l: "Whose fault", t: "select", opts: [...DAMAGE_FAULTS], when: reuse },
    { k: "photo", l: "Photo of the damage", t: "photo", when: reuse },
  ];
}

function customerActions(ctx: ErpContext, r: CustomerRow, ds: DecisionRow[], godowns: string[], sfgChoices: SfgChoices): ActionSpec[] {
  const stage = cStage(r, ds);
  const left = quarantineLeft(r.received, ds);
  const can = approves(ctx);
  const own = r.requesterId === ctx.user.id && !ctx.administrator;
  const unit = r.unit.toLowerCase();
  const out: ActionSpec[] = [];
  if (r.status === "open") out.push({ id: "edit", l: "Edit", loadsForm: true, why: customerEditRefusal(ctx, r) });
  if (stage === "awaiting_receipt") {
    out.push({
      id: "receive",
      l: "Receive into quarantine",
      primary: true,
      why: why(receives(ctx), "Receiving returned material needs the returns or returns QC power"),
      prompt: {
        title: `Return inward · ${customerReturnLabel(r.no)}`,
        sub: "Received into Customer Return / Quarantine. It stays out of saleable stock until QC decides.",
        submit: "Receive",
        init: { qty: String(r.qty), godown: ctx.workingGodown?.name ?? godowns[0] ?? "" },
        fields: [
          { k: "qty", l: `Received (${unit})`, t: "num", req: true, min: 1, max: r.qty },
          { k: "godown", l: "Held at godown", t: "select", req: true, opts: godowns },
          { k: "note", l: "Note", t: "area" },
        ],
      },
    });
    out.push({ id: "reject", l: "Reject the return", why: why(can, "Rejecting a return needs the returns power"), prompt: { title: `Reject ${customerReturnLabel(r.no)}`, sub: "The material is not accepted back. Nothing has moved.", submit: "Reject the return", fields: [{ k: "note", l: "Why", t: "area", req: true }] } });
  }
  const total = creditTotal(r);
  if (r.received != null && r.status === "open" && !r.complaintId) {
    const waiting = left > 0 ? "QC decides everything received first" : "";
    if (!r.approvedAt)
      out.push({
        id: "approveCredit",
        l: r.needsOwner ? "Approve credit note (the owner approves next)" : "Approve and raise credit note",
        why: waiting || (total == null ? "The order line has no rate, so no credit note can be valued" : !can ? "Approving a return needs the returns power" : own ? "Somebody other than whoever recorded it approves it" : ""),
        confirm: `Raise the credit note for ${customerReturnLabel(r.no)} (${inr(total)}, on ${nf(r.received)} ${unit} received) to Accounts? It moves no stock.`,
      });
    else if (r.needsOwner && !r.ownerApprovedAt)
      out.push({ id: "ownerApproveCredit", l: "Owner approval · raise credit note", primary: true, why: waiting || why(ctx.administrator, "Only the owner (an ERP administrator) gives the second approval"), confirm: `Give the owner's approval and raise the credit note for ${customerReturnLabel(r.no)}?` });
  }
  if (r.complaintId) out.push({ id: "openCredit", l: r.cnStatus === "issued" ? "Open the issued credit note" : "Issue the credit note (Accounts)", href: erpLink("issueCn", { open: r.complaintId }) });
  if (left > 0 && r.status === "open")
    out.push({
      id: "decide",
      l: "QC decision",
      primary: stage !== "awaiting_receipt",
      why: why(decidesQc(ctx), "QC decisions on returned material need the returns QC power"),
      prompt: {
        title: `QC decision · ${customerReturnLabel(r.no)}`,
        sub: `${nf(left)} ${unit} still in quarantine. Reusable goes back into the existing FG stock (same item, same lot); rework goes through the existing SFG process; unusable goes to Chemical Scrap or waste.`,
        submit: "Record decision",
        init: { qty: String(left), godown: r.receivedGodown ?? godowns[0] ?? "" },
        fields: [
          { k: "kind", l: "Decision", t: "select", req: true, opts: DISPOSITIONS.map((d) => d.label) },
          { k: "qty", l: `Quantity (${unit})`, t: "num", req: true, min: 1, max: left },
          { k: "godown", l: "To godown", t: "select", opts: godowns, when: { k: "kind", in: ["Reusable as is", "Rework", "Chemical scrap"] }, reqWhen: { k: "kind", in: ["Reusable as is", "Rework", "Chemical scrap"] } },
          { k: "wasteReason", l: "Why it cannot be reused or sold as scrap", t: "area", when: { k: "kind", eq: "Waste disposal" }, reqWhen: { k: "kind", eq: "Waste disposal" } },
          ...inspectionFields(r, sfgChoices),
          { k: "scrapKg", l: "Chemical scrap weight (kg)", t: "num", min: 0.001, when: { k: "kind", in: ["Chemical scrap", "Reusable as is"] }, reqWhen: { k: "kind", eq: "Chemical scrap" }, hint: "Under Reusable as is, only where the lot records no density." },
          { k: "note", l: "QC note", t: "area" },
        ],
      },
    });
  if (ds.some((d) => holdOf(d) === "pending"))
    out.push({ id: "addReplacement", l: "Add replacement", primary: true, why: why(decidesQc(ctx), "Adding a replacement needs the returns QC power"), confirm: `Take the pending replacement for ${customerReturnLabel(r.no)} out of stock now?` });
  if (ds.some((d) => holdOf(d) === "qc"))
    out.push({ id: "passQc", l: "Pass QC", primary: true, why: why(decidesQc(ctx), "Passing QC needs the returns QC power"), confirm: `Pass QC on what was refilled for ${customerReturnLabel(r.no)}? It becomes saleable stock.` });
  if (ds.some((d) => d.status === "active" && (d.damagedBoxes || d.damagedCans || d.spoiledLitres)))
    out.push({ id: "stickers", l: "Print box stickers", href: `/erp/print-labels?${r.lotFrom === "pack" ? "batch" : "lot"}=${encodeURIComponent(r.lot)}` });
  const reversible = ds.filter((d) => d.status === "active" && (d.kind === "reuse" || d.kind === "scrap" || (d.kind === "rework" && d.reworkStatus === "open") || (d.kind === "waste" && d.wasteStatus === "pending")));
  if (reversible.length)
    out.push({
      id: "reverseDecision",
      l: "Reverse a QC decision",
      why: why(decidesQc(ctx), "Reversing a QC decision needs the returns QC power"),
      prompt: {
        title: "Reverse a QC decision",
        sub: "The material goes back into quarantine. The decision is kept, marked reversed. A rework already completed or a waste already disposed of cannot be reversed.",
        submit: "Reverse",
        fields: [
          { k: "decision", l: "Decision", t: "select", req: true, opts: reversible.map((d) => decisionLine(d, unit)) },
          { k: "reason", l: "Why", t: "area", req: true },
        ],
      },
      /* The report is about the decision picked: what it put into stock, scrap, rework or waste comes back out. */
      impact: { kind: "erp-qc-decision", id: r.id, withValue: "decision" },
    });
  if (r.status === "open" && r.received != null)
    out.push({
      id: "editTransport",
      l: "Edit transport cost",
      why: why(can, "Changing the transport cost after receipt needs the returns power"),
      prompt: {
        title: `Transport · ${customerReturnLabel(r.no)}`,
        sub: "The bill often arrives after the goods. Product cost follows the new figure; the credit note does not.",
        submit: "Save transport",
        init: { transportCost: String(r.transportPaise / 100), transportNote: r.transportNote ?? "" },
        fields: TRANSPORT_FIELDS,
      },
    });
  if (r.status === "open" && !ds.some((d) => d.status === "active") && r.cnStatus !== "issued")
    out.push({ id: "cancel", l: "Cancel return", why: can || (own && r.received == null) ? "" : "Cancelling a received return needs the returns power", prompt: { title: `Cancel ${customerReturnLabel(r.no)}`, sub: r.complaintId ? "Its credit-note request is refused with it." : "", submit: "Cancel return", fields: [{ k: "reason", l: "Why", t: "area", req: true }] }, impact: { kind: "erp-customer-return", id: r.id } });
  return out;
}

/**
 * What the goods that came back cost to make, without the transport: the lot's
 * rate today. Null where the lot has none. By return id.
 */
async function goodsCosts(rows: CustomerRow[]): Promise<Map<string, number | null>> {
  const fg = await fgRates([...new Set(rows.filter((r) => r.lotFrom === "fg").map((r) => r.lot))]);
  const pack = await packBatchCosting([...new Set(rows.filter((r) => r.lotFrom === "pack").map((r) => r.lot))]);
  return new Map(
    rows.map((r) => {
      const n = r.received ?? r.qty;
      if (r.lotFrom === "pack") {
        const b = pack.get(r.lot);
        return [r.id, b?.amountPaise == null || !b.boxes ? null : Math.round(((b.amountPaise - b.transportPaise) / b.boxes) * n)];
      }
      const c = fg.get(`${r.fgId}|${r.lot}`);
      return [r.id, c?.perCanPaise == null ? null : (c.perCanPaise - c.transportPerCanPaise) * n];
    }),
  );
}

/** Transport and loss: what the goods cost with their transport, where the transport went, and what was lost. */
function transportLines(ctx: ErpContext, r: CustomerRow, ds: DecisionRow[], goods: number | null): RowField[] {
  const out: RowField[] = [];
  const t = transportSplit(r.transportPaise, r.received, ds);
  const damaged = ds.filter((d) => d.status === "active").reduce((a, d) => a + d.lossPaise, 0);
  if (r.transportPaise && r.status === "open" && r.received != null)
    out.push({ l: "Transport goes to", v: [t.productPaise ? `product cost ${inr(t.productPaise)}` : "", t.lossPaise ? `loss ${inr(t.lossPaise)}` : "", t.waitingPaise ? `waiting for QC ${inr(t.waitingPaise)}` : ""].filter(Boolean).join(" · ") });
  if (!seesMoney(ctx)) return out;
  if (goods != null) {
    const inCost = t.productPaise + t.waitingPaise;
    out.push({ l: "Product cost", v: `goods ${inr(goods)} + transport ${inr(inCost)} = ${inr(goods + inCost)}${t.waitingPaise ? " (expected, confirmed after QC)" : ""}` });
  }
  if (damaged) out.push({ l: "Damaged material", v: inr(damaged) });
  if (damaged + t.lossPaise > 0) out.push({ l: "Total loss on this return", v: inr(damaged + t.lossPaise) });
  return out;
}

/** A sentence without its amounts, for someone who may not see purchase money. */
const moneyless = (ctx: ErpContext, v: string) => (seesMoney(ctx) ? v : v.replace(/ · ₹[\d,.]+( asked)?/g, ""));

function customerRowFor(ctx: ErpContext, r: CustomerRow, ds: DecisionRow[], godowns: string[], sfgChoices: SfgChoices, goods: number | null): ListRow {
  const stage = cStage(r, ds);
  const left = quarantineLeft(r.received, ds);
  const unit = r.unit.toLowerCase();
  /* Decided, but not all of it sellable yet: it is not closed until it is. */
  const holding = ds.some((d) => holdOf(d) === "pending") ? "Replacement pending" : ds.some((d) => holdOf(d) === "qc") ? "Refilled · awaiting QC" : null;
  const stageLabel = holding && (stage === "closed" || stage === "partly_disposed") ? holding : CUSTOMER_STAGE_LABEL[stage];
  return {
    id: r.id,
    v: {
      no: customerReturnLabel(r.no),
      stage: stageLabel,
      customer: r.customer,
      sku: r.sku,
      lot: r.lot,
      qty: r.qty,
      unit: r.unit,
      quarantine: left,
      credit: creditNoteWord(r.cnStatus, !!r.complaintId),
      total: creditTotal(r),
      date: r.date,
    },
    flags: [...(left > 0 ? ["quarantine"] : []), ...(ds.some((d) => holdOf(d) === "pending") ? ["replacementPending"] : []), ...(ds.some((d) => holdOf(d) === "qc") ? ["awaitingQc"] : []), ...(r.needsOwner && r.approvedAt && !r.ownerApprovedAt ? ["ownerApproval"] : []), ...(r.complaintId && r.cnStatus !== "issued" ? ["creditRaised"] : [])],
    title: `${customerReturnLabel(r.no)} · ${r.customer}`,
    header: `${r.sku} · lot ${r.lot} · ${stageLabel}`,
    fields: [
      { l: "Customer", v: r.customer },
      { l: "Original sales invoice", v: r.billNo ?? "No Tally bill number" },
      { l: "Original goods outward", v: orderTraceCode(r.orderNo) },
      { l: "Product · batch", v: `${r.sku} · ${r.lot}` },
      { l: "Return quantity", v: `${nf(r.qty)} ${unit} · ${nf(r.litres)} L` },
      { l: "Reason", v: reasonLabel(r.reason, "customer") },
      ...(r.remarks ? [{ l: "Customer remarks", v: r.remarks }] : []),
      ...(r.transporter || r.vehicle || r.lr ? [{ l: "Transport", v: [r.transporter, r.vehicle, r.lr].filter(Boolean).join(" · ") }] : []),
      { l: "Transport cost", v: `${inr(r.transportPaise)}${r.transportNote ? ` · ${r.transportNote}` : ""}` },
      ...transportLines(ctx, r, ds, goods),
      { l: "Return inward", v: r.receivedAt ? `${nf(r.received ?? 0)} ${unit} at ${r.receivedGodown} · ${r.receiver ?? "—"} · ${stampLine(null, r.receivedAt).replace(/^Created /, "")}` : "Not received yet" },
      { l: "In quarantine", v: `${nf(left)} ${unit} — not saleable stock` },
      { l: "Credit note", v: moneyless(ctx, r.complaintId ? `${creditNoteWord(r.cnStatus, true)}${r.cnStatus === "issued" ? ` · ${inr(r.cnAmount)}${r.cnReference ? ` · ${r.cnReference}` : ""}` : ` · ${inr(r.total)} asked`} · moves no stock` : creditTotal(r) == null ? "No rate on the order line — cannot be valued" : `Not raised · ${inr(creditTotal(r))} on ${r.received == null ? "the quantity returned" : "the quantity received"}`) },
      ...ds.map((d, i) => ({ l: i === 0 ? "QC decisions" : "", v: decisionLine(d, unit) })),
      ...(r.note ? [{ l: "Note", v: r.note }] : []),
      ...(r.cancelReason ? [{ l: "Cancelled because", v: r.cancelReason }] : []),
    ],
    actions: customerActions(ctx, r, ds, godowns, sfgChoices),
    by: stampLine(r.requester, r.createdAt),
    panel: { kind: "returnFlow", data: { steps: ["Customer return", "Return inward", "Quarantine", "QC decision", "Credit note", "Closed"], step: stage === "awaiting_receipt" ? 1 : stage === "in_quarantine" ? 2 : stage === "partly_disposed" || holding ? 3 : stage === "closed" ? (r.complaintId ? 6 : 4) : 0, stopped: stage === "cancelled" || stage === "rejected" ? CUSTOMER_STAGE_LABEL[stage] : null } },
  };
}

async function customerScreen(ctx: ErpContext, key: "customerReturns" | "returnQc", s?: LoadScope) {
  const [rows, ds, gds] = await Promise.all([customerRows(), decisionRows(), godownOptions(ctx, { lost: false })]);
  const godowns = gds.map((g) => g.name);
  const byReturn = new Map<string, DecisionRow[]>();
  for (const d of ds) byReturn.set(d.returnId, [...(byReturn.get(d.returnId) ?? []), d]);
  const list = rows
    .map((r) => ({ r, d: byReturn.get(r.id) ?? [] }))
    .filter(({ r, d }) => key === "customerReturns" || (r.status === "open" && (quarantineLeft(r.received, d) > 0 || d.some((x) => holdOf(x) != null))));
  const money = seesMoney(ctx);
  const cols: ColSpec[] = [
    { k: "no", l: "Return", t: "mono" },
    { k: "stage", l: "Stage", t: "s" },
    { k: "customer", l: "Customer", t: "b" },
    { k: "sku", l: "Product", t: "t" },
    { k: "lot", l: "Batch", t: "mono" },
    { k: "qty", l: "Returned", t: "n" },
    { k: "quarantine", l: "In quarantine", t: "n" },
    { k: "unit", l: "Unit", t: "t" },
    { k: "credit", l: "Credit note", t: "s" },
    ...(money ? [{ k: "total", l: "Credit value", t: "m" as const }] : []),
    { k: "date", l: "Date", t: "d" },
    { k: "f", l: "Flags", t: "f" },
  ];
  return {
    spec: {
      screen: key,
      cols,
      hidden: money ? [] : [{ l: "Credit value", power: "viewPurchaseMoney" }],
      groups: ["stage", "customer"],
      chips: "stage",
      stats: <StatSpec[]>[
        { l: "Returns" },
        { l: "Customers", kind: "distinct", k: "customer" },
        { l: "In quarantine", kind: "sum", k: "quarantine" },
        { l: "Credit value", kind: "sum", k: "total", missing: "without a rate" },
        ...(key === "customerReturns" ? [{ l: "Awaiting receipt", where: { k: "stage", in: ["Awaiting receipt"] }, tone: "warn" }] : []),
        { l: "Replacement pending", where: { flag: "replacementPending" }, tone: "warn" },
        { l: "Refilled · awaiting QC", where: { flag: "awaitingQc" }, tone: "warn" },
        { l: "Credit not issued", where: { flag: "creditRaised" }, tone: "warn" },
        { l: "Owner approval", where: { flag: "ownerApproval" }, tone: "danger" },
      ],
      filters: ["customer", "sku", "credit", "qty", "quarantine", "total"],
      sortDefault: ["date", -1] as [string, 1 | -1],
      ...(key === "customerReturns" ? { ...(await newFormIn(s, customerForm)), newLabel: "New customer return" } : {}),
      noDataLine:
        key === "customerReturns"
          ? "No customer returns. Record one against the dispatched order line."
          : "Nothing in quarantine. Returned material waits here until QC decides.",
    },
    rows: await Promise.all([sfgChoicesFor(list.map((x) => x.r)), goodsCosts(list.map((x) => x.r))]).then(([sfg, goods]) => list.map(({ r, d }) => customerRowFor(ctx, r, d, godowns, sfg, goods.get(r.id) ?? null))),
  };
}

/** Customer return's two approvals; the last needed raises the credit note through the complaint Accounts read. */
async function approveCredit(ctx: ErpContext, id: string, step: 1 | 2): Promise<Result<unknown>> {
  let complaintId: string | null = null;
  const res = await inTx(async (tx) => {
    /* The same lock a QC decision takes: the value and the decisions it waits for are read after it. */
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"erp:customerReturn:" + id}))`);
    const [r] = await customerRows(sql`r.id = ${id}`, tx);
    if (!r) return err("That return is gone.", "not_found");
    if (r.received == null || r.status !== "open") return err("A credit note is raised once the material has been received.", "conflict");
    if (r.complaintId) return err("Its credit note has already been raised.", "conflict");
    if (quarantineLeft(r.received, await decisionRows(sql`d.customer_return_id = ${id}`, tx)) > 0) return err("QC decides everything received first, then the credit note is raised.", "conflict");
    const [{ status: lineStatus }] = await tx.select({ status: erpOrders.status }).from(erpOrders).where(eq(erpOrders.id, r.orderId));
    if (lineStatus === "Cancel") return err("Its invoice was cancelled, or this product was taken off it, so nothing is billed to credit. The goods are back in stock; no credit note is needed.", "rule_violation");
    const total = creditTotal(r);
    if (total == null) return err("The order line has no rate, so the credit note cannot be valued. Set the rate on the order first.", "rule_violation");
    if (step === 1 && r.approvedAt) return err("It has already had its first approval.", "conflict");
    if (step === 2 && (!r.approvedAt || !r.needsOwner || r.ownerApprovedAt)) return err("It is not waiting for the owner.", "conflict");
    const refusal = approvalRefusal({ step, actorId: ctx.actor.id, requesterId: r.requesterId, firstApproverId: null, administrator: ctx.administrator, hasPower: ctx.powers.has("returnApprove") });
    if (refusal) return err(refusal, "not_permitted");
    const now = new Date();
    if (step === 1) {
      const needsOwner = approvalSteps(total, await ownerLimit()) === 2;
      await tx.update(erpCustomerReturns).set({ approvedById: ctx.actor.id, approvedAt: now, needsOwner, totalPaise: total, updatedAt: now }).where(eq(erpCustomerReturns.id, id));
      if (needsOwner) return okVoid(`${customerReturnLabel(r.no)} approved — above the owner-approval limit, so the owner approves it next`);
    } else {
      await tx.update(erpCustomerReturns).set({ ownerApprovedById: ctx.actor.id, ownerApprovedAt: now, updatedAt: now }).where(eq(erpCustomerReturns.id, id));
    }
    /* The credit note is the Accounts one: a complaint asking for it, which
       Accounts issue against the bill (or on account) like every other. */
    const [bill] = await tx.select({ id: bills.id }).from(bills).where(eq(bills.externalRef, bookBillRef(r.orderNo)));
    complaintId = await createComplaint(
      {
        customerId: r.customerId,
        loggedById: ctx.actor.id,
        loggedByName: ctx.actor.name,
        category: complaintCategoryFor(r.reason),
        description: `Material returned: ${customerReturnLabel(r.no)} — ${nf(r.received)} ${r.unit.toLowerCase()} of ${r.sku}, lot ${r.lot}, on ${orderTraceCode(r.orderNo)}${r.billNo ? ` (bill ${r.billNo})` : ""}. Reason: ${reasonLabel(r.reason, "customer")}.${r.remarks ? ` ${r.remarks}` : ""}`,
        requestCn: true,
        billId: bill?.id ?? null,
        goodsDescription: `${customerReturnLabel(r.no)} · ${r.sku} · lot ${r.lot} · ${nf(r.received)} ${r.unit.toLowerCase()}`,
      },
      tx as never,
    );
    await tx.update(complaints).set({ cnAmount: total, cnStatus: "under_review", relatedOrderId: null, updatedAt: now }).where(eq(complaints.id, complaintId));
    await tx.update(erpCustomerReturns).set({ complaintId, totalPaise: total, updatedAt: now }).where(eq(erpCustomerReturns.id, id));
    return okVoid(`Credit note for ${inr(total)} raised to Accounts, on ${nf(r.received)} ${r.unit.toLowerCase()} received. It moves no stock.`);
  });
  if (res.ok) await erpAudit(ctx, step === 1 ? "erp.customerReturn.approve" : "erp.customerReturn.ownerApprove", "erp_customer_return", id, null, { step, complaint: complaintId });
  return res;
}

/** QC's decision: posts into the EXISTING ledger the kind names, in one transaction. */
async function decide(ctx: ErpContext, id: string, v: Record<string, string>): Promise<Result<unknown>> {
  if (!decidesQc(ctx)) return err("QC decisions on returned material need the returns QC power.", "not_permitted");
  const kind = dispositionByLabel(v.kind ?? "");
  if (!kind) return fieldErr("kind", "Choose the decision.");
  const qty = num(v.qty) ?? 0;
  const godownId = kind === "waste" ? null : await godownIdByName(text(v.godown));
  const scrapKg = num(v.scrapKg);
  const dispId = erpId("erd");
  let summary = "";
  const res = await inTx(async (tx) => {
    const [r] = await customerRows(sql`r.id = ${id}`, tx);
    if (!r || r.status !== "open") return err("That return is not open.", "conflict");
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"erp:customerReturn:" + id}))`);
    const ds = await decisionRows(sql`d.customer_return_id = ${id}`, tx);
    const left = quarantineLeft(r.received, ds);
    const refusal = dispositionRefusal({ kind, qty, left, whole: true, godownId, scrapKg, wasteReason: text(v.wasteReason) });
    if (refusal) return err(refusal, "validation");
    const litres = returnLitres({ qty, lotFrom: r.lotFrom, cansPerBox: r.cansPerBox, millilitres: r.millilitres });
    const day = today();
    let scrapEntryId: string | null = null;
    if (kind === "reuse") {
      const done = await inspect(ctx, tx, r, v, { dispId, qty, litres, godownId: godownId! });
      if (done.ok) summary = done.message ?? "";
      return done;
    }
    if (kind === "scrap") {
      scrapEntryId = erpId("scr");
      await tx.insert(erpScrapEntries).values({ id: scrapEntryId, entryDate: day, category: CHEMICAL_SCRAP, godownId: godownId!, quantity: r3(scrapKg!), unit: "Kg", note: `From customer return ${customerReturnLabel(r.no)} · ${r.sku} lot ${r.lot}`, createdById: ctx.actor.id });
    }
    await tx.insert(erpReturnDispositions).values({ id: dispId, customerReturnId: id, kind, quantity: qty, litres, godownId, scrapKg: kind === "scrap" ? r3(scrapKg!) : null, scrapEntryId, note: text(v.note), decidedById: ctx.actor.id });
    await moveReturnUnits(tx, { orderId: r.orderId, lotFrom: r.lotFrom, lotCode: r.lot, qty, from: "returned", to: "rejected", note: `${dispositionLabel(kind)} — ${customerReturnLabel(r.no)}`, byId: ctx.actor.id });
    if (kind === "rework") {
      if (!r.formulationId) refuse(err("This product names no SFG formulation, so it cannot be reworked through the SFG process.", "rule_violation"));
      const reworkNo = await nextNumber(tx, "reworkOrder");
      await tx.insert(erpReworkOrders).values({ id: erpId("erw"), reworkNo, dispositionId: dispId, customerReturnId: id, formulationId: r.formulationId!, godownId: godownId!, inputLitres: litres, sfgLotCode: reworkLotCode(reworkNo), createdById: ctx.actor.id });
      summary = `${reworkLabel(reworkNo)} opened for ${nf(litres)} L — complete it with the litres recovered`;
    } else if (kind === "scrap") {
      summary = `${nf(scrapKg!)} kg of Chemical Scrap recorded — it can be sold from Scrap sales`;
    } else {
      const wasteNo = await nextNumber(tx, "wasteDisposal");
      await tx.insert(erpWasteDisposals).values({ id: erpId("ewd"), wasteNo, dispositionId: dispId, customerReturnId: id, litres, reason: text(v.wasteReason)!, createdById: ctx.actor.id });
      summary = `${wasteLabel(wasteNo)} raised for ${nf(litres)} L — record the disposal when it is done`;
    }
    return okVoid(summary);
  });
  if (res.ok) await erpAudit(ctx, "erp.customerReturn.decide", "erp_return_disposition", dispId, null, { return: id, kind, qty, godownId, scrapKg, tornBoxes: num(v.tornBoxes), damagedCans: num(v.damagedCans), spoiledLitres: num(v.spoiledLitres), sfgLot: text(v.sfgLot) });
  return res;
}

/**
 * "Reusable as is", with what the inspection found. Sound units go straight
 * back; torn boxes, damaged cans and spoiled thinner go to scrap, and their
 * replacements come out of stock as far as it allows.
 */
async function inspect(ctx: ErpContext, tx: Tx, r: CustomerRow, v: Record<string, string>, d: { dispId: string; qty: number; litres: number; godownId: string }): Promise<Result<unknown>> {
  const torn = num(v.tornBoxes) ?? 0;
  const damaged = num(v.damagedCans) ?? 0;
  const spoiled = num(v.spoiledLitres) ?? 0;
  const plan = inspectionPlan({ qty: d.qty, lotFrom: r.lotFrom, cansPerBox: r.cansPerBox, millilitres: r.millilitres, tornBoxes: torn, damagedCans: damaged, spoiledLitres: spoiled });
  if ("refusal" in plan) return fieldErr(plan.field, plan.refusal);
  const hurt = torn > 0 || damaged > 0 || spoiled > 0;
  const reason = text(v.damageReason);
  const fault = text(v.fault);
  if (hurt && !reason) return fieldErr("damageReason", "Say what happened to it.");
  if (hurt && !fault) return fieldErr("fault", "Say whose fault it was.");
  if (hurt && !r.fgId) return err("This line names no finished good, so nothing can be replaced on it.", "rule_violation");

  const source = hurt ? await sourceFill(r.fgId!, r.lot, tx) : null;
  const reps: (typeof erpReturnReplacements.$inferInsert)[] = [];
  const base = { dispositionId: d.dispId, customerReturnId: r.id, godownId: d.godownId };
  const scrapNote = `From customer return ${customerReturnLabel(r.no)} · ${r.sku} lot ${r.lot}`;
  let pieces = 0;
  if (torn > 0) {
    const box = await boxItem(r.skuId, tx);
    if (!box) return fieldErr("tornBoxes", "This product names no empty box in its packing, so a box cannot be replaced.");
    const quantity = torn * box.perBox;
    const cost = box.ratePaise == null ? null : Math.round(quantity * box.ratePaise);
    reps.push({ ...base, id: erpId("err"), kind: "box", rawMaterialId: box.id, quantity, costPaise: cost, scrappedCostPaise: cost });
    pieces += quantity;
  }
  if (damaged > 0) {
    const can = source?.canItem ? await canItem(source.canItem, tx) : null;
    if (!can) return fieldErr("damagedCans", "The filling of this lot names no empty can, so there is nothing to replace one with.");
    const cost = can.pricePaise == null ? null : Math.round(damaged * can.pricePaise);
    reps.push({ ...base, id: erpId("err"), kind: "can", rawMaterialId: can.id, quantity: damaged, costPaise: cost, scrappedCostPaise: cost });
    pieces += damaged;
  }
  let scrapKg: number | null = null;
  if (spoiled > 0) {
    if (!r.formulationId) return fieldErr("spoiledLitres", "This product names no SFG formulation, so there is no thinner to replace it with.");
    const lots = (await approvedSfgLots(r.formulationId, tx)).filter((l) => l.godownId === d.godownId);
    const lot = lots.find((l) => sfgLotOption(l) === v.sfgLot);
    if (!lot) return fieldErr("sfgLot", lots.length ? "Choose the approved SFG lot the replacement thinner comes from." : "No approved SFG lot of this product is in stock at that godown.");
    const density = source ? await sfgDensity(source.sfgLot, tx) : null;
    scrapKg = density ? r3(spoiled * density) : num(v.scrapKg);
    if (!(scrapKg && scrapKg > 0)) return fieldErr("scrapKg", "No density is recorded for this lot: weigh the spoiled thinner and enter its kg.");
    const rates = await sfgRates([lot.lotCode, ...(source ? [source.sfgLot] : [])]);
    const rate = (code: string | undefined) => (code == null ? null : (rates.get(code) ?? null));
    const to = rate(lot.lotCode);
    const from = rate(source?.sfgLot);
    reps.push({ ...base, id: erpId("err"), kind: "thinner", sfgLotCode: lot.lotCode, quantity: r3(spoiled), costPaise: to == null ? null : Math.round(to * spoiled), scrappedCostPaise: from == null ? null : Math.round(from * spoiled) });
  }

  const day = today();
  const scrap = async (category: string, quantity: number, unit: "Kg" | "Pcs") => {
    const scrapId = erpId("scr");
    await tx.insert(erpScrapEntries).values({ id: scrapId, entryDate: day, category, godownId: d.godownId, quantity, unit, note: scrapNote, createdById: ctx.actor.id });
    return scrapId;
  };
  const packingScrapEntryId = pieces > 0 ? await scrap(PACKING_SCRAP, pieces, "Pcs") : null;
  const scrapEntryId = scrapKg ? await scrap(CHEMICAL_SCRAP, scrapKg, "Kg") : null;
  await tx.insert(erpReturnDispositions).values({
    id: d.dispId,
    customerReturnId: r.id,
    kind: "reuse",
    quantity: d.qty,
    litres: d.litres,
    godownId: d.godownId,
    scrapKg,
    scrapEntryId,
    packingScrapEntryId,
    damagedBoxes: torn,
    damagedCans: damaged,
    spoiledLitres: r3(spoiled),
    damageReason: hurt ? reason : null,
    fault: hurt ? fault : null,
    heldQty: plan.affected,
    needsQc: plan.needsQc,
    note: text(v.note),
    decidedById: ctx.actor.id,
  });
  if (reps.length) await tx.insert(erpReturnReplacements).values(reps);
  const back = inspected(r);
  const failed = await postGood(tx, back, d.dispId, plan.good, d.godownId, ctx.actor.id);
  if (failed) refuse(failed as Result<never>);
  const done = await settle(tx, back, d.dispId, ctx.actor.id);
  if (!done.ok) refuse(done);
  await bindErpFiles(tx as unknown as typeof db, [text(v.photo)], "erp_customer_return", r.id, ctx.actor.id);
  const unit = r.unit.toLowerCase();
  const said = [`${nf(plan.good)} ${unit} back in stock (lot ${r.lot})`];
  if (done.ok && plan.affected) said.push(done.data.short.length ? `replacement pending, short of ${done.data.short.join(", ")}` : done.data.awaitingQc ? `${nf(plan.affected)} ${unit} refilled, waiting for QC before sale` : `${nf(plan.affected)} ${unit} made good and back in stock`);
  if (done.ok && done.data.loose) said.push(`${nf(done.data.loose)} sound cans kept as loose stock`);
  return okVoid(said.join(" · "));
}

/** Retries what was short, or passes QC on what was refilled: either can make held units sellable. */
async function release(ctx: ErpContext, id: string, what: "replace" | "qc"): Promise<Result<unknown>> {
  if (!decidesQc(ctx)) return err(what === "qc" ? "Passing QC on refilled material needs the returns QC power." : "Adding a replacement needs the returns QC power.", "not_permitted");
  const res = await inTx(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"erp:customerReturn:" + id}))`);
    const [r] = await customerRows(sql`r.id = ${id}`, tx);
    if (!r || r.status !== "open") return err("That return is not open.", "conflict");
    const held = (await decisionRows(sql`d.customer_return_id = ${id}`, tx)).filter((d) => holdOf(d) === (what === "qc" ? "qc" : "pending"));
    if (!held.length) return err(what === "qc" ? "Nothing on this return is waiting for QC." : "No replacement is pending on this return.", "conflict");
    const short: string[] = [];
    let waiting = 0;
    for (const d of held) {
      if (what === "qc") await tx.update(erpReturnDispositions).set({ qcPassedAt: new Date(), qcPassedById: ctx.actor.id }).where(eq(erpReturnDispositions.id, d.id));
      const done = await settle(tx, inspected(r), d.id, ctx.actor.id);
      if (!done.ok) refuse(done);
      else {
        short.push(...done.data.short);
        if (done.data.awaitingQc) waiting += done.data.held;
      }
    }
    if (what === "qc") return okVoid(`${customerReturnLabel(r.no)}: QC passed, back in stock`);
    if (short.length) return err(`Still short of ${short.join(", ")}.`, "rule_violation");
    return okVoid(waiting ? `${customerReturnLabel(r.no)}: replaced — QC passes it before it can be sold` : `${customerReturnLabel(r.no)}: replaced and back in stock`);
  });
  if (res.ok) await erpAudit(ctx, what === "qc" ? "erp.customerReturn.passQc" : "erp.customerReturn.addReplacement", "erp_customer_return", id, null, {});
  return res;
}

/** Puts a decision's material back into quarantine. Refused where what it posted has since been used. */
async function reverseDecision(ctx: ErpContext, dispId: string, reason: string): Promise<Result<unknown>> {
  if (!decidesQc(ctx)) return err("Reversing a QC decision needs the returns QC power.", "not_permitted");
  if (reason.length < 10) return fieldErr("reason", "Say why (10 characters or more).");
  const res = await inTx(async (tx) => {
    const [d] = await tx.select().from(erpReturnDispositions).where(eq(erpReturnDispositions.id, dispId)).for("update");
    if (!d || d.status !== "active") return err("That decision is not active.", "conflict");
    const [r] = await customerRows(sql`r.id = ${d.customerReturnId}`, tx);
    const qty = Number(d.quantity);
    if (d.kind === "reuse") {
      const failed = await unwindInspection(tx, inspected(r), d, ctx.actor.id, reason);
      if (failed) refuse(failed as Result<never>);
    } else {
      if (d.kind === "scrap" && d.scrapEntryId) {
        const [e] = await tx.select().from(erpScrapEntries).where(eq(erpScrapEntries.id, d.scrapEntryId));
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"erp:scrap:" + CHEMICAL_SCRAP + ":Kg"}))`);
        await tx.update(erpScrapEntries).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: new Date() }).where(eq(erpScrapEntries.id, d.scrapEntryId));
        const left = scrapLeft(await scrapStock(tx), CHEMICAL_SCRAP, "Kg", e?.godownId);
        if (left < 0) return refuse(err("That chemical scrap has been sold since, so the decision cannot be reversed.", "rule_violation"));
      }
      if (d.kind === "rework") {
        const done = await tx.update(erpReworkOrders).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: new Date() }).where(and(eq(erpReworkOrders.dispositionId, dispId), eq(erpReworkOrders.status, "open"))).returning({ id: erpReworkOrders.id });
        if (!done.length) return refuse(err("That rework has been completed — its recovered SFG is in stock, so it cannot be reversed.", "rule_violation"));
      }
      if (d.kind === "waste") {
        const done = await tx.update(erpWasteDisposals).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: new Date() }).where(and(eq(erpWasteDisposals.dispositionId, dispId), eq(erpWasteDisposals.status, "pending"))).returning({ id: erpWasteDisposals.id });
        if (!done.length) return refuse(err("That waste has been disposed of, so it cannot come back into quarantine.", "rule_violation"));
      }
      await moveReturnUnits(tx, { orderId: r.orderId, lotFrom: r.lotFrom, lotCode: r.lot, qty, from: "rejected", to: "returned", note: `QC decision reversed — ${customerReturnLabel(r.no)}`, byId: ctx.actor.id });
    }
    await tx.update(erpReturnDispositions).set({ status: "reversed", reverseReason: reason, reversedById: ctx.actor.id, reversedAt: new Date() }).where(eq(erpReturnDispositions.id, dispId));
    return okVoid(`${dispositionLabel(d.kind)} reversed — ${nf(qty)} ${r.unit.toLowerCase()} back in quarantine`);
  });
  if (res.ok) await erpAudit(ctx, "erp.customerReturn.reverseDecision", "erp_return_disposition", dispId, { status: "active" }, { status: "reversed", reason });
  return res;
}

/**
 * Why a customer return cannot be edited, or "". Recording one needs only the
 * screen, so whoever recorded it corrects it, as does somebody who approves
 * returns — who may also cancel it. Only until it is received: the receipt
 * moves its boxes and cans into quarantine, and the credit note and QC follow
 * from what was received.
 */
function customerEditRefusal(ctx: ErpContext, r: CustomerRow): string {
  if (r.requesterId !== ctx.user.id && !approves(ctx)) return "Only whoever recorded it or somebody who approves returns edits it";
  if (r.status !== "open") return "It is closed";
  if (r.received != null) return "It has been received into quarantine — cancel it and record a new one instead";
  if (r.complaintId) return "Its credit note has been raised — cancel it and record a new one instead";
  return "";
}

/** The dispatched line a return was recorded against, as the raise form read it. */
async function lineOf(r: Pick<CustomerRow, "batchCodeId" | "orderId">, ex: Tx | typeof db = db) {
  const lines = await returnableLines(ex, { unallocatedDays: await unallocatedDays() });
  return lines.find((l) => (r.batchCodeId ? l.batchCodeId === r.batchCodeId : l.batchCodeId == null && l.orderId === r.orderId)) ?? null;
}

async function customerEditForm(_ctx: ErpContext, id: string) {
  const [r] = await customerRows(sql`r.id = ${id}`);
  if (!r) return null;
  const line = await lineOf(r);
  const unit = r.unit.toLowerCase();
  const known = r.batchCodeId ? [] : ((await realBatches()).get(r.fgId ?? "") ?? []);
  const header: FieldSpec[] = [
    { k: "line", l: "Original order line and lot", t: "text", readOnly: true, wide: true, hint: "The line stays: for another, cancel this and record a new one." },
    { k: "customer", l: "Customer", t: "text", readOnly: true },
    { k: "sent", l: "Sent · on other returns", t: "text", readOnly: true },
    ...(r.batchCodeId == null ? [{ k: "batch", l: "Batch on the returned cans", t: "select" as const, typed: "Type the batch printed on the can", opts: known.includes(r.lot) ? known : [r.lot, ...known], req: true, hint: "No lot was allocated on this line, so it is read off the label of the cans that came back." }] : []),
    { k: "date", l: "Return date", t: "date", req: true, sec: "The return" },
    { k: "qty", l: "Return quantity", t: "num", req: true, min: 1, hint: "Whole cans, or whole boxes on a boxed line.", qtyUnit: { base: unit } },
    { k: "reason", l: "Return reason", t: "select", req: true, opts: CUSTOMER_REASON_LABELS },
    { k: "remarks", l: "Customer remarks", t: "area", mic: true, wide: true },
    { k: "transporter", l: "Transporter", t: "select", opts: await transporterChoices(), sec: "Transport", hint: "From ERP → Logistics → Transporters." },
    ...TRANSPORT_FIELDS,
    { k: "vehicle", l: "Vehicle number", t: "text" },
    { k: "lr", l: "LR / transport details", t: "text" },
    { k: "photo", l: "Add a photo / document", t: "photo" },
  ];
  return {
    screen: "customerReturns",
    id: "edit",
    recordId: r.id,
    title: `Edit ${customerReturnLabel(r.no)}`,
    sub: "Editable until it is received into quarantine. Nothing has moved yet.",
    submit: "Save changes",
    header,
    init: {
      line: `${orderTraceCode(r.orderNo)} · ${r.sku} · ${r.batchCodeId ? `lot ${r.lot}` : "no lot allocated"}`,
      customer: r.customer,
      sent: line ? `${nf(line.sent)} ${unit} · ${nf(line.returned - r.qty)} on other returns` : "—",
      batch: r.lot,
      date: r.date,
      qty: String(r.qty),
      reason: reasonLabel(r.reason, "customer"),
      remarks: r.remarks ?? "",
      transporter: r.transporter ?? "",
      transportCost: String(r.transportPaise / 100),
      transportNote: r.transportNote ?? "",
      vehicle: r.vehicle ?? "",
      lr: r.lr ?? "",
    },
  };
}

async function editCustomerReturn(ctx: ErpContext, h: Record<string, string>, id: string | undefined): Promise<Result<unknown>> {
  if (!id) return err("Choose the return to edit.", "not_found");
  const qty = num(h.qty);
  if (qty == null) return fieldErr("qty", "Enter the quantity being returned.");
  const reason = reasonByLabel(h.reason ?? "", "customer");
  if (!reason) return fieldErr("reason", "Choose a reason.");
  const date = text(h.date);
  if (!date) return fieldErr("date", "Enter the return date.");
  const carrier = await listedTransporterName(db, text(h.transporter));
  if (!carrier.ok) return fieldErr("transporter", carrier.error);
  const transport = transportPaise(h.transportCost);
  if (transport == null) return fieldErr("transportCost", "Enter what the transport cost, or 0.");
  let before: Record<string, unknown> = {};
  let after: Record<string, unknown> = {};
  const res = await inTx(async (tx) => {
    const [stored] = await tx.select().from(erpCustomerReturns).where(eq(erpCustomerReturns.id, id)).for("update");
    const [r] = await customerRows(sql`r.id = ${id}`, tx);
    if (!stored || !r) return err("That return is gone.", "not_found");
    const refusal = customerEditRefusal(ctx, r);
    if (refusal) return err(`${refusal}.`, refusal.startsWith("Only") ? "not_permitted" : "conflict");
    const lotCode = r.batchCodeId ? r.lot : (text(h.batch)?.toUpperCase() ?? null);
    if (!lotCode) return fieldErr("batch", "No lot was allocated on this line — enter the batch printed on the returned cans.");
    if (!r.batchCodeId && lotCode !== r.lot && !(await realBatches(tx)).get(r.fgId ?? "")?.includes(lotCode)) return fieldErr("batch", `There is no batch ${lotCode} of this product. Pick the one printed on the cans.`);
    let litres = Number(stored.litres);
    let total = stored.totalPaise == null ? null : Number(stored.totalPaise);
    if (qty !== r.qty) {
      /* Checked as the raise is, with this return's own quantity given back first. */
      const line = await lineOf(r, tx);
      if (!line) return fieldErr("qty", "That order line is no longer offered for returns, so its quantity cannot change. Cancel the return and record a new one.");
      const over = customerReturnRefusal({ qty, dispatched: line.sent, alreadyReturned: line.returned - r.qty, whole: true });
      if (over) return fieldErr("qty", over);
      litres = returnLitres({ qty, lotFrom: line.lotFrom, cansPerBox: line.cansPerBox, millilitres: line.millilitres });
      /* Valued at the rate it was recorded at, as the credit note will be. */
      total = returnValue({ qty: valuedQty(line, qty), ratePaise: stored.ratePaise == null ? null : Number(stored.ratePaise), gstBp: Number(stored.gstBp), discountBp: stored.discountBp })?.totalPaise ?? null;
    }
    before = { date: r.date, qty: r.qty, lot: r.lot, reason: r.reason, remarks: r.remarks, transporter: r.transporter, vehicle: r.vehicle, lr: r.lr, total: r.total, transport: r.transportPaise, transportNote: r.transportNote };
    after = { date, qty, lot: lotCode, reason, remarks: text(h.remarks), transporter: carrier.name, vehicle: text(h.vehicle), lr: text(h.lr), total, transport, transportNote: text(h.transportNote) };
    await tx
      .update(erpCustomerReturns)
      .set({
        returnDate: date,
        lotCode,
        quantity: qty,
        litres,
        totalPaise: total,
        reasonCode: reason,
        customerRemarks: text(h.remarks),
        transporter: carrier.name,
        transportCostPaise: transport,
        transportNote: text(h.transportNote),
        vehicleNo: text(h.vehicle),
        lrNo: text(h.lr),
        updatedAt: new Date(),
      })
      .where(eq(erpCustomerReturns.id, id));
    await bindErpFiles(tx as unknown as typeof db, [text(h.photo)], "erp_customer_return", id, ctx.actor.id);
    return okVoid(`${customerReturnLabel(r.no)} saved — receive it into quarantine when it arrives`);
  });
  if (res.ok) await erpAudit(ctx, "erp.customerReturn.edit", "erp_customer_return", id, before, after);
  return res;
}

const customerActionHandlers: ScreenModule["actions"] = {
  async receive(ctx, id, v) {
    if (!receives(ctx)) return err("Receiving returned material needs the returns or returns QC power.", "not_permitted");
    const qty = num(v.qty);
    const godownId = await godownIdByName(text(v.godown));
    if (!godownId) return fieldErr("godown", "Choose the godown it is held at.");
    const res = await inTx(async (tx) => {
      const [r] = await customerRows(sql`r.id = ${id}`, tx);
      if (!r || r.status !== "open" || r.received != null) return err("That return is not waiting to be received.", "conflict");
      if (qty == null || !(qty > 0) || !Number.isInteger(qty) || qty > r.qty) return err(`Enter the whole ${r.unit.toLowerCase()} received, up to ${nf(r.qty)}.`, "validation");
      /* The guard is in the WHERE, not only in the read above: a second click reads the row before the first commits, and without
         it both went on to move the boxes into quarantine. The update waits for the first, then finds nothing left to receive. */
      const took = await tx
        .update(erpCustomerReturns)
        .set({ totalPaise: receivedValue(r, qty), receivedQty: qty, receivedGodownId: godownId, receivedById: ctx.actor.id, receivedAt: new Date(), decisionNote: text(v.note), updatedAt: new Date() })
        .where(and(eq(erpCustomerReturns.id, id), eq(erpCustomerReturns.status, "open"), sql`${erpCustomerReturns.receivedQty} is null`))
        .returning({ id: erpCustomerReturns.id });
      if (!took.length) return err("That return is not waiting to be received.", "conflict");
      await moveReturnUnits(tx, { orderId: r.orderId, lotFrom: r.lotFrom, lotCode: r.lot, qty, from: "dispatched", to: "returned", godownId, note: `Customer return ${customerReturnLabel(r.no)} — in quarantine`, byId: ctx.actor.id });
      const short = r.qty - qty;
      return okVoid(`${nf(qty)} ${r.unit.toLowerCase()} received into quarantine. Not saleable until QC decides.${short > 0 ? ` ${nf(short)} short: they stay with the order line and are not credited.` : ""}`);
    });
    if (res.ok) await erpAudit(ctx, "erp.customerReturn.receive", "erp_customer_return", id, null, { qty, godownId });
    return res;
  },
  async reject(ctx, id, v) {
    if (!approves(ctx)) return err("Rejecting a return needs the returns power.", "not_permitted");
    const note = text(v.note);
    if (!note) return fieldErr("note", "Say why");
    const done = await db.update(erpCustomerReturns).set({ status: "rejected", decisionNote: note, updatedAt: new Date() }).where(and(eq(erpCustomerReturns.id, id), eq(erpCustomerReturns.status, "open"), sql`${erpCustomerReturns.receivedQty} is null`)).returning({ no: erpCustomerReturns.returnNo });
    if (!done.length) return err("Only a return not yet received can be rejected.", "conflict");
    await erpAudit(ctx, "erp.customerReturn.reject", "erp_customer_return", id, null, { note });
    return okVoid(`${customerReturnLabel(done[0].no)} rejected`);
  },
  async editTransport(ctx, id, v) {
    if (!approves(ctx)) return err("Changing the transport cost after receipt needs the returns power.", "not_permitted");
    const transport = transportPaise(v.transportCost);
    if (transport == null) return fieldErr("transportCost", "Enter what the transport cost, or 0.");
    const [was] = await customerRows(sql`r.id = ${id}`);
    const done = await db
      .update(erpCustomerReturns)
      .set({ transportCostPaise: transport, transportNote: text(v.transportNote), updatedAt: new Date() })
      .where(and(eq(erpCustomerReturns.id, id), eq(erpCustomerReturns.status, "open")))
      .returning({ no: erpCustomerReturns.returnNo });
    if (!done.length) return err("That return is not open.", "conflict");
    await erpAudit(ctx, "erp.customerReturn.transport", "erp_customer_return", id, { transport: was?.transportPaise, note: was?.transportNote }, { transport, note: text(v.transportNote) });
    return okVoid(`${customerReturnLabel(done[0].no)}: transport ${inr(transport)}`);
  },
  addReplacement: (ctx, id) => release(ctx, id, "replace"),
  passQc: (ctx, id) => release(ctx, id, "qc"),
  approveCredit: (ctx, id) => approveCredit(ctx, id, 1),
  ownerApproveCredit: (ctx, id) => approveCredit(ctx, id, 2),
  decide: (ctx, id, v) => decide(ctx, id, v),
  async reverseDecision(ctx, id, v) {
    const ds = await decisionRows(sql`d.customer_return_id = ${id} and d.status = 'active'`);
    const [r] = await customerRows(sql`r.id = ${id}`);
    const d = ds.find((x) => decisionLine(x, (r?.unit ?? "").toLowerCase()) === v.decision);
    if (!d) return fieldErr("decision", "Choose the decision to reverse.");
    if (!decidesQc(ctx)) return err("Reversing a QC decision needs the returns QC power.", "not_permitted");
    const refusal = await confirmImpact("erp-qc-decision", impactPart(id, v.decision), readConfirmation(v));
    if (refusal) return refusal;
    return reverseDecision(ctx, d.id, text(v.reason) ?? "");
  },
  async cancel(ctx, id, v) {
    const reason = text(v.reason);
    if (!reason) return fieldErr("reason", "Say why");
    const refusal = await confirmImpact("erp-customer-return", id, readConfirmation(v));
    if (refusal) return refusal;
    const res = await inTx(async (tx) => {
      const [r] = await customerRows(sql`r.id = ${id}`, tx);
      if (!r || r.status !== "open") return err("That return is not open.", "conflict");
      const own = r.requesterId === ctx.user.id && r.received == null;
      if (!approves(ctx) && !own) return err("Cancelling a received return needs the returns power.", "not_permitted");
      if ((await decisionRows(sql`d.customer_return_id = ${id} and d.status = 'active'`, tx)).length) return err("QC has decided part of it — reverse those decisions first.", "conflict");
      if (r.cnStatus === "issued") return err("Its credit note has been issued — Accounts reverse it before the return can be cancelled.", "conflict");
      const now = new Date();
      await tx.update(erpCustomerReturns).set({ status: "cancelled", cancelReason: reason, cancelledById: ctx.actor.id, cancelledAt: now, updatedAt: now }).where(eq(erpCustomerReturns.id, id));
      if (r.complaintId) await tx.update(complaints).set({ cnStatus: "rejected", updatedAt: now }).where(eq(complaints.id, r.complaintId));
      if (r.received != null) await moveReturnUnits(tx, { orderId: r.orderId, lotFrom: r.lotFrom, lotCode: r.lot, qty: r.received, from: "returned", to: "dispatched", note: `Return ${customerReturnLabel(r.no)} cancelled`, byId: ctx.actor.id });
      return okVoid(`${customerReturnLabel(r.no)} cancelled — kept, marked cancelled`);
    });
    if (res.ok) await erpAudit(ctx, "erp.customerReturn.cancel", "erp_customer_return", id, null, { reason });
    return res;
  },
};

const customerReturns: ScreenModule = {
  key: "customerReturns",
  load: (ctx, s) => customerScreen(ctx, "customerReturns", s),
  forms: {
    async new(ctx, h) {
      const lines = await returnableLines(undefined, { unallocatedDays: await unallocatedDays() });
      const line = lines.find((l) => lineOption(l) === h.line);
      if (!line) return fieldErr("line", "Choose the order line the material went out on.");
      const lotCode = line.lotCode ?? text(h.batch)?.toUpperCase() ?? null;
      if (!lotCode) return fieldErr("batch", "No lot was allocated on this line — enter the batch printed on the returned cans.");
      if (!line.lotCode && !(await realBatches()).get(line.finishedGoodId ?? "")?.includes(lotCode)) return fieldErr("batch", `There is no batch ${lotCode} of this product. Pick the one printed on the cans.`);
      const qty = num(h.qty);
      if (qty == null) return fieldErr("qty", "Enter the quantity being returned.");
      const refusal = customerReturnRefusal({ qty, dispatched: line.sent, alreadyReturned: line.returned, whole: true });
      if (refusal) return fieldErr("qty", refusal);
      const reason = reasonByLabel(h.reason ?? "", "customer");
      if (!reason) return fieldErr("reason", "Choose a reason.");
      const carrier = await listedTransporterName(db, text(h.transporter));
      if (!carrier.ok) return fieldErr("transporter", carrier.error);
      const transport = transportPaise(h.transportCost);
      if (transport == null) return fieldErr("transportCost", "Enter what the transport cost, or 0.");
      const litres = returnLitres({ qty, lotFrom: line.lotFrom, cansPerBox: line.cansPerBox, millilitres: line.millilitres });
      const v = returnValue({ qty: valuedQty(line, qty), ratePaise: line.ratePaise, gstBp: line.gstBp, discountBp: line.discountBp });
      const id = erpId("ecr");
      const res = await inTx(async (tx) => {
        const returnNo = await nextNumber(tx, "customerReturn");
        await tx.insert(erpCustomerReturns).values({
          id,
          returnNo,
          returnDate: text(h.date) ?? today(),
          customerId: line.customerId,
          orderId: line.orderId,
          batchCodeId: line.batchCodeId,
          skuId: line.skuId,
          finishedGoodId: line.finishedGoodId,
          lotFrom: line.lotFrom,
          lotCode,
          quantity: qty,
          unit: line.lotFrom === "pack" ? "Boxes" : "Cans",
          litres,
          ratePaise: line.ratePaise,
          discountBp: line.discountBp,
          gstBp: line.gstBp,
          totalPaise: v?.totalPaise ?? null,
          reasonCode: reason,
          customerRemarks: text(h.remarks),
          transporter: carrier.name,
          transportCostPaise: transport,
          transportNote: text(h.transportNote),
          vehicleNo: text(h.vehicle),
          lrNo: text(h.lr),
          createdById: ctx.actor.id,
        });
        await bindErpFiles(tx as unknown as typeof db, [text(h.photo)], "erp_customer_return", id, ctx.actor.id);
        return okVoid(`${customerReturnLabel(returnNo)} recorded — receive it into quarantine when it arrives`);
      });
      if (res.ok) await erpAudit(ctx, "erp.customerReturn.create", "erp_customer_return", id, null, { order: line.orderNo, lot: lotCode, allocated: line.batchCodeId != null, qty, reason, total: v?.totalPaise ?? null });
      return res;
    },
    edit: (ctx, h, _l, id) => editCustomerReturn(ctx, h, id),
  },
  formLoaders: { edit: customerEditForm },
  actions: customerActionHandlers,
};

/* Its rows are the same records, so the same Edit — refused there by the receipt every row on it has had. */
const returnQc: ScreenModule = {
  key: "returnQc",
  load: (ctx) => customerScreen(ctx, "returnQc"),
  forms: { edit: (ctx, h, _l, id) => editCustomerReturn(ctx, h, id) },
  formLoaders: { edit: customerEditForm },
  actions: customerActionHandlers,
};

/* ------------------------------------------------------------------ rework */

const reworkOrders: ScreenModule = {
  key: "reworkOrders",
  async load(ctx) {
    const rows = (await db.execute(sql`
      select w.id, w.rework_no as no, w.status, w.customer_return_id as "returnId", r.return_no as "returnNo", f.name as product,
             g.name as godown, w.input_litres::float8 as input, w.output_litres::float8 as output, w.loss_litres::float8 as loss,
             w.sfg_lot_code as lot, w.operator, w.rework_date::text as date, w.note, q.status as qc, w.cancel_reason as "cancelReason",
             uc.name as completer, w.completed_at as "completedAt", u.name as by, w.created_at as "createdAt", r.lot_code as "returnLot"
        from erp_rework_orders w
        join erp_customer_returns r on r.id = w.customer_return_id
        join product_formulations f on f.id = w.formulation_id
        join erp_godowns g on g.id = w.godown_id
        left join erp_sfg_qc q on q.lot_code = w.sfg_lot_code
        left join users uc on uc.id = w.completed_by_id
        left join users u on u.id = w.created_by_id
       order by w.created_at desc
    `)) as unknown as Row[];
    const word = (s: string) => (s === "open" ? "In rework" : s === "completed" ? "Completed" : "Cancelled");
    return {
      spec: {
        screen: "reworkOrders",
        cols: [
          { k: "no", l: "Rework", t: "mono" },
          { k: "status", l: "Status", t: "s" },
          { k: "product", l: "SFG product", t: "b" },
          { k: "input", l: "Input (L)", t: "n" },
          { k: "output", l: "Recovered (L)", t: "n" },
          { k: "loss", l: "Process loss (L)", t: "n" },
          { k: "lot", l: "SFG lot", t: "mono" },
          { k: "godown", l: "Godown", t: "t" },
          { k: "ret", l: "Return", t: "mono" },
        ],
        hidden: [],
        groups: ["status"],
        chips: "status",
        godownKey: "godown",
        stats: [
          { l: "Reworks" },
          { l: "Input", kind: "sum", k: "input", u: "L" },
          { l: "Recovered", kind: "sum", k: "output", u: "L", missing: "not completed" },
          { l: "Process loss", kind: "sum", k: "loss", u: "L" },
          { l: "In rework", where: { k: "status", in: ["In rework"] }, tone: "warn" },
          { l: "SFG QC pending", where: { flag: "qcPending" }, tone: "warn" },
        ],
        filters: ["product", "input", "output", "loss"],
        noDataLine: "No rework. QC opens one when returned material can be recovered.",
      },
      rows: rows.map((r): ListRow => {
        const open = r.status === "open";
        return {
          id: String(r.id),
          v: { no: reworkLabel(Number(r.no)), status: word(String(r.status)), product: String(r.product), input: Number(r.input), output: r.output == null ? null : Number(r.output), loss: r.loss == null ? null : Number(r.loss), lot: String(r.lot), godown: String(r.godown), ret: customerReturnLabel(Number(r.returnNo)) },
          flags: r.status === "completed" && r.qc !== "Approved" ? (r.qc === "Rejected" ? ["qcRejected"] : ["qcPending"]) : [],
          title: `${reworkLabel(Number(r.no))} · ${r.product}`,
          header: `From ${customerReturnLabel(Number(r.returnNo))} (lot ${r.returnLot}) · ${word(String(r.status))}`,
          fields: [
            { l: "Return batch", v: `${customerReturnLabel(Number(r.returnNo))} · lot ${r.returnLot}` },
            { l: "Input", v: `${nf(Number(r.input))} L` },
            { l: "SFG output", v: r.output == null ? "Not completed" : `${nf(Number(r.output))} L as SFG lot ${r.lot}` },
            { l: "Process loss", v: r.loss == null ? "—" : `${nf(Number(r.loss))} L` },
            { l: "Operator · date", v: [r.operator, r.date ? fd(String(r.date)) : null].filter(Boolean).join(" · ") || "—" },
            { l: "QC approval", v: r.status === "completed" ? `${r.qc ?? "Pending"} — the SFG lot is filled only once SFG QC approves it` : "After completion, on SFG batches" },
            ...(r.completedAt ? [{ l: "Completed", v: `${r.completer ?? "—"} · ${stampLine(null, r.completedAt as Date).replace(/^Created /, "")}` }] : []),
            ...(r.note ? [{ l: "Note", v: String(r.note) }] : []),
            ...(r.cancelReason ? [{ l: "Cancelled because", v: String(r.cancelReason) }] : []),
          ],
          actions: [
            ...(open
              ? [
                  {
                    id: "complete",
                    l: "Complete the rework",
                    primary: true,
                    why: why(decidesQc(ctx), "Completing a rework needs the returns QC power"),
                    prompt: {
                      title: `Complete ${reworkLabel(Number(r.no))}`,
                      sub: `${nf(Number(r.input))} L went in. What is recovered is posted as SFG lot ${r.lot}, which SFG QC approves before it is filled; the rest is process loss.`,
                      submit: "Complete",
                      init: { date: today() },
                      fields: [
                        { k: "output", l: "Recovered SFG (L)", t: "num", req: true, min: 0, max: Number(r.input) },
                        { k: "operator", l: "Operator", t: "text", req: true },
                        { k: "date", l: "Date", t: "date", req: true },
                        { k: "note", l: "Note", t: "area" },
                      ],
                    } as ActionSpec["prompt"],
                  },
                ]
              : []),
            { id: "openReturn", l: `Open ${customerReturnLabel(Number(r.returnNo))}`, href: erpLink("customerReturns", { open: String(r.returnId) }) },
            ...(r.status === "completed" ? [{ id: "openSfg", l: `Open SFG lot ${r.lot}`, href: erpLink("sfgStock", { q: String(r.lot) }) }] : []),
          ],
          by: stampLine(r.by as string | null, r.createdAt as Date),
        };
      }),
    };
  },
  actions: {
    async complete(ctx, id, v) {
      if (!decidesQc(ctx)) return err("Completing a rework needs the returns QC power.", "not_permitted");
      const output = num(v.output);
      const operator = text(v.operator);
      if (!operator) return fieldErr("operator", "Who did the rework?");
      let label = "";
      const res = await inTx(async (tx) => {
        const [w] = await tx.select().from(erpReworkOrders).where(eq(erpReworkOrders.id, id)).for("update");
        if (!w || w.status !== "open") return err("That rework is not open.", "conflict");
        const fig = reworkFigures(Number(w.inputLitres), output ?? -1);
        if ("refusal" in fig) return err(fig.refusal, "validation");
        const day = text(v.date) ?? today();
        await tx.update(erpReworkOrders).set({ status: "completed", outputLitres: output!, lossLitres: fig.lossLitres, operator, reworkDate: day, note: text(v.note), completedById: ctx.actor.id, completedAt: new Date() }).where(eq(erpReworkOrders.id, id));
        if (output! > 0) {
          /* The EXISTING SFG process: its own lot, held Pending until SFG QC approves it. */
          await tx.insert(erpSfgEntries).values({ id: erpId("ese"), sourceType: "rework", sourceId: id, entryDate: day, formulationId: w.formulationId, lotCode: w.sfgLotCode, godownId: w.godownId, quantity: output!, remark: `Rework ${reworkLabel(w.reworkNo)}` });
          await tx.execute(sql`insert into erp_sfg_qc (lot_code, status) values (${w.sfgLotCode}, 'Pending') on conflict do nothing`);
        }
        label = reworkLabel(w.reworkNo);
        return okVoid(`${label} completed: ${nf(output!)} L recovered as SFG lot ${w.sfgLotCode}, ${nf(fig.lossLitres)} L process loss. SFG QC approves the lot before it is filled.`);
      });
      if (res.ok) await erpAudit(ctx, "erp.rework.complete", "erp_rework_order", id, { status: "open" }, { status: "completed", output, operator });
      return res;
    },
  },
};

/* --------------------------------------------------------------- waste */

const WASTE_METHODS = ["Authorised disposal agency", "Effluent treatment", "Incineration", "Secured landfill", "Other"];

const wasteDisposals: ScreenModule = {
  key: "wasteDisposals",
  async load(ctx) {
    const rows = (await db.execute(sql`
      select x.id, x.waste_no as no, x.status, x.customer_return_id as "returnId", r.return_no as "returnNo", r.lot_code as lot, p.name as sku,
             x.litres::float8 as litres, x.reason, x.disposal_date::text as date, x.method, x.responsible, x.agency, x.cost_paise::float8 as cost,
             x.note, x.cancel_reason as "cancelReason", ud.name as disposer, x.disposed_at as "disposedAt", u.name as by, x.created_at as "createdAt"
        from erp_waste_disposals x
        join erp_customer_returns r on r.id = x.customer_return_id
        join products p on p.id = r.sku_id
        left join users ud on ud.id = x.disposed_by_id
        left join users u on u.id = x.created_by_id
       order by x.created_at desc
    `)) as unknown as Row[];
    const word = (s: string) => (s === "pending" ? "To dispose" : s === "disposed" ? "Disposed" : "Cancelled");
    return {
      spec: {
        screen: "wasteDisposals",
        cols: [
          { k: "no", l: "Waste", t: "mono" },
          { k: "status", l: "Status", t: "s" },
          { k: "sku", l: "Product", t: "b" },
          { k: "litres", l: "Quantity (L)", t: "n" },
          { k: "method", l: "Method", t: "t" },
          { k: "date", l: "Disposed", t: "d" },
          { k: "cost", l: "Cost", t: "m" },
          { k: "ret", l: "Return", t: "mono" },
        ],
        hidden: [],
        groups: ["status"],
        chips: "status",
        stats: [
          { l: "Disposals" },
          { l: "Quantity", kind: "sum", k: "litres", u: "L" },
          { l: "Cost", kind: "sum", k: "cost", missing: "with no cost" },
          { l: "To dispose", where: { k: "status", in: ["To dispose"] }, tone: "warn" },
        ],
        filters: ["sku", "method", "litres", "cost"],
        noDataLine: "No waste. Material that cannot be reused or sold is disposed of here.",
      },
      rows: rows.map((r): ListRow => ({
        id: String(r.id),
        v: { no: wasteLabel(Number(r.no)), status: word(String(r.status)), sku: String(r.sku), litres: Number(r.litres), method: (r.method as string | null) ?? "", date: (r.date as string | null) ?? null, cost: r.cost == null ? null : Number(r.cost), ret: customerReturnLabel(Number(r.returnNo)) },
        flags: [],
        title: `${wasteLabel(Number(r.no))} · ${r.sku}`,
        header: `From ${customerReturnLabel(Number(r.returnNo))} (lot ${r.lot}) · ${word(String(r.status))}`,
        fields: [
          { l: "Waste quantity", v: `${nf(Number(r.litres))} L` },
          { l: "Reason", v: String(r.reason) },
          { l: "Disposal", v: r.status === "disposed" ? `${fd(String(r.date))} · ${r.method}${r.agency ? ` · ${r.agency}` : ""}` : "Not disposed yet" },
          ...(r.responsible ? [{ l: "Responsible person", v: String(r.responsible) }] : []),
          ...(r.cost != null ? [{ l: "Disposal cost", v: inr(Number(r.cost)) }] : []),
          ...(r.note ? [{ l: "Note", v: String(r.note) }] : []),
          ...(r.disposedAt ? [{ l: "Recorded", v: `${r.disposer ?? "—"} · ${stampLine(null, r.disposedAt as Date).replace(/^Created /, "")}` }] : []),
          ...(r.cancelReason ? [{ l: "Cancelled because", v: String(r.cancelReason) }] : []),
        ],
        actions: [
          ...(r.status === "pending"
            ? [
                {
                  id: "dispose",
                  l: "Record the disposal",
                  primary: true,
                  why: why(decidesQc(ctx), "Recording a disposal needs the returns QC power"),
                  prompt: {
                    title: `Dispose of ${wasteLabel(Number(r.no))}`,
                    sub: `${nf(Number(r.litres))} L of ${r.sku}. It is never shown as saleable stock.`,
                    submit: "Record disposal",
                    init: { date: today() },
                    fields: [
                      { k: "date", l: "Disposal date", t: "date", req: true },
                      { k: "method", l: "Disposal method", t: "select", req: true, opts: WASTE_METHODS },
                      { k: "responsible", l: "Responsible person", t: "text", req: true },
                      { k: "agency", l: "Disposal vendor / agency", t: "text" },
                      { k: "cost", l: "Disposal cost (₹)", t: "num", min: 0 },
                      { k: "note", l: "Note", t: "area" },
                      { k: "file", l: "Certificate / receipt", t: "photo" },
                    ],
                  } as ActionSpec["prompt"],
                },
              ]
            : []),
          { id: "openReturn", l: `Open ${customerReturnLabel(Number(r.returnNo))}`, href: erpLink("customerReturns", { open: String(r.returnId) }) },
        ],
        by: stampLine(r.by as string | null, r.createdAt as Date),
      })),
    };
  },
  actions: {
    async dispose(ctx, id, v) {
      if (!decidesQc(ctx)) return err("Recording a disposal needs the returns QC power.", "not_permitted");
      const method = text(v.method);
      if (!method || !WASTE_METHODS.includes(method)) return fieldErr("method", "Choose the disposal method.");
      const responsible = text(v.responsible);
      if (!responsible) return fieldErr("responsible", "Who is responsible for it?");
      const cost = paise(v.cost);
      if (cost != null && cost < 0) return fieldErr("cost", "A cost cannot be negative.");
      const res = await inTx(async (tx) => {
        const done = await tx
          .update(erpWasteDisposals)
          .set({ status: "disposed", disposalDate: text(v.date) ?? today(), method, responsible, agency: text(v.agency), costPaise: cost, note: text(v.note), disposedById: ctx.actor.id, disposedAt: new Date() })
          .where(and(eq(erpWasteDisposals.id, id), eq(erpWasteDisposals.status, "pending")))
          .returning({ no: erpWasteDisposals.wasteNo });
        if (!done.length) return err("That waste is not waiting for disposal.", "conflict");
        await bindErpFiles(tx as unknown as typeof db, [text(v.file)], "erp_waste", id, ctx.actor.id);
        return okVoid(`${wasteLabel(done[0].no)} disposed of and recorded`);
      });
      if (res.ok) await erpAudit(ctx, "erp.waste.dispose", "erp_waste_disposal", id, { status: "pending" }, { status: "disposed", method, responsible, cost });
      return res;
    },
  },
};


export const RETURN_SCREENS: ScreenModule[] = [vendorReturns, debitNotes, returnOutwards, customerReturns, returnQc, reworkOrders, wasteDisposals];
