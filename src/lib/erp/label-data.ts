import "server-only";
import QRCode from "qrcode";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { erpPurchases, erpRawMaterials } from "@/db/schema";
import { lotSize, pieceQty, productLine, shortRef, PRINTABLE_UNIT_STATUSES, type BoxLabel, type DispatchLabel, type PurchaseLabel, type Qr, type SfgLabel } from "./engines/labels";
import { purchaseFigures, shortLabel } from "./engines/purchase";
import { packLabel } from "./engines/trace";
import { refValues } from "./refs";
import { ensureStickers, stickerPlaces } from "./dispatch-stickers";
import { isStickerLine, orderLines } from "./screens/sales";
import { fgLots, packLots, sfgLots } from "./stock";
import { boxHeadroom, looseHeadroom } from "./units";

/* ---------------------------------------------------------------------------
 * WHAT EACH LABEL SAYS, read from the record. A label is never typed: every
 * word on it is a column of the row it was printed from, read here by the same
 * functions the screens read, so a drum and the list it came from cannot
 * disagree about a lot.
 * ------------------------------------------------------------------------- */

/**
 * Error level M, as the box labels have always been: a quarter of the code can
 * be scuffed away and it still reads. A box id and a lot code are both short
 * enough to stay the smallest code there is (21 modules) at that level.
 */
export function qrFor(text: string): Qr {
  const m = QRCode.create(text, { errorCorrectionLevel: "M" }).modules;
  let bits = "";
  for (let i = 0; i < m.size * m.size; i++) bits += m.data[i] ? "1" : "0";
  return { n: m.size, bits };
}

type UnitRow = {
  id: string;
  kind: string;
  sku: string;
  product: string | null;
  litres: number | null;
  cans: number;
  lotFrom: string;
  lotCode: string;
  seq: number;
  status: string;
  orderNo: number | null;
};

/** A box's label, and where the box stands: `status` is the unit's own, `orderNo` the order it is scanned onto or left on. */
export type BoxLabelRow = { label: BoxLabel; qr: Qr; status: string; orderNo: number | null };

/**
 * `all` widens a batch from the boxes that can still be labelled (in stock or on
 * hold) to every box the batch ever made bar the cancelled — the record of the
 * batch, read-only. Without it the sheet is what the Packed stock row says is on
 * the shelf, because a sheet that also prints what has left is one somebody
 * sends to the printer.
 */
export type BoxQuery = { batch: string; all?: boolean } | { lot: string } | { ids: string[] };

/** Box labels for a packing batch, the labelled loose units of an FG lot still on the shelf, or a selection. */
export async function boxLabels(q: BoxQuery): Promise<BoxLabelRow[]> {
  const where =
    "batch" in q
      ? q.all
        ? sql`u.lot_from = 'pack' and u.lot_code = ${q.batch} and u.status <> 'cancelled'`
        : sql`u.lot_from = 'pack' and u.lot_code = ${q.batch} and u.status in ${[...PRINTABLE_UNIT_STATUSES]}`
      : "lot" in q
        ? sql`u.lot_from = 'fg' and u.lot_code = ${q.lot} and u.status in ('available', 'hold')`
        : sql`u.id in ${q.ids}`;
  const units = (await db.execute(sql`
    select u.id, u.kind, p.name as sku, b.name as product, coalesce(p.millilitres_per_can, fg.millilitres)::float8 / 1000 as litres,
           u.cans, u.lot_from as "lotFrom", u.lot_code as "lotCode", u.seq, u.status, o.order_no as "orderNo"
      from erp_units u
      join products p on p.id = u.sku_id
      left join erp_orders o on o.id = u.order_id
      left join finished_goods fg on fg.id = p.finished_good_id
      left join product_brands b on b.id = fg.brand_id
     where ${where}
     order by u.lot_code, u.seq
     limit 2000
  `)) as unknown as UnitRow[];
  if (!units.length) return [];

  /* When each packing batch was packed and how many boxes it made — the first line of the batch, as it always was. */
  const batches = [...new Set(units.filter((u) => u.lotFrom === "pack").map((u) => u.lotCode))];
  const lots = [...new Set(units.filter((u) => u.lotFrom === "fg").map((u) => u.lotCode))];
  const [packs, fills] = await Promise.all([
    batches.length
      ? (db.execute(sql`select batch_no as code, pack_date::text as date, boxes from erp_pack_lines where batch_no in ${batches} order by created_at`) as unknown as Promise<{ code: string; date: string; boxes: number }[]>)
      : Promise.resolve([]),
    lots.length
      ? (db.execute(sql`select lot_code as code, min(fill_date)::text as date from erp_fg_fills where lot_code in ${lots} group by lot_code`) as unknown as Promise<{ code: string; date: string }[]>)
      : Promise.resolve([]),
  ]);
  const packOf = new Map<string, { date: string; boxes: number }>();
  for (const p of packs) if (!packOf.has(p.code)) packOf.set(p.code, { date: p.date, boxes: Number(p.boxes) });
  const fillOf = new Map(fills.map((f) => [f.code, f.date]));

  return units.map((u) => {
    const box = u.kind === "box";
    const pack = u.lotFrom === "pack" ? packOf.get(u.lotCode) : undefined;
    return {
      label: {
        kind: "box",
        id: u.id,
        size: packLabel(u.litres),
        cans: box ? Number(u.cans) : null,
        name: productLine(u.product ?? u.sku),
        lotWord: u.lotFrom === "pack" ? "Batch" : "Lot",
        lot: u.lotCode,
        unitWord: box ? "Box" : "Unit",
        seq: Number(u.seq),
        /* A box numbered past the batch's own count was given its id after the batch, for stock a count added: "Box 11 of 10" says nothing. */
        of: box && pack?.boxes && Number(u.seq) <= pack.boxes ? pack.boxes : null,
        date: pack?.date ?? fillOf.get(u.lotCode) ?? null,
      },
      qr: qrFor(u.id),
      status: u.status,
      orderNo: u.orderNo == null ? null : Number(u.orderNo),
    };
  });
}

export type BoxEvent = { event: string; from: string | null; to: string | null; orderNo: number | null; note: string | null; at: Date; by: string | null };

/** Every recorded change of each box, oldest first: what the History of a box on the label sheet reads. */
export async function boxHistory(ids: string[]): Promise<Map<string, BoxEvent[]>> {
  const out = new Map<string, BoxEvent[]>();
  if (!ids.length) return out;
  const rows = (await db.execute(sql`
    select e.unit_id as "unitId", e.event, e.from_status as "from", e.to_status as "to", o.order_no as "orderNo", e.note, e.at, u.name as "by"
      from erp_unit_events e
      left join erp_orders o on o.id = e.order_id
      left join users u on u.id = e.by_id
     where e.unit_id in ${ids}
     order by e.at, e.id
  `)) as unknown as { unitId: string; event: string; from: string | null; to: string | null; orderNo: number | null; note: string | null; at: Date | string; by: string | null }[];
  for (const r of rows) {
    const list = out.get(r.unitId) ?? [];
    list.push({ event: r.event, from: r.from, to: r.to, orderNo: r.orderNo == null ? null : Number(r.orderNo), note: r.note, at: new Date(r.at), by: r.by });
    out.set(r.unitId, list);
  }
  return out;
}

/** Stock on a shelf that carries no id to print, per godown — and, for an FG lot, what it would be labelled as. */
export type Unlabelled = { godownId: string; godown: string; room: number; finishedGoodId: string | null; sku: string | null };

/**
 * WHAT A BATCH OR A LOT COULD PRINT AND CANNOT: boxes of a batch packed
 * before box ids, or cans of an FG lot nobody has labelled loose. The label
 * sheet reads only ids, so without this it is an empty page with nothing on
 * it saying why. The room is the screens' own — the same headroom the
 * Packed and Finished goods stock rows offer, and the actions refuse past.
 */
export async function unlabelledStock(q: { batch: string } | { lot: string }): Promise<Unlabelled[]> {
  const out: Unlabelled[] = [];
  if ("batch" in q) {
    for (const l of await packLots(db, { lots: [q.batch] })) {
      const h = await boxHeadroom(db, { batchNo: l.batchNo, godownId: l.godownId, ledgerStock: l.stock });
      if (h.room) out.push({ godownId: l.godownId, godown: l.godown, room: h.room, finishedGoodId: null, sku: l.sku });
    }
    return out;
  }
  for (const l of await fgLots(db, { lots: [q.lot] })) {
    if (l.stock <= 0) continue;
    const h = await looseHeadroom(db, { lotCode: l.lotCode, finishedGoodId: l.finishedGoodId, godownId: l.godownId, ledgerStock: l.stock });
    if (h.room) out.push({ godownId: l.godownId, godown: l.godown, room: h.room, finishedGoodId: l.finishedGoodId, sku: l.skuId ? l.sku : null });
  }
  return out;
}

export type SfgLabelRow = { label: SfgLabel; qr: Qr };

/**
 * The label for an SFG lot at a godown: the row the Semi-finished stock list
 * shows for it, read by the same function, so the batches and the batch size
 * on the drum are the ones on the screen.
 */
export async function sfgLabel(lotCode: string, godownId: string | null): Promise<SfgLabelRow | null> {
  const lots = await sfgLots(undefined, { lots: [lotCode] });
  const l = lots.find((x) => x.godownId === godownId) ?? (godownId ? undefined : lots.find((x) => x.stock > 0) ?? lots[0]);
  if (!l) return null;
  return {
    label: {
      kind: "sfg",
      type: l.latestType === "Transfer" ? "Transfer" : "Semi finished",
      product: l.product,
      lot: l.lotCode,
      batches: l.batches,
      batchSizeLitres: l.batchSize,
      date: l.latestDate,
      location: l.godown,
      inventoryId: l.latestEntryId,
    },
    qr: qrFor(l.lotCode),
  };
}

export type PurchaseLabelRow = { label: PurchaseLabel; qr: Qr; godownId: string };

/** The label for a purchased lot: the row the Purchase barcode list shows for it. */
export async function purchaseLabel(id: string): Promise<PurchaseLabelRow | null> {
  const [[r], pairs] = await Promise.all([
    db
      .select({ p: erpPurchases, item: erpRawMaterials.name })
      .from(erpPurchases)
      .innerJoin(erpRawMaterials, eq(erpRawMaterials.id, erpPurchases.rawMaterialId))
      .where(eq(erpPurchases.id, id)),
    refValues("shortLabel"),
  ]);
  if (!r) return null;
  const p = r.p;
  const f = purchaseFigures({
    quantity: p.quantity,
    unit: p.unit,
    ratePaise: p.ratePaise,
    density: p.density,
    feedAdjustedLitre: p.feedAdjustedLitre,
    feedAdjustedAmountPaise: p.feedAdjustedAmountPaise,
    gstBp: p.gstBp,
    drums: p.drums,
  });
  return {
    label: {
      kind: "purchase",
      item: shortLabel(r.item, pairs),
      lot: p.lotNo,
      date: p.purchaseDate,
      quantity: p.quantity,
      unit: p.unit,
      inLitre: f.inLitre,
      density: p.density,
      drums: p.drums,
      litresPerDrum: f.litresPerDrum,
      prNumber: p.prNumber,
      prBillNo: p.id,
      testingId: p.testId,
      remark: p.remark?.trim() || null,
    },
    qr: qrFor(p.lotNo),
    godownId: p.godownId,
  };
}

export type DispatchLabelRow = {
  label: DispatchLabel;
  lineId: string;
  copies: number;
  /** One per copy, in print order: each sticker's own id, its "3 of 10" and its QR. */
  stickers: { label: DispatchLabel; qr: Qr }[];
};

/**
 * The order's dispatch stickers, one row per line. With `mintBy` (somebody is
 * printing) each piece is given its own sticker id first — the same ids every
 * time it is printed again — so the QR and the code under it are on every
 * sticker; without it (a read) only the ids already given are shown.
 */
export async function dispatchLabels(orderNo: number, mintBy?: string | null): Promise<DispatchLabelRow[]> {
  const lines = (await orderLines({ orderNos: [orderNo] })).filter(isStickerLine);
  if (!lines.length) return [];
  /* Entered order, not newest first: the stickers come off the roll as the order was written. */
  lines.sort((a, b) => a.o.createdAt.getTime() - b.o.createdAt.getTime());
  const size = lotSize(lines);
  if (mintBy !== undefined) await ensureStickers(orderNo, new Map(lines.map((l) => [l.o.id, Math.max(0, Math.round(l.labels))])), mintBy);
  const places = await stickerPlaces(db, [orderNo]);
  return lines.map((l) => {
    const label: DispatchLabel = {
      kind: "dispatch",
      orderNo: l.o.orderNo,
      date: l.o.orderDate,
      lineRef: shortRef(l.o.id),
      delivery: l.delivery.name,
      area: l.delivery.area?.trim() || l.delivery.city?.trim() || null,
      billing: l.billing.name,
      sku: l.sku.name,
      qty: pieceQty(l.type, l.o.qtyCans, l.boxes),
      type: l.type,
      /* One label a box on a boxed line and one a can otherwise, so the label carries the
         catalogue's own figure — a box's weight or a can's — never the line's total. */
      weightKg: l.sku.weightGrams == null ? null : l.sku.weightGrams / 1000,
      lotSize: size,
      remark: l.o.remark?.trim() || null,
      transporter: (l.o.transporter ?? l.delivery.p?.transporter ?? "").trim() || null,
      sticker: null,
    };
    return {
      lineId: l.o.id,
      copies: Math.max(0, Math.round(l.labels)),
      label,
      stickers: places.filter((p) => p.lineId === l.o.id).map((p) => ({ label: { ...label, sticker: { id: p.id, pos: p.pos, of: p.of } }, qr: qrFor(p.id) })),
    };
  });
}
