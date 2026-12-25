import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";

import { erpFgEntries, erpPackEntries, erpReturnDispositions, erpReturnReplacements, erpScrapEntries } from "@/db/schema";
import { err, type Result } from "@/lib/result";
import { CHEMICAL_SCRAP, customerReturnLabel, inspectionPlan, PACKING_SCRAP } from "./engines/returns";
import { scrapLeft, scrapStock } from "./drums";
import { moveReturnUnits } from "./returns";
import { erpId } from "./server";
import { fgLotStock, lockLot, packLotStock, rmLots, sfgLots, type Ex } from "./stock";
import { today, type Tx } from "./screens/common";

/* ---------------------------------------------------------------------------
 * A returned lot's inspection, as stock: what was sound goes back where it
 * came from, what was torn, damaged or spoiled goes to scrap, and what makes
 * the rest whole comes out of raw material and SFG stock. Anything waiting for
 * a replacement or for QC is simply not in the FG or packing ledger yet, so
 * dispatch cannot pick it.
 * ------------------------------------------------------------------------- */

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const q = async <T>(ex: Ex, s: ReturnType<typeof sql>) => (await ex.execute(s)) as unknown as T[];

/** The return as the inspection needs it. */
export type InspectedReturn = {
  id: string;
  no: number;
  orderId: string;
  skuId: string;
  fgId: string | null;
  formulationId: string | null;
  lotFrom: "fg" | "pack";
  lot: string;
  cansPerBox: number;
  millilitres: number;
};

/** The disposition's inspection columns. */
export type Inspection = typeof erpReturnDispositions.$inferSelect;

/**
 * The filling a lot came out of: its own, or — for a packing batch, and for
 * cans stocked under a batch number — the FG lot that was packed into it.
 */
export async function sourceFill(fgId: string, lot: string, ex: Ex, depth = 0): Promise<{ lot: string; sfgLot: string; canItem: string | null } | null> {
  const [fill] = await q<{ lot: string; sfgLot: string; canItem: string | null }>(
    ex,
    sql`select lot_code as lot, sfg_lot_code as "sfgLot", can_use_id as "canItem" from erp_fg_fills
         where finished_good_id = ${fgId} and lot_code = ${lot} order by fill_date, fg_num limit 1`,
  );
  if (fill) return fill;
  if (depth >= 5) return null;
  const [line] = await q<{ fgLot: string }>(
    ex,
    sql`select fg_lot_code as "fgLot" from erp_pack_lines where finished_good_id = ${fgId} and batch_no = ${lot} order by pack_date, created_at limit 1`,
  );
  return line && line.fgLot !== lot ? sourceFill(fgId, line.fgLot, ex, depth + 1) : null;
}

export async function canItem(id: string, ex: Ex): Promise<{ id: string; name: string; pricePaise: number | null } | null> {
  const [m] = await q<{ id: string; name: string; price: number | null }>(ex, sql`select id, name, price_paise::float8 as price from erp_raw_materials where id = ${id}`);
  return m ? { id: m.id, name: m.name, pricePaise: m.price == null ? null : Number(m.price) } : null;
}

/** The empty box a SKU is packed in: how many a packed box takes, and what one costs. */
export async function boxItem(skuId: string, ex: Ex): Promise<{ id: string; name: string; perBox: number; ratePaise: number | null } | null> {
  const [m] = await q<{ id: string; name: string; perBox: number; rate: number | null }>(
    ex,
    sql`select m.id, m.name, coalesce(nullif(pk.empty_boxes_required, 0), 1)::float8 as "perBox", pk.box_rate_paise::float8 as rate
          from erp_product_packing pk join erp_raw_materials m on lower(m.name) = lower(pk.box_type)
         where pk.product_id = ${skuId} limit 1`,
  );
  return m ? { id: m.id, name: m.name, perBox: Number(m.perBox), ratePaise: m.rate == null ? null : Number(m.rate) } : null;
}

/** QC-approved SFG lots of a formulation with stock, which replacement thinner can come from. */
export async function approvedSfgLots(formulationId: string, ex: Ex): Promise<{ lotCode: string; godownId: string; godown: string; stock: number }[]> {
  const approved = new Set((await q<{ lot: string }>(ex, sql`select lot_code as lot from erp_sfg_qc where status = 'Approved'`)).map((r) => r.lot));
  return (await sfgLots(ex, { rates: false }))
    .filter((l) => l.formulationId === formulationId && approved.has(l.lotCode) && l.stock > 0)
    .map((l) => ({ lotCode: l.lotCode, godownId: l.godownId, godown: l.godown, stock: l.stock }));
}

export const sfgLotOption = (l: { lotCode: string; stock: number }) => `${l.lotCode} · ${r3(l.stock)} L`;

/** The density of an SFG lot's liquid: its raw materials', weighted by litres used. Null where none records one. */
export async function sfgDensity(lot: string, ex: Ex): Promise<number | null> {
  const [x] = await q<{ d: number | null }>(
    ex,
    sql`select (sum(l.total_use * d.density) / nullif(sum(l.total_use) filter (where d.density is not null), 0))::float8 as d
          from erp_sfg_lines l
          left join lateral (
            select coalesce(
              (select p.density from erp_purchases p where p.lot_no = l.rm_lot_no and p.density > 0 order by p.created_at desc limit 1),
              (select m.density from erp_raw_materials m where m.id = l.raw_material_id)) as density
          ) d on true
         where l.lot_code = ${lot}`,
  );
  return x?.d && x.d > 0 ? Number(x.d) : null;
}

/** What a raw-material item holds at a godown, after everything that has used it. */
async function packingStock(itemId: string, godownId: string, ex: Ex): Promise<number> {
  const lots = await rmLots(ex);
  return r3(lots.filter((l) => l.rawMaterialId === itemId && l.godownId === godownId).reduce((a, l) => a + l.stock, 0));
}

/* ------------------------------------------------------------------ posting */

type Part = "good" | "held" | "loose";
const sourceOf = (dispId: string, part: Part) => (part === "good" ? dispId : `${dispId}:${part}`);

/** Puts units back into the existing ledgers: the same item, the same lot. */
async function post(tx: Tx, r: InspectedReturn, dispId: string, part: "good" | "held", qty: number, godownId: string, actorId: string): Promise<Result<unknown> | null> {
  if (qty <= 0) return null;
  if (r.lotFrom === "pack") {
    await tx.insert(erpPackEntries).values({ id: erpId("epe"), sourceType: "return", sourceId: sourceOf(dispId, part), entryDate: today(), skuId: r.skuId, batchNo: r.lot, godownId, boxes: qty });
  } else {
    if (!r.fgId) return err("This line names no finished good, so it cannot go back into FG stock.", "rule_violation");
    await postCans(tx, r, sourceOf(dispId, part), r.lot, qty, godownId);
  }
  await moveReturnUnits(tx, { orderId: r.orderId, lotFrom: r.lotFrom, lotCode: r.lot, qty, from: "returned", to: "available", godownId, note: `Reused from ${customerReturnLabel(r.no)}`, byId: actorId });
  return null;
}

/** Cans into an FG lot, taking the lot's own can, packing type and SKU. */
async function postCans(tx: Tx, r: InspectedReturn, sourceId: string, lot: string, qty: number, godownId: string): Promise<void> {
  const [last] = await q<{ canUseId: string | null; packingType: string | null; skuId: string | null }>(
    tx,
    sql`select can_use_id as "canUseId", packing_type as "packingType", sku_id as "skuId" from erp_fg_entries where finished_good_id = ${r.fgId} and lot_code = ${lot} order by posted_at desc limit 1`,
  );
  await tx.insert(erpFgEntries).values({ id: erpId("efe"), sourceType: "return", sourceId, entryDate: today(), finishedGoodId: r.fgId!, lotCode: lot, godownId, quantity: qty, canUseId: last?.canUseId ?? null, packingType: last?.packingType ?? null, skuId: last?.skuId ?? r.skuId });
}

const planOf = (r: InspectedReturn, d: Inspection) =>
  inspectionPlan({ qty: Number(d.quantity), lotFrom: r.lotFrom, cansPerBox: r.cansPerBox, millilitres: r.millilitres, tornBoxes: d.damagedBoxes, damagedCans: d.damagedCans, spoiledLitres: Number(d.spoiledLitres) });

/** Where the sound cans of a box awaiting its replacement go: the FG lot the batch's boxes were filled from, the oldest where there is more than one. */
async function looseLot(r: InspectedReturn, ex: Ex): Promise<string | null> {
  const [line] = await q<{ lot: string }>(ex, sql`select fg_lot_code as lot from erp_pack_lines where batch_no = ${r.lot} and finished_good_id = ${r.fgId} order by pack_date, created_at limit 1`);
  return line?.lot ?? null;
}

/**
 * Takes what the pending replacements need out of stock, as far as stock
 * allows, then puts into the ledgers whatever that has made sellable. Safe to
 * run again: it posts only what has not been.
 */
export async function settle(tx: Tx, r: InspectedReturn, dispId: string, actorId: string): Promise<Result<{ short: string[]; held: number; awaitingQc: boolean; loose: number }>> {
  const [d] = await tx.select().from(erpReturnDispositions).where(eq(erpReturnDispositions.id, dispId));
  if (!d || d.status !== "active") return err("That inspection is not active.", "conflict");
  const rows = await tx.select().from(erpReturnReplacements).where(and(eq(erpReturnReplacements.dispositionId, dispId), eq(erpReturnReplacements.status, "pending")));
  const short: string[] = [];
  for (const x of rows) {
    const qty = Number(x.quantity);
    let have: number;
    let name: string;
    if (x.kind === "thinner") {
      await lockLot(tx, "sfg", x.sfgLotCode!, x.godownId);
      have = (await sfgLots(tx, { lots: [x.sfgLotCode!], rates: false })).find((l) => l.lotCode === x.sfgLotCode && l.godownId === x.godownId)?.stock ?? 0;
      name = `L of thinner from ${x.sfgLotCode}`;
    } else {
      await lockLot(tx, "packing", x.rawMaterialId!, x.godownId);
      have = await packingStock(x.rawMaterialId!, x.godownId, tx);
      name = (await canItem(x.rawMaterialId!, tx))?.name ?? "packing material";
    }
    if (have + 1e-9 < qty) short.push(`${r3(qty)} ${name} (${r3(Math.max(0, have))} in stock)`);
    else await tx.update(erpReturnReplacements).set({ status: "posted", postedAt: new Date() }).where(eq(erpReturnReplacements.id, x.id));
  }

  const plan = planOf(r, d);
  if ("refusal" in plan) return err(plan.refusal, "rule_violation");
  const godownId = d.godownId!;
  const loose = r.lotFrom === "pack" && short.length ? plan.looseCans : 0;
  const [looseEntry] = await tx.select().from(erpFgEntries).where(and(eq(erpFgEntries.sourceType, "return"), eq(erpFgEntries.sourceId, sourceOf(dispId, "loose"))));
  if (loose > 0 && !looseEntry) {
    const lot = await looseLot(r, tx);
    if (lot) await postCans(tx, r, sourceOf(dispId, "loose"), lot, loose, godownId);
  }
  if (!short.length && looseEntry) {
    await lockLot(tx, "fg", looseEntry.lotCode, looseEntry.godownId);
    const have = await fgLotStock(r.fgId!, looseEntry.lotCode, looseEntry.godownId, tx);
    if (have + 1e-9 < Number(looseEntry.quantity))
      return err(`The ${r3(Number(looseEntry.quantity))} loose cans of ${looseEntry.lotCode} have been used since, so the boxes cannot be made up again.`, "rule_violation");
    await tx.delete(erpFgEntries).where(eq(erpFgEntries.id, looseEntry.id));
  }

  const held = Number(d.heldQty);
  const awaitingQc = !short.length && held > 0 && d.needsQc && !d.qcPassedAt;
  if (!short.length && held > 0 && !awaitingQc && !(await heldPosted(tx, dispId))) {
    const failed = await post(tx, r, dispId, "held", held, godownId, actorId);
    if (failed) return failed as Result<never>;
  }
  return { ok: true, data: { short, held, awaitingQc, loose } };
}

async function heldPosted(tx: Tx, dispId: string): Promise<boolean> {
  const [x] = await q<{ n: number }>(
    tx,
    sql`select ((select count(*) from erp_fg_entries where source_type = 'return' and source_id = ${sourceOf(dispId, "held")})
             + (select count(*) from erp_pack_entries where source_type = 'return' and source_id = ${sourceOf(dispId, "held")}))::int as n`,
  );
  return Number(x?.n) > 0;
}

export async function postGood(tx: Tx, r: InspectedReturn, dispId: string, qty: number, godownId: string, actorId: string): Promise<Result<unknown> | null> {
  return post(tx, r, dispId, "good", qty, godownId, actorId);
}

/* ------------------------------------------------------------------ undoing */

/**
 * Takes an inspection back out of every ledger it wrote. Refused where any of
 * what it put into stock has been used, or its scrap sold.
 */
export async function unwindInspection(tx: Tx, r: InspectedReturn, d: Inspection, actorId: string, reason: string): Promise<Result<unknown> | null> {
  const sources = [sourceOf(d.id, "good"), sourceOf(d.id, "held")];
  const boxes = await tx.select().from(erpPackEntries).where(and(eq(erpPackEntries.sourceType, "return"), inArray(erpPackEntries.sourceId, sources)));
  const cans = await tx.select().from(erpFgEntries).where(and(eq(erpFgEntries.sourceType, "return"), inArray(erpFgEntries.sourceId, [...sources, sourceOf(d.id, "loose")])));

  let posted = 0;
  const packQty = boxes.reduce((a, e) => a + Number(e.boxes), 0);
  if (packQty > 0) {
    await lockLot(tx, "pack", r.lot, d.godownId!);
    const have = await packLotStock(r.lot, d.godownId!, tx);
    if (have + 1e-9 < packQty) return err(`Only ${r3(have)} boxes of ${r.lot} are left at that godown — the rest has been used, so it cannot come back into quarantine.`, "rule_violation");
    posted += packQty;
  }
  const byLot = new Map<string, number>();
  for (const e of cans) byLot.set(e.lotCode, (byLot.get(e.lotCode) ?? 0) + Number(e.quantity));
  for (const [lot, qty] of byLot) {
    await lockLot(tx, "fg", lot, d.godownId!);
    const have = await fgLotStock(r.fgId!, lot, d.godownId!, tx);
    if (have + 1e-9 < qty) return err(`Only ${r3(have)} cans of ${lot} are left at that godown — the rest has been used, so it cannot come back into quarantine.`, "rule_violation");
  }
  if (r.lotFrom === "fg") posted += cans.reduce((a, e) => a + Number(e.quantity), 0);
  if (boxes.length) await tx.delete(erpPackEntries).where(inArray(erpPackEntries.id, boxes.map((e) => e.id)));
  if (cans.length) await tx.delete(erpFgEntries).where(inArray(erpFgEntries.id, cans.map((e) => e.id)));

  for (const [entryId, category, unit] of [
    [d.scrapEntryId, CHEMICAL_SCRAP, "Kg"],
    [d.packingScrapEntryId, PACKING_SCRAP, "Pcs"],
  ] as const) {
    if (!entryId) continue;
    const [e] = await tx.select().from(erpScrapEntries).where(eq(erpScrapEntries.id, entryId));
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"erp:scrap:" + category + ":" + unit}))`);
    await tx.update(erpScrapEntries).set({ status: "cancelled", cancelReason: reason, cancelledById: actorId, cancelledAt: new Date() }).where(eq(erpScrapEntries.id, entryId));
    if (scrapLeft(await scrapStock(tx), category, unit, e?.godownId) < 0) return err(`That ${category.toLowerCase()} has been sold since, so the inspection cannot be reversed.`, "rule_violation");
  }
  /* Marked, not deleted: the replacement material comes back to stock because nothing counts a reversed row. */
  await tx.update(erpReturnReplacements).set({ status: "reversed" }).where(eq(erpReturnReplacements.dispositionId, d.id));
  if (posted > 0)
    await moveReturnUnits(tx, { orderId: r.orderId, lotFrom: r.lotFrom, lotCode: r.lot, qty: posted, from: "available", to: "returned", note: `QC decision reversed — ${customerReturnLabel(r.no)}`, byId: actorId });
  return null;
}

