import "server-only";
import { getConfig } from "@/lib/config/store";
import { recipeLinesByProduct, recipeMap, recipeQtyByName } from "./recipes";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  erpFgEntries,
  erpFgFills,
  erpGodowns,
  erpPackEntries,
  erpPackLines,
  erpProductPacking,
  erpRawMaterials,
  erpSfgEntries,
  erpSfgLines,
  finishedGoods,
  productFormulations,
  products,
  users,
} from "@/db/schema";
import { err, fieldErr, okVoid, type Result } from "@/lib/result";
import type { ErpContext } from "../access";
import { erpAudit, erpId, int, nextNumber, num, stampLine, text, visibleCols, withoutHidden, type ScreenModule } from "../server";
import { newFormIn } from "../lazy-forms";
import { adjustStockRow, stockRowActions } from "../stock-adjust";
import { inWindow, type LoadScope, STOCK_ROW_CAP, STOCK_WINDOW, tooWide, unscoped, windowWhere } from "../window";
import type { ActionSpec, ColSpec, FieldSpec, FormSpec, ListRow } from "../ui";
import { inr, nf } from "../ui";
import {
  batchState,
  boxFigures,
  fgLotCode,
  fillFigures,
  fillRefusal,
  packBatchNo,
  sfgResidue,
  sfgLotCode,
  sfgTotalUse,
  sfgYield,
} from "../engines/production";
import {
  fgLots,
  fgLotStock,
  lockLot,
  packBatchCosting,
  packLotStock,
  packLots,
  rmLevelAvailable,
  rmLots,
  rmLotStock,
  sfgLots,
  sfgLotStock,
  sfgRates,
  type Ex,
} from "../stock";
import { type Col, godownField, godownIdByName, godownOptions, has, inTx, pair, refuse, today, type Tx } from "./common";
import { sfgLotProducts, sfgQcMap, sfgQcOf, setSfgQc } from "../qc";
import { qcRefusal } from "../engines/trace";
import { hasEvidence, evidenceFileIds, qcEvidenceFields, readQcEvidence, testResultsLine, type QcEvidence, testsAsked, missingQcEvidence } from "../engines/sfg-tests";
import { bindErpFiles } from "../attachments";
import { refValues } from "../refs";
import { boxHeadroom, cancelBatchBoxes, cancelBoxesAbove, ensureBatchBoxes, labelBatchBoxes, looseHeadroom, mintLooseUnits, trimLooseUnits } from "../units";
import { erpLabelsHref, erpTraceHref } from "../trace-links";
import { confirmImpact } from "@/lib/impact/registry";
import { readConfirmation } from "@/lib/impact/types";
import { REGISTER_DEFAULT } from "../period";
import { postWriteOff } from "./movement";

/* ---------------------------------------------------------------------------
 * Production (spec §7–§9): semi-finished batches from raw-material lots, FG
 * filling from SFG lots, packing cans into boxes — and the stock and log
 * screens of each stage.
 *
 * Every consuming save locks the lot it spends, reads its stock inside the
 * same transaction and refuses in the source's words, so two people cannot
 * both spend the last litre. Each document posts its stage's entry itself,
 * once, and the entry follows the document through every edit.
 * ------------------------------------------------------------------------- */

async function formulationByName(name: string | null) {
  if (!name) return null;
  const [f] = await db.select().from(productFormulations).where(eq(productFormulations.name, name));
  return f ?? null;
}

async function godownName(id: string): Promise<string> {
  const [g] = await db.select({ name: erpGodowns.name }).from(erpGodowns).where(eq(erpGodowns.id, id));
  return g?.name ?? "";
}

/* ================================================================== SFG */

type SfgRow = typeof erpSfgLines.$inferSelect;


/**
 * WHO DELETES A WRONG PRODUCTION ENTRY — an SFG batch line, a filling, a
 * packing line. It was an administrator only, so the Production Head (an ERP
 * manager who runs these screens) could not take back a line entered in
 * error. Any ERP manager or administrator now may; the impact modal still
 * refuses once the stock it made has moved on, which is the real guard.
 */
const mayDeleteProduction = (ctx: { administrator: boolean; level: string | null }) => ctx.administrator || ctx.level === "manager";

/** Posts, or re-syncs, a batch line's SFG entry: its yield, under its lot code. */
async function syncSfgEntry(tx: Ex, line: SfgRow) {
  const values = {
    entryDate: line.batchDate,
    formulationId: line.formulationId,
    lotCode: line.lotCode,
    godownId: line.godownId,
    quantity: sfgYield(line.totalUse, line.litresAdjusted),
    batches: line.batches,
  };
  const t = tx as unknown as Tx;
  const [e] = await t.select({ id: erpSfgEntries.id }).from(erpSfgEntries).where(and(eq(erpSfgEntries.sourceType, "sfg"), eq(erpSfgEntries.sourceId, line.id)));
  if (e) await t.update(erpSfgEntries).set(values).where(eq(erpSfgEntries.id, e.id));
  else await t.insert(erpSfgEntries).values({ id: erpId("sfe"), sourceType: "sfg", sourceId: line.id, ...values });
}

export async function sfgForm(ctx: ErpContext, fixed?: { sfgNo: number; date: string; godown: string; product: string; batches: string }): Promise<FormSpec> {
  const [gds, forms, lots, recipe, recipeLines] = await Promise.all([
    godownOptions(ctx, { lost: false }),
    db.select({ name: productFormulations.name }).from(productFormulations).where(eq(productFormulations.active, true)).orderBy(asc(productFormulations.name)),
    rmLots(),
    recipeQtyByName(),
    fixed ? Promise.resolve({}) : recipeLinesByProduct(),
  ]);
  const items: Record<string, string[]> = {};
  const lotsOf: Record<string, string[]> = {};
  const avail: Record<string, number> = {};
  const rate: Record<string, number | null> = {};
  for (const l of lots) {
    if (l.stock <= 0 || l.materialType === "Can") continue;
    if (!(items[l.godown] ??= []).includes(l.item)) items[l.godown].push(l.item);
    (lotsOf[pair(l.godown, l.item)] ??= []).push(l.lotNo);
    avail[pair(l.godown, l.lotNo)] = l.stock;
    rate[l.lotNo] = l.ratePaise;
  }
  const cost = ctx.powers.has("viewCost");
  return {
    screen: "sfgBatches",
    id: fixed ? "more" : "new",
    title: fixed ? `Add a lot to SFG ${fixed.sfgNo}` : "New SFG batch",
    sub: fixed
      ? "One line per raw-material lot the batch consumes."
      : "Pick the SFG product and its recipe fills the raw materials, in litres. Pick the lot for each from what is at the godown; change a quantity if this batch is different.",
    submit: "Save batch",
    lineLabel: "Raw-material lot",
    /* Picking the product lays out its recipe — the lines "Start a batch" on Recipes opens with. */
    ...(fixed ? {} : { linesFrom: { by: "product", map: recipeLines, set: { batches: "1" } } }),
    init: fixed
      ? { sfgFixed: String(fixed.sfgNo), date: fixed.date, godown: fixed.godown, product: fixed.product, batches: fixed.batches }
      : { date: today(), godown: ctx.workingGodown?.name ?? "" },
    data: { avail, rate: cost ? rate : {} },
    header: [
      { k: "sfgNo", l: "SFG No", t: "derived", calc: "sfg.no" },
      { k: "date", l: "Date", t: "date", req: true, readOnly: !!fixed },
      godownField(gds, { readOnly: !!fixed }),
      { k: "product", l: "SFG product", t: "select", req: true, opts: forms.map((f) => f.name), readOnly: !!fixed },
      { k: "batches", l: "Number of batches", t: "num", req: true, min: 0.01, readOnly: !!fixed },
    ],
    line: [
      { k: "item", l: "Raw item", t: "select", req: true, optsBy: { by: "godown", map: items }, when: { k: "godown", notEmpty: true }, hint: "Items with stock at this godown. Cans are never consumed here." },
      { k: "lot", l: "Raw-material lot", t: "select", req: true, optsBy: { by: ["godown", "item"], map: lotsOf }, when: { k: "item", notEmpty: true } },
      { k: "avail", l: "Available (litres)", t: "derived", calc: "sfg.avail" },
      {
        k: "qty",
        l: "Quantity per batch (litres)",
        t: "num",
        req: true,
        min: 0.001,
        hint: "Filled from the product's recipe, in litres, when it has one for this raw material. Change it if this batch is different.",
        fillBy: { by: ["product", "item"], map: recipe },
      },
      { k: "total", l: "Total use incl. batches", t: "derived", calc: "sfg.total" },
      { k: "adjusted", l: "Litres adjusted (loss)", t: "num", qtyUnit: { base: "Litre" }, min: 0 },
      { k: "yield", l: "Available SFG (litres)", t: "derived", calc: "sfg.yield" },
      ...(cost ? ([{ k: "rate", l: "Purchase rate", t: "derived", calc: "sfg.rate" }] as FieldSpec[]) : []),
    ],
  };
}

async function sfgEditForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [l] = await db
    .select({ l: erpSfgLines, item: erpRawMaterials.name, godown: erpGodowns.name, product: productFormulations.name })
    .from(erpSfgLines)
    .innerJoin(erpRawMaterials, eq(erpRawMaterials.id, erpSfgLines.rawMaterialId))
    .innerJoin(erpGodowns, eq(erpGodowns.id, erpSfgLines.godownId))
    .innerJoin(productFormulations, eq(productFormulations.id, erpSfgLines.formulationId))
    .where(eq(erpSfgLines.id, id));
  if (!l) return null;
  const own = await rmLotStock(l.l.rmLotNo, l.l.godownId);
  return {
    screen: "sfgBatches",
    id: "edit",
    recordId: id,
    title: `Edit SFG ${l.l.sfgNo} · ${l.item}`,
    sub: `Lot ${l.l.rmLotNo} at ${l.godown}. The lot and item are fixed; add another line to consume a different lot.`,
    submit: "Save line",
    init: { batches: String(l.l.batches), qty: String(l.l.qtyPerBatch), adjusted: String(l.l.litresAdjusted), sfgNo: String(l.l.sfgNo) },
    data: { availOwn: own + l.l.totalUse },
    header: [
      { k: "batches", l: "Number of batches", t: "num", req: true, min: 0.01, hint: "Changing it changes every line of this batch." },
      { k: "qty", l: "Quantity per batch (litres)", t: "num", req: true, min: 0.001 },
      { k: "total", l: "Total use incl. batches", t: "derived", calc: "sfg.editTotal" },
      { k: "adjusted", l: "Litres adjusted (loss)", t: "num", qtyUnit: { base: "Litre" }, min: 0 },
    ],
  };
}

/*
 * The production registers are read through a window (`window.ts`): only the
 * period's rows are built. A batch is several lines, so a batch is windowed
 * by its FIRST line's date — a line added to it a day later must not split it
 * across two periods, half a batch on each.
 */
const SFG_WINDOW = { label: "Batch date", default: REGISTER_DEFAULT } as const;
const PACK_WINDOW = { label: "Pack date", default: REGISTER_DEFAULT } as const;

/**
 * A grouped register's window, a whole group at a time: the group is in when
 * its first line's date is, and a record asked for by id (`?open=`, `?f=`)
 * brings its whole group with it — the batch's totals, its recipe check and
 * its remaining cans are figures about every line of it.
 */
function groupWhere(table: "erp_sfg_lines" | "erp_pack_lines", key: "sfg_no" | "batch_no", day: "batch_date" | "pack_date", sc: LoadScope) {
  const t = sql.raw(`"${table}"`);
  const k = sql.raw(`"${key}"`);
  const d = sql.raw(`"${day}"`);
  const groupsOf = (ids: string[]) => sql`${t}.${k} in (select g.${k} from ${t} g where g."id" in ${ids})`;
  if (sc.ids?.length) return groupsOf(sc.ids);
  /* The groups whose first date is in the window, found in ONE grouped pass. It
     was a `min()` subquery per line — ten thousand of them on Pack batches, for
     the count and again for the rows — answering the same question per batch. */
  const bounded = !!(sc.window.from || sc.window.to);
  const inside = bounded
    ? sql`${t}.${k} in (select g.${k} from ${t} g group by g.${k} having ${windowWhere(sql`min(g.${d})`, sql`null`, { ...sc, ids: null, open: null })})`
    : sql`true`;
  return sc.open ? sql`(${inside} or ${groupsOf([sc.open])})` : inside;
}
const sfgWhere = (sc: LoadScope) => groupWhere("erp_sfg_lines", "sfg_no", "batch_date", sc);

const sfgBatches: ScreenModule = {
  key: "sfgBatches",
  window: SFG_WINDOW,
  async load(ctx, s) {
    const sc = s ?? unscoped();
    const where = sfgWhere(sc);
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(erpSfgLines).where(where);
    const wide = tooWide(Number(n), sc);
    const [rows] = await Promise.all([
      db
        .select({ l: erpSfgLines, item: erpRawMaterials.name, godown: erpGodowns.name, product: productFormulations.name, by: users.name })
        .from(erpSfgLines)
        .innerJoin(erpRawMaterials, eq(erpRawMaterials.id, erpSfgLines.rawMaterialId))
        .innerJoin(erpGodowns, eq(erpGodowns.id, erpSfgLines.godownId))
        .innerJoin(productFormulations, eq(productFormulations.id, erpSfgLines.formulationId))
        .leftJoin(users, eq(users.id, erpSfgLines.createdById))
        .where(wide ? sql`false` : where)
        .orderBy(desc(erpSfgLines.batchDate), desc(erpSfgLines.sfgNo), asc(erpSfgLines.createdAt), asc(erpSfgLines.id)),
    ]);
    /* Rates for THESE lots and the raw-material lots they drew — used up long ago, so named rather than read off stock. */
    const [rates, rm] = await Promise.all([
      sfgRates([...new Set(rows.map((x) => x.l.lotCode))]),
      rmLots(undefined, { lots: [...new Set(rows.map((x) => x.l.rmLotNo))] }),
    ]);
    const rmRate = new Map(rm.map((l) => [l.lotNo, l.ratePaise]));
    /*
     * ABOVE THE RECIPE: what a batch used of each raw material, across its
     * lots, against the product's recipe times its batches. A flag for
     * somebody to look at, never a refusal — a batch can need more.
     */
    const [recipes, config] = await Promise.all([recipeMap(), getConfig()]);
    const tolerance = config["erp.production.recipeTolerancePercent"] / 100;
    const usedBy = new Map<string, number>();
    rows.forEach((x) => usedBy.set(`${x.l.sfgNo}|${x.l.rawMaterialId}`, (usedBy.get(`${x.l.sfgNo}|${x.l.rawMaterialId}`) ?? 0) + Number(x.l.totalUse)));
    const recipeFor = (x: (typeof rows)[number]) => recipes.get(`${x.l.formulationId}|${x.l.rawMaterialId}`) ?? null;
    const overRecipe = (x: (typeof rows)[number]) => {
      const per = recipeFor(x);
      if (per == null) return false;
      return (usedBy.get(`${x.l.sfgNo}|${x.l.rawMaterialId}`) ?? 0) > per * Number(x.l.batches) * (1 + tolerance) + 1e-9;
    };
    /* Which of THESE lines have posted — never every entry in the ledger. */
    const lineIds = rows.map((x) => x.l.id);
    const posted = new Set(
      lineIds.length
        ? (await db.select({ id: erpSfgEntries.sourceId }).from(erpSfgEntries).where(and(eq(erpSfgEntries.sourceType, "sfg"), inArray(erpSfgEntries.sourceId, lineIds)))).map((x) => x.id)
        : [],
    );
    const lotCodes = rows.map((x) => x.l.lotCode);
    const [qc, activeTests, lotProducts] = await Promise.all([sfgQcMap(lotCodes), refValues("testingList"), sfgLotProducts(lotCodes)]);
    const qcApprover = ctx.powers.has("approveSfgQc");
    /* QC is asked about the SFG product's own Testing list (Masters → SFG
       products), and an approval needs the evidence for each of those tests.
       A product with no list is asked about every test and requires none
       (`engines/sfg-tests.ts`). A reject requires only its reason. */
    const askedFor = (lot: string) => testsAsked(activeTests, lotProducts.get(lot)?.testingList);
    const approveSub = (lot: string) =>
      askedFor(lot).required ? ` Record every test on the Testing list of ${lotProducts.get(lot)?.name}.` : activeTests.length ? " Add what was checked for each test on the Testing list." : "";
    const note: FieldSpec = { k: "note", l: "QC note", t: "area", mic: true, untagged: true };
    const approveFields = (tests: string[], required: boolean): FieldSpec[] => [...(qcEvidenceFields(tests, required) as FieldSpec[]), note];
    const rejectFields = (tests: string[], why: string): FieldSpec[] => [...(qcEvidenceFields(tests) as FieldSpec[]), { k: "note", l: why, t: "area", req: true, mic: true }];
    /* One bulk approve per product that has a Testing list, offered while the
       ticks are that product alone, and one for the products that have none. */
    const productsHere = new Map(rows.map((x) => [x.product, askedFor(x.l.lotCode)]));
    const withList = [...productsHere].filter(([, a]) => a.required);
    const withoutList = [...productsHere].filter(([, a]) => !a.required).map(([name]) => name);
    const bulkApprove = (only: string[], tests: string[], required: boolean, sub: string) => ({
      id: "qcApprove",
      l: "QC approve",
      ...(withList.length ? { only: { k: "product", in: only } } : {}),
      prompt: { title: "Approve the selected SFG lots", sub: `Every batch with a ticked line is approved, with these results. Once approved a lot can be filled into cans and drums.${sub}`, submit: "Approve", fields: approveFields(tests, required) },
    });
    const all: Col[] = [
      { k: "sfgNo", l: "SFG no", t: "mono" },
      { k: "date", l: "Date", t: "d" },
      { k: "product", l: "SFG product", t: "b" },
      { k: "batches", l: "Batches", t: "n" },
      { k: "item", l: "Raw item", t: "t" },
      { k: "lot", l: "RM lot", t: "mono" },
      { k: "qty", l: "Qty per batch", t: "n" },
      { k: "total", l: "Total use", t: "n" },
      { k: "adjusted", l: "Litres adjusted", t: "n" },
      { k: "lotCode", l: "SFG lot code", t: "mono" },
      { k: "qc", l: "QC", t: "s" },
      { k: "rate", l: "Purchase rate", t: "m", pw: "viewCost" },
      { k: "costing", l: "Purchase costing", t: "m", pw: "viewCost" },
      { k: "sfgRate", l: "SFG rate", t: "m", pw: "viewCost" },
      { k: "godown", l: "Godown", t: "t" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    /* Every line's batch, gathered once: asked per row it was a scan of every line for every line. */
    const linesOf = new Map<number, string[]>();
    for (const y of rows) (linesOf.get(y.l.sfgNo) ?? linesOf.set(y.l.sfgNo, []).get(y.l.sfgNo)!).push(y.l.id);
    return {
      spec: {
        screen: "sfgBatches",
        cols,
        hidden,
        /* Work first, as Purchase's sub-tabs are: what waits on QC, then what QC decided. */
        subtabs: [
          { id: "toApprove", l: "To approve", k: "qc", in: ["Pending"], hint: "Made, waiting for QC to approve the lot" },
          { id: "approved", l: "Approved", k: "qc", in: ["Approved"], hint: "Approved — can be filled into cans and drums" },
          { id: "rejected", l: "Rejected", k: "qc", in: ["Rejected"], hint: "Rejected by QC — cannot be filled" },
          { id: "all", l: "All batches" },
        ],
        /* A batch is one SFG number however many lots it drew, so the list
           reads as one batch per group: the batch's own facts in the header,
           a line per raw-material lot beneath. */
        groups: ["sfgNo"],
        groupHead: ["date", "product", "batches", "godown", "lotCode", "qc", "sfgRate"],
        agg: { k: "total", l: "litres used" },
        /* QC is a verdict on a LOT, and a batch's lines share one lot, so
           ticking any line of a batch decides that batch; "Select all" on a
           group header takes the whole batch and the header box the page. */
        groupSel: qcApprover,
        filters: ["product", "item", "qc"],
        stats: [
          { l: "Batches", kind: "distinct", k: "sfgNo" },
          { l: "Litres used", kind: "sum", k: "total", u: "L" },
          { l: "Cost", kind: "sum", k: "costing", missing: "without a rate" },
          { l: "Over recipe", where: { flag: "overRecipe" }, tone: "warn" },
          { l: "Not posted", where: { flag: "notPosted" }, tone: "danger" },
        ],
        bulk: qcApprover
          ? [
              ...(withoutList.length || !withList.length ? [bulkApprove(withoutList, activeTests, false, activeTests.length ? " Add what was checked for each test on the Testing list." : "")] : []),
              ...withList.map(([name, a]) => bulkApprove([name], a.tests, true, ` Record every test on the Testing list of ${name}.`)),
              { id: "qcReject", l: "QC reject", prompt: { title: "Reject the selected SFG lots", sub: "Every batch with a ticked line is rejected and cannot be filled. What has already been filled stays traceable to it. Record the tests you ran.", submit: "Reject", fields: rejectFields(activeTests, "Why they failed") } },
            ]
          : undefined,
        godownKey: "godown",
        ...(await newFormIn(s, () => sfgForm(ctx))),
        newLabel: "New SFG batch",
        noDataLine: "No SFG batches yet. A batch consumes raw-material lots at one godown.",
      },
      tooWide: wide,
      rows: rows.map((x): ListRow => {
        const rate = rmRate.get(x.l.rmLotNo) ?? null;
        const actions: ActionSpec[] = [
          { id: "more", l: "Add another", primary: true, loadsForm: true },
          { id: "edit", l: "Edit", loadsForm: true },
          { id: "select", l: "Show the whole batch", href: `?f=${encodeURIComponent(linesOf.get(x.l.sfgNo)!.join(","))}&fl=${encodeURIComponent(`SFG ${x.l.sfgNo}`)}` },
          {
            id: "delete",
            l: "Delete",
            why: mayDeleteProduction(ctx) ? "" : "Only an ERP manager or administrator deletes a batch line",
            /* Raw material back, SFG out, and what else the lot carries: the impact modal says so. */
            impact: { kind: "erp-sfg-line", id: x.l.id },
          },
        ];
        if (!posted.has(x.l.id)) actions.unshift({ id: "post", l: "Post to inventory", primary: true });
        const verdict = qc.get(x.l.lotCode);
        const qcStatus = verdict?.status ?? "Pending";
        const asked = askedFor(x.l.lotCode);
        const noQcPower = qcApprover ? "" : "Only the SFG QC approver decides QC";
        if (qcStatus !== "Approved")
          actions.unshift({ id: "qcApprove", l: "QC approve", primary: qcStatus === "Pending", why: noQcPower, prompt: { title: `Approve SFG lot ${x.l.lotCode}`, sub: `Once approved the lot can be filled into cans and drums.${approveSub(x.l.lotCode)}`, submit: "Approve", fields: approveFields(asked.tests, asked.required) } });
        if (qcStatus !== "Rejected")
          actions.push({ id: "qcReject", l: qcStatus === "Approved" ? "Withdraw QC approval (reject)" : "QC reject", why: noQcPower, prompt: { title: `Reject SFG lot ${x.l.lotCode}`, sub: "A rejected lot cannot be filled. What has already been filled from it stays traceable to it. Record the tests you ran.", submit: "Reject", fields: rejectFields(asked.tests, "Why it failed") } });
        actions.push({ id: "label", l: "Print SFG label", href: erpLabelsHref({ sfg: x.l.lotCode, godown: x.l.godownId }) });
        actions.push({ id: "trace", l: "Trace this lot", href: erpTraceHref(x.l.lotCode) });
        return {
          id: x.l.id,
          v: withoutHidden(
            {
              sfgNo: String(x.l.sfgNo),
              date: x.l.batchDate,
              product: x.product,
              batches: x.l.batches,
              item: x.item,
              lot: x.l.rmLotNo,
              qty: x.l.qtyPerBatch,
              total: x.l.totalUse,
              adjusted: x.l.litresAdjusted,
              lotCode: x.l.lotCode,
              qc: qcStatus,
              rate,
              costing: rate == null ? null : Math.round(rate * x.l.totalUse),
              sfgRate: rates.get(x.l.lotCode) ?? null,
              godown: x.godown,
            },
            hiddenKeys,
          ),
          flags: [...(posted.has(x.l.id) ? [] : ["notPosted"]), ...(overRecipe(x) ? ["overRecipe"] : []), ...(qcStatus === "Pending" ? ["qcPending"] : qcStatus === "Rejected" ? ["qcRejected"] : [])],
          title: `${x.product} · SFG ${x.l.sfgNo}`,
          header: `${x.item} lot ${x.l.rmLotNo} · ${nf(x.l.totalUse)} L used · ${nf(sfgYield(x.l.totalUse, x.l.litresAdjusted))} L made`,
          fields: [
            { l: "QC", v: verdict && verdict.status !== "Pending" ? `${verdict.status}${verdict.by ? ` by ${verdict.by}` : ""}${verdict.note ? ` · ${verdict.note}` : ""}` : "Pending — the lot cannot be filled until QC approves it" },
            ...(testResultsLine(verdict?.tests) ? [{ l: "QC tests", v: testResultsLine(verdict?.tests)! }] : []),
            ...(recipeFor(x) != null
              ? [{ l: "Recipe", v: `${nf(recipeFor(x)! * Number(x.l.batches))} L for ${nf(Number(x.l.batches))} batch${Number(x.l.batches) === 1 ? "" : "es"} · this batch used ${nf(usedBy.get(`${x.l.sfgNo}|${x.l.rawMaterialId}`) ?? 0)} L`, der: true }]
              : []),
          ],
          actions,
          ...(verdict && hasEvidence(verdict.evidence)
            ? {
                panel: {
                  kind: "testEvidence",
                  data: {
                    title: "QC evidence",
                    optional: true,
                    status: verdict.status,
                    tests: Object.keys(verdict.evidence.photos ?? {})
                      .concat(verdict.evidence.smell ? ["Smell"] : [], verdict.evidence.density != null ? ["Density"] : [], verdict.evidence.phValue != null ? ["PH"] : [])
                      .filter((t, i, a) => a.indexOf(t) === i),
                    smell: verdict.evidence.smell ?? null,
                    density: verdict.evidence.density ?? null,
                    phValue: verdict.evidence.phValue ?? null,
                    photos: verdict.evidence.photos ?? {},
                    video: verdict.evidence.video ?? null,
                    registerExists: false,
                  },
                },
              }
            : {}),
          by: stampLine(x.by, x.l.createdAt),
        };
      }),
    };
  },
  formLoaders: {
    edit: sfgEditForm,
    async more(ctx, id) {
      const [l] = await db
        .select({ l: erpSfgLines, godown: erpGodowns.name, product: productFormulations.name })
        .from(erpSfgLines)
        .innerJoin(erpGodowns, eq(erpGodowns.id, erpSfgLines.godownId))
        .innerJoin(productFormulations, eq(productFormulations.id, erpSfgLines.formulationId))
        .where(eq(erpSfgLines.id, id));
      if (!l) return null;
      return sfgForm(ctx, { sfgNo: l.l.sfgNo, date: l.l.batchDate, godown: l.godown, product: l.product, batches: String(l.l.batches) });
    },
  },
  forms: {
    new: (ctx, h, lines) => saveSfg(ctx, h, lines),
    more: (ctx, h, lines) => saveSfg(ctx, h, lines),
    async edit(ctx, h, _l, id) {
      if (!id) return err("No line named.", "not_found");
      const batches = num(h.batches);
      const qty = num(h.qty);
      const adjusted = num(h.adjusted) ?? 0;
      if (batches == null || batches <= 0) return fieldErr("batches", "Number of batches is required");
      if (qty == null || qty <= 0) return fieldErr("qty", "Quantity must be above 0.");
      if (adjusted < 0) return fieldErr("adjusted", "Adjusted cannot be below 0.");
      const total = sfgTotalUse(batches, qty);
      if (adjusted > total) return fieldErr("adjusted", "More litres adjusted than the line uses");
      return inTx(async (tx) => {
        const [before] = await tx.select().from(erpSfgLines).where(eq(erpSfgLines.id, id));
        if (!before) return refuse(err("That line no longer exists.", "not_found"));
        await lockLot(tx, "rm", before.rmLotNo, before.godownId);
        await lockLot(tx, "sfg", before.lotCode, before.godownId);
        const rmAvail = (await rmLotStock(before.rmLotNo, before.godownId, tx)) + before.totalUse;
        if (total > rmAvail + 1e-9) return refuse(fieldErr("qty", "There is not enough stock in this lot."));
        /* The number of batches belongs to the whole batch, so changing it re-sizes every other line too. */
        const others = batches !== before.batches ? (await tx.select().from(erpSfgLines).where(eq(erpSfgLines.sfgNo, before.sfgNo))).filter((o) => o.id !== id) : [];
        for (const o of others) {
          if (o.litresAdjusted > sfgTotalUse(batches, o.qtyPerBatch) + 1e-9)
            return refuse(fieldErr("batches", `The line from lot ${o.rmLotNo} has more litres adjusted than ${nf(batches)} batches use.`));
        }
        /* What the edit does to each SFG lot, every line of the batch counted: checking the edited line alone let a batch already
           filled from shrink below what was filled, because its other lines shrank with it unchecked. */
        const shift = new Map<string, { lot: string; godownId: string; delta: number }>();
        const add = (lot: string, godownId: string, delta: number) => {
          const k = `${lot}\u0000${godownId}`;
          const e = shift.get(k) ?? { lot, godownId, delta: 0 };
          e.delta += delta;
          shift.set(k, e);
        };
        add(before.lotCode, before.godownId, sfgYield(total, adjusted) - sfgYield(before.totalUse, before.litresAdjusted));
        for (const o of others) add(o.lotCode, o.godownId, sfgYield(sfgTotalUse(batches, o.qtyPerBatch), o.litresAdjusted) - sfgYield(o.totalUse, o.litresAdjusted));
        for (const e of shift.values()) {
          if (e.lot !== before.lotCode || e.godownId !== before.godownId) await lockLot(tx, "sfg", e.lot, e.godownId);
          if ((await sfgLotStock(e.lot, e.godownId, tx)) + e.delta < -1e-9)
            return refuse(err("This SFG has already been filled or moved; the batch cannot shrink below what was used.", "rule_violation"));
        }
        if (others.length) {
          for (const o of others) {
            const t = sfgTotalUse(batches, o.qtyPerBatch);
            await lockLot(tx, "rm", o.rmLotNo, o.godownId);
            if (t > (await rmLotStock(o.rmLotNo, o.godownId, tx)) + o.totalUse + 1e-9)
              return refuse(fieldErr("batches", `There is not enough stock in lot ${o.rmLotNo}.`));
            const [after] = await tx.update(erpSfgLines).set({ batches, totalUse: t, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpSfgLines.id, o.id)).returning();
            await syncSfgEntry(tx, after);
          }
        }
        const [after] = await tx
          .update(erpSfgLines)
          .set({ batches, qtyPerBatch: qty, totalUse: total, litresAdjusted: adjusted, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(erpSfgLines.id, id))
          .returning();
        await syncSfgEntry(tx, after);
        await erpAudit(ctx, "erp.sfg.edit", "erp_sfg_line", id, before, after);
        return okVoid("Line saved");
      });
    },
  },
  bulk: {
    async qcApprove(ctx, ids, values) {
      return decideQcMany(ctx, ids, "Approved", text(values.note), values);
    },
    async qcReject(ctx, ids, values) {
      const note = text(values.note);
      if (!note) return fieldErr("note", "Say why the lots failed QC");
      return decideQcMany(ctx, ids, "Rejected", note, values);
    },
  },
  actions: {
    /* Evidence — not the floor's per-test Pass / Fail (`readQcTests`); see
       factory/qc.ts. What is required is decided in `decideQc`. */
    async qcApprove(ctx, id, values) {
      return decideQc(ctx, id, "Approved", text(values.note), values);
    },
    async qcReject(ctx, id, values) {
      const note = text(values.note);
      if (!note) return fieldErr("note", "Say why the lot failed QC");
      return decideQc(ctx, id, "Rejected", note, values);
    },
    async post(ctx, id) {
      const [l] = await db.select().from(erpSfgLines).where(eq(erpSfgLines.id, id));
      if (!l) return err("That line no longer exists.", "not_found");
      await db.transaction((tx) => syncSfgEntry(tx, l));
      await erpAudit(ctx, "erp.sfg.post", "erp_sfg_line", id);
      return okVoid("Posted to SFG inventory");
    },
    async delete(ctx, id, values) {
      if (!mayDeleteProduction(ctx)) return err("Only an ERP manager or administrator deletes a posted batch line.", "not_permitted");
      const [before] = await db.select().from(erpSfgLines).where(eq(erpSfgLines.id, id));
      if (!before) return err("That line no longer exists.", "not_found");
      const refusal = await confirmImpact("erp-sfg-line", id, readConfirmation(values));
      if (refusal) return refusal;
      /* The line's own SFG entry goes with it. It used to stay, flagged as an
         orphan, so the deleted line's raw material came back while its SFG
         stayed in stock — counted in both stages. Where that SFG has already
         been filled or moved on, the line cannot be taken back at all. */
      return inTx(async (tx) => {
        await lockLot(tx, "sfg", before.lotCode, before.godownId);
        const [entry] = await tx.select().from(erpSfgEntries).where(and(eq(erpSfgEntries.sourceType, "sfg"), eq(erpSfgEntries.sourceId, id)));
        if (entry) {
          const stock = await sfgLotStock(before.lotCode, before.godownId, tx);
          if (stock - Number(entry.quantity) < -1e-9)
            return refuse(err(`SFG lot ${before.lotCode} has already been filled into cans or moved on; this line can no longer be taken back.`, "rule_violation"));
          await tx.delete(erpSfgEntries).where(eq(erpSfgEntries.id, entry.id));
        }
        await tx.delete(erpSfgLines).where(eq(erpSfgLines.id, id));
        await erpAudit(ctx, "erp.sfg.delete", "erp_sfg_line", id, before, null);
        return okVoid(entry ? "Line deleted · its raw material is back in stock and its SFG has left stock" : "Line deleted · its raw material is back in stock");
      });
    },
  },
};

/**
 * SFG QC: a lot is filled only once somebody holding the QC power approves it.
 * Rejecting an approved lot stops further filling and leaves what was already
 * filled exactly where it is — still traceable to the lot that failed.
 */
/**
 * The evidence the prompt sent, read against the tests the product asks for as
 * they stand NOW: what was given has to make sense, a value for a test not
 * asked about is dropped, and an approval of a product with a Testing list
 * needs all of it. The dialog marks the same fields; this is the check.
 */
function qcEvidenceFor(active: string[], own: string[] | undefined, approving: boolean, values: Record<string, string>): Result<QcEvidence> {
  const asked = testsAsked(active, own);
  const read = readQcEvidence(asked.tests, values);
  if (!read.ok) return fieldErr(read.field, read.message);
  const missing = approving && asked.required ? missingQcEvidence(asked.tests, read.evidence) : null;
  if (missing) return fieldErr(missing.field, missing.message);
  return { ok: true, data: read.evidence };
}

async function decideQc(ctx: ErpContext, lineId: string, status: "Approved" | "Rejected", note: string | null, values: Record<string, string>): Promise<Result<unknown>> {
  if (!ctx.powers.has("approveSfgQc")) return err("Only the SFG QC approver decides QC.", "not_permitted");
  const [l] = await db.select({ lot: erpSfgLines.lotCode }).from(erpSfgLines).where(eq(erpSfgLines.id, lineId));
  if (!l) return err("That batch line no longer exists.", "not_found");
  const before = await sfgQcOf(l.lot);
  if (before === status) return err(`SFG lot ${l.lot} is already ${status}.`, "rule_violation");
  const [active, products] = await Promise.all([refValues("testingList"), sfgLotProducts([l.lot])]);
  const ev = qcEvidenceFor(active, products.get(l.lot)?.testingList, status === "Approved", values);
  if (!ev.ok) return ev;
  const evidence = ev.data;
  await db.transaction(async (tx) => {
    await setSfgQc(tx, l.lot, status, note, ctx.user.id, {}, evidence);
    await bindErpFiles(tx as unknown as typeof db, evidenceFileIds(evidence), "erp_sfg_qc", l.lot, ctx.user.id);
  });
  await erpAudit(ctx, status === "Approved" ? "erp.sfg.qcApprove" : "erp.sfg.qcReject", "erp_sfg_qc", l.lot, { status: before }, { status, note, evidence });
  return okVoid(status === "Approved" ? `SFG lot ${l.lot} approved · it can be filled now` : `SFG lot ${l.lot} rejected · it cannot be filled`);
}

/**
 * The same decision over a selection. Lines are read back to their LOTS — a
 * batch of three lines is one lot, decided once — and a lot already at the
 * verdict is skipped and counted rather than refusing the rest.
 */
async function decideQcMany(ctx: ErpContext, lineIds: string[], status: "Approved" | "Rejected", note: string | null, values: Record<string, string>): Promise<Result<unknown>> {
  if (!ctx.powers.has("approveSfgQc")) return err("Only the SFG QC approver decides QC.", "not_permitted");
  const lines = await db.select({ lot: erpSfgLines.lotCode }).from(erpSfgLines).where(inArray(erpSfgLines.id, lineIds));
  const lots = Array.from(new Set(lines.map((l) => l.lot).filter((l): l is string => !!l)));
  if (!lots.length) return err("Those batch lines no longer exist.", "not_found");
  const qc = await sfgQcMap(lots);
  const todo = lots.filter((lot) => (qc.get(lot)?.status ?? "Pending") !== status);
  const already = lots.length - todo.length;
  if (!todo.length) return err(`${lots.length === 1 ? `SFG lot ${lots[0]} is` : `All ${lots.length} lots are`} already ${status}.`, "rule_violation");
  const [active, byLot] = await Promise.all([refValues("testingList"), sfgLotProducts(todo)]);
  const approving = status === "Approved";
  const listed = todo.map((lot) => byLot.get(lot)).find((p) => testsAsked(active, p?.testingList).required);
  if (approving && listed && new Set(todo.map((lot) => byLot.get(lot)?.id)).size > 1)
    return err(`${listed.name} has its own Testing list. Approve its batches separately from other products.`, "rule_violation");
  /* Past that check an approval is one product's, or several that have no list. A reject is asked about every test. */
  const ev = qcEvidenceFor(active, approving ? byLot.get(todo[0])?.testingList : undefined, approving, values);
  if (!ev.ok) return ev;
  const evidence = ev.data;
  await db.transaction(async (tx) => {
    for (const lot of todo) await setSfgQc(tx, lot, status, note, ctx.user.id, {}, evidence);
    /* One set of files for every lot decided: filed under the first, and read
       by any of them, because a file is opened under the screen, not the lot. */
    await bindErpFiles(tx as unknown as typeof db, evidenceFileIds(evidence), "erp_sfg_qc", todo[0], ctx.user.id);
  });
  for (const lot of todo)
    await erpAudit(ctx, status === "Approved" ? "erp.sfg.qcApprove" : "erp.sfg.qcReject", "erp_sfg_qc", lot, { status: qc.get(lot)?.status ?? "Pending" }, { status, note, evidence, bulk: true });
  const verb = status === "Approved" ? "approved" : "rejected";
  const named = todo.length <= 4 ? ` (${todo.join(", ")})` : "";
  const skipped = already ? ` · ${already} already ${verb}` : "";
  return okVoid(`${todo.length} SFG ${todo.length === 1 ? "lot" : "lots"} ${verb}${named}${skipped}${status === "Approved" ? " · they can be filled now" : ""}`);
}

async function saveSfg(ctx: ErpContext, h: Record<string, string>, lines: Record<string, string>[]): Promise<Result<unknown>> {
  const godownId = await godownIdByName(text(h.godown));
  if (!godownId) return fieldErr("godown", "Godown is required");
  const f = await formulationByName(text(h.product));
  if (!f) return fieldErr("product", "SFG product is required");
  const batches = num(h.batches);
  if (batches == null || batches <= 0) return fieldErr("batches", "Number of batches is required");
  if (!lines.length) return err("Add at least one raw-material lot.");
  const date = text(h.date) ?? today();
  const fixed = int(h.sfgFixed);
  const mats = await db.select().from(erpRawMaterials);
  const parsed: { i: number; m: (typeof mats)[number]; lot: string; qty: number; adjusted: number; total: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = mats.find((x) => x.name === l.item);
    if (!m) return fieldErr(`l${i}.item`, "Raw item is required");
    if (m.materialType === "Can") return fieldErr(`l${i}.item`, "Cans are not consumed in an SFG batch");
    const lot = text(l.lot);
    if (!lot) return fieldErr(`l${i}.lot`, "Raw-material lot is required");
    const qty = num(l.qty);
    if (qty == null || qty <= 0) return fieldErr(`l${i}.qty`, "Quantity must be above 0.");
    const adjusted = num(l.adjusted) ?? 0;
    if (adjusted < 0) return fieldErr(`l${i}.adjusted`, "Adjusted cannot be below 0.");
    const total = sfgTotalUse(batches, qty);
    if (adjusted > total) return fieldErr(`l${i}.adjusted`, "More litres adjusted than the line uses");
    parsed.push({ i, m, lot, qty, adjusted, total });
  }
  let sfgNo = 0;
  const res = await inTx(async (tx) => {
    /* A-09: what a line may use is the lot's stock now, less what the lines
       before it in this same save already take from that lot. */
    const taking = new Map<string, number>();
    for (const p of parsed) {
      await lockLot(tx, "rm", p.lot, godownId);
      const lots = await rmLots(tx);
      const lot = lots.find((x) => x.lotNo === p.lot && x.godownId === godownId);
      if (!lot || lot.rawMaterialId !== p.m.id) return refuse(fieldErr(`l${p.i}.lot`, "Pick a lot of this item with stock at this godown"));
      const avail = lot.stock - (taking.get(p.lot) ?? 0);
      if (p.total > avail + 1e-9) return refuse(fieldErr(`l${p.i}.qty`, "There is not enough stock in this lot."));
      taking.set(p.lot, (taking.get(p.lot) ?? 0) + p.total);
    }
    sfgNo = fixed ?? (await nextNumber(tx, "sfg"));
    /* A batch's lot code is named by its first line, and later lines copy it. */
    const [first] = await tx.select({ lotCode: erpSfgLines.lotCode }).from(erpSfgLines).where(eq(erpSfgLines.sfgNo, sfgNo)).orderBy(asc(erpSfgLines.createdAt)).limit(1);
    const lotCode = first?.lotCode ?? sfgLotCode(sfgNo, parsed[0].lot);
    for (const p of parsed) {
      const [line] = await tx
        .insert(erpSfgLines)
        .values({
          id: erpId("sfg"),
          sfgNo,
          batchDate: date,
          godownId,
          formulationId: f.id,
          batches,
          rawMaterialId: p.m.id,
          rmLotNo: p.lot,
          qtyPerBatch: p.qty,
          totalUse: p.total,
          litresAdjusted: p.adjusted,
          lotCode,
          createdById: ctx.user.id,
          updatedById: ctx.user.id,
        })
        .returning();
      await syncSfgEntry(tx, line);
    }
    return okVoid(`SFG ${sfgNo} saved · ${nf(parsed.reduce((a, p) => a + sfgYield(p.total, p.adjusted), 0))} L of ${f.name} in stock · lot ${lotCode} waits for QC before it can be filled`);
  });
  if (res.ok) await erpAudit(ctx, "erp.sfg.create", "erp_sfg_line", String(sfgNo), null, { lines: parsed.length, product: f.name });
  return res;
}

/* =================================================================== FG */

type FillRow = typeof erpFgFills.$inferSelect;

/** The loose SKU a fill's cans sell as: this FG product, one can a box, no empty box, same packing item where one matches. */
async function looseSku(tx: Ex, finishedGoodId: string, canUseId: string | null): Promise<string | null> {
  const rows = (await tx.execute(sql`
    select p.id, pk.can_use_material_id as can
      from products p left join erp_product_packing pk on pk.product_id = p.id
     where p.finished_good_id = ${finishedGoodId} and p.cans_per_box = 1 and coalesce(pk.empty_boxes_required, 0) = 0
     order by (pk.can_use_material_id is not distinct from ${canUseId}) desc, p.name
     limit 1
  `)) as unknown as { id: string }[];
  return rows[0]?.id ?? null;
}

/** Posts, or re-syncs, a fill's FG entry: the cans it put in stock, net of cans lost (A-12). */
async function syncFgEntry(tx: Ex, f: FillRow) {
  const t = tx as unknown as Tx;
  const values = {
    entryDate: f.fillDate,
    finishedGoodId: f.finishedGoodId,
    lotCode: f.lotCode,
    godownId: f.godownId,
    quantity: f.cans - f.canAdjusted,
    canUseId: f.canUseId,
    packingType: f.packingType,
    skuId: await looseSku(tx, f.finishedGoodId, f.canUseId),
  };
  const [e] = await t.select({ id: erpFgEntries.id }).from(erpFgEntries).where(and(eq(erpFgEntries.sourceType, "fill"), eq(erpFgEntries.sourceId, f.id)));
  if (e) await t.update(erpFgEntries).set(values).where(eq(erpFgEntries.id, e.id));
  else await t.insert(erpFgEntries).values({ id: erpId("fge"), sourceType: "fill", sourceId: f.id, ...values });
}

/** FG products, their can sizes and the packing items each size fills into. */
async function fgCatalogue() {
  const rows = (await db.execute(sql`
    select fg.id as fg, fg.name as "fgName", f.name as sfg, fg.millilitres as "fgMl", p.millilitres_per_can as ml,
           m.id as "canUseId", m.name as "canUse", m.material_type as "canType"
      from finished_goods fg
      join product_formulations f on f.id = fg.formulation_id
      left join products p on p.finished_good_id = fg.id and p.active
      left join erp_product_packing pk on pk.product_id = p.id
      left join erp_raw_materials m on m.id = pk.can_use_material_id
     where fg.active
     order by fg.name
  `)) as unknown as { fg: string; fgName: string; sfg: string; fgMl: number; ml: number | null; canUseId: string | null; canUse: string | null; canType: string | null }[];
  const fgOf: Record<string, string[]> = {};
  const sizesOf: Record<string, string[]> = {};
  const canUseOf: Record<string, string[]> = {};
  const typeOf: Record<string, string> = {};
  const fgId: Record<string, string> = {};
  for (const r of rows) {
    fgId[r.fgName] = r.fg;
    if (!(fgOf[r.sfg] ??= []).includes(r.fgName)) fgOf[r.sfg].push(r.fgName);
    const size = String(Number(r.ml ?? r.fgMl) / 1000);
    if (!(sizesOf[r.fgName] ??= []).includes(size)) sizesOf[r.fgName].push(size);
    const k = pair(r.fgName, size);
    canUseOf[k] ??= [];
    if (r.canUse && !canUseOf[k].includes(r.canUse)) canUseOf[k].push(r.canUse);
    if (r.canUse) typeOf[r.canUse] = r.canType === "Can" || r.canType === "Drum" ? r.canType : "Naket";
  }
  return { fgOf, sizesOf, canUseOf, typeOf, fgId };
}

async function fillForm(ctx: ErpContext, fixed?: { fgNum: number; date: string; godown: string }): Promise<FormSpec> {
  const [gds, sfg, cat, levelAvail, mats] = await Promise.all([
    godownOptions(ctx, { lost: false }),
    sfgLots(),
    fgCatalogue(),
    rmLevelAvailable(),
    db.select({ id: erpRawMaterials.id, name: erpRawMaterials.name, price: erpRawMaterials.pricePaise, type: erpRawMaterials.materialType }).from(erpRawMaterials),
  ]);
  /* The lots in stock carry their own rate; their QC is asked for them alone. */
  const qc = await sfgQcMap(sfg.filter((l) => l.stock > 0).map((l) => l.lotCode));
  const products: Record<string, string[]> = {};
  const lotsOf: Record<string, string[]> = {};
  const avail: Record<string, number> = {};
  const sfgRate: Record<string, number | null> = {};
  for (const l of sfg) {
    if (l.stock <= 0) continue;
    /* Only a QC-approved lot is offered; the save refuses any other. */
    if (qc.get(l.lotCode)?.status !== "Approved") continue;
    if (!(products[l.godown] ??= []).includes(l.product)) products[l.godown].push(l.product);
    (lotsOf[pair(l.godown, l.product)] ??= []).push(l.lotCode);
    avail[pair(l.godown, l.lotCode)] = l.stock;
    sfgRate[l.lotCode] = l.ratePaise;
  }
  const packAvail: Record<string, number> = {};
  const packRate: Record<string, number | null> = {};
  for (const g of gds) for (const m of mats) if (m.type === "Can" || m.type === "Drum") packAvail[pair(g.name, m.name)] = levelAvail(m.type, m.id, g.id);
  mats.forEach((m) => (packRate[m.name] = m.price));
  const cost = ctx.powers.has("viewCost");
  return {
    screen: "fgFill",
    id: fixed ? "more" : "new",
    title: fixed ? `Add to FG run ${fixed.fgNum}` : "New FG filling",
    sub: "SFG from one lot, filled into cans or drums of one FG product.",
    submit: "Save filling",
    init: fixed ? { fgFixed: String(fixed.fgNum), date: fixed.date, godown: fixed.godown } : { date: today(), godown: ctx.workingGodown?.name ?? "" },
    data: { avail, packAvail, typeOf: cat.typeOf, ...(cost ? { sfgRate, packRate } : {}) },
    header: [
      { k: "fgNum", l: "FG num", t: "derived", calc: "fg.num", sec: "SFG used" },
      { k: "date", l: "Date", t: "date", req: true, readOnly: !!fixed },
      godownField(gds, { readOnly: !!fixed }),
      { k: "sfg", l: "SFG product", t: "select", req: true, optsBy: { by: "godown", map: products }, when: { k: "godown", notEmpty: true } },
      { k: "sfgLot", l: "SFG lot code", t: "select", req: true, optsBy: { by: ["godown", "sfg"], map: lotsOf }, when: { k: "sfg", notEmpty: true }, hint: "Only lots QC has approved are offered." },
      { k: "sfgAvail", l: "SFG available (litres)", t: "derived", calc: "fg.sfgAvail" },
      { k: "fg", l: "FG product", t: "select", req: true, optsBy: { by: "sfg", map: cat.fgOf }, when: { k: "sfg", notEmpty: true }, sec: "Filled into" },
      { k: "size", l: "Can size (litres)", t: "select", req: true, optsBy: { by: "fg", map: cat.sizesOf }, when: { k: "fg", notEmpty: true } },
      { k: "canUse", l: "Can use", t: "select", optsBy: { by: ["fg", "size"], map: cat.canUseOf }, when: { k: "size", notEmpty: true }, hint: "Leave blank for a Naket fill, which takes no packing." },
      { k: "packAvail", l: "Available packing", t: "derived", calc: "fg.packAvail" },
      { k: "cans", l: "Cans or drums filled", t: "num", qtyUnit: { base: "cans" }, req: true, min: 1, sec: "Count" },
      { k: "litres", l: "Use quantity (litres)", t: "derived", calc: "fg.litres" },
      { k: "adjusted", l: "Cans adjusted (lost)", t: "num", qtyUnit: { base: "cans" }, min: 0 },
      { k: "net", l: "FG cans available", t: "derived", calc: "fg.net" },
      { k: "lotCode", l: "Finished lot code", t: "derived", calc: "fg.lotCode" },
      ...(cost ? ([{ k: "costing", l: "FG costing", t: "derived", calc: "fg.costing" }] as FieldSpec[]) : []),
    ],
  };
}

const FILL_WINDOW = { label: "Fill date", default: REGISTER_DEFAULT } as const;

const fgFill: ScreenModule = {
  key: "fgFill",
  window: FILL_WINDOW,
  async load(ctx, s) {
    const sc = s ?? unscoped();
    const where = windowWhere(sql`${erpFgFills.fillDate}`, sql`${erpFgFills.id}`, sc);
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(erpFgFills).where(where);
    const wide = tooWide(Number(n), sc);
    const [rows] = await Promise.all([
      db
        .select({ f: erpFgFills, fg: finishedGoods.name, sfg: productFormulations.name, godown: erpGodowns.name, canUse: erpRawMaterials.name, packPrice: erpRawMaterials.pricePaise, by: users.name })
        .from(erpFgFills)
        .innerJoin(finishedGoods, eq(finishedGoods.id, erpFgFills.finishedGoodId))
        .innerJoin(productFormulations, eq(productFormulations.id, erpFgFills.formulationId))
        .innerJoin(erpGodowns, eq(erpGodowns.id, erpFgFills.godownId))
        .leftJoin(erpRawMaterials, eq(erpRawMaterials.id, erpFgFills.canUseId))
        .leftJoin(users, eq(users.id, erpFgFills.createdById))
        .where(wide ? sql`false` : where)
        .orderBy(desc(erpFgFills.fillDate), desc(erpFgFills.fgNum)),
    ]);
    const sfg = await sfgRates([...new Set(rows.map((x) => x.f.sfgLotCode))]);
    const fillIds = rows.map((x) => x.f.id);
    const posted = new Set(
      fillIds.length
        ? (await db.select({ id: erpFgEntries.sourceId }).from(erpFgEntries).where(and(eq(erpFgEntries.sourceType, "fill"), inArray(erpFgEntries.sourceId, fillIds)))).map((x) => x.id)
        : [],
    );
    const all: Col[] = [
      { k: "fgNum", l: "FG num", t: "mono" },
      { k: "date", l: "Date", t: "d" },
      { k: "fg", l: "FG product", t: "b" },
      { k: "sfg", l: "SFG product", t: "t" },
      { k: "sfgLot", l: "SFG lot", t: "mono" },
      { k: "size", l: "Can size", t: "n" },
      { k: "canUse", l: "Can use", t: "t" },
      { k: "cans", l: "Cans", t: "n" },
      { k: "litres", l: "Litres used", t: "n" },
      { k: "adjusted", l: "Cans adjusted", t: "n" },
      { k: "net", l: "Cans available", t: "n" },
      { k: "lotCode", l: "Finished lot", t: "mono" },
      { k: "packing", l: "Packing", t: "s" },
      { k: "costing", l: "FG costing", t: "m", pw: "viewCost" },
      { k: "godown", l: "Godown", t: "t" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    /* Every fill's run, gathered once rather than scanned for per row. */
    const fillsOf = new Map<number, string[]>();
    for (const y of rows) (fillsOf.get(y.f.fgNum) ?? fillsOf.set(y.f.fgNum, []).get(y.f.fgNum)!).push(y.f.id);
    return {
      spec: {
        screen: "fgFill",
        cols,
        hidden,
        groups: ["fgNum"],
        groupHead: ["date", "godown"],
        filters: ["fg", "sfg", "size", "canUse", "packing"],
        stats: [
          { l: "Fillings", kind: "distinct", k: "fgNum" },
          { l: "Cans available", kind: "sum", k: "net", u: "cans" },
          { l: "Litres used", kind: "sum", k: "litres", u: "L" },
          { l: "Cost", kind: "sum", k: "costing", missing: "without a rate" },
          { l: "Not posted", where: { flag: "notPosted" }, tone: "danger" },
        ],
        godownKey: "godown",
        ...(await newFormIn(s, () => fillForm(ctx))),
        newLabel: "New FG filling",
        noDataLine: "No FG filling yet. A filling draws SFG from one lot into cans or drums.",
      },
      tooWide: wide,
      rows: rows.map((x): ListRow => {
        const fig = fillFigures({
          canSize: x.f.canSize,
          cans: x.f.cans,
          canAdjusted: x.f.canAdjusted,
          packingType: x.f.packingType,
          sfgRatePaise: sfg.get(x.f.sfgLotCode) ?? null,
          packingRatePaise: x.packPrice ?? null,
        });
        const actions: ActionSpec[] = [
          { id: "edit", l: "Edit", loadsForm: true },
          { id: "more", l: "Add another", loadsForm: true },
          { id: "select", l: "Show the whole fill", href: `?f=${encodeURIComponent(fillsOf.get(x.f.fgNum)!.join(","))}&fl=${encodeURIComponent(`FG ${x.f.fgNum}`)}` },
          { id: "trace", l: "Trace this lot", href: erpTraceHref(x.f.lotCode) },
          { id: "adjust", l: "Edit cans adjusted", prompt: { title: "Cans adjusted", sub: `${x.fg} · ${x.f.lotCode}`, submit: "Save", fields: [{ k: "adjusted", l: "Cans lost or adjusted", t: "num", qtyUnit: { base: "cans" }, req: true, min: 0, max: x.f.cans }], init: { adjusted: String(x.f.canAdjusted) } } },
          { id: "delete", l: "Delete", why: mayDeleteProduction(ctx) ? "" : "Only an ERP manager or administrator deletes a filling", impact: { kind: "erp-fg-fill", id: x.f.id } },
        ];
        if (!posted.has(x.f.id)) actions.unshift({ id: "post", l: "Post to inventory", primary: true });
        return {
          id: x.f.id,
          v: withoutHidden(
            {
              fgNum: String(x.f.fgNum),
              date: x.f.fillDate,
              fg: x.fg,
              sfg: x.sfg,
              sfgLot: x.f.sfgLotCode,
              size: x.f.canSize,
              canUse: x.canUse,
              cans: x.f.cans,
              litres: fig.useLitres,
              adjusted: x.f.canAdjusted,
              net: fig.cansAvailable,
              lotCode: x.f.lotCode,
              packing: x.f.packingType,
              costing: fig.costingPaise,
              godown: x.godown,
            },
            hiddenKeys,
          ),
          flags: posted.has(x.f.id) ? [] : ["notPosted"],
          title: `${x.fg} · ${x.f.lotCode}`,
          header: `${nf(x.f.cans)} × ${nf(x.f.canSize)} L from SFG ${x.f.sfgLotCode} · ${x.godown}`,
          fields: ctx.powers.has("viewCost")
            ? [{ l: fig.rateBasis === "can" ? "Rate per can" : "Rate per litre", v: fig.ratePaise == null ? "—" : inr(fig.ratePaise), der: true }]
            : [],
          actions,
          by: stampLine(x.by, x.f.createdAt),
        };
      }),
    };
  },
  formLoaders: {
    edit: fillEditForm,
    async more(ctx, id) {
      const [f] = await db.select({ f: erpFgFills, godown: erpGodowns.name }).from(erpFgFills).innerJoin(erpGodowns, eq(erpGodowns.id, erpFgFills.godownId)).where(eq(erpFgFills.id, id));
      return f ? fillForm(ctx, { fgNum: f.f.fgNum, date: f.f.fillDate, godown: f.godown }) : null;
    },
  },
  forms: {
    new: (ctx, h) => saveFill(ctx, h),
    more: (ctx, h) => saveFill(ctx, h),
    edit: (ctx, h, _l, id) => (id ? editFill(ctx, id, h) : Promise.resolve(err("No filling named.", "not_found"))),
  },
  actions: {
    async post(ctx, id) {
      const [f] = await db.select().from(erpFgFills).where(eq(erpFgFills.id, id));
      if (!f) return err("That filling no longer exists.", "not_found");
      await db.transaction((tx) => syncFgEntry(tx, f));
      await erpAudit(ctx, "erp.fg.post", "erp_fg_fill", id);
      return okVoid("Posted to FG inventory");
    },
    async adjust(ctx, id, values) {
      const adjusted = int(values.adjusted);
      if (adjusted == null || adjusted < 0) return fieldErr("adjusted", "Adjusted cannot be below 0.");
      return inTx(async (tx) => {
        const [before] = await tx.select().from(erpFgFills).where(eq(erpFgFills.id, id));
        if (!before) return refuse(err("That filling no longer exists.", "not_found"));
        if (adjusted > before.cans) return refuse(fieldErr("adjusted", "More cans adjusted than were filled"));
        await lockLot(tx, "fg", before.lotCode, before.godownId);
        const now = await fgLotStock(before.finishedGoodId, before.lotCode, before.godownId, tx);
        if (now - (adjusted - before.canAdjusted) < -1e-9) return refuse(fieldErr("adjusted", "Those cans have already been packed or moved"));
        const [after] = await tx.update(erpFgFills).set({ canAdjusted: adjusted, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpFgFills.id, id)).returning();
        await syncFgEntry(tx, after);
        await trimLooseUnits(tx, { lotCode: before.lotCode, finishedGoodId: before.finishedGoodId, godownId: before.godownId, ledgerStock: now - (adjusted - before.canAdjusted), byId: ctx.user.id, why: "Cans adjusted on the filling" });
        await erpAudit(ctx, "erp.fg.adjust", "erp_fg_fill", id, { canAdjusted: before.canAdjusted }, { canAdjusted: adjusted });
        return okVoid(`${nf(after.cans - adjusted)} cans in stock`);
      });
    },
    async delete(ctx, id, values) {
      if (!mayDeleteProduction(ctx)) return err("Only an ERP manager or administrator deletes a posted filling.", "not_permitted");
      const [before] = await db.select().from(erpFgFills).where(eq(erpFgFills.id, id));
      if (!before) return err("That filling no longer exists.", "not_found");
      const refusal = await confirmImpact("erp-fg-fill", id, readConfirmation(values));
      if (refusal) return refusal;
      /* As with an SFG line: the filling's FG entry goes with it, and the
         loose-can labels its lot can no longer cover are cancelled — refused
         where the cans have already been packed, allocated or moved. */
      return inTx(async (tx) => {
        await lockLot(tx, "fg", before.lotCode, before.godownId);
        const [entry] = await tx.select().from(erpFgEntries).where(and(eq(erpFgEntries.sourceType, "fill"), eq(erpFgEntries.sourceId, id)));
        if (entry) {
          const stock = await fgLotStock(before.finishedGoodId, before.lotCode, before.godownId, tx);
          const left = stock - Number(entry.quantity);
          if (left < -1e-9)
            return refuse(err(`Cans of FG lot ${before.lotCode} have already been packed, allocated or moved on; this filling can no longer be taken back.`, "rule_violation"));
          await tx.delete(erpFgEntries).where(eq(erpFgEntries.id, entry.id));
          await trimLooseUnits(tx, { lotCode: before.lotCode, finishedGoodId: before.finishedGoodId, godownId: before.godownId, ledgerStock: left, byId: ctx.user.id, why: `Filling ${before.lotCode} deleted` });
        }
        await tx.delete(erpFgFills).where(eq(erpFgFills.id, id));
        await erpAudit(ctx, "erp.fg.delete", "erp_fg_fill", id, before, null);
        return okVoid(entry ? "Filling deleted · its SFG and empty cans are back in stock and its cans have left FG stock" : "Filling deleted · its SFG and empty cans are back in stock");
      });
    },
  },
};

/**
 * EDIT A FILLING: the cans filled and the cans lost. The lot, the products,
 * the size and the packing are what the lot code and the stock it drew mean,
 * so they stay; a filling of the wrong thing is deleted (an administrator)
 * and filled again. More cans need the SFG and the empty cans to be there;
 * fewer need the FG cans not to have been packed or moved on.
 */
async function fillEditForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [x] = await db
    .select({ f: erpFgFills, fg: finishedGoods.name, godown: erpGodowns.name, canUse: erpRawMaterials.name })
    .from(erpFgFills)
    .innerJoin(finishedGoods, eq(finishedGoods.id, erpFgFills.finishedGoodId))
    .innerJoin(erpGodowns, eq(erpGodowns.id, erpFgFills.godownId))
    .leftJoin(erpRawMaterials, eq(erpRawMaterials.id, erpFgFills.canUseId))
    .where(eq(erpFgFills.id, id));
  if (!x) return null;
  return {
    screen: "fgFill",
    id: "edit",
    recordId: id,
    title: `Edit filling · ${x.fg} · ${x.f.lotCode}`,
    sub: `${nf(x.f.canSize)} L ${x.canUse ?? "Naket"} from SFG ${x.f.sfgLotCode} at ${x.godown}. The lot, product, size and packing are fixed; to change them, delete the filling and fill again.`,
    submit: "Save filling",
    init: { cans: String(x.f.cans), adjusted: String(x.f.canAdjusted) },
    header: [
      { k: "cans", l: "Cans or drums filled", t: "num", qtyUnit: { base: "cans" }, req: true, min: 1 },
      { k: "adjusted", l: "Cans adjusted (lost)", t: "num", qtyUnit: { base: "cans" }, min: 0 },
    ],
  };
}

export async function editFill(ctx: ErpContext, id: string, h: Record<string, string>): Promise<Result<unknown>> {
  const cans = int(h.cans);
  const adjusted = int(h.adjusted) ?? 0;
  if (cans == null || cans <= 0) return fieldErr("cans", "Cans must be above 0.");
  if (adjusted < 0 || adjusted > cans) return fieldErr("adjusted", "Cans adjusted must be between 0 and the cans filled");
  return inTx(async (tx) => {
    const [before] = await tx.select().from(erpFgFills).where(eq(erpFgFills.id, id));
    if (!before) return refuse(err("That filling no longer exists.", "not_found"));
    if (cans === before.cans && adjusted === before.canAdjusted) return refuse(err("Nothing changed.", "validation"));
    await lockLot(tx, "sfg", before.sfgLotCode, before.godownId);
    await lockLot(tx, "fg", before.lotCode, before.godownId);
    const more = cans - before.cans;
    if (more > 0) {
      /* The SFG and the empty cans this filling already drew are its own: only the extra is asked of the stock. */
      const sfgNow = await sfgLotStock(before.sfgLotCode, before.godownId, tx);
      if (before.canSize * more > sfgNow + 1e-9) return refuse(fieldErr("cans", `There is not enough SFG in lot ${before.sfgLotCode} for ${nf(more)} more cans.`));
      if (before.canUseId && before.packingType !== "Naket") {
        await lockLot(tx, "packing", before.canUseId, before.packingType === "Drum" ? "all" : before.godownId);
        const level = await rmLevelAvailable(await rmLots(tx));
        const [m] = await tx.select({ type: erpRawMaterials.materialType }).from(erpRawMaterials).where(eq(erpRawMaterials.id, before.canUseId));
        if (more > level(m?.type ?? before.packingType, before.canUseId, before.godownId) + 1e-9) return refuse(fieldErr("cans", "Not enough empty cans of this packing are in stock for the extra cans."));
      }
    }
    const netDrop = before.cans - before.canAdjusted - (cans - adjusted);
    /* A filling not yet posted has put nothing in FG stock, so there is nothing of it to have moved on. */
    const [posted] = await tx.select({ id: erpFgEntries.id }).from(erpFgEntries).where(and(eq(erpFgEntries.sourceType, "fill"), eq(erpFgEntries.sourceId, id)));
    const fgNow = await fgLotStock(before.finishedGoodId, before.lotCode, before.godownId, tx);
    if (posted && netDrop > 0 && fgNow - netDrop < -1e-9) return refuse(fieldErr("cans", "Those cans have already been packed or moved on; the filling cannot shrink below what was used."));
    const [after] = await tx.update(erpFgFills).set({ cans, canAdjusted: adjusted, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpFgFills.id, id)).returning();
    await syncFgEntry(tx, after);
    if (posted && netDrop > 0) await trimLooseUnits(tx, { lotCode: before.lotCode, finishedGoodId: before.finishedGoodId, godownId: before.godownId, ledgerStock: fgNow - netDrop, byId: ctx.user.id, why: "Filling edited" });
    await erpAudit(ctx, "erp.fg.edit", "erp_fg_fill", id, { cans: before.cans, canAdjusted: before.canAdjusted }, { cans, canAdjusted: adjusted });
    return okVoid(`Filling saved · ${nf(cans - adjusted)} cans in stock`);
  });
}

async function saveFill(ctx: ErpContext, h: Record<string, string>): Promise<Result<unknown>> {
  const godownId = await godownIdByName(text(h.godown));
  if (!godownId) return fieldErr("godown", "Godown is required");
  const f = await formulationByName(text(h.sfg));
  if (!f) return fieldErr("sfg", "SFG product is required");
  const sfgLot = text(h.sfgLot);
  if (!sfgLot) return fieldErr("sfgLot", "SFG lot code is required");
  const cat = await fgCatalogue();
  const fgName = text(h.fg);
  const fgId = fgName ? cat.fgId[fgName] : undefined;
  if (!fgName || !fgId || !(cat.fgOf[f.name] ?? []).includes(fgName)) return fieldErr("fg", "Pick an FG product of this SFG");
  const size = num(h.size);
  if (size == null || !(cat.sizesOf[fgName] ?? []).includes(String(size))) return fieldErr("size", "Pick one of this product's can sizes");
  const canUseName = text(h.canUse);
  const allowed = cat.canUseOf[pair(fgName, String(size))] ?? [];
  if (canUseName && !allowed.includes(canUseName)) return fieldErr("canUse", "Pick one of this product's packing items");
  const [canUse] = canUseName ? await db.select().from(erpRawMaterials).where(eq(erpRawMaterials.name, canUseName)) : [];
  const packingType = canUse ? (canUse.materialType === "Can" || canUse.materialType === "Drum" ? canUse.materialType : "Naket") : "Naket";
  const cans = int(h.cans);
  if (cans == null || cans <= 0) return fieldErr("cans", "Cans must be above 0.");
  const adjusted = int(h.adjusted) ?? 0;
  if (adjusted < 0 || adjusted > cans) return fieldErr("adjusted", "Cans adjusted must be between 0 and the cans filled");
  const date = text(h.date) ?? today();
  const fixed = int(h.fgFixed);
  const gname = await godownName(godownId);
  const residueLitres = (await getConfig())["erp.production.sfgResidueLitres"];
  let lotCode = "";
  let wroteOff: number | null = null;
  const res = await inTx(async (tx) => {
    await lockLot(tx, "sfg", sfgLot, godownId);
    const lot = (await sfgLots(tx, { rates: false })).find((l) => l.lotCode === sfgLot && l.godownId === godownId);
    if (!lot || lot.formulationId !== f.id) return refuse(fieldErr("sfgLot", "Pick a lot of this SFG with stock at this godown"));
    const qcWhy = qcRefusal(await sfgQcOf(sfgLot, tx), sfgLot);
    if (qcWhy) return refuse(fieldErr("sfgLot", qcWhy));
    /* The packing item is locked as well as the SFG lot: two fills drawing
       the same empty cans (two offline phones syncing at once, or the web
       form beside one) would otherwise both read the same stock and both
       pass. A drum is counted company-wide, so its lock is too. Read inside
       the transaction, after the lock, so the stock is what is left now. */
    if (canUse && packingType !== "Naket") await lockLot(tx, "packing", canUse.id, packingType === "Drum" ? "all" : godownId);
    const levelAvail = await rmLevelAvailable(canUse && packingType !== "Naket" ? await rmLots(tx) : undefined);
    const refusal = fillRefusal({
      useLitres: size * cans,
      sfgAvailable: lot.stock,
      cans,
      packingAvailable: canUse ? levelAvail(canUse.materialType, canUse.id, godownId) : null,
      packingType,
    });
    if (refusal) return refuse(fieldErr("cans", refusal));
    const fgNum = fixed ?? (await nextNumber(tx, "fg"));
    lotCode = fgLotCode(fgNum, gname);
    const [row] = await tx
      .insert(erpFgFills)
      .values({
        id: erpId("fin"),
        fgNum,
        fillDate: date,
        godownId,
        formulationId: f.id,
        sfgLotCode: sfgLot,
        finishedGoodId: fgId,
        canSize: size,
        canUseId: canUse?.id ?? null,
        packingType,
        cans,
        canAdjusted: adjusted,
        lotCode,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      })
      .returning();
    await syncFgEntry(tx, row);
    /* The bottom of the tank: under the residue setting it fills no can, so it
       goes to Item Lost Record now, under the lock this filling already holds,
       rather than sitting on the floor's list as a lot nobody can use. */
    const rest = sfgResidue(lot.stock - size * cans, residueLitres);
    if (rest != null) {
      const off = await postWriteOff(tx, {
        type: "Semi Finished",
        itemId: f.id,
        item: f.name,
        lot: sfgLot,
        fromGodownId: godownId,
        qty: rest,
        ledgerStock: rest,
        remark: `${nf(rest)} L left in the tank after filling ${lotCode} — too little to fill a can`,
        byId: ctx.user.id,
        day: date,
      });
      if (!off.ok) return refuse(off);
      wroteOff = rest;
    }
    return okVoid(`Filled ${nf(cans)} × ${nf(size)} L · lot ${lotCode} · ${nf(cans - adjusted)} cans in stock${wroteOff ? ` · the last ${nf(wroteOff)} L of ${sfgLot} written off` : ""}`);
  });
  if (res.ok) await erpAudit(ctx, "erp.fg.create", "erp_fg_fill", lotCode, null, { fg: fgName, cans });
  if (res.ok && wroteOff != null) await erpAudit(ctx, "erp.sfg.residue_written_off", "erp_sfg_lot", sfgLot, null, { litres: wroteOff, fill: lotCode });
  return res;
}

/* ============================================================= packing */

type SkuInfo = { id: string; name: string; fg: string; fgName: string; cpb: number; empty: number; boxType: string | null; boxRate: number | null };

/** Whether the raw-material master names this box type — only then is its stock counted and checked. */
async function boxItemExists(ex: Tx, boxType: string): Promise<boolean> {
  const rows = (await ex.execute(sql`select 1 from erp_raw_materials where lower(name) = lower(${boxType}) limit 1`)) as unknown as unknown[];
  return rows.length > 0;
}

async function boxedSkus(): Promise<SkuInfo[]> {
  return (await db.execute(sql`
    select p.id, p.name, fg.id as fg, fg.name as "fgName", p.cans_per_box as cpb, pk.empty_boxes_required as empty,
           pk.box_type as "boxType", pk.box_rate_paise::float8 as "boxRate"
      from products p
      join finished_goods fg on fg.id = p.finished_good_id
      join erp_product_packing pk on pk.product_id = p.id
     where p.active and pk.empty_boxes_required > 0
     order by p.name
  `)) as unknown as SkuInfo[];
}

/** Posts the batch's one entry once its lines draw exactly its cans; takes it back if an edit un-completes it. */
async function syncPackEntry(tx: Tx, batchNo: string, byId: string | null = null) {
  const lines = await tx.select().from(erpPackLines).where(eq(erpPackLines.batchNo, batchNo)).orderBy(asc(erpPackLines.createdAt));
  const [entry] = await tx.select().from(erpPackEntries).where(and(eq(erpPackEntries.sourceType, "batch"), eq(erpPackEntries.sourceId, batchNo)));
  /* The batch's last line deleted: nothing is packed any more. This returned
     early, leaving the batch's boxes in packing stock and their ids on the
     shelf — an entry with no line behind it, counted as stock for good. */
  if (!lines.length) {
    if (entry) await tx.delete(erpPackEntries).where(eq(erpPackEntries.id, entry.id));
    await cancelBatchBoxes(tx, batchNo, byId);
    return;
  }
  const first = lines[0];
  const [sku] = await tx.select({ cpb: products.cansPerBox }).from(products).where(eq(products.id, first.skuId));
  const st = batchState(first.boxes, sku?.cpb ?? 1, lines.map((l) => ({ id: l.id, cans: l.cans })));
  if (!st.complete) {
    if (entry) await tx.delete(erpPackEntries).where(eq(erpPackEntries.id, entry.id));
    await cancelBatchBoxes(tx, batchNo, byId);
    return;
  }
  const values = { entryDate: first.packDate, skuId: first.skuId, batchNo, godownId: first.godownId, boxes: first.boxes };
  if (entry) await tx.update(erpPackEntries).set(values).where(eq(erpPackEntries.id, entry.id));
  else await tx.insert(erpPackEntries).values({ id: erpId("pke"), sourceType: "batch", sourceId: batchNo, ...values });
  /* A complete batch is boxes on a shelf, and every box gets its own id. */
  await ensureBatchBoxes(tx, { batchNo, skuId: first.skuId, godownId: first.godownId, boxes: first.boxes, cansPerBox: sku?.cpb ?? 1, byId });
}

async function packForm(ctx: ErpContext, fixed?: { serial: number; batchNo: string; date: string; godown: string; fg: string; sku: string; boxes: number; remaining: number }): Promise<FormSpec> {
  const [gds, fg, skus] = await Promise.all([godownOptions(ctx, { lost: false }), fgLots(), boxedSkus()]);
  const productsAt: Record<string, string[]> = {};
  const lotsOf: Record<string, string[]> = {};
  const avail: Record<string, number> = {};
  for (const l of fg) {
    if (l.stock <= 0) continue;
    if (!(productsAt[l.godown] ??= []).includes(l.product)) productsAt[l.godown].push(l.product);
    (lotsOf[pair(l.godown, l.product)] ??= []).push(l.lotCode);
    avail[pair(l.godown, l.product, l.lotCode)] = l.stock;
  }
  const skusOf: Record<string, string[]> = {};
  const cpb: Record<string, number> = {};
  for (const s of skus) {
    (skusOf[s.fgName] ??= []).push(s.name);
    cpb[s.name] = s.cpb;
  }
  return {
    screen: "packBatches",
    id: fixed ? "more" : "new",
    title: fixed ? `Add a lot to batch ${fixed.batchNo}` : "New packing batch",
    sub: fixed ? `${fixed.remaining} cans still to draw for ${fixed.boxes} boxes.` : "Loose cans packed into boxes of one SKU. Take the cans from one or more FG lots.",
    submit: "Save packing",
    init: fixed
      ? { serialFixed: String(fixed.serial), date: fixed.date, godown: fixed.godown, fg: fixed.fg, sku: fixed.sku, boxes: String(fixed.boxes), remaining: String(fixed.remaining) }
      : { date: today(), godown: ctx.workingGodown?.name ?? "" },
    data: { avail, cpb },
    header: [
      { k: "batchNo", l: "Batch no", t: "derived", calc: "pack.batchNo", sec: "Batch" },
      { k: "date", l: "Date", t: "date", req: true, readOnly: !!fixed },
      godownField(gds, { readOnly: !!fixed }),
      { k: "fg", l: "FG product", t: "select", req: true, optsBy: { by: "godown", map: productsAt }, when: { k: "godown", notEmpty: true }, readOnly: !!fixed },
      { k: "sku", l: "Description of goods (boxed SKU)", t: "select", req: true, optsBy: { by: "fg", map: skusOf }, when: { k: "fg", notEmpty: true }, readOnly: !!fixed },
      { k: "boxes", l: "Boxes in the whole batch", t: "num", qtyUnit: { base: "boxes" }, req: true, min: 1, readOnly: !!fixed },
      { k: "totalCans", l: "Total cans", t: "derived", calc: "pack.totalCans" },
      { k: "lot", l: "Finished lot", t: "select", req: true, optsBy: { by: ["godown", "fg"], map: lotsOf }, when: { k: "fg", notEmpty: true }, sec: "Lot" },
      { k: "lotAvail", l: "Available FG (cans)", t: "derived", calc: "pack.lotAvail" },
      { k: "cans", l: "Cans from this lot", t: "num", qtyUnit: { base: "cans" }, min: 1, hint: "Blank takes as many as the batch still needs." },
      { k: "remarks", l: "Remarks", t: "area", mic: true },
    ],
  };
}

/**
 * WHY A PACKING BATCH CAN NO LONGER BE EDITED, per batch: its boxes have gone
 * somewhere a record of their own points at — moved or written off, allocated
 * to an order, scanned, dispatched or held, or come back on a return or an
 * adjustment. An edit changes the whole batch (its boxes, its date, which
 * cans fill them), so any one of those holds every line of it.
 */
async function packHolds(ex: Ex, batchNos: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!batchNos.length) return out;
  const rows = (await ex.execute(sql`
    select batch_no as "batchNo", why from (
      select lot_no as batch_no, 1 as o, 'Boxes of this batch have been moved to another godown or written off, so it can no longer be edited.' as why
        from erp_transfers where item_type = 'FG Packing' and lot_no in ${batchNos}
      union all
      select lot_code, 2, 'Boxes of this batch are allocated to an order, so it can no longer be edited.'
        from erp_batch_codes where lot_from = 'pack' and lot_code in ${batchNos}
      union all
      select lot_code, 3, 'Boxes of this batch have been scanned, dispatched or put on hold, so it can no longer be edited.'
        from erp_units where lot_from = 'pack' and lot_code in ${batchNos} and status not in ('available', 'cancelled')
      union all
      select batch_no, 4, 'Boxes of this batch came back on a return or were adjusted, so it can no longer be edited.'
        from erp_pack_entries where batch_no in ${batchNos} and source_type <> 'batch'
    ) x order by o
  `)) as unknown as { batchNo: string; why: string }[];
  for (const r of rows) if (!out.has(r.batchNo)) out.set(r.batchNo, r.why);
  return out;
}

const PACK_MOVED_ON = "Boxes of this batch have already moved on, so it can no longer be edited.";

async function packEditForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [x] = await db
    .select({ l: erpPackLines, godown: erpGodowns.name, sku: products.name, cpb: products.cansPerBox })
    .from(erpPackLines)
    .innerJoin(erpGodowns, eq(erpGodowns.id, erpPackLines.godownId))
    .innerJoin(products, eq(products.id, erpPackLines.skuId))
    .where(eq(erpPackLines.id, id));
  if (!x) return null;
  const l = x.l;
  const [own, lines, printed] = await Promise.all([
    fgLotStock(l.finishedGoodId, l.fgLotCode, l.godownId),
    db.select({ id: erpPackLines.id, cans: erpPackLines.cans }).from(erpPackLines).where(eq(erpPackLines.batchNo, l.batchNo)),
    batchLabelsPrinted(db, l.batchNo),
  ]);
  const others = lines.filter((o) => o.id !== id).reduce((n, o) => n + o.cans, 0);
  const printedHint = "Its box labels are printed with the box count and the date, so those stay as they are.";
  return {
    screen: "packBatches",
    id: "edit",
    recordId: id,
    title: `Edit ${l.batchNo} · ${l.fgLotCode}`,
    sub: `${x.sku} at ${x.godown}. The batch, its SKU, godown and FG lot are fixed; add another line to draw from a different lot.${printed ? ` ${printedHint}` : ""}`,
    submit: "Save changes",
    init: { batchNo: l.batchNo, godown: x.godown, sku: x.sku, lot: l.fgLotCode, date: l.packDate, boxes: String(l.boxes), cans: String(l.cans), remarks: l.remarks ?? "" },
    header: [
      { k: "batchNo", l: "Batch no", t: "text", readOnly: true, sec: "Batch" },
      { k: "godown", l: "Godown", t: "text", readOnly: true },
      { k: "sku", l: "Description of goods (boxed SKU)", t: "text", readOnly: true },
      { k: "date", l: "Date", t: "date", req: true, readOnly: printed, hint: "The whole batch's packing date." },
      {
        k: "boxes",
        l: "Boxes in the whole batch",
        t: "num",
        qtyUnit: { base: "boxes" },
        req: true,
        min: 1,
        readOnly: printed,
        hint: `${nf(x.cpb)} cans a box. The other lines of the batch draw ${nf(others)} cans. Changing it changes every line of this batch.`,
      },
      { k: "lot", l: "Finished lot", t: "text", readOnly: true, sec: "Lot" },
      { k: "cans", l: "Cans from this lot", t: "num", qtyUnit: { base: "cans" }, req: true, min: 1, hint: `Up to ${nf(own + l.cans)}: what the lot holds now plus the ${nf(l.cans)} this line already drew.` },
      { k: "remarks", l: "Remarks", t: "area", mic: true },
    ],
  };
}

/** Whether any box label of the batch has been printed — they carry its box count and date. */
async function batchLabelsPrinted(ex: Ex, batchNo: string): Promise<boolean> {
  const rows = (await ex.execute(sql`select 1 from erp_units where lot_from = 'pack' and lot_code = ${batchNo} and label_printed_at is not null limit 1`)) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * EDITING A PACKING LINE redoes the batch in one transaction: the lines are
 * the documents the FG and box stock are read from, so changing them gives
 * the old cans and boxes back and takes the new ones; the batch's one entry
 * and its box ids then follow through `syncPackEntry`, exactly as a save does.
 * Refused once anything downstream points at the batch's boxes.
 */
async function editPack(ctx: ErpContext, h: Record<string, string>, id: string): Promise<Result<unknown>> {
  const boxes = int(h.boxes);
  if (boxes == null || boxes <= 0) return fieldErr("boxes", "Boxes must be above 0.");
  const cans = int(h.cans);
  if (cans == null || cans <= 0) return fieldErr("cans", "Cans must be above 0.");
  const remarks = text(h.remarks);
  const seen: { before?: typeof erpPackLines.$inferSelect; after?: typeof erpPackLines.$inferSelect } = {};
  const res = await inTx(async (tx) => {
    const [b] = await tx.select().from(erpPackLines).where(eq(erpPackLines.id, id)).for("update");
    if (!b) return refuse(err("That line no longer exists.", "not_found"));
    seen.before = b;
    const date = text(h.date) ?? b.packDate;
    await lockLot(tx, "pack", b.batchNo, b.godownId);
    await lockLot(tx, "fg", b.fgLotCode, b.godownId);
    const hold = (await packHolds(tx, [b.batchNo])).get(b.batchNo);
    if (hold) return refuse(err(hold, "rule_violation"));
    const [entry] = await tx.select().from(erpPackEntries).where(and(eq(erpPackEntries.sourceType, "batch"), eq(erpPackEntries.sourceId, b.batchNo)));
    if (entry && (await packLotStock(b.batchNo, b.godownId, tx)) < entry.boxes - 1e-9) return refuse(err(PACK_MOVED_ON, "rule_violation"));
    const [sku] = await tx
      .select({ name: products.name, cpb: products.cansPerBox, empty: erpProductPacking.emptyBoxesRequired, boxType: erpProductPacking.boxType })
      .from(products)
      .leftJoin(erpProductPacking, eq(erpProductPacking.productId, products.id))
      .where(eq(products.id, b.skuId));
    const cpb = sku?.cpb ?? 1;
    if ((boxes !== b.boxes || date !== b.packDate) && (await batchLabelsPrinted(tx, b.batchNo)))
      return refuse(fieldErr(boxes !== b.boxes ? "boxes" : "date", "The box labels of this batch are printed with its box count and date; those can no longer change."));
    const lines = await tx.select().from(erpPackLines).where(eq(erpPackLines.batchNo, b.batchNo));
    const others = lines.filter((o) => o.id !== id).reduce((n, o) => n + o.cans, 0);
    const total = boxes * cpb;
    if (others > total) return refuse(fieldErr("boxes", `The other lines of this batch already draw ${nf(others)} cans; ${nf(boxes)} boxes hold only ${nf(total)}.`));
    if (others + cans > total) return refuse(fieldErr("cans", `${nf(boxes)} boxes take ${nf(total)} cans and the other lines draw ${nf(others)}; this line can draw at most ${nf(total - others)}.`));
    const avail = (await fgLotStock(b.finishedGoodId, b.fgLotCode, b.godownId, tx)) + b.cans;
    if (cans > avail + 1e-9) return refuse(fieldErr("cans", "There is not enough stock in this lot."));
    /* More boxes are more empty boxes, taken from the box item at the godown — the save's own check, on the difference. */
    if (boxes > b.boxes && sku?.boxType && Number(sku.empty) > 0) {
      const need = (boxes - b.boxes) * Number(sku.empty);
      const boxLots = (await rmLots(tx)).filter((l) => l.item.toLowerCase() === sku.boxType!.toLowerCase() && l.godownId === b.godownId);
      if (boxLots.length || (await boxItemExists(tx, sku.boxType))) {
        const have = boxLots.reduce((n, l) => n + l.stock, 0);
        if (need > have + 1e-9) return refuse(fieldErr("boxes", `Low Box Quantity · ${nf(need)} more ${sku.boxType} needed, ${nf(Math.max(have, 0))} at ${await godownName(b.godownId)}`));
      }
    }
    const now = new Date();
    /* The box count and the date belong to the whole batch, on every line of it. */
    if (boxes !== b.boxes || date !== b.packDate)
      await tx.update(erpPackLines).set({ boxes, packDate: date, updatedAt: now, updatedById: ctx.user.id }).where(eq(erpPackLines.batchNo, b.batchNo));
    const [a] = await tx.update(erpPackLines).set({ cans, remarks, updatedAt: now, updatedById: ctx.user.id }).where(eq(erpPackLines.id, id)).returning();
    seen.after = a;
    if (boxes < b.boxes) await cancelBoxesAbove(tx, b.batchNo, boxes, ctx.user.id);
    await syncPackEntry(tx, b.batchNo, ctx.user.id);
    /* More cans drawn from the FG lot: it cannot carry more loose labels than cans. */
    if (cans > b.cans)
      await trimLooseUnits(tx, { lotCode: b.fgLotCode, finishedGoodId: b.finishedGoodId, godownId: b.godownId, ledgerStock: avail - cans, byId: ctx.user.id, why: `Cans packed into ${b.batchNo}` });
    const st = batchState(boxes, cpb, lines.map((o) => ({ id: o.id, cans: o.id === id ? cans : o.cans })));
    return okVoid(
      st.complete
        ? `${b.batchNo} saved · ${nf(boxes)} boxes of ${sku?.name ?? "the SKU"} in packing stock`
        : `${b.batchNo} saved · ${nf(st.remaining)} cans still to draw from another lot`,
    );
  });
  if (res.ok) await erpAudit(ctx, "erp.pack.edit", "erp_pack_line", id, seen.before ?? null, seen.after ?? null);
  return res;
}

const packBatches: ScreenModule = {
  key: "packBatches",
  window: PACK_WINDOW,
  async load(ctx, s) {
    const sc = s ?? unscoped();
    const where = groupWhere("erp_pack_lines", "batch_no", "pack_date", sc);
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(erpPackLines).where(where);
    const wide = tooWide(Number(n), sc);
    const rowsQ = db
        .select({ l: erpPackLines, fg: finishedGoods.name, sku: products.name, cpb: products.cansPerBox, godown: erpGodowns.name, empty: erpProductPacking.emptyBoxesRequired, boxType: erpProductPacking.boxType, by: users.name })
        .from(erpPackLines)
        .innerJoin(finishedGoods, eq(finishedGoods.id, erpPackLines.finishedGoodId))
        .innerJoin(products, eq(products.id, erpPackLines.skuId))
        .innerJoin(erpGodowns, eq(erpGodowns.id, erpPackLines.godownId))
        .leftJoin(erpProductPacking, eq(erpProductPacking.productId, erpPackLines.skuId))
        .leftJoin(users, eq(users.id, erpPackLines.createdById))
        .where(wide ? sql`false` : where)
        /* `id` breaks the tie between lines an import wrote in one statement, which share a `created_at`: without it their order was the planner's. */
        .orderBy(desc(erpPackLines.packDate), desc(erpPackLines.batchSerial), asc(erpPackLines.createdAt), asc(erpPackLines.id));
    const rows = await rowsQ;
    const costing = await packBatchCosting([...new Set(rows.map((r) => r.l.batchNo))]);
    /* Which of THESE batches have posted — never every entry in the ledger. */
    const batchNos = [...new Set(rows.map((r) => r.l.batchNo))];
    const posted = batchNos.length
      ? await db.select({ id: erpPackEntries.sourceId }).from(erpPackEntries).where(and(eq(erpPackEntries.sourceType, "batch"), inArray(erpPackEntries.sourceId, batchNos)))
      : [];
    const postedSet = new Set(posted.map((p) => p.id));
    const [holds, packStockNow] = await Promise.all([
      packHolds(db, batchNos),
      batchNos.length ? packLots(db, { lots: batchNos, rates: false }) : Promise.resolve([]),
    ]);
    const shelf = new Map(packStockNow.map((p) => [pair(p.batchNo, p.godownId), p.stock]));
    const byBatch = new Map<string, typeof rows>();
    rows.forEach((r) => byBatch.set(r.l.batchNo, [...(byBatch.get(r.l.batchNo) ?? []), r]));
    const all: Col[] = [
      { k: "batchNo", l: "Batch no", t: "mono" },
      { k: "date", l: "Date", t: "d" },
      { k: "sku", l: "Description of goods", t: "b", w: 260 },
      { k: "boxes", l: "Boxes", t: "n" },
      { k: "lot", l: "FG lot", t: "mono" },
      { k: "cans", l: "Cans", t: "n" },
      { k: "remaining", l: "Remaining cans", t: "n" },
      { k: "match", l: "Validation", t: "s" },
      { k: "boxType", l: "Box type", t: "t" },
      { k: "emptyBoxes", l: "Empty boxes", t: "n" },
      { k: "costing", l: "Packing costing", t: "m", pw: "viewCost" },
      { k: "godown", l: "Godown", t: "t" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    return {
      spec: {
        screen: "packBatches",
        cols,
        hidden,
        groups: ["batchNo"],
        groupHead: ["date", "sku", "boxes", "match", "boxType", "emptyBoxes", "godown"],
        filters: ["sku", "match", "boxType"],
        stats: [
          { l: "Batches", kind: "distinct", k: "batchNo" },
          { l: "Cans packed", kind: "sum", k: "cans", u: "cans" },
          { l: "Cost", kind: "sum", k: "costing", missing: "without a rate" },
          { l: "Not matched", where: { k: "match", in: ["Not Match"] }, tone: "warn" },
          { l: "Not posted", where: { flag: "notPosted" }, tone: "danger" },
        ],
        godownKey: "godown",
        ...(await newFormIn(s, () => packForm(ctx))),
        newLabel: "New packing batch",
        noDataLine: "No packing yet. A batch boxes loose cans of one SKU.",
      },
      tooWide: wide,
      rows: rows.map((x): ListRow => {
        const batch = byBatch.get(x.l.batchNo) ?? [x];
        const st = batchState(x.l.boxes, x.cpb, batch.map((b) => ({ id: b.l.id, cans: b.l.cans })));
        const box = boxFigures(x.l.boxes, x.empty ?? 0, null);
        const actions: ActionSpec[] = [];
        if (st.remaining > 0) actions.push({ id: "more", l: "Add another", primary: true, loadsForm: true });
        else actions.push({ id: "labels", l: "Print box labels", primary: true, href: erpLabelsHref({ batch: x.l.batchNo }) });
        const movedOn = postedSet.has(x.l.batchNo) && (shelf.get(pair(x.l.batchNo, x.l.godownId)) ?? 0) < x.l.boxes - 1e-9;
        actions.push({ id: "edit", l: "Edit", loadsForm: true, why: holds.get(x.l.batchNo) ?? (movedOn ? PACK_MOVED_ON : "") });
        actions.push({ id: "trace", l: "Trace this batch", href: erpTraceHref(x.l.batchNo) });
        actions.push({ id: "select", l: "Show the whole batch", href: `?f=${encodeURIComponent(batch.map((b) => b.l.id).join(","))}&fl=${encodeURIComponent(x.l.batchNo)}` });
        actions.push({
          id: "delete",
          l: "Delete",
          why: mayDeleteProduction(ctx) ? "" : "Only an ERP manager or administrator deletes a packing line",
          impact: { kind: "erp-pack-line", id: x.l.id },
        });
        return {
          id: x.l.id,
          v: withoutHidden(
            {
              batchNo: x.l.batchNo,
              date: x.l.packDate,
              sku: x.sku,
              boxes: x.l.boxes,
              lot: x.l.fgLotCode,
              cans: x.l.cans,
              remaining: st.remaining,
              match: st.complete ? "Match" : "Not Match",
              boxType: x.boxType,
              emptyBoxes: box.emptyBoxes,
              costing: costing.get(x.l.batchNo)?.lines.get(x.l.id) ?? null,
              godown: x.godown,
            },
            hiddenKeys,
          ),
          flags: st.complete ? (postedSet.has(x.l.batchNo) ? [] : ["notPosted"]) : ["incomplete"],
          title: `${x.l.batchNo} · ${x.sku}`,
          header: `${nf(x.l.boxes)} boxes · ${nf(st.usedCans)} of ${nf(st.totalCans)} cans drawn${st.complete ? " · in packing stock" : ""}`,
          fields: [{ l: "Total cans", v: nf(st.totalCans), der: true }, { l: "Remarks", v: x.l.remarks || "—" }],
          actions,
          by: stampLine(x.by, x.l.createdAt),
        };
      }),
    };
  },
  formLoaders: {
    edit: packEditForm,
    async more(ctx, id) {
      const [l] = await db
        .select({ l: erpPackLines, godown: erpGodowns.name, fg: finishedGoods.name, sku: products.name, cpb: products.cansPerBox })
        .from(erpPackLines)
        .innerJoin(erpGodowns, eq(erpGodowns.id, erpPackLines.godownId))
        .innerJoin(finishedGoods, eq(finishedGoods.id, erpPackLines.finishedGoodId))
        .innerJoin(products, eq(products.id, erpPackLines.skuId))
        .where(eq(erpPackLines.id, id));
      if (!l) return null;
      const lines = await db.select({ id: erpPackLines.id, cans: erpPackLines.cans }).from(erpPackLines).where(eq(erpPackLines.batchNo, l.l.batchNo));
      const st = batchState(l.l.boxes, l.cpb, lines);
      return packForm(ctx, { serial: l.l.batchSerial, batchNo: l.l.batchNo, date: l.l.packDate, godown: l.godown, fg: l.fg, sku: l.sku, boxes: l.l.boxes, remaining: st.remaining });
    },
  },
  forms: {
    new: (ctx, h) => savePack(ctx, h),
    more: (ctx, h) => savePack(ctx, h),
    async edit(ctx, h, _l, id) {
      if (!id) return err("No line named.", "not_found");
      return editPack(ctx, h, id);
    },
  },
  actions: {
    async delete(ctx, id, values) {
      if (!mayDeleteProduction(ctx)) return err("Only an ERP manager or administrator deletes a packing line.", "not_permitted");
      const [exists] = await db.select({ id: erpPackLines.id }).from(erpPackLines).where(eq(erpPackLines.id, id));
      if (!exists) return err("That line no longer exists.", "not_found");
      const refusal = await confirmImpact("erp-pack-line", id, readConfirmation(values));
      if (refusal) return refusal;
      return inTx(async (tx) => {
        const [before] = await tx.select().from(erpPackLines).where(eq(erpPackLines.id, id));
        if (!before) return refuse(err("That line no longer exists.", "not_found"));
        await lockLot(tx, "pack", before.batchNo, before.godownId);
        const [entry] = await tx.select().from(erpPackEntries).where(and(eq(erpPackEntries.sourceType, "batch"), eq(erpPackEntries.sourceId, before.batchNo)));
        if (entry) {
          const stock = (await packLots(tx, { rates: false })).find((l) => l.batchNo === before.batchNo && l.godownId === before.godownId)?.stock ?? 0;
          if (stock < entry.boxes - 1e-9) return refuse(err("Boxes of this batch have already moved on; the batch can no longer be taken apart.", "rule_violation"));
        }
        await tx.delete(erpPackLines).where(eq(erpPackLines.id, id));
        await syncPackEntry(tx, before.batchNo, ctx.user.id);
        await erpAudit(ctx, "erp.pack.delete", "erp_pack_line", id, before, null);
        return okVoid("Line deleted · the batch is no longer complete");
      });
    },
  },
};

async function savePack(ctx: ErpContext, h: Record<string, string>): Promise<Result<unknown>> {
  const godownId = await godownIdByName(text(h.godown));
  if (!godownId) return fieldErr("godown", "Godown is required");
  const skus = await boxedSkus();
  const sku = skus.find((s) => s.name === text(h.sku) && s.fgName === text(h.fg));
  if (!sku) return fieldErr("sku", "Pick a boxed SKU of this FG product");
  const boxes = int(h.boxes);
  if (boxes == null || boxes <= 0) return fieldErr("boxes", "Boxes must be above 0.");
  const lot = text(h.lot);
  if (!lot) return fieldErr("lot", "Finished lot is required");
  const typed = int(h.cans);
  if (typed != null && typed <= 0) return fieldErr("cans", "Cans must be above 0.");
  const date = text(h.date) ?? today();
  const fixed = int(h.serialFixed);
  const gname = await godownName(godownId);
  let batchNo = "";
  let complete = false;
  const res = await inTx(async (tx) => {
    const serial = fixed ?? (await nextNumber(tx, "packBatch"));
    batchNo = packBatchNo(serial, gname);
    await lockLot(tx, "pack", batchNo, godownId);
    await lockLot(tx, "fg", lot, godownId);
    const lines = await tx.select().from(erpPackLines).where(eq(erpPackLines.batchNo, batchNo));
    if (lines.length && (lines[0].skuId !== sku.id || lines[0].boxes !== boxes)) return refuse(err("This batch is for a different SKU or box count.", "conflict"));
    const st = batchState(boxes, sku.cpb, lines.map((l) => ({ id: l.id, cans: l.cans })));
    const cans = typed ?? st.remaining;
    if (cans > st.remaining) return refuse(fieldErr("cans", st.remaining > 0 ? `This batch needs only ${st.remaining} more can${st.remaining === 1 ? "" : "s"}.` : "This batch already has all its cans."));
    const avail = await fgLotStock(sku.fg, lot, godownId, tx);
    if (cans > avail + 1e-9) return refuse(fieldErr("cans", "There is not enough stock in this lot."));
    /*
     * THE EMPTY BOXES HAVE TO BE THERE (spec §14 A-30). A batch uses its boxes
     * once, on its first line, and they come out of the box item's stock at the
     * godown; Mahek Plus never checked, so a batch could be packed into boxes
     * nobody had bought. A box type the raw-material master does not name is
     * not counted anywhere, so it is not refused here either.
     */
    if (!lines.length && sku.boxType && Number(sku.empty) > 0) {
      const need = boxes * Number(sku.empty);
      const boxLots = (await rmLots(tx)).filter((l) => l.item.toLowerCase() === sku.boxType!.toLowerCase() && l.godownId === godownId);
      if (boxLots.length || (await boxItemExists(tx, sku.boxType))) {
        const have = boxLots.reduce((n, l) => n + l.stock, 0);
        if (need > have + 1e-9) return refuse(fieldErr("boxes", `Low Box Quantity · ${nf(need)} ${sku.boxType} needed, ${nf(Math.max(have, 0))} at ${gname}`));
      }
    }
    await tx.insert(erpPackLines).values({
      id: erpId("fgp"),
      batchSerial: serial,
      batchNo,
      packDate: lines[0]?.packDate ?? date,
      godownId,
      finishedGoodId: sku.fg,
      skuId: sku.id,
      boxes,
      fgLotCode: lot,
      cans,
      remarks: text(h.remarks),
      createdById: ctx.user.id,
      updatedById: ctx.user.id,
    });
    await syncPackEntry(tx, batchNo, ctx.user.id);
    /* Cans drawn from an FG lot may have carried loose labels; the lot cannot carry more labels than cans. */
    await trimLooseUnits(tx, { lotCode: lot, finishedGoodId: sku.fg, godownId, ledgerStock: avail - cans, byId: ctx.user.id, why: `Cans packed into ${batchNo}` });
    const after = batchState(boxes, sku.cpb, [...lines.map((l) => ({ id: l.id, cans: l.cans })), { id: "new", cans }]);
    complete = after.complete;
    return okVoid(
      complete
        ? `${batchNo} complete · ${nf(boxes)} boxes of ${sku.name} in packing stock, each with its own box id · print their labels from the batch`
        : `${batchNo} saved · ${nf(after.remaining)} cans still to draw from another lot`,
    );
  });
  if (res.ok) await erpAudit(ctx, "erp.pack.create", "erp_pack_line", batchNo, null, { sku: sku.name, boxes, complete });
  return res;
}

/* ========================================================= stock screens */

/** Entries whose source is gone — among those `within` keeps (the log's window), or all of them. */
async function entryOrphans(table: "sfg" | "fg" | "pack", within: SQL = sql`true`): Promise<Set<string>> {
  const q =
    table === "sfg"
      ? sql`select e.id from erp_sfg_entries e where (${within}) and ((e.source_type = 'sfg' and not exists (select 1 from erp_sfg_lines l where l.id = e.source_id)) or (e.source_type = 'transfer' and not exists (select 1 from erp_transfers t where t.id = e.source_id)) or (e.source_type = 'rework' and not exists (select 1 from erp_rework_orders w where w.id = e.source_id and w.status = 'completed')))`
      : table === "fg"
        ? sql`select e.id from erp_fg_entries e where (${within}) and ((e.source_type = 'fill' and not exists (select 1 from erp_fg_fills f where f.id = e.source_id)) or (e.source_type = 'transfer' and not exists (select 1 from erp_transfers t where t.id = e.source_id)) or (e.source_type = 'return' and not exists (select 1 from erp_return_dispositions d where d.id = e.source_id and d.status = 'active')))`
        : sql`select e.id from erp_pack_entries e where (${within}) and ((e.source_type = 'batch' and not exists (select 1 from erp_pack_lines l where l.batch_no = e.source_id)) or (e.source_type = 'transfer' and not exists (select 1 from erp_transfers t where t.id = e.source_id)) or (e.source_type = 'return' and not exists (select 1 from erp_return_dispositions d where d.id = e.source_id and d.status = 'active')))`;
  return new Set(((await db.execute(q)) as unknown as { id: string }[]).map((r) => r.id));
}

const sfgStock: ScreenModule = {
  key: "sfgStock",
  window: STOCK_WINDOW,
  async load(ctx, s) {
    const sc = s ?? unscoped();
    const inStock = (await sfgLots()).filter((l) => l.stock > 0 && inWindow(l.latestDate, `${l.lotCode}|${l.godownId}`, sc));
    const wide = tooWide(inStock.length, sc, STOCK_ROW_CAP);
    const lots = wide ? [] : inStock;
    const qc = await sfgQcMap(lots.map((l) => l.lotCode));
    const all: Col[] = [
      { k: "date", l: "Date", t: "d" },
      { k: "product", l: "SFG product", t: "b" },
      { k: "stock", l: "Stock (L)", t: "n" },
      { k: "lot", l: "Lot", t: "mono" },
      { k: "qc", l: "QC", t: "s" },
      { k: "godown", l: "Godown", t: "t" },
      { k: "batchSize", l: "Batch size", t: "n" },
      { k: "type", l: "Type", t: "s" },
      { k: "rate", l: "Rate per L", t: "m", pw: "viewCost" },
      { k: "value", l: "Value", t: "m", pw: "viewCost" },
      { k: "batches", l: "Batches", t: "n" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    return {
      spec: { screen: "sfgStock", rowMenu: ["inquiry", "adjust"], cols, hidden, groups: ["godown", "lot"], filters: ["product", "qc", "type", "stock"],
        stats: [
          { l: "Lots", kind: "distinct", k: "lot" },
          { l: "Products", kind: "distinct", k: "product" },
          { l: "Litres", kind: "sum", k: "stock", u: "L" },
          { l: "Value", kind: "sum", k: "value", missing: "without a rate" },
          { l: "QC pending", where: { k: "qc", in: ["Pending"] }, tone: "warn" },
          { l: "QC rejected", where: { k: "qc", in: ["Rejected"] }, tone: "danger" },
        ],
        agg: { k: "stock", l: "litres" }, godownKey: "godown", readOnly: true, noDataLine: "No SFG in stock. Stock appears as SFG batches are saved." },
      tooWide: wide,
      rows: lots.map((l) => ({
        id: `${l.lotCode}|${l.godownId}`,
        v: withoutHidden(
          {
            date: l.latestDate,
            product: l.product,
            stock: l.stock,
            lot: l.lotCode,
            qc: qc.get(l.lotCode)?.status ?? "Pending",
            godown: l.godown,
            batchSize: l.batchSize,
            type: l.latestType,
            rate: l.ratePaise,
            value: l.ratePaise == null ? null : Math.round(l.ratePaise * l.stock),
            batches: l.batches,
          },
          hiddenKeys,
        ),
        flags: [],
        title: `${l.product} · ${l.lotCode}`,
        header: `${nf(l.stock)} L at ${l.godown}`,
        actions: [
          { id: "label", l: "Print SFG label", primary: true, href: erpLabelsHref({ sfg: l.lotCode, godown: l.godownId }) },
          { id: "trace", l: "Trace this lot", href: erpTraceHref(l.lotCode) },
          ...stockRowActions(ctx, { stage: "sfg", itemId: l.formulationId, item: l.product, lot: l.lotCode, godownId: l.godownId, godown: l.godown, stock: l.stock, unit: "L" }),
        ],
      })),
    };
  },
  actions: {
    adjust: (ctx, id, values) => adjustStockRow(ctx, "sfg", id, values ?? {}),
  },
};

const fgStock: ScreenModule = {
  key: "fgStock",
  window: STOCK_WINDOW,
  async load(ctx, s) {
    const sc = s ?? unscoped();
    const inStock = (await fgLots()).filter((l) => l.stock > 0 && inWindow(l.latestDate, `${l.finishedGoodId}|${l.lotCode}|${l.godownId}`, sc));
    const wide = tooWide(inStock.length, sc, STOCK_ROW_CAP);
    const lots = wide ? [] : inStock;
    const labelled = new Map(
      ((await db.execute(sql`select lot_code || '|' || godown_id as k, count(*)::int as n from erp_units where lot_from = 'fg' and status in ('available', 'hold') group by 1`)) as unknown as { k: string; n: number }[]).map((r) => [r.k, Number(r.n)]),
    );
    const all: Col[] = [
      { k: "date", l: "Date", t: "d" },
      { k: "product", l: "FG product", t: "b" },
      { k: "stock", l: "Stock (cans)", t: "n" },
      { k: "lot", l: "Lot", t: "mono" },
      { k: "sku", l: "Description of goods", t: "t", w: 240 },
      { k: "packing", l: "Packing", t: "s" },
      { k: "godown", l: "Godown", t: "t" },
      { k: "rate", l: "Rate per L", t: "m", pw: "viewCost" },
      { k: "value", l: "Value", t: "m", pw: "viewCost" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    return {
      spec: { screen: "fgStock", rowMenu: ["inquiry", "adjust"], cols, hidden, groups: ["godown"], filters: ["product", "sku", "packing", "stock"],
        stats: [
          { l: "Lots", kind: "distinct", k: "lot" },
          { l: "Products", kind: "distinct", k: "product" },
          { l: "Cans", kind: "sum", k: "stock", u: "cans" },
          { l: "Value", kind: "sum", k: "value", missing: "without a rate" },
        ],
        agg: { k: "stock", l: "cans" }, godownKey: "godown", readOnly: true, noDataLine: "No finished goods in stock. Stock appears as filling is saved." },
      tooWide: wide,
      rows: lots.map((l) => {
        const carry = labelled.get(`${l.lotCode}|${l.godownId}`) ?? 0;
        const room = Math.floor(l.stock) - carry;
        return {
        id: `${l.finishedGoodId}|${l.lotCode}|${l.godownId}`,
        v: withoutHidden(
          {
            date: l.latestDate,
            product: l.product,
            stock: l.stock,
            lot: l.lotCode,
            sku: l.sku,
            packing: l.packingType,
            godown: l.godown,
            rate: l.ratePaise,
            value: l.perCanPaise == null ? null : Math.round(l.perCanPaise * l.stock),
          },
          hiddenKeys,
        ),
        flags: [],
        title: `${l.product} · ${l.lotCode}`,
        header: `${nf(l.stock)} cans at ${l.godown}`,
        fields: [{ l: "Loose labels on the shelf", v: `${nf(carry)} of these cans carry their own unit id`, der: true }],
        actions: [
          {
            id: "labelLoose",
            l: "Label loose units",
            primary: room > 0,
            why: !l.skuId ? "This lot has no loose SKU to sell as; box it instead." : room <= 0 ? "Every can of this lot already carries a unit id." : "",
            prompt: {
              title: `Label loose units · ${l.lotCode}`,
              sub: `${l.sku ?? l.product} at ${l.godown}. One unit id per can or drum, for cans that leave LOOSE — cans that will be boxed get their box's id when the batch completes.`,
              submit: "Create unit ids",
              fields: [{ k: "count", l: "How many cans or drums", t: "num", qtyUnit: { base: "cans" }, req: true, min: 1, max: Math.floor(l.stock) }],
              init: { count: String(Math.max(0, room)) },
            },
          },
          { id: "labels", l: "Print loose labels", href: erpLabelsHref({ lot: l.lotCode }) },
          { id: "trace", l: "Trace this lot", href: erpTraceHref(l.lotCode) },
          ...stockRowActions(ctx, { stage: "fg", itemId: l.finishedGoodId, item: l.product, lot: l.lotCode, godownId: l.godownId, godown: l.godown, stock: l.stock, unit: "cans" }),
        ],
        };
      }),
    };
  },
  actions: {
    adjust: (ctx, id, values) => adjustStockRow(ctx, "fg", id, values ?? {}),
    async labelLoose(ctx, id, values) {
      const [fg, lotCode, godownId] = id.split("|");
      const count = int(values.count);
      if (count == null || count <= 0) return fieldErr("count", "Say how many cans or drums to label.");
      let made: string[] = [];
      const res = await inTx(async (tx) => {
        await lockLot(tx, "fg", lotCode, godownId);
        const lot = (await fgLots(tx, { rates: false })).find((l) => l.finishedGoodId === fg && l.lotCode === lotCode && l.godownId === godownId);
        if (!lot) return refuse(err("That lot has no stock here any more.", "not_found"));
        if (!lot.skuId) return refuse(err("This lot has no loose SKU to sell as.", "rule_violation"));
        const h = await looseHeadroom(tx, { lotCode, finishedGoodId: fg, godownId, ledgerStock: lot.stock });
        if (count > h.room) return refuse(fieldErr("count", h.room ? `Only ${nf(h.room)} more can be labelled: ${nf(h.labelled)} of this lot's cans already carry an id.` : "Every can of this lot already carries an id."));
        made = await mintLooseUnits(tx, { lotCode, finishedGoodId: fg, skuId: lot.skuId, godownId, count, byId: ctx.user.id });
        return okVoid(`${count} unit id${count === 1 ? "" : "s"} created · print them from “Print loose labels”`);
      });
      if (res.ok) await erpAudit(ctx, "erp.unit.labelLoose", "erp_unit", lotCode, null, { count, first: made[0], last: made[made.length - 1] });
      return res;
    },
  },
};

/**
 * Box ids for the boxes of a batch still at a godown, where the batch was
 * packed before there were any — the reasons are on `labelBatchBoxes`. Asked
 * from the Packed stock row and from the label sheet, which is where somebody
 * finds out a batch has nothing to print.
 */
async function labelOldBatchBoxes(ctx: ErpContext, id: string) {
  const [batchNo, godownId] = id.split("|");
  let made: string[] = [];
  const res = await inTx(async (tx) => {
    await lockLot(tx, "pack", batchNo, godownId);
    const lot = (await packLots(tx, { lots: [batchNo], rates: false })).find((l) => l.godownId === godownId);
    if (!lot) return refuse(err("That batch has no boxes here any more.", "not_found"));
    const h = await boxHeadroom(tx, { batchNo, godownId, ledgerStock: lot.stock });
    if (!h.room) return refuse(err(h.labelled ? "Every box of this batch here already carries an id." : "That batch has no boxes here any more.", "rule_violation"));
    const [sku] = await tx.select({ cpb: products.cansPerBox }).from(products).where(eq(products.id, lot.skuId));
    made = await labelBatchBoxes(tx, { batchNo, skuId: lot.skuId, godownId, cansPerBox: sku?.cpb ?? 1, count: h.room, byId: ctx.user.id });
    return okVoid(`${made.length} box id${made.length === 1 ? "" : "s"} created · print the labels and stick one on each box`);
  });
  if (res.ok) await erpAudit(ctx, "erp.unit.labelBoxes", "erp_unit", batchNo, null, { godownId, count: made.length, first: made[0], last: made[made.length - 1] });
  return res;
}

const packStock: ScreenModule = {
  key: "packStock",
  window: STOCK_WINDOW,
  async load(ctx, s) {
    const sc = s ?? unscoped();
    const inStock = (await packLots()).filter((l) => l.stock > 0 && inWindow(l.latestDate, `${l.batchNo}|${l.godownId}`, sc));
    const wide = tooWide(inStock.length, sc, STOCK_ROW_CAP);
    const lots = wide ? [] : inStock;
    /* Asked of the batches on the page only: the register keeps every box ever packed. */
    const batches = [...new Set(lots.map((l) => l.batchNo))];
    const labelled = new Map(
      (batches.length
        ? ((await db.execute(sql`select lot_code || '|' || godown_id as k, count(*)::int as n from erp_units where lot_from = 'pack' and lot_code in ${batches} and status in ('available', 'hold') group by 1`)) as unknown as { k: string; n: number }[])
        : []
      ).map((r) => [r.k, Number(r.n)]),
    );
    const all: Col[] = [
      { k: "date", l: "Date", t: "d" },
      { k: "batch", l: "Batch no", t: "mono" },
      { k: "sku", l: "Description of goods", t: "b", w: 260 },
      { k: "stock", l: "Stock (boxes)", t: "n" },
      { k: "rate", l: "Rate per can", t: "m", pw: "viewCost" },
      { k: "godown", l: "Godown", t: "t" },
      { k: "amount", l: "Value", t: "m", pw: "viewCost" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    return {
      spec: { screen: "packStock", rowMenu: ["inquiry", "adjust"], cols, hidden, groups: ["sku"], filters: ["sku", "stock"],
        stats: [
          { l: "Batches", kind: "distinct", k: "batch" },
          { l: "SKUs", kind: "distinct", k: "sku" },
          { l: "Boxes", kind: "sum", k: "stock", u: "boxes" },
          { l: "Value", kind: "sum", k: "amount", missing: "without a rate" },
        ],
        agg: { k: "stock", l: "boxes" }, godownKey: "godown", readOnly: true, noDataLine: "No boxed stock. A packing batch reaches stock once its cans match its boxes." },
      tooWide: wide,
      rows: lots.map((l): ListRow => {
        const have = labelled.get(`${l.batchNo}|${l.godownId}`) ?? 0;
        /* A batch packed before box ids has none to print until it is given them. */
        const missing = Math.floor(l.stock + 1e-9) - have;
        const actions: ActionSpec[] = [];
        if (missing > 0)
          actions.push({
            id: "labelBoxes",
            l: "Give these boxes ids",
            primary: true,
            confirm: `Give the ${nf(missing)} box${missing === 1 ? "" : "es"} of ${l.batchNo} at ${l.godown} their own ids? This batch was packed before box ids. Print the labels and stick one on each box: from then on the dispatch desk scans these boxes one by one and no longer takes the batch's lot QR.`,
          });
        actions.push({ id: "labels", l: "Print box labels", primary: missing <= 0, href: erpLabelsHref({ batch: l.batchNo }) });
        actions.push({ id: "trace", l: "Trace this batch", href: erpTraceHref(l.batchNo) });
        actions.push(...stockRowActions(ctx, { stage: "pack", itemId: l.skuId, item: l.sku, lot: l.batchNo, godownId: l.godownId, godown: l.godown, stock: l.stock, unit: "boxes" }));
        return {
          id: `${l.batchNo}|${l.godownId}`,
          v: withoutHidden(
            {
              date: l.latestDate,
              batch: l.batchNo,
              sku: l.sku,
              stock: l.stock,
              rate: l.perCanPaise,
              godown: l.godown,
              amount: l.perBoxPaise == null ? null : Math.round(l.perBoxPaise * l.stock),
            },
            hiddenKeys,
          ),
          flags: [],
          title: `${l.sku} · ${l.batchNo}`,
          header: `${nf(l.stock)} boxes at ${l.godown}`,
          fields: [{ l: "Box ids on the shelf", v: `${nf(have)} of these boxes carry their own id`, der: true }],
          actions,
        };
      }),
    };
  },
  actions: {
    adjust: (ctx, id, values) => adjustStockRow(ctx, "pack", id, values ?? {}),
    labelBoxes: (ctx, id) => labelOldBatchBoxes(ctx, id),
  },
};

/* A stock log is the ledger itself, the fastest-growing table there is: read by entry date. */
const LOG_WINDOW = { label: "Entry date", default: REGISTER_DEFAULT } as const;

function logScreen(key: "sfgLog" | "fgLog" | "packLog"): ScreenModule {
  return {
    key,
    window: LOG_WINDOW,
    async load(_ctx, s) {
      const sc = s ?? unscoped();
      const table = key === "sfgLog" ? "sfg" : key === "fgLog" ? "fg" : "pack";
      const within = windowWhere(sql`e.entry_date`, sql`e.id`, sc);
      const ledger = sql.raw(table === "sfg" ? "erp_sfg_entries" : table === "fg" ? "erp_fg_entries" : "erp_pack_entries");
      const [{ n }] = (await db.execute(sql`select count(*)::int as n from ${ledger} e where ${within}`)) as unknown as { n: number }[];
      const wide = tooWide(Number(n), sc);
      const orphans = wide ? new Set<string>() : await entryOrphans(table, within);
      const q =
        table === "sfg"
          ? sql`select e.id, e.entry_date::text as date, e.source_type as type, e.source_id as source, f.name as item, e.lot_code as lot, e.quantity::float8 as qty, g.name as godown, e.posted_at as "postedAt"
                  from erp_sfg_entries e join product_formulations f on f.id = e.formulation_id join erp_godowns g on g.id = e.godown_id where ${within} order by e.entry_date desc, e.posted_at desc, e.id desc`
          : table === "fg"
            ? sql`select e.id, e.entry_date::text as date, e.source_type as type, e.source_id as source, fg.name as item, e.lot_code as lot, e.quantity::float8 as qty, g.name as godown, e.posted_at as "postedAt"
                    from erp_fg_entries e join finished_goods fg on fg.id = e.finished_good_id join erp_godowns g on g.id = e.godown_id where ${within} order by e.entry_date desc, e.posted_at desc, e.id desc`
            : sql`select e.id, e.entry_date::text as date, e.source_type as type, e.source_id as source, p.name as item, e.batch_no as lot, e.boxes::float8 as qty, g.name as godown, e.posted_at as "postedAt"
                    from erp_pack_entries e join products p on p.id = e.sku_id join erp_godowns g on g.id = e.godown_id where ${within} order by e.entry_date desc, e.posted_at desc, e.id desc`;
      const rows = wide ? [] : ((await db.execute(q)) as unknown as { id: string; date: string; type: string; source: string; item: string; lot: string; qty: number; godown: string; postedAt: Date }[]);
      const typeLabel = (t: string) =>
        t === "transfer" ? "Transfer" : t === "adjustment" ? "Adjusted by hand" : t === "return" ? "Customer return (reused)" : t === "rework" ? "Rework" : table === "sfg" ? "Batch" : table === "fg" ? "Filling" : "Packing";
      const cols: ColSpec[] = [
        { k: "date", l: "Date", t: "d" },
        { k: "type", l: "Entry", t: "s" },
        { k: "item", l: table === "pack" ? "Description of goods" : "Product", t: "b" },
        { k: "lot", l: table === "pack" ? "Batch" : "Lot", t: "mono" },
        { k: "qty", l: table === "sfg" ? "Litres" : table === "fg" ? "Cans" : "Boxes", t: "n" },
        { k: "godown", l: "Godown", t: "t" },
        { k: "f", l: "Flags", t: "f" },
      ];
      return {
        spec: { screen: key, cols, hidden: [], groups: ["godown"], filters: ["type", "item", "qty"],
          stats: [
            { l: "Entries" },
            { l: table === "sfg" ? "Litres" : table === "fg" ? "Cans" : "Boxes", kind: "sum", k: "qty", u: table === "sfg" ? "L" : table === "fg" ? "cans" : "boxes" },
            { l: "Adjusted by hand", where: { k: "type", in: ["Adjusted by hand"] }, tone: "warn" },
            { l: "Source deleted", where: { flag: "orphan" }, tone: "danger" },
          ],
          godownKey: "godown", readOnly: true, sortDefault: ["date", -1], noDataLine: "Nothing in this period. Entries appear on their own as documents post." },
        tooWide: wide,
        rows: rows.map((r) => ({
          id: r.id,
          v: { date: r.date, type: typeLabel(r.type), item: r.item, lot: r.lot, qty: Number(r.qty), godown: r.godown, source: r.source },
          flags: orphans.has(r.id) ? ["orphan"] : [],
          title: `${r.item} · ${r.lot}`,
          by: `Posted ${stampLine(null, r.postedAt).replace(/^Created /, "")}`,
        })),
      };
    },
  };
}

export const PRODUCTION_SCREENS: ScreenModule[] = [sfgBatches, sfgStock, logScreen("sfgLog"), fgFill, fgStock, logScreen("fgLog"), packBatches, packStock, logScreen("packLog")];
