import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { readOnceAt, statementShape } from "./read-memo";
import { ledgerDerived, ledgerReadShaped, noteLedgerRead } from "./ledger-cache";
import { fillFigures, packCosting, boxFigures, sfgRate, returnedLotCosts, type LotCost, type PackedFrom } from "./engines/production";
import { landingFigures, shareInwardCost } from "./engines/purchase";

/* ---------------------------------------------------------------------------
 * Stock, read off the inventory ledgers (spec §6.1). ONE statement of
 * "current stock lot wise" per stage, read by every screen, form, validation
 * and dashboard tile that asks — so a list, the form that consumes from it and
 * the tile that counts it can never disagree about a lot.
 *
 * Current stock (lot, godown) = Σ inflow entries − Σ outflows. Inflows are the
 * stage's entries (its own documents, and transfers in). Outflows are read
 * from the documents that consume stock, never written as entries:
 *
 *   RM   ← transfers out · SFG consumption · confirmed returns to the vendor ·
 *          cans filled and empty boxes packed, taken from the item's lots at
 *          the godown oldest first
 *   SFG  ← transfers out · FG filling
 *   FG   ← transfers out · packing lines · lot allocations to orders
 *   Pack ← transfers out · lot allocations to orders
 * ------------------------------------------------------------------------- */

type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Anything that runs SQL: the pool, or a transaction that has locked the lot it is about to consume. */
export type Ex = { execute: (q: ReturnType<typeof sql>) => Promise<unknown> };

/**
 * WHICH LOTS A STOCK READ RETURNS. By default, the lots that hold something —
 * stock above or below zero (below is a shortfall, and a fact to see). A lot
 * used up is history: there are thousands of them and nothing that shows stock
 * wants them. A caller that needs particular lots whatever they hold — a
 * trace, a label, the lot a scan names, the rate of a lot already sold — names
 * them, and gets exactly those, zero or not.
 *
 * WRITTEN-OFF STOCK IS NOT STOCK. A write-off is a transfer to the reserved
 * Item Lost Record godown, and its inflow there is how the ledger balances —
 * but nothing is ever moved out of it, nobody works there, and what it holds is
 * gone. All four reads leave it out (`not g.reserved`), so Stock on hand, the
 * dashboard's totals, the re-order plan and every "is there enough" check stop
 * counting what was written off. They counted it before: the Stock on hand
 * screens listed Item Lost Record as a godown, and "All godowns" on the
 * dashboard read the stock a count had just written off as still there. The
 * record of each write-off is the transfer itself — the Transfers register and
 * the Stock inquiry's "Written off" / "Adjusted by hand" lines.
 */
export type LotPick = {
  lots?: string[];
  /**
   * `false` when the caller reads STOCK and nothing else — a check before a
   * consuming write, the factory phone's lots. SFG, FG and packing lots come
   * back with no rate (`ratePaise`, `perCanPaise`, `perBoxPaise`,
   * `amountPaise` all null) and the whole-book costing behind a rate
   * (`ledgerDerived`) is never asked for. That costing is worked out again
   * after EVERY stock write, so a stock check that asked for it paid for a
   * walk of the whole book to read one figure it then threw away — on the
   * lorry, once per box scanned. Raw-material lots keep their rate: it is
   * read off the lot's own purchase, not the book.
   */
  rates?: boolean;
};

async function rows<T>(q: ReturnType<typeof sql>, ex: Ex = db, keep = true): Promise<T[]> {
  /* On the pool, a page asks each ledger once however many doors ask
     (`read-memo.ts`), and a ledger nothing has written to since the last ask
     is not added up again (`ledger-cache.ts`). On a transaction, always afresh.
     `keep: false` is a read whose RESULT is kept instead (`ledgerDerived`):
     its rows are needed once per write, and holding them as well would spend
     the cache's row budget on the whole book's history twice over. */
  if (ex === db) {
    /* Worked out once: on a long statement, building its text is a cost of its own. */
    const shape = statementShape(q);
    /* Whatever is being worked out from this read reads what it reads — orders or not (`ledger-cache.ts`). */
    noteLedgerRead(shape.key);
    const read = async () => (await db.execute(q)) as unknown as T[];
    return readOnceAt(shape.key, keep ? () => ledgerReadShaped(shape, read) : read);
  }
  return (await ex.execute(q)) as unknown as T[];
}

/**
 * THE RATE OF A LOT IS WORKED OUT FROM THE WHOLE BOOK, ONCE PER WRITE.
 *
 * Each costing below is a pure function of one lot's own rows — its fills, its
 * batch lines, its raw-material lots — so the whole book's answer, kept under
 * the ledgers' stamp (`ledgerDerived`), answers any list of lots exactly as
 * reading only those lots would. A page used to ask for the lots it shows: a
 * statement naming eight thousand batch numbers, too long to keep, read and
 * walked again on every page. Now the walk happens once after a write.
 */
function pick<V>(all: Map<string, V>, keys: string[] | undefined, keyOf: (k: string) => string = (k) => k): Map<string, V> {
  if (!keys) return new Map(all);
  const want = new Set(keys);
  const out = new Map<string, V>();
  for (const [k, v] of all) if (want.has(keyOf(k))) out.set(k, v);
  return out;
}

/**
 * Serialises consumers of one lot at one godown for the rest of the caller's
 * transaction, so two forms saved at once cannot both spend the last litre.
 */
export async function lockLot(ex: Ex, stage: string, lot: string, godownId: string): Promise<void> {
  await ex.execute(sql`select pg_advisory_xact_lock(hashtext(${`erp:${stage}:${lot}:${godownId}`}))`);
}

/* =================================================================== RM */

export type LotLanding = {
  prNumber: number;
  materialPaise: number | null;
  transportSharePaise: number;
  otherSharePaise: number;
  landingPaise: number | null;
  /** Per purchase unit (kg, litre or piece), before turning into a litre rate. */
  landedRatePaise: number | null;
};

/**
 * Every register lot whose PR carries a transport or other inward cost, with
 * its share of each — by value across the PR's lots, worked out here on read
 * so a rate entered later moves the split with nothing to rebuild. A lot with
 * no entry here has no inward cost: its landing cost is its material cost.
 */
export async function lotLandings(ex: Ex = db): Promise<Map<string, LotLanding>> {
  const out = await rows<Row>(
    sql`
    select p.id, p.lot_no as "lotNo", p.pr_number as "prNumber", p.quantity::float8 as qty, p.rate_paise::float8 as rate,
           c.transport_cost_paise::float8 as transport, c.other_cost_paise::float8 as other
      from erp_purchases p join erp_pr_costs c on c.pr_number = p.pr_number
     where c.transport_cost_paise > 0 or c.other_cost_paise > 0
  `,
    ex,
  );
  const byPr = new Map<number, Row[]>();
  for (const r of out) byPr.set(Number(r.prNumber), [...(byPr.get(Number(r.prNumber)) ?? []), r]);
  const result = new Map<string, LotLanding>();
  for (const [pr, lots] of byPr) {
    const material = lots.map((l) => ({ id: String(l.id), materialPaise: l.rate == null ? null : Math.round(num(l.qty) * num(l.rate)) }));
    const transport = shareInwardCost(material, num(lots[0].transport)).shares;
    const other = shareInwardCost(material, num(lots[0].other)).shares;
    for (const l of lots) {
      const t = transport.get(String(l.id)) ?? 0;
      const o = other.get(String(l.id)) ?? 0;
      const f = landingFigures({ quantity: num(l.qty), ratePaise: l.rate == null ? null : num(l.rate), sharePaise: t + o });
      result.set(String(l.lotNo), { prNumber: pr, transportSharePaise: t, otherSharePaise: o, ...f });
    }
  }
  return result;
}

export type RmLot = {
  rawMaterialId: string;
  item: string;
  materialType: string;
  unit: string;
  lotNo: string;
  godownId: string;
  godown: string;
  stock: number;
  /** The latest inflow entry for this lot at this godown (the source's slice). */
  latestEntryId: string;
  latestDate: string;
  /** The lot's first inflow at this godown — the order cans and boxes are drawn down in. */
  firstDate: string;
  /** Rate per litre (or per piece) of the lot, from its purchase, in paise. */
  ratePaise: number | null;
};

/** Pieces for countables, litres for everything else — the unit stock is held in. */
export function stockUnit(rmUnit: string): "Ltr" | "Pcs" {
  return rmUnit === "Unit" ? "Pcs" : "Ltr";
}

/**
 * Raw-material lots at each godown with their current stock: those that hold
 * something, or exactly the lots named (`LotPick`) — a validation names the lot
 * it is checking, and the SFG costing names the lots its lines drew.
 */
export async function rmLots(ex: Ex = db, pick: LotPick = {}): Promise<RmLot[]> {
  const out = await rows<Row>(
    sql`
    with inflow as (
      select raw_material_id, lot_no, godown_id, sum(quantity)::float8 as qty, min(entry_date)::text as first
        from erp_rm_entries group by 1, 2, 3
    ),
    outflow as (
      select lot_no, godown_id, sum(qty)::float8 as qty from (
        select lot_no, from_godown_id as godown_id, quantity as qty from erp_transfers where item_type = 'Purchase'
        union all
        select rm_lot_no, godown_id, total_use from erp_sfg_lines
        union all
        /* A goods return outward takes its lot only once the dispatch is CONFIRMED. */
        select lot_no, godown_id, stock_qty from erp_return_outwards where status = 'confirmed'
      ) o group by 1, 2
    ),
    latest as (
      select distinct on (lot_no, godown_id) lot_no, godown_id, id, entry_date
        from erp_rm_entries order by lot_no, godown_id, entry_date desc, posted_at desc, id desc
    ),
    rate as (
      select distinct on (lot_no) lot_no, rate_paise, unit, density from erp_purchases order by lot_no, created_at desc
    )
    select i.raw_material_id as "rawMaterialId", m.name as item, m.material_type as "materialType", m.unit as "rmUnit",
           i.lot_no as "lotNo", i.godown_id as "godownId", g.name as godown,
           (i.qty - coalesce(o.qty, 0))::float8 as stock,
           l.id as "latestEntryId", l.entry_date::text as "latestDate", i.first as "firstDate",
           r.rate_paise::float8 as "unitRate", r.unit as "purchaseUnit", r.density::float8 as density
      from inflow i
      join erp_raw_materials m on m.id = i.raw_material_id
      join erp_godowns g on g.id = i.godown_id and not g.reserved
      left join outflow o on o.lot_no = i.lot_no and o.godown_id = i.godown_id
      left join latest l on l.lot_no = i.lot_no and l.godown_id = i.godown_id
      left join rate r on r.lot_no = i.lot_no
     order by m.name, i.lot_no, g.name
  `,
    ex,
  );
  /*
   * THE STOCK RATE IS THE LANDED RATE: the bill rate plus the lot's share of
   * its PR's transport and other inward cost, so what an SFG batch costs
   * includes getting its raw material through the gate. A kg rate becomes a
   * litre rate by density exactly as the bill rate always did.
   */
  const landings = await lotLandings(ex);
  const litreRate = (r: Row): number | null => {
    if (r.unitRate == null) return null;
    const perUnit = landings.get(String(r.lotNo))?.landedRatePaise ?? Number(r.unitRate);
    return r.purchaseUnit === "Kg" ? Math.round(perUnit * num(r.density)) : perUnit;
  };
  const lots = out.map((r) => ({
    rawMaterialId: String(r.rawMaterialId),
    item: String(r.item),
    materialType: String(r.materialType),
    unit: stockUnit(String(r.rmUnit)),
    lotNo: String(r.lotNo),
    godownId: String(r.godownId),
    godown: String(r.godown),
    stock: r3(num(r.stock)),
    latestEntryId: String(r.latestEntryId),
    latestDate: String(r.latestDate),
    firstDate: String(r.firstDate ?? r.latestDate),
    ratePaise: litreRate(r),
  }));
  /*
   * CANS AND BOXES ARE USED UP (spec §14 A-30). Filling takes empty cans and
   * packing takes empty boxes, and Mahek Plus subtracted them only on the
   * re-order screen — the lot stock went on counting every can ever bought,
   * so the Stock screen said there were cans on the shelf that had long been
   * filled. Neither document names a lot, so what they used is taken from the
   * item's lots at that godown OLDEST FIRST, the order a storekeeper uses
   * them. Anything used beyond the lots is left on the newest lot as a
   * negative, rather than hidden: a shortfall is a fact to see.
   */
  const used = await packingUse(ex);
  const byItem = new Map<string, typeof lots>();
  for (const l of lots) {
    const k = `${l.rawMaterialId}|${l.godownId}`;
    const at = byItem.get(k);
    if (at) at.push(l);
    else byItem.set(k, [l]);
  }
  for (const [k, n] of used) {
    const list = (byItem.get(k) ?? []).sort((a, b) => a.firstDate.localeCompare(b.firstDate) || a.lotNo.localeCompare(b.lotNo));
    if (!list.length) continue;
    let left = n;
    for (const l of list) {
      const take = Math.min(Math.max(l.stock, 0), left);
      l.stock = r3(l.stock - take);
      left -= take;
    }
    if (left > 0) list[list.length - 1].stock = r3(list[list.length - 1].stock - left);
  }
  /* Filtered only now: the oldest-first allocation above has to see every lot of an item at a godown. */
  const named = pick.lots ? new Set(pick.lots) : null;
  return lots.filter((l) => (named ? named.has(l.lotNo) : l.stock !== 0)).map((l) => ({
    rawMaterialId: l.rawMaterialId,
    item: l.item,
    materialType: l.materialType,
    unit: l.unit,
    lotNo: l.lotNo,
    godownId: l.godownId,
    godown: l.godown,
    stock: l.stock,
    latestEntryId: l.latestEntryId,
    latestDate: l.latestDate,
    firstDate: l.firstDate,
    ratePaise: l.ratePaise,
  }));
}

/**
 * Empty cans filled and empty boxes packed, per raw material and godown. A
 * can is a filling record's own packing item; a box is the boxed SKU's box
 * type, named in the raw-material master, once per packing BATCH (every line
 * of a batch carries the whole batch's boxes).
 */
export async function packingUse(ex: Ex = db): Promise<Map<string, number>> {
  const [cans, boxes, replaced] = await Promise.all([
    rows<{ item: string; godown: string; n: number }>(
      sql`select can_use_id as item, godown_id as godown, sum(cans)::float8 as n from erp_fg_fills where packing_type = 'Can' and can_use_id is not null group by 1, 2`,
      ex,
    ),
    rows<{ item: string; godown: string; n: number }>(
      sql`
      select m.id as item, l.godown_id as godown, sum(l.boxes * coalesce(pk.empty_boxes_required, 0))::float8 as n
        from (select distinct on (batch_no) batch_no, sku_id, boxes, godown_id from erp_pack_lines order by batch_no, created_at) l
        join erp_product_packing pk on pk.product_id = l.sku_id
        join erp_raw_materials m on lower(m.name) = lower(pk.box_type)
       group by 1, 2
    `,
      ex,
    ),
    /* Boxes and cans that replaced what a customer return brought back damaged. */
    rows<{ item: string; godown: string; n: number }>(
      sql`select raw_material_id as item, godown_id as godown, sum(quantity)::float8 as n from erp_return_replacements where status = 'posted' and kind <> 'thinner' group by 1, 2`,
      ex,
    ),
  ]);
  const out = new Map<string, number>();
  for (const x of [...cans, ...boxes, ...replaced]) out.set(`${x.item}|${x.godown}`, (out.get(`${x.item}|${x.godown}`) ?? 0) + Number(x.n));
  return out;
}

/** One lot's current stock at one godown — the figure every consuming form validates against. */
export async function rmLotStock(lotNo: string, godownId: string, ex: Ex = db): Promise<number> {
  const lots = await rmLots(ex, { lots: [lotNo] });
  return lots.find((l) => l.lotNo === lotNo && l.godownId === godownId)?.stock ?? 0;
}

/** Current raw-material stock per raw-material id, across every godown. */
export async function rmTotalsByItem(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const l of await rmLots()) out.set(l.rawMaterialId, (out.get(l.rawMaterialId) ?? 0) + l.stock);
  return out;
}

/** Current stock of one raw material at one godown, across its lots. */
export async function rmItemStockAt(rawMaterialId: string, godownId: string): Promise<number> {
  let t = 0;
  for (const l of await rmLots()) if (l.rawMaterialId === rawMaterialId && l.godownId === godownId) t += l.stock;
  return t;
}

/* ================================================================== SFG */

export type SfgLot = {
  formulationId: string;
  product: string;
  lotCode: string;
  godownId: string;
  godown: string;
  stock: number;
  latestEntryId: string;
  latestDate: string;
  latestType: string;
  batches: number | null;
  /** Σ consumption over the lot's batch lines ÷ its batches. */
  batchSize: number | null;
  ratePaise: number | null;
};

/**
 * The SFG rate of these lot codes, from their batch lines and their raw-material
 * lots' rates — summed per raw-material lot in SQL, and only for the lots asked
 * about. With no list, every lot: kept for callers that genuinely cost them all.
 */
export async function sfgRates(lotCodes?: string[]): Promise<Map<string, number | null>> {
  if (lotCodes && !lotCodes.length) return new Map();
  return pick(await ledgerDerived("sfgRates", allSfgRates), lotCodes);
}

async function allSfgRates(): Promise<Map<string, number | null>> {
  const lines = await rows<{ lotCode: string; lot: string; use: number }>(
    sql`select lot_code as "lotCode", rm_lot_no as lot, sum(total_use)::float8 as use from erp_sfg_lines group by 1, 2`,
    db,
    false,
  );
  const rmLotNos = [...new Set(lines.map((l) => l.lot))];
  const rm = new Map((rmLotNos.length ? await rmLots(db, { lots: rmLotNos }) : []).map((l) => [l.lotNo, l.ratePaise]));
  const by = new Map<string, { totalUse: number; rmRatePaise: number | null }[]>();
  for (const l of lines) {
    const a = by.get(l.lotCode) ?? [];
    a.push({ totalUse: Number(l.use), rmRatePaise: rm.get(l.lot) ?? null });
    by.set(l.lotCode, a);
  }
  const out = new Map<string, number | null>();
  for (const [k, v] of by) out.set(k, sfgRate(v));
  await addReworkRates(out);
  return out;
}

/**
 * A rework's recovered litres cost the liquid that went into it, at its source
 * lot's thinner rate, plus that material's share of the return transport. The
 * can and the box it came back in are not recovered, so they are not carried.
 * Oldest first: a rework can only draw from a lot made before it.
 */
async function addReworkRates(out: Map<string, number | null>): Promise<void> {
  const reworks = await rows<{ sfgLot: string; output: number; fg: string | null; lot: string; cans: number; transport: number }>(
    sql`select w.sfg_lot_code as "sfgLot", w.output_litres::float8 as output, r.finished_good_id as fg, r.lot_code as lot,
               (d.quantity * case when r.lot_from = 'pack' then coalesce(p.cans_per_box, 1) else 1 end)::float8 as cans,
               coalesce(r.transport_cost_paise * d.quantity / nullif(r.received_qty, 0), 0)::float8 as transport
          from erp_rework_orders w
          join erp_return_dispositions d on d.id = w.disposition_id
          join erp_customer_returns r on r.id = d.customer_return_id
          join products p on p.id = r.sku_id
         where w.status = 'completed' and w.output_litres > 0
         order by w.rework_no`,
    db,
    false,
  );
  if (!reworks.length) return;
  const fills = await rows<{ fg: string; lot: string; sfgLot: string; canSize: number; cans: number }>(
    sql`select finished_good_id as fg, lot_code as lot, sfg_lot_code as "sfgLot", can_size::float8 as "canSize", cans::float8 as cans from erp_fg_fills`,
    db,
    false,
  );
  const packed = await rows<PackedFrom>(
    sql`select batch_no as "batchNo", finished_good_id as "finishedGoodId", fg_lot_code as "fgLotCode", cans::float8 as cans from erp_pack_lines`,
    db,
    false,
  );
  const lines = packed.map((l) => ({ ...l, cans: num(l.cans) }));
  for (const w of reworks) {
    if (!w.fg) continue;
    const liquid = new Map<string, LotCost>();
    for (const f of fills) {
      const k = fgKey(f.fg, f.lot);
      const a = liquid.get(k) ?? { cost: 0, cans: 0, litres: 0, basis: "can" as const, unknown: false };
      const rate = out.get(f.sfgLot);
      if (rate == null || rate <= 0) a.unknown = true;
      else a.cost += rate * num(f.canSize) * num(f.cans);
      a.cans += num(f.cans);
      liquid.set(k, a);
    }
    const key = fgKey(w.fg, w.lot);
    const src = returnedLotCosts(liquid, [key], lines).get(key);
    out.set(w.sfgLot, src && !src.unknown && src.cans > 0 && src.cost > 0 ? Math.round(((src.cost / src.cans) * num(w.cans) + num(w.transport)) / num(w.output)) : null);
  }
}

export async function sfgLots(ex: Ex = db, pick: LotPick = {}): Promise<SfgLot[]> {
  const out = await rows<Row>(sql`
      with inflow as (
        select formulation_id, lot_code, godown_id, sum(quantity)::float8 as qty from erp_sfg_entries group by 1, 2, 3
      ),
      outflow as (
        select lot_code, godown_id, sum(qty)::float8 as qty from (
          select lot_no as lot_code, from_godown_id as godown_id, quantity as qty from erp_transfers where item_type = 'Semi Finished'
          union all
          select sfg_lot_code, godown_id, can_size * cans from erp_fg_fills
          union all
          select sfg_lot_code, godown_id, quantity from erp_return_replacements where status = 'posted' and kind = 'thinner'
        ) o group by 1, 2
      ),
      latest as (
        select distinct on (lot_code, godown_id) lot_code, godown_id, id, entry_date, source_type, batches
          from erp_sfg_entries order by lot_code, godown_id, entry_date desc, posted_at desc, id desc
      )
      select i.formulation_id as "formulationId", f.name as product, i.lot_code as "lotCode", i.godown_id as "godownId",
             g.name as godown, (i.qty - coalesce(o.qty, 0))::float8 as stock,
             l.id as "latestEntryId", l.entry_date::text as "latestDate", l.source_type as "latestType", l.batches::float8 as batches
        from inflow i
        join product_formulations f on f.id = i.formulation_id
        join erp_godowns g on g.id = i.godown_id and not g.reserved
        left join outflow o on o.lot_code = i.lot_code and o.godown_id = i.godown_id
        left join latest l on l.lot_code = i.lot_code and l.godown_id = i.godown_id
       where ${pick.lots ? (pick.lots.length ? sql`i.lot_code in ${pick.lots}` : sql`false`) : sql`(i.qty - coalesce(o.qty, 0)) <> 0`}
       order by f.name, i.lot_code, g.name
    `, ex);
  const codes = [...new Set(out.map((r) => String(r.lotCode)))];
  const [rates, sizes] = await Promise.all([
    pick.rates === false ? new Map<string, number | null>() : sfgRates(codes),
    codes.length
      ? rows<{ lotCode: string; use: number; batches: number }>(
          sql`select lot_code as "lotCode", sum(total_use)::float8 as use, max(batches)::float8 as batches from erp_sfg_lines where lot_code in ${codes} group by lot_code`,
        )
      : Promise.resolve([] as { lotCode: string; use: number; batches: number }[]),
  ]);
  const size = new Map(sizes.map((s) => [s.lotCode, s]));
  return out.map((r) => {
    const s = size.get(String(r.lotCode));
    return {
      formulationId: String(r.formulationId),
      product: String(r.product),
      lotCode: String(r.lotCode),
      godownId: String(r.godownId),
      godown: String(r.godown),
      stock: r3(num(r.stock)),
      latestEntryId: String(r.latestEntryId),
      latestDate: String(r.latestDate),
      latestType: r.latestType === "transfer" ? "Transfer" : "Semi Finished",
      batches: s ? Number(s.batches) : null,
      batchSize: s && Number(s.batches) > 0 ? r3(Number(s.use) / Number(s.batches)) : null,
      ratePaise: rates.get(String(r.lotCode)) ?? null,
    };
  });
}

/* =================================================================== FG */

export type FgLot = {
  finishedGoodId: string;
  product: string;
  lotCode: string;
  godownId: string;
  godown: string;
  /** Cans. */
  stock: number;
  skuId: string | null;
  sku: string | null;
  packingType: string | null;
  latestEntryId: string;
  latestDate: string;
  /** Per can where the lot is in cans, else per litre (spec §8.2). */
  ratePaise: number | null;
  /** Value of one can of this lot, whatever the rate basis. */
  perCanPaise: number | null;
};

const fgKey = (fg: string, lot: string) => `${fg}|${lot}`;

/** The rate of these FG lot codes (every lot, with no list), from their filling records' costing. */
/** `transportPerCanPaise`: how much of the per-can cost is return transport. */
export type FgRate = { ratePaise: number | null; perCanPaise: number | null; transportPerCanPaise: number };

/**
 * What returns have done to a lot's cost, by the lot the goods went back into
 * — reused cans by their FG lot, reused boxes by their packing batch:
 * `transport` is the return transport that is part of product cost, and
 * `total` adds what replacement material cost over what the scrapped material
 * it replaced had cost. NaN where either of those has no rate, which makes the
 * lot unknown rather than cheap.
 */
async function returnExtras(): Promise<{ fg: Map<string, { total: number; transport: number }>; pack: Map<string, { total: number; transport: number }> }> {
  const found = await rows<{ fg: string | null; lot: string; lotFrom: string; transport: number; replaced: number; unrated: boolean }>(
    sql`select r.finished_good_id as fg, r.lot_code as lot, r.lot_from as "lotFrom",
               sum(coalesce(r.transport_cost_paise * d.quantity / nullif(r.received_qty, 0), 0))::float8 as transport,
               sum(coalesce(x.replaced, 0))::float8 as replaced, bool_or(coalesce(x.unrated, false)) as unrated
          from erp_return_dispositions d
          join erp_customer_returns r on r.id = d.customer_return_id
          left join lateral (
            select sum(p.cost_paise - p.scrapped_cost_paise) as replaced, bool_or(p.cost_paise is null or p.scrapped_cost_paise is null) as unrated
              from erp_return_replacements p where p.disposition_id = d.id and p.status = 'posted'
          ) x on true
         where d.kind = 'reuse' and d.status = 'active' and r.status = 'open'
         group by 1, 2, 3`,
    db,
    false,
  );
  const fg = new Map<string, { total: number; transport: number }>();
  const pack = new Map<string, { total: number; transport: number }>();
  for (const x of found) {
    const transport = num(x.transport);
    const total = x.unrated ? NaN : transport + num(x.replaced);
    if (total === 0 && transport === 0) continue;
    const [map, key] = x.lotFrom === "pack" ? [pack, x.lot] : [fg, fgKey(x.fg ?? "", x.lot)];
    const had = map.get(key);
    map.set(key, { total: (had?.total ?? 0) + total, transport: (had?.transport ?? 0) + transport });
  }
  return { fg, pack };
}

export async function fgRates(lotCodes?: string[]): Promise<Map<string, FgRate>> {
  if (lotCodes && !lotCodes.length) return new Map();
  return pick(await ledgerDerived("fgRates", allFgRates), lotCodes, (k) => k.slice(k.indexOf("|") + 1));
}

async function allFgRates(): Promise<Map<string, FgRate>> {
  const fills = await rows<Row>(sql`
      select f.finished_good_id as fg, f.lot_code as lot, f.sfg_lot_code as "sfgLot", f.can_size::float8 as "canSize",
             f.cans, f.can_adjusted as "canAdjusted", f.packing_type as "packingType", m.price_paise::float8 as "packingRate"
        from erp_fg_fills f left join erp_raw_materials m on m.id = f.can_use_id
    `, db, false);
  const sfg = await sfgRates([...new Set(fills.map((f) => String(f.sfgLot)))]);
  const acc = new Map<string, LotCost>();
  for (const f of fills) {
    const fig = fillFigures({
      canSize: num(f.canSize),
      cans: num(f.cans),
      canAdjusted: num(f.canAdjusted),
      packingType: String(f.packingType),
      sfgRatePaise: sfg.get(String(f.sfgLot)) ?? null,
      packingRatePaise: f.packingRate == null ? null : Number(f.packingRate),
    });
    const k = fgKey(String(f.fg), String(f.lot));
    const a = acc.get(k) ?? { cost: 0, cans: 0, litres: 0, basis: fig.rateBasis, unknown: false };
    if (fig.costingPaise == null) a.unknown = true;
    else a.cost += fig.costingPaise;
    a.cans += num(f.cans);
    a.litres += fig.useLitres;
    acc.set(k, a);
  }
  const out = new Map<string, FgRate>();
  /* Cans that came back from a packing batch are stocked under its number, with no filling record. */
  const returned = await rows<{ fg: string; lot: string }>(
    sql`select distinct finished_good_id as fg, lot_code as lot from erp_fg_entries where source_type = 'return'`,
    db,
    false,
  );
  const packed = returned.length
    ? await rows<PackedFrom>(
        sql`select batch_no as "batchNo", finished_good_id as "finishedGoodId", fg_lot_code as "fgLotCode", cans::float8 as cans from erp_pack_lines`,
        db,
        false,
      )
    : [];
  const extras = (await returnExtras()).fg;
  const all = returnedLotCosts(acc, returned.map((r) => fgKey(r.fg, r.lot)), packed.map((l) => ({ ...l, cans: num(l.cans) })), new Map([...extras].map(([k, v]) => [k, v.total])));
  for (const [k, a] of all) {
    if (a.unknown || a.cans <= 0 || !Number.isFinite(a.cost)) out.set(k, { ratePaise: null, perCanPaise: null, transportPerCanPaise: 0 });
    else
      out.set(k, {
        ratePaise: a.basis === "can" ? Math.round(a.cost / a.cans) : a.litres > 0 ? Math.round(a.cost / a.litres) : null,
        perCanPaise: Math.round(a.cost / a.cans),
        transportPerCanPaise: Math.round((extras.get(k)?.transport ?? 0) / a.cans),
      });
  }
  return out;
}

export async function fgLots(ex: Ex = db, pick: LotPick = {}): Promise<FgLot[]> {
  const out = await rows<Row>(sql`
      with inflow as (
        select finished_good_id, lot_code, godown_id, sum(quantity)::float8 as qty from erp_fg_entries group by 1, 2, 3
      ),
      outflow as (
        select fg, lot_code, godown_id, sum(qty)::float8 as qty from (
          select item_id as fg, lot_no as lot_code, from_godown_id as godown_id, quantity as qty from erp_transfers where item_type = 'Finish Goods'
          union all
          select finished_good_id, fg_lot_code, godown_id, cans from erp_pack_lines
          union all
          select finished_good_id, lot_code, godown_id, quantity from erp_batch_codes where lot_from = 'fg'
        ) o group by 1, 2, 3
      ),
      latest as (
        select distinct on (finished_good_id, lot_code, godown_id) finished_good_id, lot_code, godown_id, id, entry_date, sku_id, packing_type
          from erp_fg_entries order by finished_good_id, lot_code, godown_id, entry_date desc, posted_at desc, id desc
      )
      select i.finished_good_id as "finishedGoodId", fg.name as product, i.lot_code as "lotCode", i.godown_id as "godownId",
             g.name as godown, (i.qty - coalesce(o.qty, 0))::float8 as stock, l.sku_id as "skuId", p.name as sku,
             l.packing_type as "packingType", l.id as "latestEntryId", l.entry_date::text as "latestDate"
        from inflow i
        join finished_goods fg on fg.id = i.finished_good_id
        join erp_godowns g on g.id = i.godown_id and not g.reserved
        left join outflow o on o.fg = i.finished_good_id and o.lot_code = i.lot_code and o.godown_id = i.godown_id
        left join latest l on l.finished_good_id = i.finished_good_id and l.lot_code = i.lot_code and l.godown_id = i.godown_id
        left join products p on p.id = l.sku_id
       where ${pick.lots ? (pick.lots.length ? sql`i.lot_code in ${pick.lots}` : sql`false`) : sql`(i.qty - coalesce(o.qty, 0)) <> 0`}
       order by fg.name, i.lot_code, g.name
    `, ex);
  const rates = pick.rates === false ? new Map<string, { ratePaise: number | null; perCanPaise: number | null }>() : await fgRates([...new Set(out.map((r) => String(r.lotCode)))]);
  return out.map((r) => {
    const rate = rates.get(fgKey(String(r.finishedGoodId), String(r.lotCode)));
    return {
      finishedGoodId: String(r.finishedGoodId),
      product: String(r.product),
      lotCode: String(r.lotCode),
      godownId: String(r.godownId),
      godown: String(r.godown),
      stock: r3(num(r.stock)),
      skuId: r.skuId == null ? null : String(r.skuId),
      sku: r.sku == null ? null : String(r.sku),
      packingType: r.packingType == null ? null : String(r.packingType),
      latestEntryId: String(r.latestEntryId),
      latestDate: String(r.latestDate),
      ratePaise: rate?.ratePaise ?? null,
      perCanPaise: rate?.perCanPaise ?? null,
    };
  });
}

/* ============================================================= packing */

export type PackLot = {
  skuId: string;
  sku: string;
  batchNo: string;
  godownId: string;
  godown: string;
  /** Boxes. */
  stock: number;
  latestEntryId: string;
  latestDate: string;
  postedAt: string;
  /** Σ packing costing of the batch ÷ its cans (spec §9.2). */
  perCanPaise: number | null;
  /** Value of one box of this batch. */
  perBoxPaise: number | null;
  amountPaise: number | null;
};

/** The costing of these packing batches (every batch, with no list): FG lot rates for their cans plus their boxes, paid once. */
export async function packBatchCosting(batchNos?: string[]): Promise<Map<string, PackCosting>> {
  if (batchNos && !batchNos.length) return new Map();
  return pick(await ledgerDerived("packBatchCosting", allPackBatchCosting), batchNos);
}

type PackCosting = { amountPaise: number | null; cans: number; boxes: number; transportPaise: number; lines: Map<string, number | null> };

async function allPackBatchCosting(): Promise<Map<string, PackCosting>> {
  const lines = await rows<Row>(sql`
      select l.id, l.batch_no as "batchNo", l.finished_good_id as fg, l.fg_lot_code as lot, l.cans, l.boxes,
             pk.empty_boxes_required as "emptyBoxes", pk.box_rate_paise::float8 as "boxRate"
        from erp_pack_lines l left join erp_product_packing pk on pk.product_id = l.sku_id
    `, db, false);
  const rates = await fgRates([...new Set(lines.map((l) => String(l.lot)))]);
  const by = new Map<string, Row[]>();
  for (const l of lines) {
    const a = by.get(String(l.batchNo)) ?? [];
    a.push(l);
    by.set(String(l.batchNo), a);
  }
  const out = new Map<string, PackCosting>();
  const extras = (await returnExtras()).pack;
  for (const [batch, ls] of by) {
    const first = ls[0];
    const boxes = num(first.boxes);
    const { boxAmountPaise } = boxFigures(boxes, num(first.emptyBoxes), first.boxRate == null ? null : Number(first.boxRate));
    const costs = packCosting(
      ls.map((l) => ({ id: String(l.id), cans: num(l.cans), fgRatePaise: rates.get(fgKey(String(l.fg), String(l.lot)))?.perCanPaise ?? null })),
      /* Returned boxes reused into the batch: their transport and replacements are shared over the whole batch, as the empty boxes are. */
      boxAmountPaise == null || Number.isNaN(extras.get(batch)?.total ?? 0) ? null : boxAmountPaise + (extras.get(batch)?.total ?? 0),
    );
    const vals = [...costs.values()];
    const amount = vals.some((v) => v == null) ? null : vals.reduce<number>((a, v) => a + (v ?? 0), 0);
    out.set(batch, { amountPaise: amount, cans: ls.reduce((a, l) => a + num(l.cans), 0), boxes, transportPaise: extras.get(batch)?.transport ?? 0, lines: costs });
  }
  return out;
}

export async function packLots(ex: Ex = db, pick: LotPick = {}): Promise<PackLot[]> {
  const out = await rows<Row>(sql`
      with inflow as (
        select sku_id, batch_no, godown_id, sum(boxes)::float8 as qty from erp_pack_entries group by 1, 2, 3
      ),
      outflow as (
        select batch_no, godown_id, sum(qty)::float8 as qty from (
          select lot_no as batch_no, from_godown_id as godown_id, quantity as qty from erp_transfers where item_type = 'FG Packing'
          union all
          select lot_code, godown_id, quantity from erp_batch_codes where lot_from = 'pack'
        ) o group by 1, 2
      ),
      latest as (
        select distinct on (batch_no, godown_id) batch_no, godown_id, id, entry_date, posted_at
          from erp_pack_entries order by batch_no, godown_id, entry_date desc, posted_at desc, id desc
      )
      select i.sku_id as "skuId", p.name as sku, i.batch_no as "batchNo", i.godown_id as "godownId", g.name as godown,
             (i.qty - coalesce(o.qty, 0))::float8 as stock, l.id as "latestEntryId", l.entry_date::text as "latestDate",
             l.posted_at as "postedAt"
        from inflow i
        join products p on p.id = i.sku_id
        join erp_godowns g on g.id = i.godown_id and not g.reserved
        left join outflow o on o.batch_no = i.batch_no and o.godown_id = i.godown_id
        left join latest l on l.batch_no = i.batch_no and l.godown_id = i.godown_id
       where ${pick.lots ? (pick.lots.length ? sql`i.batch_no in ${pick.lots}` : sql`false`) : sql`(i.qty - coalesce(o.qty, 0)) <> 0`}
       order by p.name, i.batch_no, g.name
    `, ex);
  const costing = pick.rates === false ? new Map<string, PackCosting>() : await packBatchCosting([...new Set(out.map((r) => String(r.batchNo)))]);
  return out.map((r) => {
    const c = costing.get(String(r.batchNo));
    const amount = c?.amountPaise ?? null;
    return {
      skuId: String(r.skuId),
      sku: String(r.sku),
      batchNo: String(r.batchNo),
      godownId: String(r.godownId),
      godown: String(r.godown),
      stock: r3(num(r.stock)),
      latestEntryId: String(r.latestEntryId),
      latestDate: String(r.latestDate),
      postedAt: String(r.postedAt),
      perCanPaise: amount == null || !c?.cans ? null : Math.round(amount / c.cans),
      perBoxPaise: amount == null || !c?.boxes ? null : Math.round(amount / c.boxes),
      amountPaise: amount,
    };
  });
}

/* ============================================================== levels */

/**
 * What a raw-material level counts as available (spec §10.2), by material type:
 * lot stock at the godown — already net of cans filled and boxes packed —
 * and drums company-wide (spec §14 A-16).
 */
export async function rmLevelAvailable(read?: RmLot[]): Promise<(materialType: string, rawMaterialId: string, godownId: string) => number> {
  /* Lot stock is already net of the cans filled and boxes packed (see rmLots),
     so a level reads it as it stands — subtracting them here as well would
     count every can twice. `read` is `rmLots()` a caller already has: adding
     the whole raw-material book up again to get the same lots is not free. */
  const [lots, drums, drumsSold] = await Promise.all([
    read ?? rmLots(),
    rows<{ n: number }>(sql`select coalesce(sum(drums), 0)::float8 as n from erp_purchases`),
    rows<{ n: number }>(sql`
      /* What left, not what is billed: a corrected invoice sells no drum twice. */
      select coalesce(sum(coalesce(o.dispatched_qty_cans, o.qty_cans)), 0)::float8 as n
        from erp_order_details d join erp_orders o on o.id = d.order_id
        join erp_product_packing pk on pk.product_id = o.sku_id
       where pk.box_type = 'Empty Drum'
    `),
  ]);
  const stock = new Map<string, number>();
  for (const l of lots) stock.set(`${l.rawMaterialId}|${l.godownId}`, (stock.get(`${l.rawMaterialId}|${l.godownId}`) ?? 0) + l.stock);
  /* Drums are company-wide in the source: every drum bought less every drum sold (A-16). */
  const drumsIn = Number(drums[0]?.n ?? 0) - Number(drumsSold[0]?.n ?? 0);
  return (type, item, godown) => {
    const k = `${item}|${godown}`;
    const s = stock.get(k) ?? 0;
    if (type === "Drum") return r3(drumsIn);
    return r3(s);
  };
}

/**
 * What a finished-goods level counts as available: a loose SKU reads FG stock
 * (cans), a boxed SKU reads packing stock (boxes), at the godown.
 */
export async function fgLevelAvailable(): Promise<(skuId: string, boxed: boolean, godownId: string) => number> {
  const [fg, pack] = await Promise.all([fgLots(), packLots()]);
  const loose = new Map<string, number>();
  for (const l of fg) if (l.skuId) loose.set(`${l.skuId}|${l.godownId}`, (loose.get(`${l.skuId}|${l.godownId}`) ?? 0) + l.stock);
  const boxed = new Map<string, number>();
  for (const l of pack) boxed.set(`${l.skuId}|${l.godownId}`, (boxed.get(`${l.skuId}|${l.godownId}`) ?? 0) + l.stock);
  return (sku, isBoxed, godown) => r3((isBoxed ? boxed : loose).get(`${sku}|${godown}`) ?? 0);
}

/** One SFG lot's current stock at one godown. */
export async function sfgLotStock(lotCode: string, godownId: string, ex: Ex = db): Promise<number> {
  return (await sfgLots(ex)).find((l) => l.lotCode === lotCode && l.godownId === godownId)?.stock ?? 0;
}

/** One FG lot's current stock (cans) at one godown. */
export async function fgLotStock(finishedGoodId: string, lotCode: string, godownId: string, ex: Ex = db): Promise<number> {
  return (await fgLots(ex)).find((l) => l.finishedGoodId === finishedGoodId && l.lotCode === lotCode && l.godownId === godownId)?.stock ?? 0;
}

/** One packing batch's current stock (boxes) at one godown. */
export async function packLotStock(batchNo: string, godownId: string, ex: Ex = db): Promise<number> {
  return (await packLots(ex)).find((l) => l.batchNo === batchNo && l.godownId === godownId)?.stock ?? 0;
}
