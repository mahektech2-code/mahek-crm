import "server-only";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  erpFgLevels,
  erpGodowns,
  erpInward,
  erpPoCorrections,
  erpPoLines,
  erpProductPacking,
  erpPurchaseOrders,
  erpPurchases,
  erpRawMaterials,
  erpRequisitions,
  erpRmLevels,
  erpSuppliers,
  products,
  users,
} from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import type { ErpContext } from "../access";
import { refValues } from "../refs";
import { categoriesFor, categoriesForDepartment, requirementDepartmentsFor, requirementRefusal, requirementVisibleTo } from "../departments";
import { erpLink } from "../registry";
import { erpPoHref } from "../trace-links";
import { erpAudit, erpId, nextNumber, num, paise, rupeesField, stampLine, text, visibleCols, withoutHidden, type ScreenModule } from "../server";
import type { ActionSpec, ColSpec, FormSpec, ListRow, StatSpec } from "../ui";
import { dueWithin } from "../engines/goods-in";
import { fd, inr, inrRate, nf } from "../ui";
import { poRecord } from "../engines/record-flow";
import {
  FLOW_STEPS,
  LIVE_PO,
  STEP,
  RECEIVABLE_PO,
  methodByLabel,
  itemPickLabels,
  methodLabel,
  poLabel,
  poName,
  poRouteOf,
  expectedQuantity,
  lineDone,
  quantityDifferenceNote,
  poLineFigures,
  poStatusAfterReceipt,
  poTotals,
  purchaseUnit,
  requirementBucket,
  requirementLabel,
  poBucket,
  deliveryWords,
  requirementStage,
  type PurchaseMethod,
  type Stage,
} from "../engines/purchase-flow";
import { fgLevelAvailable, rmLevelAvailable, rmLots } from "../stock";
import { godownIdByName, godownOptions, has, inTx, materials, refuse, today, type Col, type Tx } from "./common";
import { notifyStockFlag, openCount } from "../stock-check";
import { writeCounted } from "./stock-check";
import { confirmImpact } from "@/lib/impact/registry";
import { readConfirmation } from "@/lib/impact/types";
import { holdsTick } from "../action-ticks";
import type { HistoryItem } from "./requirement-history";

/* ---------------------------------------------------------------------------
 * THE PURCHASE FLOW (docs: AGENTS.md, "The purchase flow"):
 *
 *   Requirement → Purchase method → PO number → Receipt
 *
 * Requirements (`requisitions`) and Purchase orders. Supplier rates are kept on
 * the Quotation manager, not on a requirement.
 * The receipt is goods inward and the register (`purchase.ts`), which refuse
 * anything that does not name an approved PO's line.
 *
 * Every step is decided by the server from the requirement's own record — the
 * method from the item's purchase rule copied on raise, the vendor from a
 * direct choice or the Quotation manager's PO number, the PO from the requirement it names
 * — and a step that is not available yet says why, rather than being hidden.
 * ------------------------------------------------------------------------- */

const MONEY_WHY = "Purchase money is not on your account";

/* ======================================================== reading the flow */

type Req = typeof erpRequisitions.$inferSelect;

export type ReqView = {
  r: Req;
  godown: string;
  item: string;
  itemType: string;
  itemUnit: string;
  /** The rule in force: the one copied on raise, or the item's own for a requirement from before rules. */
  rule: PurchaseMethod;
  /** How it is being bought: stored, or — for a requirement from before rules — the item's rule where it is not the buyer's. */
  method: "direct" | "quotation" | null;
  preferredSupplierId: string | null;
  supplier: string | null;
  po: { id: string; number: number; name: string; source: string; status: string; lineId: string; ordered: number; originalQty: number; received: number; ratePaise: number; gstBp: number; drums: number | null; supplier: string } | null;
  legacy: boolean;
  by: string | null;
};

/**
 * What has been received against each PO line: inward lines (the gate) and
 * register rows entered by hand against the line. Never stored, so a receipt
 * moves the PO with nothing to rebuild.
 */
export async function receivedByLine(tx: Tx | typeof db = db): Promise<Map<string, number>> {
  const rows = (await tx.execute(sql`
    select line, sum(q)::float8 as q from (
      select po_line_id as line, quantity as q from erp_inward where po_line_id is not null
      union all
      select po_line_id, quantity from erp_purchases where po_line_id is not null and source = 'manual'
    ) x group by line
  `)) as unknown as { line: string; q: number }[];
  return new Map(rows.map((r) => [r.line, Number(r.q)]));
}

/** One correction line, as every screen reads it (`erp_po_corrections`, 0357). */
export type PoCorrection = typeof erpPoCorrections.$inferSelect & { by: string | null; cancelledBy: string | null; rateBy: string | null };

/** Every correction on these PO lines, live and cancelled, oldest first. */
export async function correctionsByLine(lineIds: string[], tx: Tx | typeof db = db): Promise<Map<string, PoCorrection[]>> {
  const out = new Map<string, PoCorrection[]>();
  if (!lineIds.length) return out;
  const who = (col: unknown) => sql<string | null>`(select name from users u where u.id = ${col})`;
  const rows = await tx
    .select({ c: erpPoCorrections, by: who(erpPoCorrections.createdById), cancelledBy: who(erpPoCorrections.cancelledById), rateBy: who(erpPoCorrections.rateChangedById) })
    .from(erpPoCorrections)
    .where(inArray(erpPoCorrections.poLineId, lineIds))
    .orderBy(asc(erpPoCorrections.createdAt), asc(erpPoCorrections.id));
  for (const r of rows) (out.get(r.c.poLineId) ?? out.set(r.c.poLineId, []).get(r.c.poLineId)!).push({ ...r.c, by: r.by, cancelledBy: r.cancelledBy, rateBy: r.rateBy });
  return out;
}

/** What a line now expects: its quantity plus its live corrections. */
export function expectedOf(quantity: number, corrections: PoCorrection[] | undefined): number {
  return expectedQuantity(quantity, (corrections ?? []).map((c) => ({ quantity: c.quantity, cancelled: !!c.cancelledAt })));
}

/** A PO's lines as money: each line, then each live correction at its own rate — what every total is added from. */
export function pricedLines(p: Pick<PoView, "lines">): { quantity: number; ratePaise: number; gstBp: number }[] {
  return p.lines.flatMap((l) => [
    { quantity: l.quantity, ratePaise: l.ratePaise, gstBp: l.gstBp },
    ...l.corrections.filter((c) => !c.cancelledAt).map((c) => ({ quantity: c.quantity, ratePaise: c.ratePaise, gstBp: c.gstBp })),
  ]);
}

/** A correction line's label under its line: "1a", "1b"… in the order they were made, cancelled ones included. */
export function correctionLabel(lineIndex: number, i: number): string {
  return `${lineIndex + 1}${String.fromCharCode(97 + (i % 26))}`;
}

export async function requirementViews(where?: { ids?: string[] }): Promise<ReqView[]> {
  const rows = await db
    .select({
      r: erpRequisitions,
      godown: erpGodowns.name,
      item: sql<string>`coalesce(${erpRawMaterials.name}, ${products.name})`,
      itemType: sql<string>`coalesce(${erpRawMaterials.materialType}, ${erpRequisitions.materialType})`,
      itemUnit: sql<string>`coalesce(${erpRawMaterials.unit}, ${erpRequisitions.unit})`,
      itemRule: sql<string>`coalesce(${erpRawMaterials.purchaseMethod}, 'direct')`,
      preferred: erpRawMaterials.preferredSupplierId,
      supplier: erpSuppliers.name,
      by: users.name,
    })
    .from(erpRequisitions)
    .innerJoin(erpGodowns, eq(erpGodowns.id, erpRequisitions.godownId))
    .leftJoin(erpRawMaterials, eq(erpRawMaterials.id, erpRequisitions.rawMaterialId))
    .leftJoin(products, eq(products.id, erpRequisitions.productId))
    .leftJoin(erpSuppliers, eq(erpSuppliers.id, erpRequisitions.supplierId))
    .leftJoin(users, eq(users.id, erpRequisitions.createdById))
    .where(where?.ids ? inArray(erpRequisitions.id, where.ids.length ? where.ids : ["-"]) : undefined)
    .orderBy(asc(erpRequisitions.reqDate), asc(erpRequisitions.createdAt), asc(erpRequisitions.id));
  const ids = rows.map((x) => x.r.id);
  const [lines, received] = await Promise.all([
    ids.length
      ? db
          .select({
            l: erpPoLines,
            number: erpPurchaseOrders.poNumber,
            qm: erpPurchaseOrders.qmPoNo,
            source: erpPurchaseOrders.source,
            status: erpPurchaseOrders.status,
            createdAt: erpPurchaseOrders.createdAt,
            supplier: erpSuppliers.name,
          })
          .from(erpPoLines)
          .innerJoin(erpPurchaseOrders, eq(erpPurchaseOrders.id, erpPoLines.poId))
          .innerJoin(erpSuppliers, eq(erpSuppliers.id, erpPurchaseOrders.supplierId))
          .where(and(inArray(erpPoLines.requisitionId, ids), inArray(erpPurchaseOrders.status, LIVE_PO)))
      : Promise.resolve([]),
    receivedByLine(),
  ]);
  const corr = await correctionsByLine(lines.map((x) => x.l.id));
  const poOf = new Map<string, ReqView["po"]>();
  lines
    .sort((a, b) => +a.createdAt - +b.createdAt)
    .forEach((x) =>
      poOf.set(x.l.requisitionId, {
        id: x.l.poId,
        number: x.number,
        name: poName({ poNumber: x.number, qmPoNo: x.qm }),
        source: x.source,
        status: x.status,
        lineId: x.l.id,
        ordered: expectedOf(x.l.quantity, corr.get(x.l.id)),
        originalQty: x.l.quantity,
        received: received.get(x.l.id) ?? 0,
        ratePaise: x.l.ratePaise,
        gstBp: x.l.gstBp,
        drums: x.l.drums,
        supplier: x.supplier,
      }),
    );
  return rows.map((x) => {
    const rule = (x.r.purchaseRule ?? x.itemRule) as PurchaseMethod;
    /* From before the rule and already ordered the old way — or a finished good, which is made, never bought. */
    const legacy = (!x.r.purchaseRule && !poOf.get(x.r.id) && ["Order Placed", "Booked", "Received"].includes(x.r.status)) || !!x.r.productId;
    const method = (x.r.method ?? (rule !== "buyer" ? rule : null)) as ReqView["method"];
    return {
      r: x.r,
      godown: x.godown,
      item: x.item,
      itemType: x.itemType,
      itemUnit: x.itemUnit,
      rule,
      method,
      preferredSupplierId: x.preferred,
      supplier: x.supplier,
      po: poOf.get(x.r.id) ?? null,
      legacy,
      by: x.by,
    };
  });
}

export function stageOf(v: ReqView): Stage {
  return requirementStage({
    status: v.r.status,
    rule: v.rule,
    method: v.method,
    supplierId: v.r.supplierId,
    po: v.po ? { status: v.po.status, ordered: v.po.ordered, received: v.po.received, done: lineDone({ ordered: v.po.ordered, received: v.po.received }) } : null,
    legacy: v.legacy,
  });
}

/** Requirement ids by the work waiting on them — the dashboard tiles and the sidebar badge read these. */
export async function requirementWork(ctx?: Pick<ErpContext, "department" | "user">): Promise<Record<string, { id: string; godown: string }[]>> {
  const views = await requirementViews();
  const out: Record<string, { id: string; godown: string }[]> = {};
  /* A departmental person counts only the requirements on their own list. */
  for (const v of views.filter((x) => !ctx || requirementVisibleTo(ctx.department, x.r.department, x.r.createdById === ctx.user.id))) {
    const s = stageOf(v).stage;
    (out[s] ??= []).push({ id: v.r.id, godown: v.godown });
  }
  return out;
}

/** Stages somebody has to act on before a PO exists. */
export const REQUIREMENT_ACTION_STAGES = ["Waiting for PO number", "Create PO", "Create or link PO"];

/* -------------------------------------------------------------- the POs */

export type PoLineView = typeof erpPoLines.$inferSelect & {
  item: string;
  itemType: string;
  received: number;
  label: string;
  requirementGodown: string;
  /** Its correction lines, live and cancelled (0357). */
  corrections: PoCorrection[];
  /** What it now expects: its quantity plus its live corrections. */
  expected: number;
};
export type PoView = {
  po: typeof erpPurchaseOrders.$inferSelect;
  supplier: string;
  supplierPhone: string | null;
  supplierEmail: string | null;
  godown: string;
  by: string | null;
  approver: string | null;
  lines: PoLineView[];
};

export function poOption(p: { po: { poNumber: number; qmPoNo?: string | null }; supplier: string }): string {
  return `${poName(p.po)} · ${p.supplier}`;
}

export async function purchaseOrderViews(where?: { ids?: string[]; status?: string[]; updatedSince?: Date }): Promise<PoView[]> {
  const approver = sql<string | null>`(select name from users u2 where u2.id = ${erpPurchaseOrders.approvedById})`;
  const conds = [
    where?.ids ? inArray(erpPurchaseOrders.id, where.ids.length ? where.ids : ["-"]) : undefined,
    where?.status ? inArray(erpPurchaseOrders.status, where.status) : undefined,
    where?.updatedSince ? sql`${erpPurchaseOrders.updatedAt} >= ${where.updatedSince.toISOString()}` : undefined,
  ].filter(Boolean);
  const rows = await db
    .select({
      po: erpPurchaseOrders,
      supplier: erpSuppliers.name,
      phone: sql<string | null>`coalesce(${erpSuppliers.whatsapp}, ${erpSuppliers.mobile})`,
      email: erpSuppliers.email,
      godown: erpGodowns.name,
      by: users.name,
      approver,
    })
    .from(erpPurchaseOrders)
    .innerJoin(erpSuppliers, eq(erpSuppliers.id, erpPurchaseOrders.supplierId))
    .innerJoin(erpGodowns, eq(erpGodowns.id, erpPurchaseOrders.godownId))
    .leftJoin(users, eq(users.id, erpPurchaseOrders.createdById))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(sql`${erpPurchaseOrders.poNumber} desc`);
  const ids = rows.map((r) => r.po.id);
  const [lines, received] = await Promise.all([
    ids.length
      ? db
          .select({ l: erpPoLines, item: erpRawMaterials.name, itemType: erpRawMaterials.materialType, godown: erpGodowns.name })
          .from(erpPoLines)
          .innerJoin(erpRawMaterials, eq(erpRawMaterials.id, erpPoLines.rawMaterialId))
          .innerJoin(erpRequisitions, eq(erpRequisitions.id, erpPoLines.requisitionId))
          .innerJoin(erpGodowns, eq(erpGodowns.id, erpRequisitions.godownId))
          .where(inArray(erpPoLines.poId, ids))
          .orderBy(asc(erpPoLines.sortOrder))
      : Promise.resolve([]),
    receivedByLine(),
  ]);
  const corr = await correctionsByLine(lines.map((x) => x.l.id));
  const byPo = new Map<string, PoLineView[]>();
  lines.forEach((x) => {
    const list = byPo.get(x.l.poId) ?? byPo.set(x.l.poId, []).get(x.l.poId)!;
    const corrections = corr.get(x.l.id) ?? [];
    list.push({
      ...x.l,
      item: x.item,
      itemType: x.itemType,
      received: received.get(x.l.id) ?? 0,
      label: `${list.length + 1}. ${x.item}`,
      requirementGodown: x.godown,
      corrections,
      expected: expectedOf(x.l.quantity, corrections),
    });
  });
  return rows.map((r) => ({
    po: r.po,
    supplier: r.supplier,
    supplierPhone: r.phone,
    supplierEmail: r.email,
    godown: r.godown,
    by: r.by,
    approver: r.approver,
    lines: byPo.get(r.po.id) ?? [],
  }));
}

/**
 * After anything that receives goods against a PO: the PO's receiving status
 * and its requirements' status, rewritten from what has arrived. Inside the
 * caller's transaction, so a receipt and its consequences land together.
 */
export async function refreshPurchaseOrder(tx: Tx, poId: string | null | undefined): Promise<void> {
  if (!poId) return;
  const [po] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, poId));
  if (!po) return;
  const lines = await tx.select().from(erpPoLines).where(eq(erpPoLines.poId, poId));
  const received = await receivedByLine(tx);
  const corr = await correctionsByLine(lines.map((l) => l.id), tx);
  const state = lines.map((l) => ({ id: l.id, req: l.requisitionId, ordered: expectedOf(l.quantity, corr.get(l.id)), received: received.get(l.id) ?? 0 }));
  const status = poStatusAfterReceipt(po.status, state);
  if (status !== po.status) await tx.update(erpPurchaseOrders).set({ status, updatedAt: new Date() }).where(eq(erpPurchaseOrders.id, poId));
  if (!["Approved", "Sent", "Partly received", "Received"].includes(status)) return;
  for (const l of state) {
    const st = lineDone(l) ? "Received" : "Order Placed";
    await tx.update(erpRequisitions).set({ status: st, updatedAt: new Date() }).where(eq(erpRequisitions.id, l.req));
  }
}

/* ========================================================== requirements */

/**
 * A requirement's present quantity (spec §5.2): what the godown's re-order
 * level counts as available for the item — the same figure the levels screen
 * shows. Blank where no level is set there (§14 A-04), said in words.
 */
async function presentQuantities() {
  const [rmLevels, fgLevels, rmAvail, fgAvail, packing] = await Promise.all([
    db.select().from(erpRmLevels),
    db.select().from(erpFgLevels),
    rmLevelAvailable(),
    fgLevelAvailable(),
    db.select({ id: erpProductPacking.productId, empty: erpProductPacking.emptyBoxesRequired }).from(erpProductPacking),
  ]);
  const rm = new Map(rmLevels.map((l) => [`${l.rawMaterialId}|${l.godownId}`, l.materialType]));
  const rmMin = new Map(rmLevels.map((l) => [`${l.rawMaterialId}|${l.godownId}`, Number(l.minQty)]));
  const fg = new Set(fgLevels.map((l) => `${l.productId}|${l.godownId}`));
  const boxed = new Map(packing.map((p) => [p.id, (p.empty ?? 0) > 0]));
  /* The re-order level's minimum, where the item has one at that godown — said beside what is in stock. */
  const min = (r: Req): number | null => (r.rawMaterialId ? (rmMin.get(`${r.rawMaterialId}|${r.godownId}`) ?? null) : null);
  const present = (r: Req): string | number => {
    if (r.productId) {
      if (!fg.has(`${r.productId}|${r.godownId}`)) return "no level set";
      return fgAvail(r.productId, boxed.get(r.productId) ?? false, r.godownId);
    }
    if (!r.rawMaterialId) return "—";
    const type = rm.get(`${r.rawMaterialId}|${r.godownId}`);
    if (!type) return "no level set";
    return rmAvail(type, r.rawMaterialId, r.godownId);
  };
  return { present, min };
}

/**
 * The requirement form. The item's purchase rule is shown as it is picked —
 * "Check purchase rule" is a step of the flow, so the person raising it sees
 * where it will go before they raise it.
 */
export async function requisitionForm(ctx: ErpContext, init?: Record<string, string>, editing?: ReqView): Promise<FormSpec> {
  const [mats, gds, rm, allTypes, sups] = await Promise.all([
    materials(),
    godownOptions(ctx, { lost: false }),
    rmLots(),
    refValues("materialType"),
    db.select({ id: erpSuppliers.id, name: erpSuppliers.name }).from(erpSuppliers),
  ]);
  const supName = new Map(sups.map((s) => [s.id, s.name]));
  /* A category with no active item is not offered, so the form never opens onto an empty list. */
  const types = allTypes.filter((t) => mats.some((m) => m.materialType === t));
  /* A requirement is raised by one of the four teams, and the team decides the
     categories it may ask for; somebody in one team raises for it only
     (`lib/erp/departments.ts`). A requirement raised under an older label
     keeps it while it is edited. */
  const offered = requirementDepartmentsFor(ctx.department);
  const legacy = editing?.r.department && !offered.includes(editing.r.department) ? [editing.r.department] : [];
  const departments = [...offered, ...legacy];
  const typesBy: Record<string, string[]> = Object.fromEntries([...offered.map((d) => [d, categoriesFor(d, types)]), ...legacy.map((d) => [d, [editing!.itemType]])]);
  /* Each item is picked by one label — its name, or "name · category" where two categories share it. */
  const labels = itemPickLabels(mats);
  const labelOf = new Map([...labels].map(([l, x]) => [`${x.type}|${x.name}`, l]));
  const map: Record<string, string[]> = {};
  const unitOf: Record<string, string> = {};
  const ruleOf: Record<string, string> = {};
  const ruleShortOf: Record<string, string> = {};
  const typeOf: Record<string, string> = {};
  for (const m of mats) {
    const label = labelOf.get(`${m.materialType}|${m.name}`)!;
    (map[m.materialType] ??= []).push(label);
    unitOf[label] = purchaseUnit(m.unit, m.materialType);
    typeOf[label] = m.materialType;
    const rule = m.purchaseMethod as PurchaseMethod;
    const vendor = m.preferredSupplierId ? supName.get(m.preferredSupplierId) : null;
    ruleOf[label] =
      rule === "direct"
        ? `Direct purchase${vendor ? ` · ${vendor} is offered as the supplier` : " · a supplier is chosen on the PO"}`
        : rule === "quotation"
          ? "Quotation · bought on the Quotation manager, whose PO number is linked here"
          : "Buyer decision · the buyer creates the PO or links one from the Quotation manager";
    ruleShortOf[label] = rule === "direct" ? `Direct${vendor ? ` · ${vendor}` : ""}` : rule === "quotation" ? "Quotations" : "Buyer decides";
  }
  /* Every item the department may ask for, across its categories — a requirement lists them all in one table. */
  const itemsBy: Record<string, string[]> = Object.fromEntries(
    departments.map((d) => [d, typesBy[d].flatMap((t) => map[t] ?? []).sort((a, b) => a.localeCompare(b))]),
  );
  const stockOf: Record<string, { lot: string; godown: string; qty: number; unit: string }[]> = {};
  rm.filter((l) => l.stock > 0).forEach((l) => {
    const label = labelOf.get(`${l.materialType}|${l.item}`) ?? l.item;
    (stockOf[label] ??= []).push({ lot: l.lotNo, godown: l.godown, qty: l.stock, unit: l.unit });
  });
  const data = { stockOf, unitOf, ruleOf, ruleShortOf, typeOf };
  const r = editing?.r;
  if (editing) {
    const label = labelOf.get(`${editing.itemType}|${editing.item}`) ?? editing.item;
    return {
      screen: "requisitions",
      id: "edit",
      recordId: r!.id,
      title: `Edit ${r!.reqNo ? `${requirementLabel(r!.reqNo)} · ` : ""}${editing.item}`,
      sub: editing.po
        ? `On ${editing.po.name}: a different item changes that PO's item too, and anything already received on it.`
        : "A different item takes that item's purchase rule.",
      submit: "Save item",
      init: {
        date: r!.reqDate,
        requiredBy: r!.requiredBy ?? "",
        department: r!.department ?? "",
        godown: editing.godown,
        type: editing.itemType,
        item: label,
        required: String(r!.requiredQty),
        priority: r!.priority,
        remarks: r!.remarks ?? "",
      },
      data,
      header: [
        { k: "date", l: "Date", t: "date", req: true, sec: "Requirement" },
        { k: "requiredBy", l: "Required by", t: "date", req: true, hint: "The date the department needs the goods in hand." },
        { k: "department", l: "Department", t: "select", req: true, opts: departments },
        { k: "godown", l: "Deliver to godown", t: "select", req: true, opts: gds.map((g) => g.name) },
        r!.productId
          ? { k: "item", l: "Item", t: "select", req: true, opts: [label], readOnly: true, sec: "Item" }
          : { k: "item", l: "Item", t: "select", req: true, sec: "Item", optsBy: { by: "department", map: Object.fromEntries(departments.map((d) => [d, itemsBy[d].includes(label) ? itemsBy[d] : [label, ...itemsBy[d]]])) } },
        { k: "rule", l: "Purchase rule", t: "derived", calc: "requisitions.rule" },
        { k: "onHand", l: "Available stock", t: "derived", calc: "requisitions.onHand" },
        { k: "required", l: "Quantity", t: "num", req: true, min: 0.001, qtyUnit: { by: ["item"], map: unitOf } },
        { k: "unit", l: "Unit", t: "derived", calc: "requisitions.unit" },
        { k: "priority", l: "Priority", t: "select", req: true, opts: ["Urgent", "Medium", "For Stock"] },
        { k: "remarks", l: "Remarks", t: "area", mic: true },
      ],
    };
  }
  /* Opened from a re-order level (or the Departments page): the item it names starts as the first line. */
  const start = init?.item ? labelOf.get(`${init.type ?? ""}|${init.item}`) ?? (labels.has(init.item) ? init.item : null) : null;
  const headerInit = Object.fromEntries(Object.entries(init ?? {}).filter(([k]) => !["item", "required", "type"].includes(k)));
  return {
    screen: "requisitions",
    id: "new",
    title: "New purchase requirement",
    sub: "Every item the department needs.",
    submit: "Raise requirement",
    init: { date: today(), godown: ctx.workingGodown?.name ?? "", priority: "Medium", ...(offered.length === 1 ? { department: offered[0] } : {}), ...headerInit },
    initLines: start ? [{ item: start, required: init?.required ?? "" }] : undefined,
    data,
    header: [
      { k: "date", l: "Date", t: "date", req: true },
      { k: "requiredBy", l: "Required by", t: "date", req: true, hint: "When the department needs the goods in hand." },
      {
        k: "department",
        l: "Department",
        t: "select",
        req: true,
        opts: departments,
        readOnly: offered.length === 1,
        hint: offered.map((d) => `${d}: ${categoriesForDepartment(d).join(", ").toLowerCase()}`).join(" · "),
      },
      { k: "godown", l: "Deliver to", t: "select", req: true, opts: gds.map((g) => g.name) },
      { k: "priority", l: "Priority", t: "select", req: true, opts: ["Urgent", "Medium", "For Stock"] },
      { k: "remarks", l: "Remarks", t: "area", mic: true },
    ],
    line: [
      { k: "item", l: "Item", t: "select", req: true, optsBy: { by: "department", map: itemsBy } },
      { k: "stock", l: "In stock", t: "derived", calc: "requisitions.stockShort" },
      { k: "required", l: "Quantity", t: "num", req: true, min: 0.001, qtyUnit: { by: ["item"], map: unitOf } },
      { k: "unit", l: "Unit", t: "derived", calc: "requisitions.unit" },
      { k: "rule", l: "Goes to", t: "derived", calc: "requisitions.ruleShort" },
    ],
    lineLabel: "Item",
    lineLayout: "table",
    lineAdd: {
      field: "item",
      qty: "required",
      placeholder: "Add an item — type to search",
      pasteHint: "One item a row, its quantity last: \"Toluene, 200\" or copied straight from Excel.",
    },
  };
}

/** What the Create PO modal is handed: the choices once per list, the requirement's own figures per row. */
export type CreatePoChoices = {
  vendors: { name: string; terms: string | null }[];
  /** Supplier id → name, for the item's default vendor. Server-side only. */
  nameOf: Map<string, string>;
  godowns: string[];
  terms: string[];
  gstPercent: number;
  canCreate: boolean;
  /** Edit on Requirements: linking, creating or unlinking its PO. */
  canEdit: boolean;
  /** Where the Quotation manager is, for a person who holds it; null otherwise. */
  quoteManager: string | null;
};

/**
 * Another requirement Create PO can put on the same PO: every one this person
 * may create a PO for (`createPoReady`, the check saving makes too), with the
 * vendor it already has, if any — the dialog offers those with no vendor or
 * the one picked, and ticks the ones already given that vendor.
 */
export type PoCompanion = { id: string; reqNo: string | null; item: string; qty: string; unit: string; vendor: string | null; hasPrice: boolean; ratePaise: number | null };

/** What a requirement's record says down its left side — every fact, so it needs no Details tab. */
type ReqSummary = {
  qty: string;
  unit: string;
  inStock: string;
  requiredBy: string | null;
  late: string | null;
  team: string | null;
  deliverTo: string;
  priority: string | null;
  method: string;
  raisedBy: string;
  remarks: string | null;
};

/** "2 days late" — said beside a required-by date that has passed while the requirement is still open. */
export function lateWords(requiredBy: string | null, day: string, open: boolean): string | null {
  if (!open || !requiredBy || requiredBy >= day) return null;
  const n = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${requiredBy}T00:00:00Z`)) / 86_400_000);
  return n === 1 ? "1 day late" : `${n} days late`;
}

function flowPanel(
  v: ReqView,
  st: Stage,
  money: boolean,
  choices: CreatePoChoices,
  prices: Map<string, number | null>,
  companions: PoCompanion[],
  extra: { summary: ReqSummary; history: HistoryItem[]; shared: string | null; nextSub: string | null },
) {
  const route = poRouteOf({ rule: v.rule, method: v.method });
  const open = st.step >= 0 && !v.po && !v.legacy && !!v.r.rawMaterialId;
  const price = v.r.rawMaterialId ? (prices.get(v.r.rawMaterialId) ?? null) : null;
  const defaultVendor = v.preferredSupplierId ? (choices.nameOf.get(v.preferredSupplierId) ?? null) : null;
  const rateBp = choices.gstPercent * 100;
  const fig = poTotals([{ quantity: v.r.requiredQty, ratePaise: price ?? 0, gstBp: rateBp }], 0);
  return {
    kind: "purchaseFlow",
    /* The record IS this panel: it says every fact down its left side, so there is no Details tab. */
    whole: true,
    covers: ["reqNo", "method", "stage", "vendor", "po"],
    data: {
      id: v.r.id,
      steps: FLOW_STEPS,
      step: st.step,
      stage: st.stage,
      next: st.next,
      nextSub: extra.nextSub,
      summary: extra.summary,
      history: extra.history,
      /* What the summary does not already say. */
      facts: [
        ...(v.r.methodNote ? [{ l: "Buyer's note", v: v.r.methodNote }] : []),
        ...(v.r.cancelReason ? [{ l: "Cancelled because", v: v.r.cancelReason }] : []),
      ],
      po: v.po
        ? {
            name: v.po.name,
            fromQuotationManager: v.po.source === "quotation_manager",
            status: v.po.status,
            vendor: v.po.supplier,
            rate: money ? inrRate(v.po.ratePaise) : null,
            gst: `${v.po.gstBp / 100}%`,
            drums: v.po.drums,
            received: `${nf(v.po.received)} of ${nf(v.po.ordered)} ${v.r.unit}`,
            /* How far it has come, 0–1, for the bar under Received. */
            progress: v.po.ordered > 0 ? Math.min(1, v.po.received / v.po.ordered) : 0,
            shared: extra.shared,
            href: erpLink("purchaseOrders", { open: v.po.id }),
            canUnlink: choices.canEdit && v.po.source === "quotation_manager" && v.po.received === 0,
          }
        : null,
      entry:
        open && v.r.status !== "Cancelled" && choices.canEdit
          ? {
              link: route !== "create",
              /* Add to an existing PO-n (#1234): offered beside the PO number box, where Purchase orders is on the account. */
              addToPo: route !== "create" && choices.canCreate,
              quoteManager: route !== "create" ? choices.quoteManager : null,
              create:
                route !== "link"
                  ? {
                      why: choices.canCreate ? "" : "Purchase orders is not on your account",
                      item: v.item,
                      reqNo: v.r.reqNo ? requirementLabel(v.r.reqNo) : null,
                      qty: String(v.r.requiredQty),
                      unit: v.r.unit,
                      godown: v.godown,
                      requiredBy: v.r.requiredBy,
                      /* The supplier it already has, else the item's default. */
                      vendor: v.supplier ?? defaultVendor ?? "",
                      defaultVendor,
                      hasPrice: price != null,
                      ratePaise: money ? (price ?? 0) : null,
                      rate: money ? inrRate(price ?? 0) : null,
                      amountPaise: money ? fig.amountPaise : null,
                      gstPercent: choices.gstPercent,
                      vendors: choices.vendors,
                      godowns: choices.godowns,
                      terms: choices.terms,
                      money,
                      others: companions.filter((c) => c.id !== v.r.id),
                    }
                  : null,
            }
          : null,
    },
  };
}

/**
 * Cancels one requirement item with a reason — the ERP's own Cancel, for the
 * factory floor. The floor is offline-first and asks on its own screen, so it
 * does not carry the ERP's impact modal; every rule of the cancel still holds.
 */
export async function cancelRequirementItem(ctx: ErpContext, id: string, reason: string): Promise<Result<unknown>> {
  return cancelRequirement(ctx, id, { reason }, false);
}

/** The requirement's Cancel; `confirmed` says the ERP screen's impact confirmation must come with it. */
async function cancelRequirement(ctx: ErpContext, id: string, values: Record<string, string>, confirmed: boolean): Promise<Result<unknown>> {
  const reason = text(values.reason);
  if (!reason) return fieldErr("reason", "Say why it is cancelled");
  const [v] = await requirementViews({ ids: [id] });
  if (!v) return err("That requirement no longer exists.", "not_found");
  if (!requirementVisibleTo(ctx.department, v.r.department, v.r.createdById === ctx.user.id)) return err("That requirement belongs to another department.", "not_permitted");
  if (v.r.status === "Cancelled") return err("Already cancelled.", "conflict");
  if (v.po) return err(`It is on ${v.po.name} — cancel or send back the PO first.`, "conflict");
  if (v.r.status === "Received") return err("It has been received.", "conflict");
  if (confirmed) {
    const refusal = await confirmImpact("erp-requirement-cancel", id, readConfirmation(values));
    if (refusal) return refusal;
  }
  await db.update(erpRequisitions).set({ status: "Cancelled", cancelReason: reason, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpRequisitions.id, id));
  await erpAudit(ctx, "erp.requisition.cancel", "erp_requisition", id, { status: v.r.status }, { status: "Cancelled", reason });
  return okVoid("Requirement cancelled");
}

const requisitions: ScreenModule = {
  key: "requisitions",
  async load(ctx) {
    const [views, config, form, stock, sups, gds, terms, priceRows] = await Promise.all([
      requirementViews(),
      getConfig(),
      requisitionForm(ctx),
      presentQuantities(),
      db.select({ id: erpSuppliers.id, name: erpSuppliers.name, credit: erpSuppliers.creditDays }).from(erpSuppliers).where(eq(erpSuppliers.active, true)).orderBy(asc(erpSuppliers.name)),
      godownOptions(ctx, { lost: false }),
      refValues("paymentTerms"),
      db.select({ id: erpRawMaterials.id, p: erpRawMaterials.pricePaise }).from(erpRawMaterials),
    ]);
    /* What Create PO offers, read once for the list: the vendors, where to deliver, the terms, and each item's price in Raw materials. */
    const choices: CreatePoChoices = {
      vendors: sups.map((x) => ({ name: x.name, terms: x.credit ? `${x.credit} days credit` : null })),
      nameOf: new Map(sups.map((x) => [x.id, x.name])),
      godowns: gds.map((g) => g.name),
      terms,
      gstPercent: config["erp.purchase.poGstPercent"],
      canCreate: ctx.screens.has("purchaseOrders"),
      /* Linking, creating and unlinking a PO change the requirement: Edit on Requirements (`action-ticks.ts`). */
      canEdit: holdsTick(ctx, "requisitions", "edit"),
      quoteManager: ctx.screens.has("quoteManager") ? erpLink("quoteManager") : null,
    };
    const prices = new Map(priceRows.map((x) => [x.id, x.p == null ? null : Number(x.p)]));
    const money = ctx.powers.has("viewPurchaseMoney");
    const day = today();
    /* The requirements Create PO could put on one PO with any other — read once for the list. */
    const { createPoReady } = await import("./requirement-po");
    const companions: PoCompanion[] = views
      .filter((v) => createPoReady(ctx, v))
      .map((v) => {
        const price = prices.get(v.r.rawMaterialId!) ?? null;
        return { id: v.r.id, reqNo: v.r.reqNo ? requirementLabel(v.r.reqNo) : null, item: v.item, qty: String(v.r.requiredQty), unit: v.r.unit, vendor: v.supplier ?? null, hasPrice: price != null, ratePaise: money ? (price ?? 0) : null };
      });
    /* The ORDER is the list's priority (`fit-columns.ts`): what the design draws first, then what folds into the record. */
    const cols: ColSpec[] = [
      { k: "item", l: "Item", t: "b" },
      { k: "type", l: "Category", t: "s" },
      { k: "required", l: "Quantity", t: "n", uk: "unit" },
      { k: "present", l: "In stock", t: "n", uk: "unit", quiet: true, w: 120 },
      { k: "requiredBy", l: "Required by", t: "d", late: "late", w: 170 },
      { k: "method", l: "Method", t: "s" },
      { k: "vendor", l: "Supplier", t: "t" },
      { k: "stage", l: "Stage", t: "s" },
      { k: "po", l: "PO", t: "mono" },
      { k: "priority", l: "Priority", t: "s" },
      { k: "department", l: "Team", t: "t" },
      { k: "godown", l: "Godown", t: "t" },
      { k: "date", l: "Date", t: "d" },
      { k: "reqNo", l: "Requirement", t: "mono" },
      { k: "unit", l: "Unit", t: "t" },
      { k: "remarks", l: "Remarks", t: "t" },
    ];
    const visible = views.filter((v) => requirementVisibleTo(ctx.department, v.r.department, v.r.createdById === ctx.user.id));
    const stages = new Map(visible.map((v) => [v.r.id, stageOf(v)]));
    const poIds = [...new Set(visible.map((v) => v.po?.id).filter((x): x is string => !!x))];
    const [history, poMore] = await Promise.all([
      (await import("./requirement-history")).requirementHistory(visible, (v) => stages.get(v.r.id)!.stage),
      poIds.length
        ? (db.execute(sql`
            select p.id, p.delivery_date::text as "deliveryDate", g.name as godown, p.sent_via as "sentVia", p.sent_at as "sentAt",
                   (select s.channel from erp_po_shares s where s.po_id = p.id and s.status <> 'failed' order by s.created_at limit 1) as channel,
                   (select s.created_at from erp_po_shares s where s.po_id = p.id and s.status <> 'failed' order by s.created_at limit 1) as "sharedAt"
              from erp_purchase_orders p join erp_godowns g on g.id = p.godown_id
             where p.id in (${sql.join(poIds.map((x) => sql`${x}`), sql`, `)})
          `) as unknown as Promise<{ id: string; deliveryDate: string; godown: string; sentVia: string | null; sentAt: Date | null; channel: string | null; sharedAt: Date | null }[]>)
        : Promise.resolve([]),
    ]);
    const poInfo = new Map(poMore.map((p) => [p.id, p]));
    const CHANNEL: Record<string, string> = { whatsapp: "WhatsApp", email: "Email", link: "Link copied" };
    const out: ListRow[] = visible
      .slice()
      .reverse()
      .map((v) => {
        const st = stages.get(v.r.id)!;
        const r = v.r;
        const route = poRouteOf({ rule: v.rule, method: v.method });
        const live = st.step >= 0 && st.step < FLOW_STEPS.length;
        const toOrder = st.step >= 0 && !v.po && !v.legacy && !!r.rawMaterialId && r.status !== "Cancelled";
        const defaultVendor = v.preferredSupplierId ? (choices.nameOf.get(v.preferredSupplierId) ?? null) : null;
        const info = v.po ? poInfo.get(v.po.id) : undefined;
        /* The actions in the order the record's foot reads them right to left: Edit, Cancel requirement, Open the PO, then the next step. */
        const actions: ActionSpec[] = [];
        if (v.po) actions.push({ id: "openPo", l: `Open ${v.po.name}`, href: erpLink("purchaseOrders", { open: v.po.id }) });
        if (live && (!v.po || v.legacy))
          actions.push({
            id: "cancel",
            l: "Cancel requirement",
            prompt: { title: "Cancel this requirement", sub: `${v.item} · ${nf(r.requiredQty)} ${r.unit}`, submit: "Cancel requirement", fields: [{ k: "reason", l: "Reason", t: "area", req: true }] },
            impact: { kind: "erp-requirement-cancel", id: r.id },
          });
        else if (v.po && live) actions.push({ id: "cancel", l: "Cancel requirement", why: `It is on ${v.po.name} — cancel or send back the PO first` });
        /* Full edit at every stage (Nov 2026); the number, stage and PO are the system's. */
        actions.push({ id: "edit", l: "Edit", loadsForm: true });
        /* THE NEXT STEP, by the item's purchase rule: drawn as the row's button and the record's primary. Create PO and the PO number box are started IN the record (`opens`). */
        if (toOrder && route !== "link") actions.push({ id: "createPo", l: "Create PO", primary: true, opens: true, why: choices.canCreate ? "" : "Purchase orders is not on your account" });
        if (toOrder && route !== "create") actions.push({ id: "linkPo", l: "Link PO number", short: "Link PO no.", primary: route === "link", soft: true, opens: true });
        /* #1234: the other two ways a quotation item gets its PO — add it to an open PO-n, or go and buy it on the Quotation manager. */
        if (toOrder && route !== "create") actions.push({ id: "addToPo", l: "Add to an existing PO", opens: true, why: choices.canCreate ? "" : "Purchase orders is not on your account" });
        if (toOrder && route !== "create" && choices.quoteManager) actions.push({ id: "quoteManager", l: "Open Quotation manager", href: choices.quoteManager });
        if (v.po && RECEIVABLE_PO.includes(v.po.status))
          actions.push({
            id: "receive",
            l: "Receive goods",
            primary: true,
            loadsForm: true,
            on: { screen: "purchaseOrders", id: v.po.id },
            why: ctx.screens.has("purchaseOrders") && ctx.screens.has("inward") ? "" : "Goods receipt is not on your account",
          });
        const flags: string[] = [];
        if (r.requiredBy && r.requiredBy < day && live) flags.push("requiredOverdue");
        if (v.legacy) flags.push("noPo");
        const present = stock.present(r);
        const min = stock.min(r);
        const late = lateWords(r.requiredBy, day, live);
        const supplier = v.po ? v.po.supplier : route === "link" ? "on Quotation manager" : (v.supplier ?? defaultVendor);
        const nextSub = !v.po
          ? toOrder
            ? route === "link"
              ? `${r.requiredBy ? `Needed by ${fd(r.requiredBy)}` : "No required-by date"} at ${v.godown} · type the number below`
              : `${r.requiredBy ? `Needed by ${fd(r.requiredBy)}` : "No required-by date"} at ${v.godown}${supplier ? ` · ${supplier}` : ""}`
            : null
          : st.stage === "Waiting for goods"
            ? `Expected ${info ? fd(info.deliveryDate) : "—"} at ${info?.godown ?? v.godown} · nothing received yet`
            : st.stage === "Partly received"
              ? `${nf(v.po.received)} of ${nf(v.po.ordered)} ${r.unit} received · expected ${info ? fd(info.deliveryDate) : "—"}`
              : null;
        const shared = info?.sharedAt ? `${CHANNEL[info.channel ?? ""] ?? info.channel} · ${fd(calendarDate(new Date(info.sharedAt)))}` : info?.sentAt ? `${info.sentVia ?? "Sent"} · ${fd(calendarDate(new Date(info.sentAt)))}` : null;
        const summary: ReqSummary = {
          qty: nf(r.requiredQty),
          unit: r.unit,
          inStock: typeof present === "number" ? `${nf(present)} ${r.unit}${min != null ? ` · min ${nf(min)}` : ""}` : present,
          requiredBy: r.requiredBy ? fd(r.requiredBy) : null,
          late,
          team: r.department,
          deliverTo: v.godown,
          priority: r.priority,
          method: route === "link" ? "Quotation — bought on the Quotation manager" : route === "create" ? (v.rule === "buyer" ? "Direct purchase — the buyer's choice" : "Direct purchase — the item's rule") : "Buyer decision — create or link",
          raisedBy: `${v.by ?? "—"} · ${fd(calendarDate(r.createdAt))}`,
          remarks: r.remarks,
        };
        return {
          id: r.id,
          v: {
            reqNo: r.reqNo ? requirementLabel(r.reqNo) : null,
            date: r.reqDate,
            item: v.item,
            type: r.materialType,
            required: r.requiredQty,
            unit: r.unit,
            present,
            requiredBy: r.requiredBy,
            late,
            department: r.department,
            godown: v.godown,
            priority: r.priority,
            method: methodLabel(v.method ?? v.rule),
            stage: st.stage,
            bucket: requirementBucket(st.stage),
            vendor: supplier,
            po: v.po ? v.po.name : null,
            remarks: r.remarks,
          },
          flags,
          title: v.item,
          ref: r.reqNo ? requirementLabel(r.reqNo) : undefined,
          header: [`${nf(r.requiredQty)} ${r.unit}`, v.godown, r.department, v.po ? `on ${v.po.name} with ${v.po.supplier}` : null].filter(Boolean).join(" · "),
          actions,
          panel: flowPanel(v, st, money, choices, prices, companions, { summary, history: history.get(r.id) ?? [], shared, nextSub }),
          by: stampLine(v.by, r.createdAt),
        };
      });
    return {
      spec: {
        screen: "requisitions",
        cols,
        hidden: [],
        groups: ["reqNo"],
        groupHead: ["date", "department", "godown"],
        chips: "stage",
        /* Four sub-tabs over where each requirement is (`requirementBucket`), opening on the work waiting: To order. */
        subtabs: [
          { id: "toOrder", l: "To order", k: "bucket", in: ["toOrder"], hint: "Owed a PO: create it, or link the number the Quotation manager made" },
          { id: "onOrder", l: "On order", k: "bucket", in: ["onOrder"], hint: "On a PO, waiting for the goods at the gate" },
          { id: "received", l: "Received", k: "bucket", in: ["received"] },
          { id: "cancelled", l: "Cancelled", k: "bucket", in: ["cancelled"] },
        ],
        godownKey: "godown",
        /* Quantity is not summed: items mix kg, litres and pieces. */
        stats: [
          { l: "Items" },
          { l: "Requirements", kind: "distinct", k: "reqNo", missing: "without a number" },
          { l: "Urgent", where: { k: "priority", in: ["Urgent"] }, tone: "danger" },
          { l: "Past required by", where: { flag: "requiredOverdue" }, tone: "danger" },
        ],
        filters: ["item", "type", "department", "priority", "method", "vendor", "godown"],
        /* CREATE ONE PO: requirements of one supplier ticked together become one PO, every one a line — Create PO started on the first with the rest already on it. */
        bulk: [{ id: "createOnePo", l: "Create one PO", client: "startInRecord", fits: "createPo", same: ["vendor"] }],
        selectSum: [{ k: "vendor", l: "suppliers", one: "supplier", kind: "distinct" }],
        newForm: form,
        newLabel: "New requirement",
        noDataLine: "No purchase requirements yet.",
      },
      rows: out,
    };
  },
  formLoaders: {
    edit: async (ctx, id) => {
      const [v] = await requirementViews({ ids: [id] });
      return v ? requisitionForm(ctx, undefined, v) : null;
    },
  },
  forms: {
    async new(ctx, h, lines) {
      return raiseRequirement(ctx, h, lines ?? []);
    },
    async edit(ctx, h, _l, id) {
      return saveRequirement(ctx, h, id);
    },
  },
  actions: {
    /* The PO, by the item's purchase rule (`requirement-po.ts`): link the Quotation manager's number, or create one at the item's price. */
    async linkPo(ctx, id, values) {
      return (await import("./requirement-po")).linkRequirementPo(ctx, id, values.poNo ?? "");
    },
    async unlinkPo(ctx, id, values) {
      return (await import("./requirement-po")).unlinkRequirementPo(ctx, id, readConfirmation(values));
    },
    async createPo(ctx, id, values) {
      return (await import("./requirement-po")).createRequirementPo(ctx, id, values);
    },
    /* #1234: a quotation (or buyer-decides) item onto an open plain PO-n, picked from the list the panel reads. */
    async addToPo(ctx, id, values) {
      return (await import("./requirement-po")).addRequirementToPo(ctx, id, text(values.poId) ?? "");
    },
    async decide(ctx, id, values) {
      if (!ctx.powers.has("purchaseBuyer")) return err("Only the buyer decides how a requirement is bought.", "not_permitted");
      const m = methodByLabel(text(values.method));
      if (m !== "direct" && m !== "quotation") return fieldErr("method", "Choose direct purchase or quotation");
      const [v] = await requirementViews({ ids: [id] });
      if (!v) return err("That requirement no longer exists.", "not_found");
      if (stageOf(v).stage !== "Create or link PO") return err("This requirement's method is already decided.", "conflict");
      const preset = m === "direct" && v.preferredSupplierId ? v.preferredSupplierId : null;
      await db
        .update(erpRequisitions)
        .set({
          method: m,
          methodDecidedById: ctx.user.id,
          methodDecidedAt: new Date(),
          methodNote: text(values.note),
          ...(preset ? { supplierId: preset, vendorSelectedAt: new Date(), vendorSelectedById: ctx.user.id } : {}),
          updatedAt: new Date(),
          updatedById: ctx.user.id,
        })
        .where(eq(erpRequisitions.id, id));
      await erpAudit(ctx, "erp.requisition.decideMethod", "erp_requisition", id, null, { method: m, note: text(values.note) });
      return okVoid(m === "direct" ? `Direct purchase${preset ? " · the item's default supplier is offered" : ""} · create the PO next` : "Quotation · buy it on the Quotation manager, then link its PO number here");
    },
    async vendor(ctx, id, values) {
      const [sup] = await db.select().from(erpSuppliers).where(and(eq(erpSuppliers.name, text(values.vendor) ?? ""), eq(erpSuppliers.active, true)));
      if (!sup) return fieldErr("vendor", "Pick an active supplier.");
      const [v] = await requirementViews({ ids: [id] });
      if (!v) return err("That requirement no longer exists.", "not_found");
      if (v.r.status === "Cancelled") return err("This requirement is cancelled.", "conflict");
      if (v.po) return err(`It is on ${v.po.name} — the supplier is the PO's now.`, "conflict");
      if (v.method !== "direct") return err("Only a direct purchase has its supplier picked; a quotation item's supplier comes with the Quotation manager's PO.", "rule_violation");
      await db
        .update(erpRequisitions)
        .set({ method: "direct", supplierId: sup.id, vendorSelectedAt: new Date(), vendorSelectedById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(eq(erpRequisitions.id, id));
      await erpAudit(ctx, "erp.requisition.selectVendor", "erp_requisition", id, { supplierId: v.r.supplierId }, { supplierId: sup.id });
      return okVoid(`${sup.name} is the supplier · create the PO next`);
    },
    /* The person saw what cancelling it leaves behind — the counts and quotations it opened (`erp-requirement-cancel`). */
    async cancel(ctx, id, values) {
      return cancelRequirement(ctx, id, values, true);
    },
  },
};

async function saveRequirement(ctx: ErpContext, h: Record<string, string>, id?: string): Promise<Result<unknown>> {
  const godownId = await godownIdByName(text(h.godown));
  if (!godownId) return fieldErr("godown", "Godown is required");
  const requiredBy = text(h.requiredBy);
  if (!requiredBy) return fieldErr("requiredBy", "Required by is required");
  const date = text(h.date) ?? today();
  if (requiredBy < date) return fieldErr("requiredBy", "Required by cannot be before the requirement's date");
  const department = text(h.department);
  if (!department) return fieldErr("department", "Department is required");
  const qty = num(h.required);
  if (qty == null || qty <= 0) return fieldErr("required", qty != null && qty < 0 ? "Quantity cannot be below 0." : "Quantity is required");
  const priority = text(h.priority) ?? "Medium";
  if (!["Urgent", "Medium", "For Stock"].includes(priority)) return fieldErr("priority", "Priority is required");
  if (id) {
    const [v] = await requirementViews({ ids: [id] });
    if (!v) return err("That requirement no longer exists.", "not_found");
    /* FULL EDIT (Nov 2026), at every stage. The item too: on a PO, that PO line's item follows, and so does
       anything received on it (`retargetReceipt`, which renumbers the lots and refuses one already in use). */
    if (!requirementVisibleTo(ctx.department, v.r.department, v.r.createdById === ctx.user.id)) return err("That requirement belongs to another department.", "not_permitted");
    let mat: Awaited<ReturnType<typeof materials>>[number] | undefined;
    const pick = text(h.item);
    if (!v.r.productId && pick && pick !== v.item) {
      const mats = await materials();
      const named = itemPickLabels(mats).get(pick);
      mat = named ? mats.find((m) => m.name === named.name && m.materialType === named.type) : undefined;
      if (!mat) return fieldErr("item", `"${pick}" is not an active item`);
      if (mat.id === v.r.rawMaterialId) mat = undefined;
    }
    /* An older requirement may keep the label it was raised under; moving it is held to the four. */
    const kept = department === v.r.department;
    const refusedEdit = kept && !mat ? null : requirementRefusal(ctx.department, department, mat?.materialType ?? v.itemType);
    /* A label it already carries is not held against it; only the new item's category is asked about. */
    if (refusedEdit && !(kept && refusedEdit.field === "department")) return fieldErr(refusedEdit.field === "type" ? "item" : refusedEdit.field, refusedEdit.message);
    const values = {
      reqDate: date,
      requiredBy,
      department,
      godownId,
      requiredQty: qty,
      priority,
      remarks: text(h.remarks),
      ...(mat
        ? {
            materialType: mat.materialType,
            rawMaterialId: mat.id,
            unit: purchaseUnit(mat.unit, mat.materialType),
            /* Not yet on a PO, the new item's rule decides how it is bought; on one, the PO already did. */
            ...(v.po ? {} : { purchaseRule: mat.purchaseMethod as PurchaseMethod, method: mat.purchaseMethod === "buyer" ? null : (mat.purchaseMethod as "direct" | "quotation") }),
          }
        : {}),
      updatedAt: new Date(),
      updatedById: ctx.user.id,
    };
    const lineId = v.po?.lineId;
    const res = await inTx(async (tx) => {
      await tx.update(erpRequisitions).set(values).where(eq(erpRequisitions.id, id));
      if (mat && lineId) {
        await tx.update(erpPoLines).set({ rawMaterialId: mat.id, unit: purchaseUnit(mat.unit, mat.materialType) }).where(eq(erpPoLines.id, lineId));
        const { retargetReceipt } = await import("./purchase");
        const inward = await tx.select({ id: erpInward.id }).from(erpInward).where(eq(erpInward.poLineId, lineId));
        const manual = await tx.select({ id: erpPurchases.id }).from(erpPurchases).where(and(eq(erpPurchases.poLineId, lineId), eq(erpPurchases.source, "manual")));
        for (const r of inward) await retargetReceipt(tx, ctx, { inwardId: r.id }, { poLineId: lineId });
        for (const r of manual) await retargetReceipt(tx, ctx, { purchaseId: r.id }, { poLineId: lineId });
        if (v.po) await tx.update(erpPurchaseOrders).set({ revision: sql`${erpPurchaseOrders.revision} + 1`, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpPurchaseOrders.id, v.po.id));
      }
      return okVoid(mat ? `Requirement saved · item is now ${mat.name}${v.po ? ` on ${v.po.name} too` : ""}` : "Requirement saved");
    });
    if (res.ok) await erpAudit(ctx, "erp.requisition.edit", "erp_requisition", id, v.r, values);
    return res;
  }
  return err("A new requirement is raised with its items.", "validation");
}

/** The requirement's own answers, shared by every item raised on it. */
function requirementHeader(h: Record<string, string>): Result<{ date: string; requiredBy: string; department: string; priority: string; remarks: string | null }> {
  const requiredBy = text(h.requiredBy);
  if (!requiredBy) return fieldErr("requiredBy", "Required by is required");
  const date = text(h.date) ?? today();
  if (requiredBy < date) return fieldErr("requiredBy", "Required by cannot be before the requirement's date");
  const department = text(h.department);
  if (!department) return fieldErr("department", "Department is required");
  const priority = text(h.priority) ?? "Medium";
  if (!["Urgent", "Medium", "For Stock"].includes(priority)) return fieldErr("priority", "Priority is required");
  return ok({ date, requiredBy, department, priority, remarks: text(h.remarks) });
}

/**
 * RAISE A REQUIREMENT: one number, every item the department needs. Each item
 * is its own row — its method, quotations, vendor and PO line are decided per
 * item — and all of them are written in ONE transaction under one requirement
 * number, so a requirement is never half raised. Every line is checked before
 * anything is written, and a refusal names the line it is about.
 *
 * A header that names one item itself (`type`, `item`, `required`) and sends
 * no lines is a requirement of one item — the shape every caller used before a
 * requirement could carry several.
 */
async function raiseRequirement(ctx: ErpContext, h: Record<string, string>, rawLines: Record<string, string>[]): Promise<Result<unknown>> {
  const res = await raiseRequirementWith(ctx, h, rawLines);
  return res.ok ? okVoid(res.message) : res;
}

/** One item of a requirement just raised, and what the count raised with it found. */
export type RaisedItem = {
  id: string;
  rawMaterialId: string;
  item: string;
  qty: number;
  unit: string;
  rule: PurchaseMethod;
  /** The count the raiser made with it: matched, a red flag, or not recorded (a recount of that shelf was already open). Null: none was sent. */
  count: { id: string; countNo: number; verdict: "matched" | "flagged" | "skipped" } | null;
};

/**
 * Raises a requirement. Nothing is counted for it and nothing waits on a
 * count: the next step is the purchase method.
 *
 * `counts` is only for a factory phone on an APK from before the count came
 * out of the flow, which still makes its in-charge count every item first. A
 * figure somebody counted is evidence, so it is still recorded as a stock
 * check of that shelf (`writeCounted`, the same judgement Stock accuracy uses)
 * and a difference still tells stock control — but it holds nothing. A
 * current phone sends none.
 *
 * A line may name its item by label (`item`, the ERP form) or by raw material
 * id (`rawMaterialId`, the factory phone).
 */
export async function raiseRequirementWith(
  ctx: ErpContext,
  h: Record<string, string>,
  rawLines: Record<string, string>[],
  counts?: Map<string, number>,
): Promise<Result<{ reqNo: number; items: RaisedItem[] }>> {
  const godownId = await godownIdByName(text(h.godown));
  if (!godownId) return fieldErr("godown", "Godown is required");
  const head = requirementHeader(h);
  if (!head.ok) return head;
  const { date, requiredBy, department, priority, remarks } = head.data;

  const single = !rawLines.some((l) => text(l.item) || text(l.rawMaterialId) || text(l.required)) && (text(h.item) || text(h.type));
  const lines: Record<string, string>[] = single
    ? [{ item: text(h.item) ?? "", required: h.required ?? "", type: text(h.type) ?? "" }]
    : rawLines.filter((l) => text(l.item) || text(l.rawMaterialId) || text(l.required));
  if (!lines.length) return err("Add at least one item to the requirement.", "validation");
  const cap = 500;
  if (lines.length > cap) return err(`A requirement carries at most ${cap} items — split this one in two.`, "validation");

  const [mats, categories] = await Promise.all([materials(), refValues("materialType")]);
  const labels = itemPickLabels(mats);
  const byKey = new Map(mats.map((m) => [`${m.materialType}|${m.name}`, m]));
  /* A line's field, as the form knows it: `item` on a single-item header, `l3.item` on line 4. */
  const at = (i: number, k: string) => (single ? (k === "required" ? "required" : k) : `l${i}.${k}`);
  const seen = new Map<string, number>();
  const items: { m: typeof mats[number]; qty: number }[] = [];
  const byId = new Map(mats.map((m) => [m.id, m]));
  for (const [i, l] of lines.entries()) {
    const idPick = text(l.rawMaterialId);
    if (idPick) {
      const m = byId.get(idPick);
      if (!m) return fieldErr(at(i, "item"), "That item is no longer active");
      const refused = requirementRefusal(ctx.department, department, m.materialType);
      if (refused) return fieldErr(at(i, "item"), refused.message);
      const qty = num(l.required);
      if (qty == null || qty <= 0) return fieldErr(at(i, "required"), qty != null && qty < 0 ? "Quantity cannot be below 0." : "Quantity is required");
      if (seen.has(m.id)) return fieldErr(at(i, "item"), `Already on line ${seen.get(m.id)! + 1} — change that line's quantity instead`);
      seen.set(m.id, i);
      items.push({ m, qty });
      continue;
    }
    const pick = text(l.item);
    if (!pick) return fieldErr(at(i, "item"), "Item is required");
    /* Finished goods are made, not bought: only the item master's categories may be asked for. */
    const type = "type" in l && l.type ? l.type : labels.get(pick)?.type;
    if (single && (!type || !categories.includes(type))) return fieldErr("type", "Category is required");
    const name = labels.get(pick)?.name ?? pick;
    const m = type ? byKey.get(`${type}|${name}`) : undefined;
    if (!m) return fieldErr(at(i, "item"), single ? "Pick an item of this category" : `"${pick}" is not an active item`);
    const refused = requirementRefusal(ctx.department, department, m.materialType);
    if (refused) return fieldErr(refused.field === "type" && !single ? at(i, "item") : refused.field, refused.message);
    const qty = num(l.required);
    if (qty == null || qty <= 0) return fieldErr(at(i, "required"), qty != null && qty < 0 ? "Quantity cannot be below 0." : "Quantity is required");
    if (seen.has(m.id)) return fieldErr(at(i, "item"), `Already on line ${seen.get(m.id)! + 1} — change that line's quantity instead`);
    seen.set(m.id, i);
    items.push({ m, qty });
  }

  const raisedItems: RaisedItem[] = [];
  /* Red flags found by the raiser's counts, told to stock control once the requirement is saved. */
  const alarms: Parameters<typeof notifyStockFlag>[0][] = [];
  const reqNo = await db.transaction(async (tx) => {
    const n = await nextNumber(tx, "requirement");
    const raised: { id: string; rawMaterialId: string; godownId: string; label: string }[] = [];
    for (const { m, qty } of items) {
      const reqId = erpId("req");
      raised.push({ id: reqId, rawMaterialId: m.id, godownId, label: requirementLabel(n) });
      /* CHECK PURCHASE RULE: copied onto the item now, so changing the rule later never re-routes it. */
      const rule = m.purchaseMethod as PurchaseMethod;
      const preset = rule === "direct" && m.preferredSupplierId ? m.preferredSupplierId : null;
      await tx.insert(erpRequisitions).values({
        id: reqId,
        reqNo: n,
        reqDate: date,
        requiredBy,
        department,
        godownId,
        materialType: m.materialType,
        rawMaterialId: m.id,
        unit: purchaseUnit(m.unit, m.materialType),
        requiredQty: qty,
        priority,
        remarks,
        purchaseRule: rule,
        method: rule === "buyer" ? null : rule,
        ...(preset ? { supplierId: preset, vendorSelectedAt: new Date(), vendorSelectedById: ctx.user.id } : {}),
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
    }
    for (const [i, r] of raised.entries()) {
      const { m, qty } = items[i];
      const counted = counts?.get(m.id);
      let count: RaisedItem["count"] = null;
      if (counted != null) {
        const c = await openCount(tx, { kind: "reorder", rawMaterialId: m.id, godownId, requisitionId: r.id, reason: `Before purchase — ${r.label}`, byId: ctx.user.id });
        const [row] = (await tx.execute(sql`select id, raw_material_id, godown_id, recount_of_id from erp_stock_counts where id = ${c.id} for update`)) as unknown as {
          id: string; raw_material_id: string; godown_id: string; recount_of_id: string | null;
        }[];
        /* A recount already open on the shelf is somebody else's to make: it is left for them. */
        if (row.recount_of_id) count = { id: c.id, countNo: c.countNo, verdict: "skipped" };
        else {
          const w = await writeCounted(tx, ctx.user.id, row, counted, { note: `Counted with ${r.label}` });
          count = { id: c.id, countNo: c.countNo, verdict: w.status === "matched" ? "matched" : "flagged" };
          if (w.status === "flagged")
            alarms.push({ countId: c.id, countNo: c.countNo, item: m.name, godown: w.facts.godown, counted, book: w.j.reconciled, difference: w.j.difference, unit: w.facts.unit, requirementId: r.id, byId: ctx.user.id });
        }
      }
      raisedItems.push({ id: r.id, rawMaterialId: m.id, item: m.name, qty, unit: purchaseUnit(m.unit, m.materialType), rule: m.purchaseMethod as PurchaseMethod, count });
    }
    return n;
  });
  /* A RED FLAG IS TOLD, as a count on Stock accuracy tells it; it never fails the requirement. */
  for (const a of alarms) await notifyStockFlag(a);
  await erpAudit(ctx, "erp.requisition.create", "erp_requisition", requirementLabel(reqNo), null, {
    reqNo,
    items: items.map(({ m, qty }) => ({ item: m.name, qty, rule: m.purchaseMethod })),
    priority,
  });
  if (items.length === 1) {
    const { m, qty } = items[0];
    const rule = m.purchaseMethod as PurchaseMethod;
    const next =
      rule === "buyer"
        ? "the buyer decides how it is bought"
        : rule === "quotation"
          ? "buy it on the Quotation manager, then link its PO number"
          : m.preferredSupplierId
            ? "direct purchase from the item's default supplier — create the PO next"
            : "direct purchase — create the PO next";
    return ok(
      { reqNo, items: raisedItems },
      `${requirementLabel(reqNo)} raised · ${m.name} · ${nf(qty)} ${purchaseUnit(m.unit, m.materialType)} · ${next}`,
    );
  }
  const count = (r: string) => items.filter((x) => x.m.purchaseMethod === r).length;
  const split = [
    count("direct") ? `${count("direct")} direct` : "",
    count("quotation") ? `${count("quotation")} by quotation` : "",
    count("buyer") ? `${count("buyer")} for the buyer` : "",
  ].filter(Boolean);
  return ok({ reqNo, items: raisedItems }, `${requirementLabel(reqNo)} raised · ${items.length} items · ${split.join(" · ")}`);
}

/* ===================================================== requirement labels */

function reqLabel(v: ReqView): string {
  return `${v.item} · ${nf(v.r.requiredQty)} ${v.r.unit} · ${v.godown} (${fd(v.r.reqDate)})`;
}

/** Stable, unique labels for requirements — the forms pick by label and the server reads the same map back. */
function labelled(views: ReqView[]): Map<string, ReqView> {
  const out = new Map<string, ReqView>();
  for (const v of views) {
    let l = reqLabel(v);
    for (let i = 2; out.has(l); i++) l = `${reqLabel(v)} #${i}`;
    out.set(l, v);
  }
  return out;
}

/* ======================================================== purchase orders */

/** Everything the PO form needs: requirements ready for a PO (or already on the one being edited), by vendor. */
async function poFormData(editingPoId?: string) {
  const views = await requirementViews();
  const eligible = views.filter((v) => stageOf(v).readyForPo || (editingPoId && v.po?.id === editingPoId));
  return { eligible, map: labelled(eligible) };
}

export async function purchaseOrderForm(ctx: ErpContext, opts: { supplierId?: string; focus?: string; poId?: string } = {}): Promise<FormSpec | null> {
  const [{ map }, gds, sups, terms] = await Promise.all([
    poFormData(opts.poId),
    godownOptions(ctx, { lost: false }),
    db.select().from(erpSuppliers).orderBy(asc(erpSuppliers.name)),
    refValues("paymentTerms"),
  ]);
  const supById = new Map(sups.map((s) => [s.id, s]));
  const byVendor: Record<string, string[]> = {};
  const qtyOf: Record<string, string> = {};
  const rateOf: Record<string, string> = {};
  const gstOf: Record<string, string> = {};
  const itemOf: Record<string, string> = {};
  const unitOf: Record<string, string> = {};
  /* Editing, the PO's own items go with whichever supplier it is moved to, and any supplier may be picked. */
  const own = (v: ReqView) => !!opts.poId && v.po?.id === opts.poId;
  const active = sups.filter((s) => s.active);
  map.forEach((v, l) => {
    const vendor = supById.get(v.r.supplierId ?? "")?.name;
    if (own(v)) {
      for (const s of active) if (!(byVendor[s.name] ??= []).includes(l)) byVendor[s.name].push(l);
      if (vendor && !(byVendor[vendor] ??= []).includes(l)) byVendor[vendor].push(l);
    } else if (vendor) (byVendor[vendor] ??= []).push(l);
    else return;
    qtyOf[l] = String(v.r.requiredQty);
    itemOf[l] = v.item;
    unitOf[l] = v.r.unit;
    gstOf[l] = "18";
  });
  let po: PoView | undefined;
  if (opts.poId) {
    [po] = await purchaseOrderViews({ ids: [opts.poId] });
    if (!po) return null;
  }
  const vendorId = po?.po.supplierId ?? opts.supplierId;
  const vendor = vendorId ? supById.get(vendorId) : undefined;
  const focus = opts.focus ? [...map].find(([, v]) => v.r.id === opts.focus) : undefined;
  const labelOfReq = new Map([...map].map(([l, v]) => [v.r.id, l]));
  const initLines = po
    ? po.lines.map((l) => ({
        requirement: labelOfReq.get(l.requisitionId) ?? "",
        qty: String(l.quantity),
        rate: rupeesField(l.ratePaise),
        gst: String(l.gstBp / 100),
      }))
    : vendor
      ? (byVendor[vendor.name] ?? []).map((l) => ({ requirement: l, qty: qtyOf[l], rate: rateOf[l] ?? "", gst: gstOf[l] ?? "18" }))
      : undefined;
  const firstReq = focus?.[1] ?? (vendor ? map.get((byVendor[vendor.name] ?? [])[0] ?? "") : undefined);
  const vendorTerms = vendor?.creditDays ? `${vendor.creditDays} days credit` : null;
  const term = po?.po.paymentTerms ?? vendorTerms ?? "";
  const deliveryInit = po?.po.deliveryDate ?? firstReq?.r.requiredBy ?? "";
  const vendors = Object.keys(byVendor).sort();
  if (vendor && !vendors.includes(vendor.name)) vendors.push(vendor.name);
  return {
    screen: "purchaseOrders",
    id: po ? "edit" : "new",
    recordId: po?.po.id,
    title: po ? `Edit ${poName(po.po)}` : "New purchase order",
    sub: po
      ? ["Sent", "Partly received", "Received", "Closed"].includes(po.po.status)
        ? "Already with the supplier: saving makes a new revision — share it again so they have it. A new supplier moves what was received too."
        : "Everything here can change. The PO number and status are the system's."
      : "No approval: the PO is ready to share with the supplier and receive against as soon as it is saved.",
    submit: po ? "Save PO" : "Create PO",
    lineLabel: "Item",
    init: {
      date: po?.po.poDate ?? today(),
      vendor: vendor?.name ?? "",
      deliverTo: po?.godown ?? firstReq?.godown ?? ctx.workingGodown?.name ?? "",
      deliveryDate: deliveryInit,
      terms: term,
      freight: po ? rupeesField(po.po.freightPaise) : "",
      remarks: po?.po.remarks ?? "",
      poNo: po ? poName(po.po) : "",
    },
    initLines,
    data: { itemOf, unitOf },
    header: [
      { k: "po", l: "PO number", t: "derived", calc: "purchaseOrders.number" },
      { k: "date", l: "PO date", t: "date", req: true },
      {
        k: "vendor",
        l: "Supplier",
        t: "select",
        req: true,
        opts: vendors,
        readOnly: !!vendor && !po,
        hint: vendors.length ? undefined : "No requirement is ready for a PO. A requirement is ready once its supplier is chosen.",
      },
      { k: "deliverTo", l: "Deliver to", t: "select", req: true, opts: gds.map((g) => g.name) },
      { k: "deliveryDate", l: "Delivery date", t: "date", req: true },
      { k: "terms", l: "Payment terms", t: "select", req: true, opts: term && !terms.includes(term) ? [...terms, term] : terms },
      { k: "freight", l: "Freight (₹)", t: "num", min: 0, hint: "Freight on the whole PO, beyond the items. Blank when delivery is free." },
      { k: "remarks", l: "Remarks for the supplier", t: "area", mic: true },
    ],
    line: [
      { k: "requirement", l: "Requirement", t: "select", req: true, optsBy: { by: "vendor", map: byVendor } },
      { k: "item", l: "Item", t: "derived", calc: "purchaseOrders.item" },
      { k: "qty", l: "Quantity", t: "num", req: true, min: 0.001, fillBy: { by: ["requirement"], map: qtyOf }, qtyUnit: { by: ["requirement"], map: unitOf } },
      { k: "unit", l: "Unit", t: "derived", calc: "purchaseOrders.unit" },
      { k: "rate", l: "Rate per unit (₹)", t: "num", req: true, min: 0.01, fillBy: { by: ["requirement"], map: rateOf } },
      { k: "gst", l: "GST %", t: "num", req: true, min: 0, max: 100, def: "18", fillBy: { by: ["requirement"], map: gstOf } },
      { k: "amount", l: "Line total", t: "derived", calc: "purchaseOrders.amount" },
    ],
  };
}

async function savePurchaseOrder(ctx: ErpContext, h: Record<string, string>, lines: Record<string, string>[], poId?: string): Promise<Result<unknown>> {
  if (!ctx.powers.has("viewPurchaseMoney")) return err(`${MONEY_WHY}.`, "not_permitted");
  const [vendor] = await db.select().from(erpSuppliers).where(eq(erpSuppliers.name, text(h.vendor) ?? ""));
  if (!vendor) return fieldErr("vendor", "Supplier is required");
  const godownId = await godownIdByName(text(h.deliverTo));
  if (!godownId) return fieldErr("deliverTo", "Deliver to is required");
  const date = text(h.date) ?? today();
  const deliveryDate = text(h.deliveryDate);
  if (!deliveryDate) return fieldErr("deliveryDate", "Delivery date is required");
  if (deliveryDate < date) return fieldErr("deliveryDate", "Delivery cannot be before the PO date");
  const terms = text(h.terms);
  if (!terms) return fieldErr("terms", "Payment terms are required");
  const freight = paise(h.freight) ?? 0;
  if (freight < 0) return fieldErr("freight", "Freight cannot be below 0.");
  if (!lines.length) return err("Add at least one item.");
  const { map } = await poFormData(poId);
  const parsed: { v: ReqView; qty: number; rate: number; gstBp: number }[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const v = map.get(text(l.requirement) ?? "");
    if (!v) return fieldErr(`l${i}.requirement`, "Pick a requirement ready for a PO");
    if (seen.has(v.r.id)) return fieldErr(`l${i}.requirement`, "This requirement is already on the PO");
    seen.add(v.r.id);
    /* An item already on this PO follows the PO to a new supplier; one being added must be that supplier's. */
    if (v.r.supplierId !== vendor.id && !(poId && v.po?.id === poId)) return fieldErr(`l${i}.requirement`, `This requirement's supplier is not ${vendor.name}`);
    const qty = num(l.qty);
    if (qty == null || qty <= 0) return fieldErr(`l${i}.qty`, qty != null && qty < 0 ? "Quantity cannot be below 0." : "Quantity is required");
    const rate = paise(l.rate);
    if (rate == null || rate <= 0) return fieldErr(`l${i}.rate`, "Rate is required");
    const gst = num(l.gst);
    if (gst == null || gst < 0 || gst > 100) return fieldErr(`l${i}.gst`, "GST % is required");
    parsed.push({ v, qty, rate, gstBp: Math.round(gst * 100) });
  }
  let number = 0;
  const id = poId ?? erpId("po");
  const res = await inTx(async (tx) => {
    /* Lock the requirements, then ask again inside the transaction: two POs raised at once must not both take one. */
    await tx.execute(sql`select id from erp_requisitions where id in (${sql.join(parsed.map((p) => sql`${p.v.r.id}`), sql`, `)}) for update`);
    const taken = (await tx.execute(sql`
      select l.requisition_id as req, o.po_number as n from erp_po_lines l join erp_purchase_orders o on o.id = l.po_id
       where l.requisition_id in (${sql.join(parsed.map((p) => sql`${p.v.r.id}`), sql`, `)})
         and o.status in (${sql.join(LIVE_PO.map((s) => sql`${s}`), sql`, `)}) and o.id <> ${id}
    `)) as unknown as { req: string; n: number }[];
    if (taken.length) {
      const i = parsed.findIndex((p) => p.v.r.id === taken[0].req);
      refuse(fieldErr(`l${i}.requirement`, `Already on ${poLabel(taken[0].n)}`));
    }
    const cancelled = (await tx.select({ id: erpRequisitions.id }).from(erpRequisitions).where(and(inArray(erpRequisitions.id, parsed.map((p) => p.v.r.id)), eq(erpRequisitions.status, "Cancelled"))));
    if (cancelled.length) refuse(err("A requirement on this PO was cancelled meanwhile.", "conflict"));
    const header = { poDate: date, supplierId: vendor.id, godownId, deliveryDate, paymentTerms: terms, freightPaise: freight, remarks: text(h.remarks), updatedAt: new Date(), updatedById: ctx.user.id };
    if (poId) {
      /* FULL EDIT (Nov 2026), at every stage but Cancelled. Lines are kept by their requirement and changed in
         place, because what was received names the line; a line goods arrived on is not taken off — void those
         receipts first. A new supplier carries everything received onto it, lot numbers included. */
      const [before] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, poId)).for("update");
      if (!before) return refuse(err("That PO no longer exists.", "not_found"));
      if (before.status === "Cancelled") refuse(err(`${poName(before)} is cancelled.`, "conflict"));
      number = before.poNumber;
      const got = await receivedByLine(tx);
      const had = await tx.select().from(erpPoLines).where(eq(erpPoLines.poId, poId));
      const keep = new Set(parsed.map((p) => p.v.r.id));
      const dropped = had.filter((l) => !keep.has(l.requisitionId));
      const stuck = dropped.find((l) => (got.get(l.id) ?? 0) > 0);
      if (stuck) {
        refuse(err(`Goods were received on ${poName(before)} against an item being taken off. Void those goods receipt lines first, then remove it.`, "rule_violation"));
      }
      const withCorrections = dropped.length
        ? await tx.select({ id: erpPoCorrections.poLineId }).from(erpPoCorrections).where(inArray(erpPoCorrections.poLineId, dropped.map((l) => l.id)))
        : [];
      if (withCorrections.length) refuse(err(`An item being taken off ${poName(before)} has gate corrections on it. Leave it on the PO.`, "rule_violation"));
      const revised = ["Sent", "Partly received", "Received", "Closed"].includes(before.status);
      await tx
        .update(erpPurchaseOrders)
        .set({ ...header, ...(revised ? { revision: sql`${erpPurchaseOrders.revision} + 1` } : {}) })
        .where(eq(erpPurchaseOrders.id, poId));
      if (dropped.length) {
        await tx.delete(erpPoLines).where(inArray(erpPoLines.id, dropped.map((l) => l.id)));
        /* Off the PO, a requirement waits for one again. */
        await tx.update(erpRequisitions).set({ status: "Pending", updatedAt: new Date() }).where(inArray(erpRequisitions.id, dropped.map((l) => l.requisitionId)));
      }
      /* The PO's items belong to its supplier: a requirement moved with it says so. */
      await tx
        .update(erpRequisitions)
        .set({ supplierId: vendor.id, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(and(inArray(erpRequisitions.id, [...keep]), sql`${erpRequisitions.supplierId} is distinct from ${vendor.id}`));
      const byReq = new Map(had.map((l) => [l.requisitionId, l]));
      let i = 0;
      for (const p of parsed) {
        const line = byReq.get(p.v.r.id);
        const values = { quantity: p.qty, ratePaise: p.rate, gstBp: p.gstBp, sortOrder: i++ };
        if (line) await tx.update(erpPoLines).set(values).where(eq(erpPoLines.id, line.id));
        else await tx.insert(erpPoLines).values({ id: erpId("pol"), poId, requisitionId: p.v.r.id, rawMaterialId: p.v.r.rawMaterialId!, unit: p.v.r.unit, ...values });
      }
      if (before.supplierId !== vendor.id) {
        const { retargetReceipt } = await import("./purchase");
        const lineIds = had.filter((l) => keep.has(l.requisitionId)).map((l) => l.id);
        if (lineIds.length) {
          const inward = await tx.select({ id: erpInward.id, line: erpInward.poLineId }).from(erpInward).where(inArray(erpInward.poLineId, lineIds));
          const manual = await tx
            .select({ id: erpPurchases.id, line: erpPurchases.poLineId })
            .from(erpPurchases)
            .where(and(inArray(erpPurchases.poLineId, lineIds), eq(erpPurchases.source, "manual")));
          for (const r of inward) await retargetReceipt(tx, ctx, { inwardId: r.id }, { poLineId: r.line!, supplierId: vendor.id });
          for (const r of manual) await retargetReceipt(tx, ctx, { purchaseId: r.id }, { poLineId: r.line!, supplierId: vendor.id });
        }
      }
      await refreshPurchaseOrder(tx, id);
      const t = poTotals(parsed.map((p) => ({ quantity: p.qty, ratePaise: p.rate, gstBp: p.gstBp })), freight);
      return ok({ id }, `${poLabel(number)} saved · ${inr(t.totalPaise)}${revised ? " · revised — share it with the supplier again" : ""}`);
    } else {
      number = await nextNumber(tx, "po");
      /* No approval on any route (Oct 2026): a PO is ready to send and receive against once saved. */
      await tx.insert(erpPurchaseOrders).values({
        id,
        poNumber: number,
        status: "Approved",
        approvedById: ctx.user.id,
        approvedAt: new Date(),
        decisionNote: "No approval needed",
        createdById: ctx.user.id,
        ...header,
      });
    }
    let i = 0;
    for (const p of parsed)
      await tx.insert(erpPoLines).values({
        id: erpId("pol"),
        poId: id,
        requisitionId: p.v.r.id,
        rawMaterialId: p.v.r.rawMaterialId!,
        quantity: p.qty,
        unit: p.v.r.unit,
        ratePaise: p.rate,
        gstBp: p.gstBp,
        sortOrder: i++,
      });
    await refreshPurchaseOrder(tx, id);
    const t = poTotals(parsed.map((p) => ({ quantity: p.qty, ratePaise: p.rate, gstBp: p.gstBp })), freight);
    return ok({ id }, `${poLabel(number)} ${poId ? "saved" : "created"} · ${inr(t.totalPaise)} · share it with the supplier`);
  });
  if (res.ok) await erpAudit(ctx, poId ? "erp.purchaseOrder.edit" : "erp.purchaseOrder.create", "erp_purchase_order", id, null, { number, vendor: vendor.name, lines: parsed.length });
  return res;
}

function poPanel(p: PoView, money: boolean, flagPercent: number) {
  const t = poTotals(pricedLines(p), p.po.freightPaise);
  const step = ["Pending approval", "Approved"].includes(p.po.status) ? STEP.po : ["Sent", "Partly received"].includes(p.po.status) ? STEP.receipt : ["Received", "Closed"].includes(p.po.status) ? FLOW_STEPS.length : -1;
  const history: { l: string; v: string }[] = [{ l: "Raised", v: stampLine(p.by, p.po.createdAt).replace(/^Created /, "") }];
  if (p.po.approvedAt) history.push({ l: p.po.status === "Rejected" ? "Sent back" : "Approved", v: stampLine(p.approver, p.po.approvedAt).replace(/^Created /, "") + (p.po.decisionNote ? ` — ${p.po.decisionNote}` : "") });
  if (p.po.sentAt) history.push({ l: "Sent to supplier", v: `${p.po.sentVia ?? ""} · ${stampLine(null, p.po.sentAt).replace(/^Created /, "")}` });
  if (p.po.closedAt) history.push({ l: p.po.status === "Cancelled" ? "Cancelled" : "Closed", v: `${stampLine(null, p.po.closedAt).replace(/^Created /, "")}${p.po.closeReason ? ` — ${p.po.closeReason}` : ""}` });
  return {
    kind: "purchaseOrder",
    covers: ["items", "value", "received"],
    data: {
      steps: FLOW_STEPS,
      step,
      status: p.po.status,
      money,
      revision: p.po.revision,
      lines: p.lines.map((l, li) => {
        const f = poLineFigures(l);
        const live = l.corrections.filter((c) => !c.cancelledAt);
        return {
          item: l.item,
          ordered: `${nf(l.quantity)} ${l.unit}`,
          /* What it now expects, said only where a correction moved it. */
          expected: live.length ? `${nf(l.expected)} ${l.unit}` : null,
          received: `${nf(l.received)} ${l.unit}`,
          pending: `${nf(Math.max(0, l.expected - l.received))} ${l.unit}`,
          done: lineDone({ ordered: l.expected, received: l.received }),
          rate: money ? inrRate(l.ratePaise) : null,
          gst: `${l.gstBp / 100}%`,
          total: money ? inr(f.totalPaise) : null,
          requirement: erpLink("requisitions", { open: l.requisitionId }),
          flag: quantityDifferenceNote(l.quantity, l.expected, l.received, flagPercent),
          corrections: l.corrections.map((c, ci) => ({
            label: correctionLabel(li, ci),
            quantity: `${c.quantity > 0 ? "+" : "−"}${nf(Math.abs(c.quantity))} ${l.unit}`,
            kind: c.kind === "extra" ? "Extra received" : "Not delivered",
            note: [c.prNumber != null ? `PR ${c.prNumber}` : "", c.by ?? "", fd(calendarDate(c.createdAt))].filter(Boolean).join(" · "),
            rate: money ? inrRate(c.ratePaise) : null,
            total: money ? inr(poLineFigures(c).totalPaise) : null,
            rateNote: c.rateChangedAt && c.originalRatePaise != null ? `Rate changed from ${inrRate(c.originalRatePaise)} by ${c.rateBy ?? "an administrator"}${c.rateChangeReason ? `: ${c.rateChangeReason}` : ""}` : null,
            cancelled: c.cancelledAt ? `Cancelled by ${c.cancelledBy ?? "someone"}, ${fd(calendarDate(c.cancelledAt))}: ${c.cancelReason ?? ""}` : null,
          })),
        };
      }),
      totals: money ? { amount: inr(t.amountPaise), gst: inr(t.gstPaise), freight: inr(t.freightPaise), total: inr(t.totalPaise) } : null,
      history,
      print: p.po.approvedAt && p.po.status !== "Rejected" ? erpPoHref(p.po.id) : null,
    },
  };
}

/**
 * Whether this person may decide (approve or send back) the PO: the "Approve
 * purchase orders" power, granted in the Admin Console and nowhere else.
 * Null: they may.
 */
async function approvalRefusal(ctx: ErpContext, poId: string): Promise<Result<unknown> | null> {
  const [p] = await purchaseOrderViews({ ids: [poId] });
  if (!p) return err("That PO no longer exists.", "not_found");
  if (ctx.powers.has("approvePurchaseOrder")) return null;
  return err("Only the PO approver decides a purchase order.", "not_permitted");
}

/** The correction a prompt named ("1a · Toluene +150 kg"), on this PO. */
async function pickCorrection(poId: string, picked: string | undefined): Promise<Result<{ c: PoCorrection; label: string }>> {
  const want = (picked ?? "").split(" · ")[0].trim();
  if (!want) return fieldErr("correction", "Pick the correction");
  const [p] = await purchaseOrderViews({ ids: [poId] });
  if (!p) return err("That PO no longer exists.", "not_found");
  for (const [li, l] of p.lines.entries())
    for (const [ci, c] of l.corrections.entries()) if (correctionLabel(li, ci) === want) return ok({ c, label: want });
  return fieldErr("correction", "That correction is not on this PO any more");
}

const purchaseOrders: ScreenModule = {
  key: "purchaseOrders",
  async load(ctx) {
    const [pos, form, config] = await Promise.all([purchaseOrderViews(), purchaseOrderForm(ctx), getConfig()]);
    const flagPercent = config["erp.purchase.receiptTolerancePercent"];
    const money = ctx.powers.has("viewPurchaseMoney");
    /* Imported here: po-share reads this file's PO views. */
    const shareSpecs = await (await import("../po-share")).poShareSpecs(pos, money);
    const approver = ctx.powers.has("approvePurchaseOrder");
    const canReceive = ctx.screens.has("inward");
    const day = today();
    /* The design's columns, in its order (`fit-columns.ts` keeps them in this priority). The status is the sub-tab, so it is not a column. */
    const all: Col[] = [
      { k: "po", l: "PO no", t: "mono", w: 84 },
      { k: "vendor", l: "Supplier", t: "b", w: 150 },
      { k: "items", l: "Items", t: "t", w: 120 },
      { k: "deliverTo", l: "Deliver to", t: "t", w: 100 },
      { k: "deliveryDate", l: "Delivery", t: "d", late: "late", after: "dueWords", w: 164 },
      { k: "received", l: "Received", t: "t", bar: "progress", w: 168 },
      { k: "value", l: "PO value", t: "m", pw: "viewPurchaseMoney", w: 100 },
      { k: "shared", l: "Last shared", t: "t", w: 106 },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    const rows: ListRow[] = pos.map((p) => {
      const s = p.po.status;
      const t = poTotals(pricedLines(p), p.po.freightPaise);
      const anyReceived = p.lines.some((l) => l.received > 0);
      const bucket = poBucket(s, anyReceived);
      const open = bucket === "toSend" || bucket === "waiting" || bucket === "part";
      const doneLines = p.lines.filter((l) => lineDone({ ordered: l.expected, received: l.received })).length;
      const differs = p.lines.map((l) => quantityDifferenceNote(l.quantity, l.expected, l.received, flagPercent)).filter((x): x is string => !!x);
      const liveCorrections = p.lines.flatMap((l, li) => l.corrections.map((c, ci) => ({ c, l, label: correctionLabel(li, ci) }))).filter((x) => !x.c.cancelledAt);
      const self = p.po.createdById === ctx.user.id && !ctx.administrator;
      /* The menu reads in blocks (`menuBlock`): print and receive, then the changes, then the take-backs — so the actions are pushed in that order. */
      const actions: ActionSpec[] = [];
      if (p.po.approvedAt && s !== "Rejected") actions.push({ id: "print", l: "Print PO", href: erpPoHref(p.po.id) });
      /* THE NEXT STEP, by where the PO is: Share… while nobody has it, Receive while goods are owed, nothing once done. */
      if (RECEIVABLE_PO.includes(s)) {
        actions.push({ id: "receive", l: "Receive goods", short: "Receive", primary: s !== "Approved", loadsForm: true, why: canReceive ? "" : "Goods in is not on your account" });
      }
      /* Full edit at every stage but Cancelled (Nov 2026): what was typed can always be corrected; the number and status are the system's. */
      if (s !== "Cancelled") actions.push({ id: "edit", l: "Edit PO", loadsForm: true, why: money ? "" : MONEY_WHY });
      if (s === "Approved" || s === "Sent" || s === "Partly received" || s === "Received") {
        actions.push({
          id: "share",
          l: "Share…",
          primary: s === "Approved",
          why: money ? "" : "Sharing sends the PO with its rates to the supplier, so it needs purchase money on your account. Print PO gives you a copy without rates.",
          share: shareSpecs.get(p.po.id),
        });
      }
      const approveWhy = approver ? "" : "Only the PO approver approves";
      if (s === "Pending approval") {
        actions.push({
          id: "approve",
          l: "Approve",
          primary: true,
          why: approveWhy || (self ? "You raised this PO — another approver approves it" : ""),
          prompt: { title: `Approve ${poName(p.po)}`, sub: `${p.supplier} · ${money ? inr(t.totalPaise) : `${p.lines.length} items`}`, submit: "Approve PO", fields: [{ k: "note", l: "Note", t: "area" }] },
        });
        actions.push({
          id: "sendBack",
          l: "Send back",
          why: approveWhy,
          prompt: { title: `Send back ${poName(p.po)}`, sub: "Its requirements go back to waiting for a PO, to be raised again corrected.", submit: "Send back", fields: [{ k: "reason", l: "What needs changing", t: "area", req: true }] },
        });
      }
      if (s === "Partly received")
        actions.push({
          id: "close",
          l: "Close short…",
          prompt: { title: `Close ${poName(p.po)} short`, sub: "Nothing more is expected against it; its requirements count as received.", submit: "Close PO", fields: [{ k: "reason", l: "Why", t: "area", req: true }] },
          impact: { kind: "erp-po-close", id: p.po.id },
        });
      const opts = liveCorrections.map((x) => `${x.label} · ${x.l.item} ${x.c.quantity > 0 ? "+" : "−"}${nf(Math.abs(x.c.quantity))} ${x.l.unit}`);
      /* Only an ERP administrator re-rates a correction made at the gate. */
      if (liveCorrections.length)
        actions.push({
          id: "correctionRate",
          l: "Change a correction's rate",
          why: ctx.administrator ? "" : "Only an ERP administrator changes the rate on a correction line",
          prompt: {
            title: `Change the rate on a correction · ${poName(p.po)}`,
            sub: "The original line keeps its rate.",
            submit: "Change rate",
            fields: [
              { k: "correction", l: "Correction", t: "select", req: true, opts, def: opts.length === 1 ? opts[0] : undefined },
              { k: "rate", l: "New rate (₹ per unit)", t: "num", req: true, min: 0, qtyUnit: false },
              { k: "reason", l: "Why", t: "area", req: true },
            ],
          },
        });
      if (["Pending approval", "Approved", "Sent"].includes(s))
        actions.push({
          id: "cancel",
          l: "Cancel PO…",
          why: anyReceived ? "Goods were received against it — close it short instead" : "",
          prompt: { title: `Cancel ${poName(p.po)}`, sub: "Its requirements go back to waiting for a PO, keeping their supplier.", submit: "Cancel PO", fields: [{ k: "reason", l: "Reason", t: "area", req: true }] },
          impact: { kind: "erp-po-cancel", id: p.po.id },
        });
      /* A correction line made at the gate is undone by cancelling it, with a reason: struck through, never deleted. */
      if (liveCorrections.length)
        actions.push({
          id: "cancelCorrection",
          l: "Cancel a correction…",
          prompt: {
            title: `Cancel a correction on ${poName(p.po)}`,
            sub: "The line goes back to what it expected before. Goods already received stay received. The correction stays on the PO, struck through, with your reason.",
            submit: "Cancel correction",
            fields: [
              { k: "correction", l: "Correction", t: "select", req: true, opts, def: opts.length === 1 ? opts[0] : undefined },
              { k: "reason", l: "Why", t: "area", req: true },
            ],
          },
        });
      const delivery = deliveryWords(p.po.deliveryDate, day, open);
      const flags: string[] = [];
      if (s === "Pending approval") flags.push("awaitingApproval");
      if (differs.length) flags.push("qtyDiffers");
      if (delivery?.late) flags.push("deliveryLate");
      if (open && dueWithin(p.po.deliveryDate, day, 3)) flags.push("dueSoon");
      /* Received, READ from the gate against what each line now expects: one unit adds up, mixed units count lines in full. */
      const units = new Set(p.lines.map((l) => l.unit));
      const expected = p.lines.reduce((a, l) => a + l.expected, 0);
      const got = p.lines.reduce((a, l) => a + Math.min(l.received, l.expected), 0);
      const sameUnit = units.size === 1 && expected > 0;
      const progress = sameUnit ? got / expected : p.lines.length ? doneLines / p.lines.length : 0;
      const receivedText = !p.lines.length
        ? "—"
        : sameUnit
          ? `${nf(p.lines.reduce((a, l) => a + l.received, 0))} of ${nf(expected)}${p.lines.some((l) => l.expected !== l.quantity) ? ` (ordered ${nf(p.lines.reduce((a, l) => a + l.quantity, 0))})` : ""}`
          : `${doneLines} of ${p.lines.length} items in full`;
      return {
        id: p.po.id,
        v: withoutHidden(
          {
            po: poName(p.po),
            vendor: p.supplier,
            items: p.lines.map((l) => l.item).join(", "),
            deliverTo: p.godown,
            deliveryDate: p.po.deliveryDate,
            late: delivery?.late ? delivery.words : null,
            dueWords: delivery && !delivery.late ? delivery.words : null,
            received: receivedText,
            progress: Math.round(progress * 1000) / 1000,
            value: t.totalPaise,
            shared: shareSpecs.get(p.po.id)?.last ?? (p.po.sentVia ? `${p.po.sentVia}${p.po.sentAt ? ` · ${fd(calendarDate(p.po.sentAt))}` : ""}` : null),
            status: s,
            bucket,
          },
          hiddenKeys,
        ),
        flags,
        title: `${poName(p.po)}${p.po.revision ? ` · Rev ${p.po.revision}` : ""} · ${p.supplier}`,
        /* Where it is, in the sub-tab's words, and what it is worth to somebody who may see it. */
        ref: [{ toSend: "To send", waiting: "Waiting for goods", part: "Part received", done: "Done", cancelled: "Cancelled" }[bucket], money ? inr(t.totalPaise) : ""].filter(Boolean).join(" · "),
        header: `${differs.length ? `Quantity differs from PO: ${differs.join(", ")} · ` : ""}${fd(p.po.poDate)} · deliver to ${p.godown} by ${fd(p.po.deliveryDate)}${delivery ? ` (${delivery.words})` : ""} · ${p.po.paymentTerms}`,
        fields: [
          { l: "Status", v: s },
          { l: "PO date", v: fd(p.po.poDate) },
          { l: "Payment terms", v: p.po.paymentTerms || "—" },
          { l: "Remarks", v: p.po.remarks || "—" },
        ],
        contacts: [
          ...(p.supplierPhone ? [{ l: `Call ${p.supplierPhone}`, href: `tel:${p.supplierPhone.replace(/\D/g, "")}` }] : []),
          ...(p.supplierEmail ? [{ l: "Email", href: `mailto:${p.supplierEmail}` }] : []),
        ],
        actions,
        panel: poPanel(p, money, flagPercent),
        record: poRecord(p, receivedText, shareSpecs.get(p.po.id)?.last ?? null),
        by: stampLine(p.by, p.po.createdAt),
      };
    });
    /* Each sub-tab's cards name it, and are worked out over its own rows. */
    const openCards = (first: string): StatSpec[] => [
      { l: first, kind: "count" },
      { l: "Value on order", kind: "sum", k: "value" },
      { l: "Delivery late", where: { flag: "deliveryLate" }, tone: "danger" },
      { l: "Due in 3 days", where: { flag: "dueSoon" }, tone: "warn" },
    ];
    const closedCards = (first: string): StatSpec[] => [
      { l: first, kind: "count" },
      { l: "Suppliers", kind: "distinct", k: "vendor" },
      { l: "PO value", kind: "sum", k: "value" },
      { l: "Quantity differs", where: { flag: "qtyDiffers" }, tone: "warn" },
    ];
    return {
      spec: {
        screen: "purchaseOrders",
        cols,
        hidden,
        /* Five sub-tabs over where each PO is (`poBucket`), opening on the work waiting: To send. */
        subtabs: [
          { id: "toSend", l: "To send", k: "bucket", in: ["toSend"], hint: "Raised, not yet shared with the supplier", view: { stats: openCards("To send") } },
          { id: "waiting", l: "Waiting for goods", k: "bucket", in: ["waiting"], hint: "With the supplier, nothing received yet", view: { stats: openCards("Waiting for goods") } },
          { id: "part", l: "Part received", k: "bucket", in: ["part"], hint: "Some goods in, more expected", view: { stats: openCards("Part received") } },
          { id: "done", l: "Done", k: "bucket", in: ["done"], hint: "Received in full, or closed short", view: { stats: closedCards("Done"), sortDefault: ["deliveryDate", -1] } },
          { id: "cancelled", l: "Cancelled", k: "bucket", in: ["cancelled"], view: { stats: closedCards("Cancelled"), sortDefault: ["deliveryDate", -1] } },
        ],
        /* Late first, then by delivery date — the order the gate needs them. */
        sortDefault: ["deliveryDate", 1],
        stats: openCards("To send"),
        filters: ["vendor", "deliverTo", "value"],
        newForm: money ? (form ?? undefined) : undefined,
        newLabel: "New PO",
        noDataLine: "No purchase orders yet. Create one from a direct-purchase requirement, or link one from the Quotation manager.",
      },
      rows,
    };
  },
  formLoaders: {
    edit: (ctx, id) => purchaseOrderForm(ctx, { poId: id }),
    receive: async (ctx, id) => (await import("./purchase")).inwardFormForPo(ctx, id),
  },
  forms: {
    async new(ctx, h, lines) {
      return savePurchaseOrder(ctx, h, lines);
    },
    async edit(ctx, h, lines, id) {
      if (!id) return err("No PO named.", "not_found");
      return savePurchaseOrder(ctx, h, lines, id);
    },
  },
  actions: {
    async approve(ctx, id, values) {
      const refused = await approvalRefusal(ctx, id);
      if (refused) return refused;
      const res = await inTx(async (tx) => {
        const [po] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, id)).for("update");
        if (!po) return err("That PO no longer exists.", "not_found");
        if (po.status !== "Pending approval") return err(`${poName(po)} is ${po.status}.`, "conflict");
        if (po.createdById === ctx.user.id && !ctx.administrator) return err("You raised this PO — another approver approves it.", "not_permitted");
        await tx
          .update(erpPurchaseOrders)
          .set({ status: "Approved", approvedById: ctx.user.id, approvedAt: new Date(), decisionNote: text(values.note), updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(erpPurchaseOrders.id, id));
        const reqs = (await tx.select({ id: erpPoLines.requisitionId }).from(erpPoLines).where(eq(erpPoLines.poId, id))).map((r) => r.id);
        if (reqs.length) await tx.update(erpRequisitions).set({ status: "Order Placed", updatedAt: new Date() }).where(inArray(erpRequisitions.id, reqs));
        return okVoid(`${poName(po)} approved · share it with the supplier`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseOrder.approve", "erp_purchase_order", id, null, { note: text(values.note) });
      return res;
    },
    async sendBack(ctx, id, values) {
      const refused = await approvalRefusal(ctx, id);
      if (refused) return refused;
      const reason = text(values.reason);
      if (!reason) return fieldErr("reason", "Say what needs changing");
      const [po] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, id));
      if (!po) return err("That PO no longer exists.", "not_found");
      if (po.status !== "Pending approval") return err(`${poName(po)} is ${po.status}.`, "conflict");
      await db
        .update(erpPurchaseOrders)
        .set({ status: "Rejected", approvedById: ctx.user.id, approvedAt: new Date(), decisionNote: reason, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(and(eq(erpPurchaseOrders.id, id), eq(erpPurchaseOrders.status, "Pending approval")));
      await erpAudit(ctx, "erp.purchaseOrder.sendBack", "erp_purchase_order", id, null, { reason });
      return okVoid(`${poName(po)} sent back · its requirements are ready for a new PO`);
    },
    async share(ctx, id, values) {
      return (await import("../po-share")).sharePo(ctx, id, values ?? {});
    },
    async close(ctx, id, values) {
      const reason = text(values.reason);
      if (!reason) return fieldErr("reason", "Say why it is closed short");
      /* Its requirements count as received, short or not (`erp-po-close`). The report mirrors the refusals below. */
      const unconfirmed = await confirmImpact("erp-po-close", id, readConfirmation(values));
      if (unconfirmed) return unconfirmed;
      const res = await inTx(async (tx) => {
        const [po] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, id)).for("update");
        if (!po) return err("That PO no longer exists.", "not_found");
        if (po.status !== "Partly received") return err("Only a partly received PO is closed short — cancel one that has received nothing.", "conflict");
        await tx
          .update(erpPurchaseOrders)
          .set({ status: "Closed", closeReason: reason, closedAt: new Date(), closedById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(erpPurchaseOrders.id, id));
        const reqs = (await tx.select({ id: erpPoLines.requisitionId }).from(erpPoLines).where(eq(erpPoLines.poId, id))).map((r) => r.id);
        if (reqs.length) await tx.update(erpRequisitions).set({ status: "Received", updatedAt: new Date() }).where(inArray(erpRequisitions.id, reqs));
        return okVoid(`${poName(po)} closed short`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseOrder.closeShort", "erp_purchase_order", id, null, { reason });
      return res;
    },
    /* Cancel a correction line made at the gate: struck through with its reason, never deleted. */
    async cancelCorrection(ctx, id, values) {
      const reason = text(values.reason);
      if (!reason) return fieldErr("reason", "Say why the correction is cancelled");
      const pick = await pickCorrection(id, values.correction);
      if (!pick.ok) return pick;
      const { c, label } = pick.data;
      const res = await inTx(async (tx) => {
        const [po] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, id)).for("update");
        if (!po) return err("That PO no longer exists.", "not_found");
        const done = await tx
          .update(erpPoCorrections)
          .set({ cancelledAt: new Date(), cancelledById: ctx.user.id, cancelReason: reason })
          .where(and(eq(erpPoCorrections.id, c.id), sql`${erpPoCorrections.cancelledAt} is null`))
          .returning({ id: erpPoCorrections.id });
        if (!done.length) return err("That correction was already cancelled.", "conflict");
        await tx.update(erpPurchaseOrders).set({ revision: sql`${erpPurchaseOrders.revision} + 1`, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpPurchaseOrders.id, id));
        await refreshPurchaseOrder(tx, id);
        return okVoid(`Correction ${label} cancelled · ${poName(po)} is now Rev ${po.revision + 1}`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseOrder.correctionCancel", "erp_po_correction", c.id, { quantity: c.quantity }, { reason });
      return res;
    },
    /* Only an ERP administrator re-rates a correction line; the original line keeps its rate. */
    async correctionRate(ctx, id, values) {
      if (!ctx.administrator) return err("Only an ERP administrator changes the rate on a correction line.", "not_permitted");
      const rate = paise(values.rate);
      if (rate == null || rate < 0) return fieldErr("rate", "Type the new rate in rupees");
      const reason = text(values.reason);
      if (!reason) return fieldErr("reason", "Say why the rate changes");
      const pick = await pickCorrection(id, values.correction);
      if (!pick.ok) return pick;
      const { c, label } = pick.data;
      if (c.cancelledAt) return err("A cancelled correction keeps the rate it had.", "conflict");
      if (rate === c.ratePaise) return fieldErr("rate", "That is the rate it already has");
      const res = await inTx(async (tx) => {
        const [po] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, id)).for("update");
        if (!po) return err("That PO no longer exists.", "not_found");
        await tx
          .update(erpPoCorrections)
          .set({
            ratePaise: rate,
            originalRatePaise: c.originalRatePaise ?? c.ratePaise,
            rateChangedAt: new Date(),
            rateChangedById: ctx.user.id,
            rateChangeReason: reason,
          })
          .where(eq(erpPoCorrections.id, c.id));
        await tx.update(erpPurchaseOrders).set({ revision: sql`${erpPurchaseOrders.revision} + 1`, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpPurchaseOrders.id, id));
        return okVoid(`Correction ${label} now at ${inrRate(rate)} · ${poName(po)} is now Rev ${po.revision + 1}`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseOrder.correctionRate", "erp_po_correction", c.id, { ratePaise: c.ratePaise }, { ratePaise: rate, reason });
      return res;
    },
    async cancel(ctx, id, values) {
      const reason = text(values.reason);
      if (!reason) return fieldErr("reason", "Say why it is cancelled");
      /* Its requirements, the vendor who was sent it, the rates still bought on the sheet (`erp-po-cancel`). */
      const unconfirmed = await confirmImpact("erp-po-cancel", id, readConfirmation(values));
      if (unconfirmed) return unconfirmed;
      const res = await inTx(async (tx) => {
        const [po] = await tx.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, id)).for("update");
        if (!po) return err("That PO no longer exists.", "not_found");
        if (!["Pending approval", "Approved", "Sent"].includes(po.status)) return err(`${poName(po)} is ${po.status}.`, "conflict");
        const lines = await tx.select().from(erpPoLines).where(eq(erpPoLines.poId, id));
        const received = await receivedByLine(tx);
        if (lines.some((l) => (received.get(l.id) ?? 0) > 0)) return err("Goods were received against it — close it short instead.", "conflict");
        await tx
          .update(erpPurchaseOrders)
          .set({ status: "Cancelled", closeReason: reason, closedAt: new Date(), closedById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(erpPurchaseOrders.id, id));
        const reqs = lines.map((l) => l.requisitionId);
        if (reqs.length)
          await tx
            .update(erpRequisitions)
            .set({ status: "Pending", updatedAt: new Date() })
            .where(and(inArray(erpRequisitions.id, reqs), sql`${erpRequisitions.status} <> 'Cancelled'`));
        return okVoid(`${poName(po)} cancelled · its requirements are ready for a new PO`);
      });
      if (res.ok) await erpAudit(ctx, "erp.purchaseOrder.cancel", "erp_purchase_order", id, null, { reason });
      return res;
    },
  },
};

/** Badge counts for the sidebar: requirements waiting on somebody, and POs waiting on approval or on being sent. */
export async function purchaseFlowCounts(ctx: ErpContext): Promise<{ requisitions: number; purchaseOrders: number }> {
  const [work, pos] = await Promise.all([requirementWork(ctx), purchaseOrderViews({ status: ["Pending approval", "Approved"] })]);
  const requisitions = REQUIREMENT_ACTION_STAGES.reduce((n, s) => n + (work[s]?.length ?? 0), 0);
  const approver = ctx.powers.has("approvePurchaseOrder");
  const purchaseOrders = pos.filter(
    (p) =>
      p.po.status === "Approved" ||
      (approver && (p.po.createdById !== ctx.user.id || ctx.administrator)),
  ).length;
  return { requisitions, purchaseOrders };
}

export const PURCHASE_FLOW_SCREENS: ScreenModule[] = [requisitions, purchaseOrders];
