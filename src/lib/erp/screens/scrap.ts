import "server-only";
import { erpLink } from "../registry";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { erpDrumAdjustments, erpGodowns, erpScrapBuyers, erpScrapEntries, erpSuppliers, users } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { APP_TIMEZONE, calendarDate } from "@/lib/business-date";
import { err, fieldErr, okVoid, type Result } from "@/lib/result";
import type { ErpContext } from "../access";
import { refValues } from "../refs";
import { erpAudit, erpId, int, num, paise, stampLine, text, type ScreenModule } from "../server";
import type { ActionSpec, ColSpec, FieldSpec, FormSpec, ListRow } from "../ui";
import { fd, impactPart, inr, nf, rupeesField } from "../ui";
import { godownField, godownIdByName, godownOptions, today } from "./common";
import { moneyAccounts, txnRows } from "../money";
import { staffChoices } from "@/lib/services/person-identity-service";
import { confirmImpact } from "@/lib/impact/registry";
import { readConfirmation } from "@/lib/impact/types";
import {
  AGE_BUCKETS,
  DRUM_CATEGORY,
  PLASTIC_DRUM_CATEGORY,
  WEIGHT_SCRAP,
  isDrumCategory,
  DRUM_STATUS_LABEL,
  DRUM_TYPE_LABEL,
  OWNERSHIP_LABEL,
  RETURNABLE_NOT_FOR_SALE,
  RETURN_BUCKETS,
  drumLabel,
  drumReturnLabel,
  drumTypeByLabel,
  ownershipByLabel,
  paymentState,
  receiptLabel,
  receivableBucket,
  returnBucket,
  scrapSaleLabel,
  suggestAllocation,
  tareVariance,
  varianceIsHigh,
  type DrumOwnership,
} from "../engines/drums";
import {
  RECEIPT_MODES,
  allocateReceipt,
  allocationRows,
  availableDrums,
  cancelDrumEntry,
  cancelDrumReturn,
  cancelScrapEntry,
  cancelScrapSale,
  confirmScrapSale,
  recordScrapCash,
  classifyDrum,
  classifyLot,
  correctDrumWeight,
  decideDrumAdjustment,
  withdrawDrumAdjustment,
  editDrumReturn,
  editReceipt,
  editScrapSale,
  drumHistories,
  drumRows,
  findDrumLot,
  lotRefusal,
  receiptRows,
  recordEmptyDrum,
  recordReceipt,
  drumsInUse,
  returnableInUse,
  recordScrapEntry,
  requestDrumAdjustment,
  returnDrums,
  saleRows,
  scrapStock,
  sellScrap,
  voidAllocation,
  voidReceipt,
  type Actor,
  type AdjustmentInput,
  type DrumHistoryLine,
  type DrumRow,
  type InUseLot,
  type SaleRow,
} from "../drums";
import { DRUM_GRN_SCREENS, weightScreens } from "./drum-tabs";
import { CHEMICAL_SCRAP } from "../engines/returns";
import { drumGolive, loadDrumCount, type CountLine } from "../drum-stock";

/* ---------------------------------------------------------------------------
 * EMPTY DRUMS AND SCRAP — the ERP screens.
 *
 *   Empty drums            Mahek stock · Supplier returnable · Needs review ·
 *                          Tare variance · Corrections · All drums
 *   Returnable drum outward  Outwards · Pending by supplier
 *   Scrap sales            Sales · Receivables & ageing · Scrap stock ·
 *                          Scrap buyers
 *   Scrap sales            Receipts (each also a receipt in Petty Cash)
 *
 * Who may do what is a POWER, checked in each handler: recording an empty
 * drum is the screen's (production staff); selling and returning is
 * `scrapSale` (the Production Head); matching money is `scrapAccounts` (the
 * accountant); corrections are `scrapApprove`, and never by whoever asked.
 * ------------------------------------------------------------------------- */

const actorOf = (ctx: ErpContext): Actor => ({ id: ctx.user.id, name: ctx.user.name, app: "erp", level: ctx.level });
const can = (ctx: ErpContext, p: "scrapSale" | "scrapAccounts" | "scrapApprove") => ctx.powers.has(p);
const why = (ctx: ErpContext, p: "scrapSale" | "scrapAccounts" | "scrapApprove") =>
  can(ctx, p) ? "" : p === "scrapSale" ? "The Production Head does this" : p === "scrapAccounts" ? "The accountant matches money" : "Somebody who approves drum corrections does this";
const refused = (p: "scrapSale" | "scrapAccounts" | "scrapApprove"): Result =>
  err(p === "scrapSale" ? "Only the Production Head sells scrap and returns drums." : p === "scrapAccounts" ? "Only the accountant records and matches scrap receipts." : "Only somebody who approves drum corrections may do this.", "not_permitted");

const ownLabel = (o: DrumOwnership | null) => (o ? OWNERSHIP_LABEL[o] : "Not recorded");
const kgText = (n: number | null | undefined) => (n == null ? "—" : `${nf(n)} kg`);
const signedKg = (n: number | null | undefined) => (n == null ? "—" : `${n > 0 ? "+" : ""}${nf(n)} kg`);
const reasonField = (l = "Reason"): FieldSpec => ({ k: "reason", l, t: "area", req: true, mic: true, hint: "Kept in the drum's history with your name." });

/** The record panel every scrap record draws: figures, then lines of history. */
export type ScrapPanel = {
  figures: { l: string; v: string; tone?: "danger" | "success" | "muted" }[];
  sections: { title: string; empty?: string; lines: { text: string; sub?: string; tone?: "danger" | "success" | "muted" }[] }[];
  note?: string;
};

function drumPanel(d: DrumRow, varianceLimits: { alertKg: number; alertPercent: number }, hist: DrumHistoryLine[]): ScrapPanel {
  const v = tareVariance(d.actualKg, d.declaredTareKg);
  return {
    figures: [
      { l: "Declared tare (GRN)", v: kgText(d.declaredTareKg) },
      { l: "Actual empty", v: kgText(d.actualKg) },
      { l: "Variance", v: v ? `${signedKg(v.kg)}${v.pct != null ? ` (${v.pct > 0 ? "+" : ""}${v.pct}%)` : ""}` : "—", tone: varianceIsHigh(v, varianceLimits) ? "danger" : undefined },
    ],
    sections: [
      {
        title: "History",
        empty: "Nothing recorded yet.",
        lines: hist.map((h) => ({ text: h.text, sub: `${new Date(h.at).toLocaleString("en-IN", { timeZone: APP_TIMEZONE, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}${h.by ? " · " + h.by : ""}${h.note ? " · " + h.note : ""}` })),
      },
    ],
    note: d.source === "opening" ? "Opening stock: this drum was here before MahekOne recorded drums, so it has no GRN behind it." : undefined,
  };
}

async function varianceLimits() {
  const c = await getConfig();
  return { alertKg: c["erp.drums.varianceAlertKg"], alertPercent: c["erp.drums.varianceAlertPercent"] };
}

/* ============================================================ recording an empty drum */

/** Lots still holding drums that are not yet recorded empty, for the scan field's suggestions. */
async function lotOptions(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select p.lot_no as lot from erp_purchases p left join erp_inward i on i.id = p.inward_id
      join erp_raw_materials m on m.id = p.raw_material_id
     where m.material_type = 'Chemical'
       and coalesce(p.drums, i.drums, 0) > (select count(*) from erp_empty_drums d where d.purchase_id = p.id and d.status <> 'cancelled')
     order by p.purchase_date desc limit 400`)) as unknown as { lot: string }[];
  return rows.map((r) => r.lot);
}

async function emptyForm(ctx: ErpContext): Promise<FormSpec> {
  const [lots, gds, c] = await Promise.all([lotOptions(), godownOptions(ctx, { lost: false }), getConfig()]);
  const approver = can(ctx, "scrapApprove");
  return {
    screen: "emptyDrums",
    id: "empty",
    title: "Record an empty drum",
    sub: "Scan the drum's lot label and weigh it empty. Everything else comes from the label.",
    submit: "Save empty drum",
    init: { godown: ctx.workingGodown?.name ?? "", different: "No" },
    header: [
      { k: "code", l: "Drum label (lot)", t: "scan", req: true, opts: lots, hint: "Scan with the barcode scanner, or type the lot number printed on the label." },
      { k: "kg", l: "Actual empty weight (kg)", t: "num", req: true, min: 0.001, hint: `Expected between ${c["erp.drums.minEmptyKg"]} and ${c["erp.drums.maxEmptyKg"]} kg.` },
      { k: "godown", l: "Where the drum is now", t: "select", opts: gds.map((g) => g.name) },
      { k: "different", l: "A drum of this lot was just recorded — is this a different drum?", t: "select", opts: ["No", "Yes, a different drum"], hint: `Asked only when another drum of the same lot was recorded in the last ${c["erp.drums.sameLotMinutes"]} minutes.` },
      ...(approver
        ? [{ k: "weightException", l: "Approve a weight outside the limits (why it is right)", t: "area" as const, hint: "Only for a weight outside the limits. Leave empty otherwise." }]
        : []),
    ],
  };
}

async function saveEmpty(ctx: ErpContext, h: Record<string, string>): Promise<Result> {
  const godownId = await godownIdByName(text(h.godown));
  const r = await recordEmptyDrum(
    actorOf(ctx),
    { code: text(h.code) ?? "", kg: num(h.kg), source: "desk", godownId, confirmDifferent: (h.different ?? "").startsWith("Yes"), weightException: text(h.weightException) },
    { mayApproveWeight: can(ctx, "scrapApprove") },
  );
  if (!r.ok) {
    if (r.refusal?.kind === "confirm") return fieldErr("different", r.refusal.message);
    if (r.refusal?.kind === "lot" && r.refusal.existing?.length)
      return fieldErr("code", `${r.refusal.message} Already recorded: ${r.refusal.existing.map((e) => `${drumLabel(e.drumNo)} (drum ${e.seq ?? "?"}, ${DRUM_STATUS_LABEL[e.status].toLowerCase()})`).join(", ")}.`);
    if (r.refusal?.kind === "weight") return fieldErr(r.fieldErrors?.[0]?.field ?? "kg", r.refusal.message);
    return r;
  }
  const d = r.data;
  return okVoid(`${d.label} · drum ${d.seq ?? "?"}${d.drums ? ` of ${d.drums}` : ""} of ${d.lotNo} · ${d.statusLabel}${d.varianceKg != null ? ` · variance ${signedKg(d.varianceKg)}` : ""}`);
}

/* ============================================================ drum rows */

function drumCols(extra: ColSpec[] = []): ColSpec[] {
  /* Order is priority: a narrow screen keeps the first columns and folds the rest into the record. */
  return [
    { k: "drum", l: "Drum", t: "mono" },
    { k: "material", l: "Material", t: "b" },
    { k: "type", l: "Drum type", t: "t" },
    ...extra,
    { k: "kg", l: "Actual empty", t: "n", u: " kg" },
    { k: "variance", l: "Variance", t: "n", u: " kg" },
    { k: "lot", l: "Lot", t: "mono" },
    { k: "supplier", l: "Supplier", t: "t" },
    { k: "emptied", l: "Emptied", t: "d" },
    { k: "godown", l: "Godown", t: "t" },
    { k: "grn", l: "GRN (PR)", t: "mono" },
    { k: "by", l: "Recorded by", t: "t" },
    { k: "f", l: "Flags", t: "f" },
  ];
}

function drumValues(d: DrumRow) {
  const v = tareVariance(d.actualKg, d.declaredTareKg);
  return {
    drum: drumLabel(d.drumNo),
    material: d.material ?? (d.source === "opening" ? "Opening stock" : d.source === "purchase" ? "Bought empty" : "—"),
    type: DRUM_TYPE_LABEL[d.drumType],
    supplier: d.supplier,
    lot: d.lotNo,
    kg: d.actualKg,
    variance: v?.kg ?? null,
    emptied: d.emptiedOn,
    godown: d.godown,
    grn: d.prNumber == null ? null : `PR ${d.prNumber}`,
    by: d.by,
    ownership: ownLabel(d.ownership),
    status: DRUM_STATUS_LABEL[d.status],
    drumOf: d.seq ? `${d.seq}${d.drums ? ` of ${d.drums}` : ""}` : null,
  };
}

function drumRow(ctx: ErpContext, d: DrumRow, limits: { alertKg: number; alertPercent: number }, hist: Map<string, DrumHistoryLine[]>, extraActions: ActionSpec[] = []): ListRow {
  const v = tareVariance(d.actualKg, d.declaredTareKg);
  const live = d.status === "available" || d.status === "returnable" || d.status === "review";
  const flags: string[] = [];
  if (varianceIsHigh(v, limits)) flags.push("drumVariance");
  if (d.status === "review") flags.push("drumReview");
  if (d.weightException) flags.push("drumWeightException");
  if (d.source === "opening") flags.push("drumOpening");
  const actions: ActionSpec[] = [...extraActions];
  if (live) {
    actions.push(
      {
        id: "owner",
        l: "Change owner",
        why: d.status === "review" ? "Classify it on Needs review" : "",
        prompt: {
          title: `Change who owns ${drumLabel(d.drumNo)}`,
          sub: "Asked for here, approved by somebody else. Until then the drum stays as it is.",
          submit: "Ask for approval",
          fields: [{ k: "ownership", l: "It belongs to", t: "select", req: true, opts: [OWNERSHIP_LABEL.mahek, OWNERSHIP_LABEL.returnable] }, reasonField()],
        },
      },
      ...(d.source !== "opening"
        ? [
            {
              id: "weight",
              l: "Correct weight",
              why: why(ctx, "scrapApprove"),
              prompt: { title: `Correct ${drumLabel(d.drumNo)}'s weight`, sub: `Recorded at ${kgText(d.actualKg)}. The original stays in its history.`, submit: "Correct", fields: [{ k: "kg", l: "Correct weight (kg)", t: "num" as const, req: true, min: 0.001 }, reasonField()] },
            },
          ]
        : []),
      {
        id: "cancel",
        l: "Cancel entry",
        why: why(ctx, "scrapApprove"),
        prompt: { title: `Cancel ${drumLabel(d.drumNo)}?`, sub: "For an entry made in error — the wrong lot scanned, or one drum scanned twice. Kept, marked cancelled, and its drum number freed.", submit: "Cancel entry", fields: [reasonField()] },
        /* The reason first, then which stock list the drum leaves and what waits on it. */
        impact: { kind: "erp-drum-entry", id: d.id },
      },
    );
  }
  return {
    id: d.id,
    v: { ...drumValues(d), f: null },
    flags,
    title: `${drumLabel(d.drumNo)} · ${d.material ?? "Opening stock"}${d.lotNo ? ` · ${d.lotNo}` : ""}`,
    header: `${DRUM_STATUS_LABEL[d.status]} · ${ownLabel(d.ownership)}`,
    fields: [
      { l: "Drum of the lot", v: d.seq ? `${d.seq}${d.drums ? ` of ${d.drums}` : " (the GRN records no drum count)"}` : "—" },
      { l: "Ownership", v: ownLabel(d.ownership) },
      { l: "Status", v: DRUM_STATUS_LABEL[d.status] },
      ...(d.reviewReason ? [{ l: "Why it needs review", v: d.reviewReason }] : []),
      ...(d.weightException ? [{ l: "Weight outside limits", v: d.weightException }] : []),
      ...(d.saleNo ? [{ l: "Sold on", v: scrapSaleLabel(d.saleNo) }] : []),
      ...(d.returnNo ? [{ l: "Returned on", v: drumReturnLabel(d.returnNo) }] : []),
      { l: "How it was recorded", v: d.source === "scan" ? "Scanned on the factory phone" : d.source === "desk" ? "Entered in the ERP" : d.source === "consumption" ? "Counted from what was used" : d.source === "purchase" ? "Bought empty on a GRN" : "Opening stock" },
    ],
    actions,
    by: stampLine(d.by, d.recordedAt),
    panel: { kind: "scrap", data: drumPanel(d, limits, hist.get(d.id) ?? []) },
  };
}

/* ------------------------------------------------------------ a supplier's drums still in use */

/** What a drum still full says where a recorded drum says its status. */
const IN_USE = "In use – not yet emptied";
/** The age chip an in-use drum sits under: it has not started waiting yet. */
const IN_USE_AGE = "Not yet emptied";

/** Why a lot's drums sit on Needs review while still full. */
const OWNER_UNSET = "Neither the GRN line nor the supplier says who owns these drums";

/**
 * One row per drum of a lot not yet recorded empty (`drumsInUse`). Read off
 * the GRN, never stored, so its id is the lot and the place in it, and the one
 * thing it offers is the entry that turns it into a recorded drum.
 */
function inUseRows(lots: InUseLot[], record?: (l: InUseLot) => ActionSpec): ListRow[] {
  return lots.flatMap((l) =>
    Array.from({ length: l.inUse }, (_, j): ListRow => {
      const n = l.recorded + j + 1;
      const owner = ownLabel(l.ownership);
      const next =
        l.ownership === "returnable" ? "When it is emptied, scan its label and weigh it. It then waits on Supplier returnable to go back."
        : l.ownership === "mahek" ? "When it is emptied, scan its label and weigh it. It then joins Mahek stock and can be sold as scrap."
        : "Set who owns this supplier's drums (Suppliers → Their drums are) or this GRN line's Drums belong to. Until then, once emptied it waits on Needs review.";
      return {
        id: `inuse:${l.purchaseId}:${n}`,
        v: {
          drum: `${n} of ${l.drums}`, material: l.material, supplier: l.supplier, lot: l.lotNo, kg: null, variance: null, emptied: null,
          received: l.receivedOn, godown: l.godown, grn: `PR ${l.prNumber}`, by: null, ownership: owner, status: IN_USE, age: IN_USE_AGE,
          reason: l.ownership ? null : OWNER_UNSET, f: null,
        },
        flags: ["drumInUse"],
        title: `Drum ${n} of ${l.drums} · ${l.material} · ${l.lotNo}`,
        header: `${IN_USE} · ${owner}`,
        fields: [
          { l: "Received on", v: fd(l.receivedOn) },
          { l: "Drums in the lot", v: `${l.drums} · ${l.recorded} recorded empty · ${l.inUse} still in use` },
          { l: "Ownership", v: l.ownership === "returnable" ? `${owner} (${l.supplier})` : owner },
          { l: "What happens next", v: next },
        ],
        actions: record ? [record(l)] : [],
      };
    }),
  );
}

/** The Record empty a still-full drum offers: the entry form, its lot already filled in. */
const recordEmpty = (form: FormSpec) => (l: InUseLot): ActionSpec => ({ id: "empty", l: "Record empty", primary: true, why: "", form: { ...form, init: { ...form.init, code: l.lotNo } } });

/** ONE PERSON: somebody who approves corrections makes theirs as they save it; anybody else still asks. */
async function adjust(ctx: ErpContext, a: AdjustmentInput): Promise<Result> {
  const asked = await requestDrumAdjustment(actorOf(ctx), a);
  if (!asked.ok || !can(ctx, "scrapApprove")) return asked;
  const [mine] = await db
    .select({ id: erpDrumAdjustments.id })
    .from(erpDrumAdjustments)
    .where(sql`${erpDrumAdjustments.requestedById} = ${ctx.user.id} and ${erpDrumAdjustments.status} = 'pending'`)
    .orderBy(sql`${erpDrumAdjustments.requestedAt} desc`)
    .limit(1);
  if (!mine) return asked;
  const done = await decideDrumAdjustment(actorOf(ctx), mine.id, true, "", { administrator: true });
  /* Not applied (too few drums, say): leave nothing waiting for a second person who is not part of this. */
  if (!done.ok) await withdrawDrumAdjustment(actorOf(ctx), mine.id, done.error);
  return done;
}

const drumActions: ScreenModule["actions"] = {
  async owner(ctx, id, v) {
    const own = ownershipByLabel(v.ownership);
    if (!own) return fieldErr("ownership", "Choose who the drum belongs to.");
    return adjust(ctx, { kind: "ownership", drumId: id, newOwnership: own, reason: v.reason ?? "" });
  },
  async weight(ctx, id, v) {
    if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
    return correctDrumWeight(actorOf(ctx), id, num(v.kg) ?? 0, v.reason ?? "");
  },
  async cancel(ctx, id, v) {
    if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
    const refusal = await confirmImpact("erp-drum-entry", id, readConfirmation(v));
    if (refusal) return refusal;
    return cancelDrumEntry(actorOf(ctx), id, v.reason ?? "");
  },
  async classify(ctx, id, v) {
    if (!can(ctx, "scrapSale") && !can(ctx, "scrapApprove")) return refused("scrapSale");
    const own = ownershipByLabel(v.ownership);
    if (!own) return fieldErr("ownership", "Choose who the drum belongs to.");
    return classifyDrum(actorOf(ctx), id, own, v.note ?? "");
  },
  async classifyLot(ctx, id, v) {
    if (!can(ctx, "scrapSale") && !can(ctx, "scrapApprove")) return refused("scrapSale");
    const own = ownershipByLabel(v.ownership);
    if (!own) return fieldErr("ownership", "Choose who the drums belong to.");
    return classifyLot(actorOf(ctx), id.split(":")[1] ?? "", own, v.note ?? "");
  },
  /** Test 7: a returnable drum is never sold, whatever button was pressed. */
  async sellReturnable() {
    return err(RETURNABLE_NOT_FOR_SALE, "rule_violation");
  },
};

/* ============================================================ selling scrap */

const REF_KIND = { invoice: "External invoice", challan: "Challan / other genuine reference", none: "No external invoice" } as const;
/* Once the drums are counted a sale names one of these two, and nothing else. */
const DOC_KIND = { invoice: "Tally Bill", challan: "Delivery Challan" } as const;
const refKindByLabel = (l: string | undefined) => ([...Object.entries(REF_KIND), ...Object.entries(DOC_KIND)].find(([, v]) => v === l)?.[0] ?? null) as keyof typeof REF_KIND | null;
const SAVE_CONFIRM = "Confirm the sale";
const SAVE_DRAFT = "Draft — document to follow";

/** What New Scrap Sale offers. Chemical Scrap is not here once counted: it is sold from Scrap stock. */
async function saleCategories(live: boolean): Promise<string[]> {
  const refs = await refValues("scrapCategory");
  if (!live) return [DRUM_CATEGORY, ...refs.filter((c) => !isDrumCategory(c))];
  const custom = refs.filter((c) => !isDrumCategory(c) && c !== CHEMICAL_SCRAP && !WEIGHT_SCRAP.includes(c));
  return [DRUM_CATEGORY, PLASTIC_DRUM_CATEGORY, ...WEIGHT_SCRAP, ...custom];
}

async function buyerOptions(): Promise<{ id: string; name: string }[]> {
  return db.select({ id: erpScrapBuyers.id, name: erpScrapBuyers.name }).from(erpScrapBuyers).where(eq(erpScrapBuyers.active, true)).orderBy(asc(erpScrapBuyers.name));
}

async function saleForm(ctx: ErpContext, only?: string): Promise<FormSpec> {
  const live = !!(await drumGolive());
  const [buyers, all, gds, have] = await Promise.all([buyerOptions(), only ? Promise.resolve([only]) : saleCategories(live), godownOptions(ctx, { lost: false }), availableDrums()]);
  const cats = all.filter((c) => !isDrumCategory(c));
  const drumCats = all.filter(isDrumCategory);
  return {
    screen: "scrapSales",
    id: "new",
    title: "New scrap sale",
    sub: `Enter how many were sold — empty drums are allocated oldest first (${have} Mahek-owned empty drum${have === 1 ? "" : "s"} available). Drums that go back to a supplier are never offered.`,
    submit: "Save sale",
    init: { date: today(), category: "", quantity: "", refKind: live ? DOC_KIND.invoice : REF_KIND.invoice, unit: "Kg", ...(live ? { saveAs: SAVE_CONFIRM } : {}) },
    header: [
      { k: "date", l: "Sale date", t: "date", req: true, sec: "Sale" },
      { k: "buyer", l: "Scrap buyer", t: "select", req: true, opts: buyers.map((b) => b.name), hint: buyers.length ? undefined : "Add the buyer on Scrap buyers first." },
      { k: "category", l: "Scrap category", t: "select", req: true, opts: all },
      { k: "godown", l: live ? "From godown" : "From godown (optional)", t: "select", req: live, opts: gds.map((g) => g.name), hint: live ? "Stock is checked and taken at this godown." : "Empty it to take drums or scrap from any godown." },
      {
        k: "quantity",
        l: "Quantity sold",
        t: "num",
        req: true,
        min: 0.001,
        /* Drums are counted; other scrap is kept in the unit picked beside it. */
        qtyUnit: {
          by: ["category", "unit"],
          map: Object.fromEntries([
            ...drumCats.flatMap((d) => ["", "Kg", "Pcs"].map((u) => [`${d}|${u}`, "drums"])),
            ...cats.flatMap((c) => [[`${c}|Kg`, "Kg"], [`${c}|Pcs`, "Pcs"]]),
          ]),
        },
      },
      { k: "unit", l: "Unit", t: "select", opts: ["Kg", "Pcs"], when: { k: "category", in: cats } },
      { k: "rate", l: "Rate (₹ per drum, kg or piece)", t: "num", req: true, min: 0 },
      { k: "total", l: "Total amount", t: "derived", calc: "scrap.total" },
      ...(live
        ? ([
            { k: "saveAs", l: "Save as", t: "select", req: true, sec: "Bill or challan", opts: [SAVE_CONFIRM, SAVE_DRAFT], hint: "A draft moves no stock and creates nothing owed until it is confirmed." },
            { k: "refKind", l: "Document", t: "select", req: true, opts: Object.values(DOC_KIND), when: { k: "saveAs", eq: SAVE_CONFIRM } },
            { k: "externalRef", l: "Bill / challan number", t: "text", when: { k: "saveAs", eq: SAVE_CONFIRM }, reqWhen: { k: "saveAs", eq: SAVE_CONFIRM } },
            { k: "refDate", l: "Bill / challan date", t: "date", when: { k: "saveAs", eq: SAVE_CONFIRM }, reqWhen: { k: "saveAs", eq: SAVE_CONFIRM } },
          ] as FieldSpec[])
        : ([
            { k: "refKind", l: "Invoice / external reference", t: "select", req: true, sec: "Invoice and payment", opts: Object.values(REF_KIND), hint: "A sale with no external invoice is recorded by its own sale number. No invoice number is made up for it." },
            { k: "externalRef", l: "Invoice / external reference no.", t: "text", when: { k: "refKind", in: [REF_KIND.invoice, REF_KIND.challan] }, reqWhen: { k: "refKind", in: [REF_KIND.invoice, REF_KIND.challan] } },
          ] as FieldSpec[])),
      { k: "dueDate", l: "Payment due by (optional)", t: "date" },
      { k: "remark", l: "Remarks", t: "area", mic: true },
    ],
  };
}

/** The sale form for one particular drum, built from the general one so a list of drums asks the database once. */
function oneDrumSale(base: FormSpec, d: DrumRow): FormSpec {
  return {
    ...base,
    screen: "emptyDrums",
    id: "sell",
    recordId: d.id,
    title: `Sell ${drumLabel(d.drumNo)} as scrap`,
    sub: "This one drum is sold. Its GRN, supplier and lot stay linked to the sale.",
    /* The drum's own type, where the form offers both. */
    init: { ...base.init, category: d.drumType === "plastic" && base.header.find((f) => f.k === "category")?.opts?.includes(PLASTIC_DRUM_CATEGORY) ? PLASTIC_DRUM_CATEGORY : DRUM_CATEGORY, quantity: "1" },
    header: base.header.map((f) => (f.k === "category" || f.k === "quantity" ? { ...f, readOnly: true } : f)),
  };
}

async function saveSale(ctx: ErpContext, h: Record<string, string>, drumId?: string, only?: string): Promise<Result> {
  if (!can(ctx, "scrapSale")) return refused("scrapSale");
  const buyers = await buyerOptions();
  const buyer = buyers.find((b) => b.name === h.buyer);
  if (!buyer) return fieldErr("buyer", "Choose the scrap buyer.");
  const live = !!(await drumGolive());
  const category = text(h.category) ?? (drumId ? DRUM_CATEGORY : "");
  if (!(only ? [only] : await saleCategories(live)).includes(category)) return fieldErr("category", category === CHEMICAL_SCRAP ? "Chemical scrap is sold from Scrap stock, not here." : "Choose a scrap category.");
  if (live && !text(h.godown)) return fieldErr("godown", "Choose the godown.");
  const draft = live && h.saveAs === SAVE_DRAFT;
  const kind = draft ? "none" : refKindByLabel(h.refKind);
  if (!kind) return fieldErr("refKind", "Say whether an external invoice was issued.");
  const ratePaise = paise(h.rate);
  if (ratePaise == null) return fieldErr("rate", "Enter the rate.");
  const godownId = await godownIdByName(text(h.godown));
  const r = await sellScrap(actorOf(ctx), {
    date: text(h.date) ?? today(),
    buyerId: buyer.id,
    category,
    quantity: drumId ? 1 : (num(h.quantity) ?? 0),
    unit: isDrumCategory(category) ? "Pcs" : h.unit === "Pcs" ? "Pcs" : "Kg",
    ratePaise,
    refKind: kind,
    externalRef: kind === "none" ? null : text(h.externalRef),
    refDate: kind === "none" ? null : text(h.refDate),
    draft,
    dueDate: text(h.dueDate),
    remark: text(h.remark),
    godownId,
    drumIds: drumId ? [drumId] : undefined,
  });
  return r.ok ? okVoid(r.message) : r;
}

/** Why a sale's Edit is locked, or "" — the row and the loader say the same. */
const saleEditWhy = (ctx: ErpContext, s: SaleRow) => (s.status === "draft" ? "Confirm or cancel the draft" : s.status !== "confirmed" ? "The sale is cancelled" : why(ctx, "scrapSale"));

/**
 * Edit opens the sale's own form, filled in. Category, unit and godown decide
 * which stock it drew and stay; while money is matched to it the buyer,
 * quantity and rate stay too, until the accountant undoes the match.
 */
async function saleEditForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const s = (await saleRows()).find((x) => x.id === id);
  if (!s || s.status !== "confirmed") return null;
  const base = await saleForm(ctx, s.category === CHEMICAL_SCRAP ? CHEMICAL_SCRAP : undefined);
  const matched = s.matchedPaise > 0;
  const fixed = new Set(["category", "unit", "godown", ...(matched ? ["buyer", "quantity", "rate"] : [])]);
  return {
    ...base,
    id: "edit",
    recordId: s.id,
    title: `Edit ${scrapSaleLabel(s.saleNo)}`,
    sub: matched
      ? `${inr(s.matchedPaise)} is matched to it, so the buyer, quantity and rate stay until the accountant undoes the match. Category and godown decide the stock it drew — to change those, cancel it and sell again.`
      : isDrumCategory(s.category)
        ? "More drums are allocated oldest first; fewer puts the most recently recorded back in stock. Category and godown stay — to change those, cancel it and sell again."
        : "Category, unit and godown decide the stock it drew and stay — to change those, cancel it and sell again.",
    submit: "Save changes",
    init: {
      date: s.date,
      buyer: s.buyer,
      category: s.category,
      godown: s.godown ?? "",
      quantity: String(s.quantity),
      unit: s.unit,
      rate: rupeesField(s.ratePaise),
      /* A sale from before the count may name neither; the form then asks. */
      refKind: base.header.find((f) => f.k === "refKind")?.opts?.includes(DOC_KIND.invoice) ? (s.refKind === "none" ? "" : DOC_KIND[s.refKind as keyof typeof DOC_KIND]) : (REF_KIND[s.refKind as keyof typeof REF_KIND] ?? REF_KIND.invoice),
      refDate: s.refDate ?? "",
      externalRef: s.externalRef ?? "",
      dueDate: s.dueDate ?? "",
      remark: s.remark ?? "",
    },
    header: base.header.filter((f) => f.k !== "saveAs").map((f0) => {
      /* Editing a confirmed sale: its document is always asked. */
      const f: FieldSpec = f0.when && "k" in f0.when && f0.when.k === "saveAs" ? { ...f0, when: undefined, reqWhen: undefined, req: true } : f0;
      /* A retired buyer is still this sale's buyer. */
      const g = f.k === "buyer" && f.opts && !f.opts.includes(s.buyer) ? { ...f, opts: [s.buyer, ...f.opts] } : f;
      return fixed.has(f.k) ? { ...g, readOnly: true } : g;
    }),
  };
}

async function saveSaleEdit(ctx: ErpContext, h: Record<string, string>, _l: unknown, id?: string): Promise<Result> {
  if (!can(ctx, "scrapSale")) return refused("scrapSale");
  if (!id) return err("Choose the sale to edit.");
  const s = (await saleRows()).find((x) => x.id === id);
  if (!s) return err("That sale is gone.", "not_found");
  /* The current buyer stays allowed even if retired since; a new one must be active. */
  const buyer = h.buyer === s.buyer ? { id: s.buyerId } : (await buyerOptions()).find((b) => b.name === h.buyer);
  if (!buyer) return fieldErr("buyer", "Choose the scrap buyer.");
  const kind = refKindByLabel(h.refKind);
  if (!kind) return fieldErr("refKind", "Say whether an external invoice was issued.");
  const ratePaise = paise(h.rate);
  if (ratePaise == null) return fieldErr("rate", "Enter the rate.");
  return editScrapSale(actorOf(ctx), id, {
    date: text(h.date) ?? "",
    buyerId: buyer.id,
    quantity: num(h.quantity) ?? 0,
    ratePaise,
    refKind: kind,
    externalRef: kind === "none" ? null : text(h.externalRef),
    refDate: text(h.refDate),
    dueDate: text(h.dueDate),
    remark: text(h.remark),
  });
}

/* ============================================================ the modules */

const emptyDrums: ScreenModule = {
  key: "emptyDrums",
  async load(ctx) {
    const [all, limits, form, base, inUse] = await Promise.all([drumRows(), varianceLimits(), emptyForm(ctx), saleForm(ctx), drumsInUse()]);
    const rows = all.filter((d) => d.status === "available");
    const hist = await drumHistories(rows.map((d) => d.id));
    const sellWhy = why(ctx, "scrapSale");
    return {
      spec: {
        screen: "emptyDrums",
        cols: drumCols([{ k: "status", l: "Status", t: "s" }]),
        hidden: [],
        groups: ["status", "material", "supplier", "godown"],
        chips: "status",
        godownKey: "godown",
        stats: [
          { l: "Empty drums", where: { k: "status", in: [DRUM_STATUS_LABEL.available] } },
          { l: "In use, not yet emptied", where: { flag: "drumInUse" }, tone: "info" },
          { l: "Materials", kind: "distinct", k: "material" },
          { l: "Weight", kind: "sum", k: "kg", missing: "without a weight" },
          { l: "High variance", where: { flag: "drumVariance" }, tone: "danger" },
          { l: "Weight exception", where: { flag: "drumWeightException" }, tone: "warn" },
          { l: "Opening stock", where: { flag: "drumOpening" }, tone: "info" },
        ],
        filters: ["material", "supplier", "kg", "variance"],
        sortDefault: ["emptied", 1],
        newForm: form,
        newLabel: "New empty drum",
        tools: [{ id: "sell", l: "Sell as scrap", href: erpLink("scrapSales"), why: sellWhy }],
        noDataLine: "No Mahek-owned drums in the factory. A lot's drums are listed from the day its GRN is saved, and can be sold once recorded empty.",
      },
      rows: [
        ...rows.map((d) => drumRow(ctx, d, limits, hist, [{ id: "sell", l: "Sell as scrap", primary: true, why: sellWhy, form: oneDrumSale(base, d) }])),
        ...inUseRows(inUse.filter((l) => l.ownership === "mahek"), recordEmpty(form)),
      ],
    };
  },
  forms: {
    empty: saveEmpty,
    async sell(ctx, h, _l, id) {
      if (!id) return err("Pick the drum to sell.");
      return saveSale(ctx, h, id);
    },
  },
  actions: drumActions,
};

const drumReturnable: ScreenModule = {
  key: "drumReturnable",
  async load(ctx) {
    const [all, limits, lots, form] = await Promise.all([drumRows(), varianceLimits(), returnableInUse(), emptyForm(ctx)]);
    const rows = all.filter((d) => d.status === "returnable");
    const hist = await drumHistories(rows.map((d) => d.id));
    const day = today();
    return {
      spec: {
        screen: "drumReturnable",
        cols: drumCols([{ k: "status", l: "Status", t: "s" }, { k: "age", l: "Waiting", t: "s" }]),
        hidden: [],
        groups: ["supplier", "status", "material"],
        chips: "age",
        godownKey: "godown",
        stats: [
          { l: "Empty, waiting to return", where: { k: "status", in: [DRUM_STATUS_LABEL.returnable] } },
          { l: "In use, not yet emptied", where: { flag: "drumInUse" }, tone: "info" },
          { l: "Suppliers", kind: "distinct", k: "supplier" },
          { l: "Weight", kind: "sum", k: "kg", missing: "without a weight" },
          { l: "Over 90 days", where: { k: "age", in: ["90+ days"] }, tone: "danger" },
          { l: "High variance", where: { flag: "drumVariance" }, tone: "warn" },
        ],
        filters: ["supplier", "material", "kg"],
        sortDefault: ["emptied", 1],
        tools: [{ id: "return", l: "Return drums", href: erpLink("drumReturns"), primary: true, why: why(ctx, "scrapSale") }],
        newForm: form,
        newLabel: "New empty drum",
        noDataLine: "No supplier-owned drums in the factory. A returnable lot's drums are listed from the day its GRN is saved.",
      },
      rows: [
        ...rows.map((d) => {
          const row = drumRow(ctx, d, limits, hist, []);
          row.v.age = returnBucket(d.emptiedOn, day);
          return row;
        }),
        ...inUseRows(lots, recordEmpty(form)),
      ],
    };
  },
  forms: { empty: saveEmpty },
  actions: drumActions,
};

const drumReview: ScreenModule = {
  key: "drumReview",
  async load(ctx) {
    const [all, limits, inUse, form] = await Promise.all([drumRows(), varianceLimits(), drumsInUse(), emptyForm(ctx)]);
    const rows = all.filter((d) => d.status === "review");
    const hist = await drumHistories(rows.map((d) => d.id));
    const w = can(ctx, "scrapSale") || can(ctx, "scrapApprove") ? "" : "The Production Head decides";
    return {
      spec: {
        screen: "drumReview",
        cols: drumCols([{ k: "status", l: "Status", t: "s" }, { k: "reason", l: "Why", t: "t" }]),
        hidden: [],
        groups: ["supplier", "status"],
        chips: "status",
        stats: [
          { l: "To review", where: { flag: "drumReview" } },
          { l: "Owner not set, in use", where: { flag: "drumInUse" }, tone: "info" },
          { l: "Suppliers", kind: "distinct", k: "supplier" },
          { l: "Materials", kind: "distinct", k: "material" },
          { l: "High variance", where: { flag: "drumVariance" }, tone: "warn" },
        ],
        filters: ["supplier", "material", "reason"],
        newForm: form,
        newLabel: "New empty drum",
        noDataLine: "Nothing to review. A drum lands here when nobody recorded who owns it.",
      },
      rows: [...rows.map((d) => {
          const row = drumRow(ctx, d, limits, hist, [
            {
              id: "classify",
              l: "Classify",
              primary: true,
              why: w,
              prompt: {
                title: `Whose is ${drumLabel(d.drumNo)}?`,
                sub: `${d.supplier ?? "No supplier"} · ${d.lotNo ?? ""}. Decide from the purchase terms or the supplier — never by guess.`,
                submit: "Save",
                fields: [{ k: "ownership", l: "It belongs to", t: "select", req: true, opts: [OWNERSHIP_LABEL.mahek, OWNERSHIP_LABEL.returnable] }, { k: "note", l: "How you know", t: "area", req: true, mic: true }],
              },
            },
          ]);
          row.v.reason = d.reviewReason;
          return row;
        }),
        ...inUseRows(inUse.filter((l) => l.ownership == null), recordEmpty(form)).map((row) => ({
          ...row,
          actions: [
            ...(row.actions ?? []),
            {
              id: "classifyLot",
              l: "Set GRN's owner",
              why: w,
              prompt: {
                title: "Whose are this GRN's drums?",
                sub: "Decided once for the whole GRN, from the purchase terms or the supplier.",
                submit: "Save",
                fields: [{ k: "ownership", l: "They belong to", t: "select" as const, req: true, opts: [OWNERSHIP_LABEL.mahek, OWNERSHIP_LABEL.returnable] }, { k: "note", l: "How you know", t: "area" as const, req: true }],
              },
            },
          ],
        })),
      ],
    };
  },
  forms: { empty: saveEmpty },
  actions: drumActions,
};

const drumRegister: ScreenModule = {
  key: "drumRegister",
  async load(ctx) {
    const [all, limits, lots] = await Promise.all([drumRows(), varianceLimits(), drumsInUse()]);
    const hist = await drumHistories(all.map((d) => d.id));
    return {
      spec: {
        screen: "drumRegister",
        cols: drumCols([{ k: "ownership", l: "Ownership", t: "s" }, { k: "status", l: "Status", t: "s" }]),
        hidden: [],
        groups: ["status", "ownership", "supplier", "material"],
        chips: "status",
        godownKey: "godown",
        stats: [
          { l: "Drums" },
          { l: "Available", where: { k: "status", in: ["Empty – available"] }, tone: "success" },
          { l: "Returnable", where: { k: "status", in: ["Empty – returnable to supplier"] }, tone: "info" },
          { l: "In use, not yet emptied", where: { flag: "drumInUse" }, tone: "info" },
          { l: "Needs review", where: { k: "status", in: ["Needs review"] }, tone: "warn" },
          { l: "Sold", where: { k: "status", in: ["Sold"] }, tone: "neutral" },
          { l: "High variance", where: { flag: "drumVariance" }, tone: "danger" },
        ],
        filters: ["ownership", "supplier", "material", "kg", "variance"],
        download: true,
        noDataLine: "No drums recorded empty yet.",
      },
      rows: [...all.filter((d) => d.status !== "weighed").map((d) => drumRow(ctx, d, limits, hist)), ...inUseRows(lots)],
    };
  },
  actions: drumActions,
};

/* ------------------------------------------------------------ corrections */

const GOLIVE_KIND = "Go-live drum count (once)";
const COUNT_FIELDS = [
  { k: "plastic", type: "plastic", mahek: true },
  { k: "ms", type: "ms", mahek: true },
  { k: "supPlastic", type: "plastic", mahek: false },
  { k: "supMs", type: "ms", mahek: false },
] as const;

const ADJ_KIND = { opening: "Opening stock (drums already here)", write_off: "Write off (drums gone or damaged)", ownership: "Change of owner" } as const;

async function supplierNames(): Promise<{ id: string; name: string }[]> {
  return db.select({ id: erpSuppliers.id, name: erpSuppliers.name }).from(erpSuppliers).orderBy(asc(erpSuppliers.name));
}

const drumAdjustments: ScreenModule = {
  key: "drumAdjustments",
  async load(ctx) {
    const [rows, sups, gds] = await Promise.all([
      db
        .select({ a: erpDrumAdjustments, supplier: erpSuppliers.name, godown: erpGodowns.name, by: users.name })
        .from(erpDrumAdjustments)
        .leftJoin(erpSuppliers, eq(erpSuppliers.id, erpDrumAdjustments.supplierId))
        .leftJoin(erpGodowns, eq(erpGodowns.id, erpDrumAdjustments.godownId))
        .leftJoin(users, eq(users.id, erpDrumAdjustments.requestedById))
        .orderBy(sql`${erpDrumAdjustments.requestedAt} desc`),
      supplierNames(),
      godownOptions(ctx, { lost: false }),
    ]);
    const deciders = await db.select({ id: users.id, name: users.name }).from(users).where(sql`${users.id} in (select decided_by_id from erp_drum_adjustments where decided_by_id is not null)`);
    const nameOf = new Map(deciders.map((u) => [u.id, u.name]));
    const drumNos = new Map(
      ((await db.execute(sql`select id, drum_no as n from erp_empty_drums where id in (select drum_id from erp_drum_adjustments where drum_id is not null)`)) as unknown as { id: string; n: number }[]).map((r) => [r.id, Number(r.n)]),
    );
    const approver = can(ctx, "scrapApprove");
    const counting = approver && !(await drumGolive());
    const isCorrection = { k: "kind", in: [ADJ_KIND.opening, ADJ_KIND.write_off] };
    const isCount = { k: "kind", eq: GOLIVE_KIND };
    const form: FormSpec = {
      screen: "drumAdjustments",
      id: "new",
      title: approver ? "Drum correction" : "Ask for a drum correction",
      sub: approver ? "Opening stock or a write-off. It is made when you save, with your name and reason." : "Opening stock or a write-off. Somebody who approves drum corrections applies it.",
      submit: approver ? "Save" : "Ask for approval",
      header: [
        { k: "kind", l: "What", t: "select", req: true, opts: [...(counting ? [GOLIVE_KIND] : []), ADJ_KIND.opening, ADJ_KIND.write_off] },
        ...(counting
          ? ([
              { k: "countedOn", l: "Counted on", t: "date", req: true, when: isCount, hint: "Load it the day you count. From then on, empty drums are worked out from what is used." },
              { k: "plastic", l: "Mahek · empty plastic drums", t: "num", min: 0, when: isCount },
              { k: "ms", l: "Mahek · empty MS drums", t: "num", min: 0, when: isCount },
              { k: "countSupplier", l: "Supplier still owed empty drums (optional)", t: "select", opts: sups.map((s) => s.name), when: isCount },
              { k: "supPlastic", l: "Their empty plastic drums", t: "num", min: 0, when: isCount },
              { k: "supMs", l: "Their empty MS drums", t: "num", min: 0, when: isCount },
            ] as FieldSpec[])
          : []),
        { k: "ownership", l: "Whose drums", t: "select", req: true, when: isCorrection, opts: [OWNERSHIP_LABEL.mahek, OWNERSHIP_LABEL.returnable] },
        { k: "supplier", l: "Supplier they belong to", t: "select", opts: sups.map((s) => s.name), when: { k: "ownership", eq: OWNERSHIP_LABEL.returnable }, reqWhen: { k: "ownership", eq: OWNERSHIP_LABEL.returnable } },
        { k: "godown", l: "Godown", t: "select", opts: gds.map((g) => g.name), reqWhen: { k: "kind", in: [ADJ_KIND.opening, GOLIVE_KIND] }, hint: "For a write-off, empty takes the oldest drums anywhere." },
        { k: "quantity", l: "How many drums", t: "num", req: true, min: 1, when: isCorrection, qtyUnit: { base: "drums" } },
        { ...reasonField("Why"), req: false, reqWhen: isCorrection },
      ],
    };
    return {
      spec: {
        screen: "drumAdjustments",
        cols: [
          { k: "asked", l: "Asked", t: "d" },
          { k: "kind", l: "What", t: "b" },
          { k: "detail", l: "Detail", t: "t" },
          { k: "reason", l: "Why", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "by", l: "Asked by", t: "t" },
          { k: "decidedBy", l: "Decided by", t: "t" },
        ],
        hidden: [],
        chips: "status",
        stats: [
          { l: "Corrections" },
          { l: "Pending approval", where: { k: "status", in: ["Pending approval"] }, tone: "warn" },
          { l: "Approved", where: { k: "status", in: ["Approved"] }, tone: "success" },
          { l: "Rejected", where: { k: "status", in: ["Rejected", "Withdrawn"] }, tone: "muted" },
        ],
        filters: ["kind", "by", "decidedBy"],
        newForm: form,
        newLabel: "Ask for a correction",
        noDataLine: "No corrections asked for.",
      },
      rows: rows.map((r) => {
        const a = r.a;
        const mine = a.requestedById === ctx.user.id && !ctx.administrator;
        const decideWhy = a.status !== "pending" ? "Already decided" : !can(ctx, "scrapApprove") ? why(ctx, "scrapApprove") : mine ? "Somebody other than you approves your own request" : "";
        const detail =
          a.kind === "ownership"
            ? `${drumNos.has(a.drumId!) ? drumLabel(drumNos.get(a.drumId!)!) : "Drum"} → ${OWNERSHIP_LABEL[a.newOwnership as DrumOwnership]}`
            : `${a.quantity} drum${a.quantity === 1 ? "" : "s"} · ${OWNERSHIP_LABEL[a.ownership as DrumOwnership]}${r.supplier ? ` · ${r.supplier}` : ""}${r.godown ? ` · ${r.godown}` : ""}`;
        return {
          id: a.id,
          v: {
            asked: calendarDate(a.requestedAt),
            kind: ADJ_KIND[a.kind as keyof typeof ADJ_KIND],
            detail,
            reason: a.reason,
            status: a.status === "pending" ? "Pending approval" : a.status === "approved" ? "Approved" : a.status === "withdrawn" ? "Withdrawn" : "Rejected",
            by: r.by,
            decidedBy: a.decidedById ? (nameOf.get(a.decidedById) ?? null) : null,
          },
          flags: a.status === "pending" ? ["awaitingApproval"] : [],
          title: `${ADJ_KIND[a.kind as keyof typeof ADJ_KIND]} · ${detail}`,
          fields: [{ l: "Why", v: a.reason }, ...(a.decisionNote ? [{ l: "Decision note", v: a.decisionNote }] : []), ...(a.posted?.drums?.length ? [{ l: "Drums it moved", v: String(a.posted.drums.length) }] : [])],
          actions: [
            { id: "approve", l: "Approve", primary: true, why: decideWhy, prompt: { title: "Approve this correction?", sub: detail, submit: "Approve", fields: [{ k: "note", l: "Note (optional)", t: "text" }] } },
            { id: "reject", l: "Reject", why: decideWhy, prompt: { title: "Reject this correction?", submit: "Reject", fields: [{ k: "note", l: "Why it is rejected", t: "area", req: true }] } },
            /* The asker's own way back, while nobody has decided it. */
            ...(a.status === "pending" && a.requestedById === ctx.user.id
              ? [{ id: "withdraw", l: "Withdraw", prompt: { title: "Withdraw this correction?", sub: `${detail}. It stays on the list, marked withdrawn; nothing about the drums changes.`, submit: "Withdraw", fields: [{ k: "note", l: "Why (optional)", t: "text" as const }] } }]
              : []),
          ],
          by: stampLine(r.by, a.requestedAt),
        };
      }),
    };
  },
  forms: {
    async new(ctx, h) {
      if (h.kind === GOLIVE_KIND) {
        if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
        const godownId = await godownIdByName(text(h.godown));
        if (!godownId) return fieldErr("godown", "Choose the godown counted.");
        const countedOn = text(h.countedOn);
        if (!countedOn || countedOn > today()) return fieldErr("countedOn", "Enter the day the drums were counted.");
        const sup = text(h.countSupplier) ? (await supplierNames()).find((s) => s.name === h.countSupplier) : null;
        const lines: CountLine[] = [];
        for (const f of COUNT_FIELDS) {
          const count = num(h[f.k]) ?? 0;
          if (count < 0) return fieldErr(f.k, "A count cannot be below 0.");
          if (!f.mahek && count > 0 && !sup) return fieldErr("countSupplier", "Choose whose drums these are.");
          lines.push({ supplierId: f.mahek ? null : (sup?.id ?? null), type: f.type, count });
        }
        const r = await loadDrumCount(ctx.user.id, { countedOn, godownId, lines });
        if ("error" in r) return err(r.error, "rule_violation");
        await erpAudit(ctx, "erp.drum.golive", "erp_drum_golive", "golive", null, { countedOn, lines: lines.filter((l) => l.count), ...r });
        return okVoid(`${r.loaded} drums loaded${r.replaced ? ` · ${r.replaced} earlier records replaced by the count` : ""}`);
      }
      const kind = h.kind === ADJ_KIND.opening ? "opening" : h.kind === ADJ_KIND.write_off ? "write_off" : null;
      if (!kind) return fieldErr("kind", "Choose what this is.");
      const own = ownershipByLabel(h.ownership);
      if (!own) return fieldErr("ownership", "Choose whose drums.");
      const sup = (await supplierNames()).find((s) => s.name === h.supplier);
      const qty = int(h.quantity);
      return adjust(ctx, { kind, ownership: own, supplierId: sup?.id ?? null, godownId: await godownIdByName(text(h.godown)), quantity: qty ?? 0, reason: h.reason ?? "" });
    },
  },
  actions: {
    async approve(ctx, id, v) {
      if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
      return decideDrumAdjustment(actorOf(ctx), id, true, v.note ?? "", { administrator: ctx.administrator });
    },
    async reject(ctx, id, v) {
      if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
      return decideDrumAdjustment(actorOf(ctx), id, false, v.note ?? "", { administrator: ctx.administrator });
    },
    withdraw: (ctx, id, v) => withdrawDrumAdjustment(actorOf(ctx), id, v.note ?? ""),
  },
};

/* ------------------------------------------------------------ vendor returns */

type SupplierDrums = { id: string; name: string; pending: number; oldest: string | null; buckets: Record<string, number>; returned: number; inUse: number; lent: number; repaid: number };

async function pendingBySupplier(): Promise<SupplierDrums[]> {
  const day = today();
  const [all, lots] = await Promise.all([drumRows(), returnableInUse()]);
  const drums = all.filter((d) => d.supplierId && !d.lentTo && (d.status === "returnable" || d.status === "returned"));
  const sups = new Map<string, SupplierDrums>();
  const blank = (id: string, name: string): SupplierDrums => ({ id, name, pending: 0, oldest: null, buckets: Object.fromEntries(RETURN_BUCKETS.map((b) => [b, 0])), returned: 0, inUse: 0, lent: 0, repaid: 0 });
  /* Still full in the factory: owed back once emptied, but not returnable yet. */
  for (const l of lots) {
    const s = sups.get(l.supplierId) ?? blank(l.supplierId, l.supplier);
    s.inUse += l.inUse;
    sups.set(s.id, s);
  }
  for (const d of drums) {
    const s = sups.get(d.supplierId!) ?? blank(d.supplierId!, d.supplier ?? "");
    if (d.status === "returned") s.returned++;
    else {
      s.pending++;
      const on = d.emptiedOn;
      if (!s.oldest || on < s.oldest) s.oldest = on;
      s.buckets[returnBucket(on, day)]++;
    }
    sups.set(s.id, s);
  }
  /* Mahek drums this supplier holds or was repaid for: what is still owed to Mahek. */
  const names = new Map((await supplierNames()).map((s) => [s.id, s.name]));
  for (const d of all) {
    const to = d.lentTo ?? d.reclaimedFrom;
    if (!to || d.status === "cancelled") continue;
    const s = sups.get(to) ?? blank(to, names.get(to) ?? "");
    s.lent += d.lentTo ? 1 : -1;
    if (d.reclaimedFrom) s.repaid++;
    sups.set(to, s);
  }
  return [...sups.values()];
}

async function returnForm(ctx: ErpContext, supplier?: string): Promise<FormSpec> {
  const [all, live, gds] = await Promise.all([pendingBySupplier(), drumGolive(), godownOptions(ctx, { lost: false })]);
  /* Once counted, Mahek's own can cover a supplier's excess, so any supplier who sends drums can be picked. */
  const pend = all.filter((s) => s.pending > 0 || (live && (s.inUse > 0 || s.returned > 0 || s.lent > 0)));
  return {
    screen: "drumReturns",
    id: "new",
    title: "Returnable drum outward",
    sub: live ? "How many drums went back. The supplier's oldest empties are taken first; any more come from Mahek's own of the type and godown chosen." : "How many drums went back. The oldest waiting drums are taken first.",
    submit: "Save outward",
    init: { date: today(), supplier: supplier ?? "", drumType: "", godown: ctx.workingGodown?.name ?? "" },
    header: [
      { k: "supplier", l: "Supplier", t: "select", req: true, opts: pend.map((s) => s.name), hint: pend.length ? pend.map((s) => `${s.name}: ${s.pending} waiting`).join(" · ") : "No supplier has drums waiting to be returned." },
      { k: "date", l: "Return date", t: "date", req: true },
      { k: "quantity", l: "Drums returned", t: "num", req: true, min: 1, qtyUnit: { base: "drums" } },
      ...(live
        ? ([
            { k: "drumType", l: "Drum type", t: "select", opts: [DRUM_TYPE_LABEL.plastic, DRUM_TYPE_LABEL.ms], hint: "Needed when more go back than the supplier has empty." },
            { k: "godown", l: "From godown", t: "select", opts: gds.map((g) => g.name) },
          ] as FieldSpec[])
        : []),
      { k: "challan", l: "Challan / return reference no.", t: "text" },
      { k: "remark", l: "Remarks", t: "area", mic: true },
    ],
  };
}

async function saveReturn(ctx: ErpContext, h: Record<string, string>): Promise<Result> {
  if (!can(ctx, "scrapSale")) return refused("scrapSale");
  const sup = (await supplierNames()).find((s) => s.name === h.supplier);
  if (!sup) return fieldErr("supplier", "Choose the supplier.");
  const r = await returnDrums(actorOf(ctx), { supplierId: sup.id, date: text(h.date) ?? today(), quantity: int(h.quantity) ?? 0, challanRef: text(h.challan), remark: text(h.remark), drumType: drumTypeByLabel(text(h.drumType)), godownId: await godownIdByName(text(h.godown)) });
  return r.ok ? okVoid(r.message) : r;
}

const drumReturns: ScreenModule = {
  key: "drumReturns",
  async load(ctx) {
    const rows = (await db.execute(sql`
      select r.id, r.return_no as no, r.return_date::text as date, s.name as supplier, r.quantity, r.challan_ref as challan, r.remark, r.status,
             r.cancel_reason as "cancelReason", u.name as by, r.created_at::text as at
        from erp_drum_returns r join erp_suppliers s on s.id = r.supplier_id left join users u on u.id = r.created_by_id
       order by r.return_date desc, r.return_no desc`)) as unknown as { id: string; no: number; date: string; supplier: string; quantity: number; challan: string | null; remark: string | null; status: string; cancelReason: string | null; by: string | null; at: string }[];
    const drums = await drumRows();
    return {
      spec: {
        screen: "drumReturns",
        cols: [
          { k: "no", l: "Outward", t: "mono" },
          { k: "date", l: "Return date", t: "d" },
          { k: "supplier", l: "Supplier", t: "b" },
          { k: "qty", l: "Drums", t: "n" },
          { k: "challan", l: "Challan / reference", t: "mono" },
          { k: "status", l: "Status", t: "s" },
          { k: "by", l: "Recorded by", t: "t" },
        ],
        hidden: [],
        groups: ["supplier"],
        agg: { k: "qty", l: "drums" },
        stats: [
          { l: "Outwards", where: { k: "status", in: ["Returned"] } },
          { l: "Drums returned", kind: "sum", k: "qty", u: "drums", where: { k: "status", in: ["Returned"] } },
          { l: "Suppliers", kind: "distinct", k: "supplier" },
          { l: "Cancelled", where: { k: "status", in: ["Cancelled"] }, tone: "muted" },
        ],
        filters: ["supplier", "status", "qty"],
        newForm: can(ctx, "scrapSale") ? await returnForm(ctx) : undefined,
        newLabel: "Return drums",
        noDataLine: "No drums returned to suppliers yet.",
      },
      rows: rows.map((r) => {
        const mine = drums.filter((d) => d.returnId === r.id);
        return {
          id: r.id,
          v: { no: drumReturnLabel(Number(r.no)), date: r.date, supplier: r.supplier, qty: Number(r.quantity), challan: r.challan, status: r.status === "confirmed" ? "Returned" : "Cancelled", by: r.by },
          flags: [],
          title: `${drumReturnLabel(Number(r.no))} · ${r.quantity} drums to ${r.supplier}`,
          fields: [{ l: "Remarks", v: r.remark ?? "—" }, ...(r.cancelReason ? [{ l: "Cancelled because", v: r.cancelReason }] : [])],
          actions: [
            {
              id: "edit",
              l: "Edit",
              why: r.status !== "confirmed" ? "The outward is cancelled" : why(ctx, "scrapSale"),
              form:
                r.status === "confirmed" && can(ctx, "scrapSale")
                  ? {
                      screen: "drumReturns",
                      id: "edit",
                      recordId: r.id,
                      title: `Edit ${drumReturnLabel(Number(r.no))}`,
                      sub: "The drums have gone, so the supplier and the count stay. A wrong count is cancelled and entered again, which puts the drums back first.",
                      submit: "Save changes",
                      init: { supplier: r.supplier, quantity: String(r.quantity), date: r.date, challan: r.challan ?? "", remark: r.remark ?? "" },
                      header: [
                        { k: "supplier", l: "Supplier", t: "text", readOnly: true },
                        { k: "quantity", l: "Drums returned", t: "num", readOnly: true },
                        { k: "date", l: "Return date", t: "date", req: true },
                        { k: "challan", l: "Challan / return reference no.", t: "text" },
                        { k: "remark", l: "Remarks", t: "area", mic: true },
                      ],
                    }
                  : undefined,
            },
            { id: "cancel", l: "Cancel outward", why: r.status !== "confirmed" ? "Already cancelled" : why(ctx, "scrapApprove"), prompt: { title: `Cancel ${drumReturnLabel(Number(r.no))}?`, sub: "Its drums go back to waiting for return.", submit: "Cancel outward", fields: [reasonField()] }, impact: { kind: "erp-drum-return", id: r.id } },
          ],
          by: stampLine(r.by, r.at),
          panel: {
            kind: "scrap",
            data: {
              figures: [{ l: "Drums", v: String(r.quantity) }],
              sections: [{ title: "Drums allocated (oldest first)", empty: "None — the outward is cancelled.", lines: mine.map((d) => ({ text: `${drumLabel(d.drumNo)} · ${d.lentTo ? "Mahek's own" : (d.material ?? "")}`, sub: `${d.lotNo ?? ""} · PR ${d.prNumber ?? "—"} · emptied ${fd(d.emptiedOn)}` })) }],
              note: "Allocated by the system, oldest first, for traceability — not a record that each drum was checked at the gate.",
            } satisfies ScrapPanel,
          },
        };
      }),
    };
  },
  forms: {
    new: saveReturn,
    async edit(ctx, h, _l, id) {
      if (!can(ctx, "scrapSale")) return refused("scrapSale");
      if (!id) return err("Choose the outward to edit.");
      return editDrumReturn(actorOf(ctx), id, { date: text(h.date) ?? "", challanRef: text(h.challan), remark: text(h.remark) });
    },
  },
  actions: {
    async cancel(ctx, id, v) {
      if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
      const refusal = await confirmImpact("erp-drum-return", id, readConfirmation(v));
      if (refusal) return refusal;
      return cancelDrumReturn(actorOf(ctx), id, v.reason ?? "");
    },
  },
};

/** A supplier's running account of drums: what was counted, what each GRN brought, what went back. */
async function supplierStatements(balances: SupplierDrums[]): Promise<Map<string, ScrapPanel>> {
  const from = (await getConfig())["erp.drums.inUseFrom"];
  const entries = (await db.execute(sql`
    select supplier_id as "supplierId", coalesce(min(recorded_at), now())::date::text as on, 0 as ord, 'Opening count' as what, count(*)::int as n
      from erp_empty_drums where source = 'opening' and supplier_id is not null and status <> 'cancelled' group by supplier_id
    union all
    select p.supplier_id, coalesce(i.received_date, p.purchase_date)::text, 1, 'PR ' || p.pr_number || ' · lot ' || p.lot_no || ' received',
           (coalesce(p.drums, i.drums) - coalesce((select b.emptied from erp_drum_lot_baselines b where b.purchase_id = p.id), 0))::int
      from erp_purchases p join erp_suppliers s on s.id = p.supplier_id left join erp_inward i on i.id = p.inward_id
     where coalesce(p.drum_ownership, i.drum_ownership, s.drum_ownership) = 'returnable' and coalesce(p.drums, i.drums, 0) > 0
       and (coalesce(i.received_date, p.purchase_date) >= ${from}::date or exists (select 1 from erp_empty_drums d where d.purchase_id = p.id))
    union all
    select supplier_id, return_date::text, 2, 'RET-' || return_no || ' returned' || coalesce(' · ' || challan_ref, ''), -quantity
      from erp_drum_returns where status = 'confirmed'
    order by 1, 2, 3`)) as unknown as { supplierId: string; on: string; what: string; n: number }[];
  return new Map(
    balances.map((s) => {
      const mine = Array.from(entries).filter((e) => e.supplierId === s.id && Number(e.n) !== 0);
      const opening = mine.filter((e) => e.what === "Opening count").reduce((t, e) => t + Number(e.n), 0);
      const closing = s.pending + s.inUse - s.lent;
      let bal = 0;
      const lines = mine.map((e) => {
        bal += Number(e.n);
        return { text: `${Number(e.n) > 0 ? "+" : ""}${e.n} · ${e.what}`, sub: `${fd(e.on)} · balance ${bal}`, tone: Number(e.n) < 0 ? ("success" as const) : undefined };
      });
      if (closing !== bal) lines.push({ text: `${closing - bal > 0 ? "+" : ""}${closing - bal} · Corrections and write-offs`, sub: `balance ${closing}`, tone: undefined });
      return [
        s.id,
        {
          figures: [{ l: "Opening balance", v: String(opening) }, { l: "Closing balance", v: String(closing) }, { l: "Ready to return", v: String(s.pending) }],
          sections: [{ title: "Receipts and returns", empty: "Nothing yet.", lines }],
          note: closing < 0 ? "Below zero: more has been returned than received. It is set against what arrives next." : undefined,
        } satisfies ScrapPanel,
      ];
    }),
  );
}

const drumPending: ScreenModule = {
  key: "drumPending",
  async load(ctx) {
    const sups = await pendingBySupplier();
    const statements = await supplierStatements(sups);
    return {
      spec: {
        screen: "drumPending",
        cols: [
          { k: "supplier", l: "Supplier", t: "b" },
          { k: "pending", l: "Waiting to return", t: "n" },
          { k: "inUse", l: "In use, not yet emptied", t: "n" },
          { k: "oldest", l: "Oldest waiting since", t: "d" },
          ...RETURN_BUCKETS.map((b, i) => ({ k: `b${i}`, l: b, t: "n" as const })),
          { k: "received", l: "Received", t: "n" },
          { k: "returned", l: "Returned so far", t: "n" },
          { k: "lent", l: "Owed to Mahek", t: "n" },
          { k: "balance", l: "Balance", t: "n" },
        ],
        hidden: [],
        agg: { k: "pending", l: "waiting" },
        stats: [
          { l: "Suppliers" },
          { l: "Waiting to return", kind: "sum", k: "pending", u: "drums" },
          { l: "In use, not yet emptied", kind: "sum", k: "inUse", u: "drums", tone: "info" },
          { l: "Over 90 days", kind: "sum", k: "b3", u: "drums", tone: "danger" },
          { l: "With drums over 90 days", where: { flag: "late" }, tone: "warn" },
          { l: "Returned so far", kind: "sum", k: "returned", u: "drums", tone: "success" },
        ],
        filters: ["pending", "returned"],
        readOnly: true,
        sortDefault: ["oldest", 1],
        noDataLine: "No supplier-owned drums in the factory.",
      },
      rows: await Promise.all(
        sups.map(async (s) => ({
          id: s.id,
          v: { supplier: s.name, pending: s.pending, inUse: s.inUse, oldest: s.oldest, ...Object.fromEntries(RETURN_BUCKETS.map((b, i) => [`b${i}`, s.buckets[b]])), received: s.pending + s.inUse + s.returned + s.repaid, returned: s.returned + s.repaid + s.lent, lent: s.lent, balance: s.pending + s.inUse - s.lent },
          flags: s.buckets["90+ days"] > 0 ? ["late"] : [],
          panel: { kind: "scrap" as const, data: statements.get(s.id)! },
          title: `${s.name} · ${s.pending} drums waiting${s.inUse ? ` · ${s.inUse} still in use` : ""}`,
          actions: [{ id: "return", l: "Return drums", primary: true, why: s.pending ? why(ctx, "scrapSale") : s.inUse ? "Its drums are still in use. Record them empty first" : "Nothing waiting", form: await returnForm(ctx, s.name) }],
        })),
      ),
    };
  },
  forms: { new: saveReturn },
};

/* ------------------------------------------------------------ scrap sales */

function salePanel(s: SaleRow, allocs: Awaited<ReturnType<typeof allocationRows>>, drums: DrumRow[]): ScrapPanel {
  const live = allocs.filter((a) => !a.voidedAt);
  return {
    figures: [
      { l: "Sale value", v: inr(s.amountPaise) },
      { l: "Received", v: inr(s.matchedPaise), tone: s.matchedPaise > 0 ? "success" : undefined },
      { l: "Outstanding", v: inr(s.outstandingPaise), tone: s.outstandingPaise > 0 ? "danger" : "success" },
    ],
    sections: [
      {
        title: "Receipts matched",
        empty: "Nothing matched yet. Money is matched by the accountant from Scrap sales → Receipts.",
        lines: allocs.map((a) => ({
          text: `${inr(a.amountPaise)} from ${receiptLabel(a.receiptNo)} (${a.mode}, ${fd(a.receiptDate)})`,
          sub: a.voidedAt ? `Undone — ${a.voidReason}` : `Matched by ${a.by ?? "—"}`,
          tone: a.voidedAt ? ("muted" as const) : undefined,
        })),
      },
      ...(drums.length
        ? [{ title: `Drums allocated (${drums.length}, oldest first)`, lines: drums.map((d) => ({ text: `${drumLabel(d.drumNo)} · ${d.material ?? "Opening stock"} · ${d.supplier ?? ""}`, sub: `${d.lotNo ?? "no lot"} · PR ${d.prNumber ?? "—"} · ${kgText(d.actualKg)}` })) }]
        : []),
    ],
    note: live.length ? undefined : drums.length ? "Drums are allocated by the system, oldest first, for traceability — not a record that each drum was checked at dispatch." : undefined,
  };
}

/* Order is priority: what a sale is worth and what is still owed stay on screen at any width. */
const saleCols: ColSpec[] = [
  { k: "no", l: "Sale", t: "mono" },
  { k: "buyer", l: "Scrap buyer", t: "b" },
  { k: "amount", l: "Sale amount", t: "m" },
  { k: "outstanding", l: "Outstanding", t: "m" },
  { k: "state", l: "Payment", t: "s" },
  { k: "date", l: "Date", t: "d" },
  { k: "category", l: "Category", t: "t" },
  { k: "godown", l: "Godown", t: "t" },
  { k: "qty", l: "Quantity", t: "n" },
  { k: "received", l: "Received", t: "m" },
  { k: "rate", l: "Rate", t: "m" },
  { k: "ref", l: "Invoice / reference", t: "mono" },
  { k: "due", l: "Due", t: "d" },
];

function saleValues(s: SaleRow) {
  return {
    no: scrapSaleLabel(s.saleNo),
    date: s.date,
    buyer: s.buyer,
    category: s.category,
    godown: s.godown,
    qty: `${nf(s.quantity)} ${isDrumCategory(s.category) ? "drums" : s.unit}`,
    rate: s.ratePaise,
    amount: s.amountPaise,
    received: s.matchedPaise,
    outstanding: s.outstandingPaise,
    state: s.status === "cancelled" ? "Cancelled" : s.status === "draft" ? "Draft" : paymentState(s.amountPaise, s.matchedPaise) === "Unpaid" ? "Pending" : paymentState(s.amountPaise, s.matchedPaise),
    ref: s.refKind === "none" ? "No external invoice" : s.externalRef,
    due: s.dueDate,
  };
}

async function openReceiptsFor(buyerId: string) {
  return (await receiptRows()).filter((r) => r.status === "active" && r.leftPaise > 0 && (!r.buyerId || r.buyerId === buyerId));
}
const receiptOption = (r: { receiptNo: number; date: string; mode: string; leftPaise: number; payer: string | null; buyer: string | null }) =>
  `${receiptLabel(r.receiptNo)} · ${fd(r.date)} · ${r.mode} · ${inr(r.leftPaise)} unmatched${r.buyer || r.payer ? ` · ${r.buyer ?? r.payer}` : ""}`;

/** Whose hands the cash is in: people by account id, labelled with their name. */
async function heldByField(include: (string | null)[] = []): Promise<FieldSpec> {
  const people = await staffChoices(include);
  return { k: "heldBy", l: "Who has the cash now", t: "select", req: true, opts: people.map((p) => p.id), optLabels: Object.fromEntries(people.map((p) => [p.id, p.name])) };
}

async function saleRowsFor(ctx: ErpContext, rows: SaleRow[]): Promise<ListRow[]> {
  const heldBy = await heldByField([ctx.user.id]);
  const [allocs, drums] = await Promise.all([allocationRows(), drumRows()]);
  const day = today();
  const live = !!(await drumGolive());
  return Promise.all(
    rows.map(async (s) => {
      const open = s.status === "confirmed" && s.outstandingPaise > 0;
      const receipts = open && can(ctx, "scrapAccounts") ? await openReceiptsFor(s.buyerId) : [];
      const matchWhy = !open ? (s.status === "cancelled" ? "The sale is cancelled" : s.status === "draft" ? "Confirm the draft first" : "Nothing outstanding") : why(ctx, "scrapAccounts") || (receipts.length ? "" : "No unmatched receipt from this buyer — record it on Scrap sales → Receipts first");
      const hasMatches = allocs.some((a) => a.saleId === s.id && !a.voidedAt);
      return {
        id: s.id,
        v: { ...saleValues(s), bucket: open ? receivableBucket(s.dueDate, s.date, day) : null },
        flags: open && receivableBucket(s.dueDate, s.date, day) !== "Current" ? ["late"] : [],
        title: `${scrapSaleLabel(s.saleNo)} · ${s.buyer} · ${inr(s.amountPaise)}`,
        header: s.status === "cancelled" ? `Cancelled — ${s.cancelReason}` : s.status === "draft" ? "Draft — no stock has moved and nothing is owed" : `${paymentState(s.amountPaise, s.matchedPaise)} · ${inr(s.outstandingPaise)} outstanding`,
        fields: [
          { l: "Category", v: s.category },
          { l: "Quantity × rate", v: `${nf(s.quantity)} ${s.unit} × ${inr(s.ratePaise)}`, der: true },
          { l: "Invoice / reference", v: s.refKind === "none" ? `No external invoice — traced by ${scrapSaleLabel(s.saleNo)}` : `${s.refKind === "invoice" ? "Invoice" : "Reference"} ${s.externalRef}` },
          { l: "From godown", v: s.godown ?? "Any" },
          { l: "Remarks", v: s.remark ?? "—" },
        ],
        actions: [
          ...(s.status === "draft"
            ? [
                {
                  id: "confirm",
                  l: "Confirm sale",
                  primary: true,
                  why: why(ctx, "scrapSale"),
                  prompt: {
                    title: `Confirm ${scrapSaleLabel(s.saleNo)}`,
                    sub: "Enter the Tally bill or delivery challan. Stock moves and the amount falls due.",
                    submit: "Confirm",
                    fields: [
                      { k: "refKind", l: "Document", t: "select" as const, req: true, opts: Object.values(DOC_KIND) },
                      { k: "externalRef", l: "Bill / challan number", t: "text" as const, req: true },
                      { k: "refDate", l: "Bill / challan date", t: "date" as const, req: true },
                    ],
                  },
                },
              ]
            : []),
          ...(live && open
            ? [
                {
                  id: "cash",
                  l: "Record cash",
                  why: can(ctx, "scrapSale") || can(ctx, "scrapAccounts") ? "" : why(ctx, "scrapSale"),
                  prompt: {
                    title: `Cash for ${scrapSaleLabel(s.saleNo)}`,
                    sub: `${inr(s.outstandingPaise)} outstanding. It counts at once and goes into Petty Cash.`,
                    submit: "Record cash",
                    fields: [
                      { k: "amount", l: "Amount (₹)", t: "num" as const, req: true, min: 0.01, max: s.outstandingPaise / 100 },
                      { k: "date", l: "Received on", t: "date" as const, req: true },
                      { k: "collectedBy", l: "Collected by", t: "text" as const, req: true },
                      heldBy,
                    ],
                  },
                },
              ]
            : []),
          { id: "edit", l: "Edit", loadsForm: true, why: saleEditWhy(ctx, s) },
          {
            id: "match",
            l: "Match a receipt",
            primary: true,
            why: matchWhy,
            prompt: {
              title: `Match money to ${scrapSaleLabel(s.saleNo)}`,
              sub: `${inr(s.outstandingPaise)} outstanding. Never more than the receipt has left, nor more than is owed.`,
              submit: "Match",
              fields: [
                { k: "receipt", l: "Receipt", t: "select", req: true, opts: receipts.map(receiptOption) },
                { k: "amount", l: "Amount to match (₹)", t: "num", req: true, min: 0.01, max: s.outstandingPaise / 100 },
              ],
            },
          },
          {
            id: "cancel",
            l: "Cancel sale",
            why: s.status === "cancelled" ? "Already cancelled" : hasMatches ? "Money is matched to it — the accountant undoes the match first" : why(ctx, "scrapApprove"),
            prompt: { title: `Cancel ${scrapSaleLabel(s.saleNo)}?`, sub: s.status === "draft" ? "The draft is kept, marked cancelled." : isDrumCategory(s.category) ? "Its drums go back to Mahek stock." : "Its quantity goes back to scrap stock.", submit: "Cancel sale", fields: [reasonField()] },
            impact: { kind: "erp-scrap-sale", id: s.id },
          },
        ],
        by: stampLine(s.by, s.createdAt),
        panel: { kind: "scrap", data: salePanel(s, allocs.filter((a) => a.saleId === s.id), drums.filter((d) => d.saleId === s.id)) },
      };
    }),
  );
}

const saleActions: ScreenModule["actions"] = {
  async confirm(ctx, id, v) {
    if (!can(ctx, "scrapSale")) return refused("scrapSale");
    const kind = refKindByLabel(v.refKind);
    if (kind !== "invoice" && kind !== "challan") return fieldErr("refKind", "Choose Tally Bill or Delivery Challan.");
    return confirmScrapSale(actorOf(ctx), id, { refKind: kind, externalRef: text(v.externalRef), refDate: text(v.refDate) });
  },
  async cash(ctx, id, v) {
    if (!can(ctx, "scrapSale") && !can(ctx, "scrapAccounts")) return refused("scrapSale");
    const amount = paise(v.amount);
    if (amount == null) return fieldErr("amount", "Enter the amount.");
    return recordScrapCash(actorOf(ctx), id, { amountPaise: amount, date: text(v.date) ?? "", collectedBy: text(v.collectedBy) ?? "", heldBy: text(v.heldBy) });
  },
  async match(ctx, id, v) {
    if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
    const no = Number(/^RCPT-(\d+)/.exec(v.receipt ?? "")?.[1]);
    const rc = (await receiptRows()).find((r) => r.receiptNo === no);
    if (!rc) return fieldErr("receipt", "Choose the receipt.");
    const amount = paise(v.amount);
    if (amount == null) return fieldErr("amount", "Enter the amount.");
    return allocateReceipt(actorOf(ctx), rc.id, id, amount);
  },
  async cancel(ctx, id, v) {
    if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
    const refusal = await confirmImpact("erp-scrap-sale", id, readConfirmation(v));
    if (refusal) return refusal;
    return cancelScrapSale(actorOf(ctx), id, v.reason ?? "");
  },
};

const scrapSales: ScreenModule = {
  key: "scrapSales",
  async load(ctx) {
    const rows = (await saleRows()).filter((s) => s.status === "draft" || calendarDate(new Date(s.createdAt)) === today());
    return {
      spec: {
        screen: "scrapSales",
        cols: saleCols,
        hidden: [],
        groups: ["buyer", "category", "state"],
        agg: { k: "amount", l: "sold" },
        chips: "state",
        stats: [
          { l: "Sales" },
          { l: "Buyers", kind: "distinct", k: "buyer" },
          { l: "Sold", kind: "sum", k: "amount" },
          { l: "Received", kind: "sum", k: "received", tone: "success" },
          { l: "Outstanding", kind: "sum", k: "outstanding", tone: "warn" },
          { l: "Overdue", where: { flag: "late" }, tone: "danger" },
        ],
        filters: ["buyer", "category", "amount", "outstanding"],
        download: true,
        newForm: can(ctx, "scrapSale") ? await saleForm(ctx) : undefined,
        newLabel: "New scrap sale",
        noDataLine: "No drafts, and nothing sold today. Every sale is under Sale History.",
      },
      rows: await saleRowsFor(ctx, rows),
    };
  },
  forms: { new: (ctx, h) => saveSale(ctx, h), edit: saveSaleEdit },
  formLoaders: { edit: saleEditForm },
  actions: saleActions,
};

const scrapHistory: ScreenModule = {
  key: "scrapHistory",
  async load(ctx) {
    const rows = (await saleRows()).filter((s) => s.status !== "draft");
    return {
      spec: {
        screen: "scrapHistory",
        cols: saleCols,
        hidden: [],
        groups: ["buyer", "category", "state"],
        agg: { k: "amount", l: "sold" },
        chips: "state",
        stats: [
          { l: "Sales" },
          { l: "Sold", kind: "sum", k: "amount" },
          { l: "Received", kind: "sum", k: "received", tone: "success" },
          { l: "Outstanding", kind: "sum", k: "outstanding", tone: "warn" },
        ],
        filters: ["buyer", "category", "state", "ref", "date"],
        download: true,
        noDataLine: "No scrap sold yet.",
      },
      rows: await saleRowsFor(ctx, rows),
    };
  },
  formLoaders: { edit: saleEditForm },
  actions: saleActions,
};

const scrapReceivables: ScreenModule = {
  key: "scrapReceivables",
  async load(ctx) {
    const rows = (await saleRows()).filter((s) => s.status === "confirmed" && s.outstandingPaise > 0);
    return {
      spec: {
        screen: "scrapReceivables",
        cols: [...saleCols, { k: "bucket", l: "Ageing (days past due)", t: "s" }],
        hidden: [],
        groups: ["buyer", "bucket"],
        agg: { k: "outstanding", l: "outstanding" },
        chips: "bucket",
        stats: [
          { l: "Open sales" },
          { l: "Buyers", kind: "distinct", k: "buyer" },
          { l: "Outstanding", kind: "sum", k: "outstanding", tone: "warn" },
          { l: "Past due", where: { flag: "late" }, tone: "danger" },
          { l: "Over 60 days", kind: "sum", k: "outstanding", where: { k: "bucket", in: ["60+"] }, tone: "danger" },
        ],
        filters: ["buyer", "category", "state", "outstanding"],
        download: true,
        sortDefault: ["due", 1],
        noDataLine: "Nothing outstanding on scrap sales.",
      },
      rows: (await saleRowsFor(ctx, rows)).sort((a, b) => AGE_BUCKETS.indexOf(b.v.bucket as never) - AGE_BUCKETS.indexOf(a.v.bucket as never)),
    };
  },
  /* Its rows are Sales' rows: Edit loads Sales' form, which saves on Sales. */
  formLoaders: { edit: saleEditForm },
  actions: saleActions,
};

/* ------------------------------------------------------------ scrap stock */

const scrapStockScreen: ScreenModule = {
  key: "scrapStock",
  async load(ctx) {
    const [stock, gds, drumsAt] = await Promise.all([
      scrapStock(),
      db.select({ id: erpGodowns.id, name: erpGodowns.name }).from(erpGodowns),
      db.execute(sql`select g.name as godown, count(*)::int as n from erp_empty_drums d join erp_godowns g on g.id = d.godown_id where d.status = 'available' group by g.name`) as unknown as Promise<{ godown: string; n: number }[]>,
    ]);
    const gName = new Map(gds.map((g) => [g.id, g.name]));
    const cats = await refValues("scrapCategory");
    const gOpts = await godownOptions(ctx, { lost: false });
    const chemicalForm = (await drumGolive()) ? await saleForm(ctx, CHEMICAL_SCRAP) : null;
    const rows: ListRow[] = [
      ...drumsAt.map((d) => ({
        id: `drum:${d.godown}`,
        v: { category: DRUM_CATEGORY, godown: d.godown, onHand: Number(d.n), unit: "Pcs" },
        flags: [],
        title: `${DRUM_CATEGORY} · ${d.godown}`,
        header: "Mahek-owned empty drums only. Drums that go back to a supplier are never scrap.",
        actions: [{ id: "open", l: "Open the drums", href: erpLink("emptyDrums") }],
      })),
      ...stock
        .filter((s) => s.available !== 0)
        .map((s) => ({
          id: `${s.category}|${s.unit}|${s.godownId}`,
          v: { category: s.category, godown: s.godownId ? (gName.get(s.godownId) ?? "") : "Any", onHand: s.available, unit: s.unit },
          flags: s.available < 0 ? ["below"] : [],
          title: `${s.category} · ${s.godownId ? gName.get(s.godownId) : "Any"}`,
          header: "Recorded, less what was sold.",
          ...(chemicalForm && s.category === CHEMICAL_SCRAP
            ? { actions: [{ id: "sellChemical", l: "Sell chemical scrap", primary: true, why: why(ctx, "scrapSale"), form: { ...chemicalForm, screen: "scrapStock", id: "sellChemical", title: "Sell chemical scrap", init: { ...chemicalForm.init, category: CHEMICAL_SCRAP, unit: s.unit, godown: s.godownId ? (gName.get(s.godownId) ?? "") : "" } } }] }
            : {}),
        })),
    ];
    return {
      spec: {
        screen: "scrapStock",
        cols: [
          { k: "category", l: "Category", t: "b" },
          { k: "onHand", l: "On hand", t: "n" },
          { k: "unit", l: "Unit", t: "t" },
          { k: "godown", l: "Godown", t: "t" },
        ],
        hidden: [],
        groups: ["category"],
        godownKey: "godown",
        stats: [
          { l: "Stock lines" },
          { l: "Categories", kind: "distinct", k: "category" },
          { l: "Below zero", where: { flag: "below" }, tone: "danger" },
        ],
        filters: ["category", "unit", "onHand"],
        newForm: {
          screen: "scrapStock",
          id: "new",
          title: "Record scrap",
          sub: "Plastic, cardboard and other scrap, by category. Empty drums are recorded on Empty drums.",
          submit: "Save",
          init: { date: today(), godown: ctx.workingGodown?.name ?? "", unit: "Kg" },
          header: [
            { k: "date", l: "Date", t: "date", req: true },
            { k: "category", l: "Category", t: "select", req: true, opts: cats },
            godownField(gOpts),
            { k: "quantity", l: "Quantity", t: "num", req: true, min: 0.001, qtyUnit: { of: "unit" } },
            { k: "unit", l: "Unit", t: "select", req: true, opts: ["Kg", "Pcs"], hint: "What it is kept in. The quantity can be typed in any unit of this kind." },
            { k: "note", l: "Note", t: "area", mic: true },
          ],
        },
        newLabel: "New scrap entry",
        noDataLine: "No scrap on hand.",
      },
      rows,
    };
  },
  forms: {
    sellChemical: (ctx, h) => saveSale(ctx, h, undefined, CHEMICAL_SCRAP),
    async new(ctx, h) {
      const godownId = await godownIdByName(text(h.godown));
      if (!godownId) return fieldErr("godown", "Choose the godown.");
      const cats = await refValues("scrapCategory");
      if (!cats.includes(h.category ?? "")) return fieldErr("category", "Choose a category.");
      return recordScrapEntry(actorOf(ctx), { date: text(h.date) ?? today(), category: h.category!, godownId, quantity: num(h.quantity) ?? 0, unit: h.unit === "Pcs" ? "Pcs" : "Kg", note: text(h.note) });
    },
  },
};

const scrapEntries: ScreenModule = {
  key: "scrapEntries",
  async load(ctx) {
    const rows = await db
      .select({ e: erpScrapEntries, godown: erpGodowns.name, by: users.name })
      .from(erpScrapEntries)
      .innerJoin(erpGodowns, eq(erpGodowns.id, erpScrapEntries.godownId))
      .leftJoin(users, eq(users.id, erpScrapEntries.createdById))
      .orderBy(sql`${erpScrapEntries.entryDate} desc`);
    return {
      spec: {
        screen: "scrapEntries",
        cols: [
          { k: "date", l: "Date", t: "d" },
          { k: "category", l: "Category", t: "b" },
          { k: "qty", l: "Quantity", t: "n" },
          { k: "unit", l: "Unit", t: "t" },
          { k: "godown", l: "Godown", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "by", l: "Recorded by", t: "t" },
        ],
        hidden: [],
        groups: ["category", "godown"],
        agg: { k: "qty", l: "recorded" },
        godownKey: "godown",
        stats: [
          { l: "Entries", where: { k: "status", in: ["Recorded"] } },
          { l: "Categories", kind: "distinct", k: "category" },
          { l: "Cancelled", where: { k: "status", in: ["Cancelled"] }, tone: "muted" },
        ],
        filters: ["category", "status", "unit", "by"],
        noDataLine: "No scrap recorded yet.",
      },
      rows: rows.map((r) => ({
        id: r.e.id,
        v: { date: r.e.entryDate, category: r.e.category, qty: r.e.quantity, unit: r.e.unit, godown: r.godown, status: r.e.status === "active" ? "Recorded" : "Cancelled", by: r.by },
        flags: [],
        title: `${nf(r.e.quantity)} ${r.e.unit} of ${r.e.category}`,
        fields: [{ l: "Note", v: r.e.note ?? "—" }, ...(r.e.cancelReason ? [{ l: "Cancelled because", v: r.e.cancelReason }] : [])],
        actions: [{ id: "cancel", l: "Cancel entry", why: r.e.status !== "active" ? "Already cancelled" : why(ctx, "scrapApprove"), prompt: { title: "Cancel this scrap entry?", submit: "Cancel entry", fields: [reasonField()] }, impact: { kind: "erp-scrap-entry", id: r.e.id } }],
        by: stampLine(r.by, r.e.createdAt),
      })),
    };
  },
  actions: {
    async cancel(ctx, id, v) {
      if (!can(ctx, "scrapApprove")) return refused("scrapApprove");
      const refusal = await confirmImpact("erp-scrap-entry", id, readConfirmation(v));
      if (refusal) return refusal;
      return cancelScrapEntry(actorOf(ctx), id, v.reason ?? "");
    },
  },
};

/* ------------------------------------------------------------ scrap buyers */

const scrapBuyers: ScreenModule = {
  key: "scrapBuyers",
  async load(ctx) {
    const [buyers, sales, allocs] = await Promise.all([db.select().from(erpScrapBuyers).orderBy(asc(erpScrapBuyers.name)), saleRows(), allocationRows()]);
    const day = today();
    const form: FormSpec = {
      screen: "scrapBuyers",
      id: "new",
      title: "New scrap buyer",
      submit: "Add buyer",
      header: [
        { k: "name", l: "Name", t: "text", req: true },
        { k: "phone", l: "Phone", t: "text" },
        { k: "gstin", l: "GSTIN", t: "text" },
        { k: "address", l: "Address", t: "area" },
      ],
    };
    return {
      spec: {
        screen: "scrapBuyers",
        cols: [
          { k: "name", l: "Scrap buyer", t: "b" },
          { k: "phone", l: "Phone", t: "ph" },
          { k: "sales", l: "Sales", t: "n" },
          { k: "sold", l: "Sold", t: "m" },
          { k: "received", l: "Received", t: "m" },
          { k: "outstanding", l: "Outstanding", t: "m" },
          ...AGE_BUCKETS.map((b, i) => ({ k: `a${i}`, l: b, t: "m" as const })),
        ],
        hidden: [],
        agg: { k: "outstanding", l: "outstanding" },
        stats: [
          { l: "Buyers" },
          { l: "Sold", kind: "sum", k: "sold" },
          { l: "Received", kind: "sum", k: "received", tone: "success" },
          { l: "Outstanding", kind: "sum", k: "outstanding", tone: "warn" },
          { l: "Retired", where: { flag: "inactive" }, tone: "muted" },
        ],
        filters: ["sales", "sold", "outstanding"],
        newForm: can(ctx, "scrapSale") || can(ctx, "scrapAccounts") ? form : undefined,
        newLabel: "New scrap buyer",
        noDataLine: "No scrap buyers yet.",
      },
      rows: buyers.map((b) => {
        const mine = sales.filter((s) => s.buyerId === b.id && s.status === "confirmed");
        const buckets = Object.fromEntries(AGE_BUCKETS.map((x) => [x, 0])) as Record<string, number>;
        for (const s of mine) if (s.outstandingPaise > 0) buckets[receivableBucket(s.dueDate, s.date, day)] += s.outstandingPaise;
        /* The ledger: each sale a debit, each match a credit, in date order, with the running balance. */
        const entries = [
          ...mine.map((s) => ({ at: s.date, text: `${scrapSaleLabel(s.saleNo)} · ${s.category} · ${nf(s.quantity)} ${s.unit}${s.dueDate ? ` · due ${fd(s.dueDate)}` : ""}`, debit: s.amountPaise, credit: 0 })),
          ...allocs.filter((a) => !a.voidedAt && mine.some((s) => s.id === a.saleId)).map((a) => ({ at: a.receiptDate, text: `${receiptLabel(a.receiptNo)} (${a.mode}) against ${scrapSaleLabel(a.saleNo)}`, debit: 0, credit: a.amountPaise })),
        ].sort((x, y) => x.at.localeCompare(y.at) || y.debit - x.debit);
        let bal = 0;
        const sold = mine.reduce((t, s) => t + s.amountPaise, 0);
        const received = mine.reduce((t, s) => t + s.matchedPaise, 0);
        const outstandingNow = mine.reduce((t, s) => t + s.outstandingPaise, 0);
        return {
          id: b.id,
          v: { name: b.name, phone: b.phone, sales: mine.length, sold, received, outstanding: outstandingNow, ...Object.fromEntries(AGE_BUCKETS.map((x, i) => [`a${i}`, buckets[x] || null])) },
          flags: b.active ? [] : ["inactive"],
          title: b.name,
          fields: [{ l: "GSTIN", v: b.gstin ?? "—" }, { l: "Address", v: b.address ?? "—" }],
          contacts: b.phone ? [{ l: "Call", href: `tel:${b.phone}` }] : [],
          actions: [
            {
              id: "edit",
              l: "Edit",
              why: can(ctx, "scrapSale") || can(ctx, "scrapAccounts") ? "" : why(ctx, "scrapSale"),
              form: { ...form, id: "edit", recordId: b.id, title: `Edit ${b.name}`, submit: "Save changes", init: { name: b.name, phone: b.phone ?? "", gstin: b.gstin ?? "", address: b.address ?? "" } },
            },
            b.active ? { id: "retire", l: "Retire", why: why(ctx, "scrapSale"), impact: { kind: "erp-scrap-buyer", id: b.id } } : { id: "restore", l: "Restore", why: why(ctx, "scrapSale") },
          ],
          by: stampLine(null, b.createdAt),
          panel: {
            kind: "scrap",
            data: {
              figures: [
                { l: "Sold", v: inr(sold) },
                { l: "Received", v: inr(received), tone: "success" },
                { l: "Outstanding", v: inr(outstandingNow), tone: outstandingNow > 0 ? "danger" : "success" },
              ],
              sections: [
                {
                  title: "Ledger",
                  empty: "No sales yet.",
                  lines: entries.map((e) => {
                    bal += e.debit - e.credit;
                    return { text: `${e.debit ? "Debit " + inr(e.debit) : "Credit " + inr(e.credit)} · ${e.text}`, sub: `${fd(e.at)} · balance ${inr(bal)}`, tone: e.credit ? ("success" as const) : undefined };
                  }),
                },
              ],
            } satisfies ScrapPanel,
          },
        };
      }),
    };
  },
  forms: {
    async new(ctx, h) {
      if (!can(ctx, "scrapSale") && !can(ctx, "scrapAccounts")) return refused("scrapSale");
      const name = text(h.name);
      if (!name) return fieldErr("name", "Enter the buyer's name.");
      const [dup] = (await db.execute(sql`select id from erp_scrap_buyers where lower(name) = lower(${name})`)) as unknown as { id: string }[];
      if (dup) return fieldErr("name", "A scrap buyer of that name already exists.");
      const id = erpId("sbuy");
      await db.insert(erpScrapBuyers).values({ id, name, phone: text(h.phone), gstin: text(h.gstin)?.toUpperCase() ?? null, address: text(h.address), createdById: ctx.user.id });
      await erpAudit(ctx, "erp.scrapBuyer.create", "erp_scrap_buyer", id, null, { name });
      return okVoid(`${name} added`);
    },
    async edit(ctx, h, _l, id) {
      if (!can(ctx, "scrapSale") && !can(ctx, "scrapAccounts")) return refused("scrapSale");
      if (!id) return err("Choose the buyer to edit.");
      const name = text(h.name);
      if (!name) return fieldErr("name", "Enter the buyer's name.");
      const [dup] = (await db.execute(sql`select id from erp_scrap_buyers where lower(name) = lower(${name}) and id <> ${id}`)) as unknown as { id: string }[];
      if (dup) return fieldErr("name", "A scrap buyer of that name already exists.");
      const [before] = await db.select().from(erpScrapBuyers).where(eq(erpScrapBuyers.id, id));
      if (!before) return err("That scrap buyer no longer exists.");
      const after = { name, phone: text(h.phone), gstin: text(h.gstin)?.toUpperCase() ?? null, address: text(h.address) };
      await db.update(erpScrapBuyers).set(after).where(eq(erpScrapBuyers.id, id));
      await erpAudit(ctx, "erp.scrapBuyer.edit", "erp_scrap_buyer", id, { name: before.name, phone: before.phone, gstin: before.gstin, address: before.address }, after);
      return okVoid("Saved");
    },
  },
  actions: {
    async retire(ctx, id, v) {
      if (!can(ctx, "scrapSale")) return refused("scrapSale");
      const refusal = await confirmImpact("erp-scrap-buyer", id, readConfirmation(v));
      if (refusal) return refusal;
      await db.update(erpScrapBuyers).set({ active: false }).where(eq(erpScrapBuyers.id, id));
      await erpAudit(ctx, "erp.scrapBuyer.retire", "erp_scrap_buyer", id);
      return okVoid("Retired");
    },
    async restore(ctx, id) {
      if (!can(ctx, "scrapSale")) return refused("scrapSale");
      await db.update(erpScrapBuyers).set({ active: true }).where(eq(erpScrapBuyers.id, id));
      await erpAudit(ctx, "erp.scrapBuyer.restore", "erp_scrap_buyer", id);
      return okVoid("Restored");
    },
  },
};

/* ------------------------------------------------------------ Scrap buyers' receipts */

/** The receipt form as New draws it; Edit starts from it. */
function receiptFormOf(buyers: { name: string }[], accounts: Awaited<ReturnType<typeof moneyAccounts>>, heldBy: FieldSpec): FormSpec {
  const live = accounts.filter((a) => a.active);
  return {
    screen: "cashReceipts",
    id: "new",
    title: "Record a receipt",
    sub: "Money from a scrap buyer. Match it to the sales it pays for.",
    submit: "Save receipt",
    init: { date: today(), mode: "Bank transfer", into: live.find((a) => a.kind === "bank")?.name ?? "" },
    header: [
      { k: "date", l: "Received on", t: "date", req: true },
      { k: "mode", l: "Mode", t: "select", req: true, opts: RECEIPT_MODES },
      { k: "into", l: "Received into", t: "select", req: true, opts: live.map((a) => a.name), hint: "The Petty Cash account it landed in — cash goes to Cash in Hand." },
      { ...heldBy, when: { k: "into", in: live.filter((a) => a.kind !== "bank").map((a) => a.name) } },
      { k: "amount", l: "Amount (₹)", t: "num", req: true, min: 0.01 },
      /* One of the two is needed — the save refuses money from nobody — so each is required while the other is empty. */
      { k: "buyer", l: "Scrap buyer", t: "select", opts: buyers.map((b) => b.name), reqWhen: { k: "payer", eq: "" }, hint: "Leave empty if the bank line does not say who — name the payer instead." },
      { k: "payer", l: "Payer as on the bank line", t: "text", reqWhen: { k: "buyer", eq: "" } },
      { k: "reference", l: "UTR / cheque no. / slip", t: "text" },
      { k: "note", l: "Note", t: "area" },
    ],
  };
}

/** Why a receipt's Edit is locked, or "". */
const receiptEditWhy = (ctx: ErpContext, r: { status: string }) => (r.status !== "active" ? "This receipt is void" : why(ctx, "scrapAccounts"));

/**
 * Edit opens the receipt's form, filled in. While it is matched to a sale its
 * money — amount, buyer, mode, account — stays; a bank match or cash paid
 * onward from it keeps the amount and the account too (Petty Cash says so on
 * save). The date, payer, reference and note can always be put right.
 */
async function receiptEditForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [rows, buyers, accounts] = await Promise.all([receiptRows(), buyerOptions(), moneyAccounts()]);
  const r = rows.find((x) => x.id === id);
  if (!r || r.status !== "active") return null;
  const [t] = await txnRows(sql`t.scrap_receipt_id = ${id} and t.status = 'active'`);
  const base = receiptFormOf(buyers, accounts, await heldByField([t?.toHolderId ?? null]));
  const matched = r.matchedPaise > 0;
  const bank = !!t && t.matchedPaise > 0;
  const used = !!t && t.usedPaise > 0;
  const fixed = new Set([...(matched ? ["amount", "buyer", "mode", "into"] : []), ...(bank ? ["amount", "into"] : []), ...(used ? ["into"] : []), ...(t ? [] : ["into"])]);
  const why = [
    matched ? `${inr(r.matchedPaise)} of it is matched to sales — undo the match to change the amount, buyer, mode or account` : "",
    bank ? "its money is matched to a bank line" : "",
    used ? `${inr(t!.usedPaise)} of its cash has been paid onward` : "",
  ].filter(Boolean);
  return {
    ...base,
    id: "edit",
    recordId: r.id,
    title: `Edit ${receiptLabel(r.receiptNo)}`,
    sub: why.length ? `${why.join("; ")}. The date, payer, reference and note can still be corrected.` : "The receipt and its Petty Cash entry are corrected together.",
    submit: "Save changes",
    init: { date: r.date, mode: r.mode, into: t?.to ?? "", heldBy: t?.toHolderId ?? "", amount: rupeesField(r.amountPaise), buyer: r.buyer ?? "", payer: r.payer ?? "", reference: r.reference ?? "", note: r.note ?? "" },
    header: base.header.map((f) => {
      /* A retired buyer, or a closed account, is still this receipt's. */
      const withOwn = f.k === "buyer" && r.buyer && f.opts && !f.opts.includes(r.buyer) ? { ...f, opts: [r.buyer, ...f.opts] } : f.k === "into" && t?.to && f.opts && !f.opts.includes(t.to) ? { ...f, opts: [t.to, ...f.opts] } : f;
      /* A receipt from before holders were recorded can still be corrected without naming one. */
      if (f.k === "heldBy") return { ...f, req: !!t?.toHolderId };
      const g = f.k === "into" && !t ? { ...withOwn, req: false, hint: "Recorded before Petty Cash — no account to correct." } : withOwn;
      return fixed.has(f.k) ? { ...g, readOnly: true } : g;
    }),
  };
}

const cashReceipts: ScreenModule = {
  key: "cashReceipts",
  async load(ctx) {
    const [rows, buyers, sales, allocs, accounts] = await Promise.all([receiptRows(), buyerOptions(), saleRows(), allocationRows(), moneyAccounts()]);
    const acc = can(ctx, "scrapAccounts");
    const form = receiptFormOf(buyers, accounts, await heldByField([ctx.user.id]));
    return {
      spec: {
        screen: "cashReceipts",
        cols: [
          { k: "no", l: "Receipt", t: "mono" },
          { k: "date", l: "Received", t: "d" },
          { k: "from", l: "From", t: "b" },
          { k: "mode", l: "Mode", t: "s" },
          { k: "amount", l: "Amount", t: "m" },
          { k: "matched", l: "Matched", t: "m" },
          { k: "left", l: "Unmatched", t: "m" },
          { k: "reference", l: "Reference", t: "mono" },
          { k: "state", l: "State", t: "s" },
        ],
        hidden: [],
        groups: ["from", "mode", "state"],
        chips: "state",
        agg: { k: "left", l: "unmatched" },
        stats: [
          { l: "Receipts" },
          { l: "Payers", kind: "distinct", k: "from" },
          { l: "Received", kind: "sum", k: "amount" },
          { l: "Matched", kind: "sum", k: "matched", tone: "success" },
          { l: "Unmatched", kind: "sum", k: "left", tone: "warn" },
          { l: "Not fully matched", where: { flag: "unmatched" }, tone: "warn" },
        ],
        filters: ["from", "mode", "amount", "left"],
        newForm: acc ? form : undefined,
        newLabel: "New receipt",
        noDataLine: "No receipts yet. A payment is recorded here, then matched to its sales.",
      },
      rows: rows.map((r) => {
        const live = r.status === "active";
        const open = sales.filter((s) => s.status === "confirmed" && s.outstandingPaise > 0 && (!r.buyerId || s.buyerId === r.buyerId));
        const mine = allocs.filter((a) => a.receiptId === r.id);
        const liveMatches = mine.filter((a) => !a.voidedAt);
        const matchWhy = !live ? "This receipt is void" : r.leftPaise <= 0 ? "Fully matched" : !open.length ? "No outstanding scrap sale for this buyer" : why(ctx, "scrapAccounts");
        const plan = suggestAllocation(r.leftPaise, open.map((s) => ({ id: s.id, due: s.dueDate ?? s.date, outstandingPaise: s.outstandingPaise })));
        return {
          id: r.id,
          v: {
            no: receiptLabel(r.receiptNo),
            date: r.date,
            from: r.buyer ?? r.payer ?? "—",
            mode: r.mode,
            amount: r.amountPaise,
            matched: r.matchedPaise,
            left: r.leftPaise,
            reference: r.reference,
            state: !live ? "Void" : r.leftPaise <= 0 ? "Matched" : r.matchedPaise > 0 ? "Part matched" : "Not matched",
          },
          flags: live && r.leftPaise > 0 ? ["unmatched"] : [],
          title: `${receiptLabel(r.receiptNo)} · ${inr(r.amountPaise)} · ${r.buyer ?? r.payer ?? ""}`,
          fields: [{ l: "Note", v: r.note ?? "—" }],
          actions: [
            { id: "edit", l: "Edit", loadsForm: true, why: receiptEditWhy(ctx, r) },
            {
              id: "match",
              l: "Match to a sale",
              primary: true,
              why: matchWhy,
              prompt: {
                title: `Match ${receiptLabel(r.receiptNo)}`,
                sub: `${inr(r.leftPaise)} of it is not yet matched.`,
                submit: "Match",
                fields: [
                  { k: "sale", l: "Scrap sale", t: "select", req: true, opts: open.map((s) => `${scrapSaleLabel(s.saleNo)} · ${s.buyer} · ${inr(s.outstandingPaise)} outstanding`) },
                  { k: "amount", l: "Amount (₹)", t: "num", req: true, min: 0.01, max: r.leftPaise / 100 },
                ],
              },
            },
            {
              id: "auto",
              l: "Match oldest due first",
              why: matchWhy,
              confirm: plan.length ? `Match ${plan.map((p) => `${inr(p.amountPaise)} to ${scrapSaleLabel(open.find((s) => s.id === p.saleId)!.saleNo)}`).join(", ")}?` : undefined,
            },
            {
              id: "unmatch",
              l: "Undo a match",
              why: !liveMatches.length ? "Nothing matched" : why(ctx, "scrapAccounts"),
              prompt: {
                title: "Undo a match",
                sub: "The sale becomes outstanding again by that amount. The match is kept, marked undone.",
                submit: "Undo",
                fields: [{ k: "alloc", l: "Match", t: "select", req: true, opts: liveMatches.map((a) => `${scrapSaleLabel(a.saleNo)} · ${inr(a.amountPaise)}`) }, reasonField()],
              },
              /* The report is about the match picked: which sale is owed again. */
              impact: { kind: "erp-scrap-match", id: r.id, withValue: "alloc" },
            },
            { id: "void", l: "Void receipt", why: !live ? "Already void" : liveMatches.length ? "Undo its matches first" : why(ctx, "scrapAccounts"), prompt: { title: `Void ${receiptLabel(r.receiptNo)}?`, sub: "For a receipt recorded in error. Kept, marked void.", submit: "Void", fields: [reasonField()] }, impact: { kind: "erp-scrap-receipt", id: r.id } },
          ],
          by: stampLine(r.by, r.createdAt),
          panel: {
            kind: "scrap",
            data: {
              figures: [
                { l: "Received", v: inr(r.amountPaise) },
                { l: "Matched", v: inr(r.matchedPaise), tone: "success" },
                { l: "Unmatched", v: inr(r.leftPaise), tone: r.leftPaise > 0 ? "danger" : undefined },
              ],
              sections: [
                {
                  title: "Matched to",
                  empty: "Not matched to any sale yet.",
                  lines: mine.map((a) => ({ text: `${inr(a.amountPaise)} → ${scrapSaleLabel(a.saleNo)}`, sub: a.voidedAt ? `Undone — ${a.voidReason}` : `by ${a.by ?? "—"} · ${new Date(a.at).toLocaleDateString("en-IN", { timeZone: APP_TIMEZONE })}`, tone: a.voidedAt ? ("muted" as const) : undefined })),
                },
              ],
            } satisfies ScrapPanel,
          },
        };
      }),
    };
  },
  forms: {
    async new(ctx, h) {
      if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
      const buyer = (await buyerOptions()).find((b) => b.name === h.buyer);
      const amount = paise(h.amount);
      if (amount == null) return fieldErr("amount", "Enter the amount received.");
      const r = await recordReceipt(actorOf(ctx), { date: text(h.date) ?? today(), mode: h.mode ?? "", amountPaise: amount, buyerId: buyer?.id ?? null, payer: text(h.payer), reference: text(h.reference), note: text(h.note), into: text(h.into), heldBy: text(h.heldBy) });
      return r.ok ? okVoid(r.message) : r;
    },
    async edit(ctx, h, _l, id) {
      if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
      if (!id) return err("Choose the receipt to edit.");
      const rc = (await receiptRows()).find((x) => x.id === id);
      if (!rc) return err("That receipt is gone.", "not_found");
      /* The current buyer stays allowed even if retired since; a new one must be active. */
      const buyer = h.buyer && h.buyer === rc.buyer ? { id: rc.buyerId } : (await buyerOptions()).find((b) => b.name === h.buyer);
      if (h.buyer && !buyer) return fieldErr("buyer", "Choose the scrap buyer from the list.");
      const amount = paise(h.amount);
      if (amount == null) return fieldErr("amount", "Enter the amount received.");
      return editReceipt(actorOf(ctx), id, { date: text(h.date) ?? "", mode: h.mode ?? "", amountPaise: amount, buyerId: buyer?.id ?? null, payer: text(h.payer), reference: text(h.reference), note: text(h.note), into: text(h.into), heldBy: text(h.heldBy) ?? undefined });
    },
  },
  formLoaders: { edit: receiptEditForm },
  actions: {
    async match(ctx, id, v) {
      if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
      const no = Number(/^SCR-(\d+)/.exec(v.sale ?? "")?.[1]);
      const sale = (await saleRows()).find((s) => s.saleNo === no);
      if (!sale) return fieldErr("sale", "Choose the sale.");
      const amount = paise(v.amount);
      if (amount == null) return fieldErr("amount", "Enter the amount.");
      return allocateReceipt(actorOf(ctx), id, sale.id, amount);
    },
    async auto(ctx, id) {
      if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
      const rc = (await receiptRows()).find((r) => r.id === id);
      if (!rc) return err("That receipt is gone.", "not_found");
      const open = (await saleRows()).filter((s) => s.status === "confirmed" && s.outstandingPaise > 0 && (!rc.buyerId || s.buyerId === rc.buyerId));
      const plan = suggestAllocation(rc.leftPaise, open.map((s) => ({ id: s.id, due: s.dueDate ?? s.date, outstandingPaise: s.outstandingPaise })));
      if (!plan.length) return err("Nothing to match.", "rule_violation");
      let n = 0;
      for (const p of plan) {
        const r = await allocateReceipt(actorOf(ctx), id, p.saleId, p.amountPaise);
        if (!r.ok) return n ? okVoid(`${n} matched; then: ${r.error}`) : r;
        n++;
      }
      return okVoid(`Matched to ${n} sale${n === 1 ? "" : "s"}, oldest due first`);
    },
    async unmatch(ctx, id, v) {
      if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
      const live = (await allocationRows({ receiptId: id })).filter((a) => !a.voidedAt);
      const a = live.find((x) => `${scrapSaleLabel(x.saleNo)} · ${inr(x.amountPaise)}` === v.alloc);
      if (!a) return fieldErr("alloc", "Choose the match to undo.");
      const refusal = await confirmImpact("erp-scrap-match", impactPart(id, v.alloc), readConfirmation(v));
      if (refusal) return refusal;
      return voidAllocation(actorOf(ctx), a.id, v.reason ?? "");
    },
    async void(ctx, id, v) {
      if (!can(ctx, "scrapAccounts")) return refused("scrapAccounts");
      const refusal = await confirmImpact("erp-scrap-receipt", id, readConfirmation(v));
      if (refusal) return refusal;
      return voidReceipt(actorOf(ctx), id, v.reason ?? "");
    },
  },
};

/* The lot behind a typed code, for screens that want to say what it is before saving. */
export async function describeLot(code: string): Promise<string> {
  const lot = await findDrumLot(code);
  if (!lot) return "Not a lot in the purchase register.";
  return lotRefusal(lot) ?? `${lot.material} from ${lot.supplier}, PR ${lot.prNumber} — ${lot.registered.length} of ${lot.drums ?? "?"} drums recorded empty.`;
}

export const SCRAP_SCREENS: ScreenModule[] = [
  ...weightScreens({ emptyForm, saveEmpty, drumActions, mayCorrect: (ctx) => why(ctx, "scrapApprove") }),
  ...DRUM_GRN_SCREENS,
  scrapHistory,
  emptyDrums,
  drumReturnable,
  drumReview,
  drumAdjustments,
  drumRegister,
  drumReturns,
  drumPending,
  scrapSales,
  scrapReceivables,
  scrapStockScreen,
  scrapEntries,
  scrapBuyers,
  cashReceipts,
];
