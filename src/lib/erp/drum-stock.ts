import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { erpDrumEvents, erpDrumGolive, erpDrumLotBaselines, erpEmptyDrums } from "@/db/schema";
import { DRUM_TYPE_LABEL, nextDrumSeq, ownershipOf, statusOnEmpty, type DrumStatus, type DrumType } from "./engines/drums";
import { emptiedDrums, nakedShortfall } from "./engines/drum-ledger";
import { erpId, nextNumber } from "./server";

/* ---------------------------------------------------------------------------
 * DRUM STOCK FOLLOWS WHAT WAS USED. The per-drum records are the one ledger;
 * this brings them up to what the ledgers say:
 *
 *   - a lot whose material has been used gets a record for each drum emptied
 *   - a Naked line holds Mahek's own drums `filled`, and gives the same ones
 *     back as its material is used
 *
 * Every pass works out what SHOULD be and writes only the difference, so it is
 * safe to run before any read, and a consumption entry corrected or deleted
 * takes its drums back. NOTHING HAPPENS before the go-live count is loaded.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A Naked line asked for more of Mahek's empty drums than there are. */
export class DrumShortfall extends Error {}

async function q<T>(ex: Tx | typeof db, query: ReturnType<typeof sql>): Promise<T[]> {
  return (await ex.execute(query)) as unknown as T[];
}

export async function drumGolive(ex: Tx | typeof db = db): Promise<{ countedOn: string; loadedAt: string } | null> {
  const [g] = await q<{ countedOn: string; loadedAt: string }>(ex, sql`select counted_on::text as "countedOn", loaded_at::text as "loadedAt" from erp_drum_golive limit 1`);
  return g ?? null;
}

async function event(tx: Tx, drumId: string, kind: string, from: DrumStatus | null, to: DrumStatus, by: string | null, note: string) {
  await tx.insert(erpDrumEvents).values({ id: erpId("dre"), drumId, kind, fromStatus: from, toStatus: to, note, byId: by });
}

export type Lot = {
  purchaseId: string; lotNo: string; prNumber: number; inwardId: string | null; supplierId: string; rawMaterialId: string; godownId: string;
  lotQty: number; consumed: number; drums: number; naked: boolean; drumType: DrumType; tare: number | null;
  sOwn: string | null; iOwn: string | null; pOwn: string | null; inwardNew: boolean;
};

/** Every chemical lot with drums behind it, with what has been used of it. `since` marks lines received after go-live. */
export async function lots(tx: Tx | typeof db, since: string | null, inwardId?: string): Promise<Lot[]> {
  const rows = await q<Record<string, unknown>>(tx, sql`
    with i as (
      select p.id as purchase_id, coalesce(p.inward_id, t.inward_id) as inward_id
        from erp_purchases p left join erp_tests t on t.id = p.test_id
    )
    select p.id as "purchaseId", p.lot_no as "lotNo", p.pr_number as "prNumber", n.id as "inwardId", p.supplier_id as "supplierId",
           p.raw_material_id as "rawMaterialId",
           coalesce((select l.godown_id from erp_sfg_lines l where l.rm_lot_no = p.lot_no order by l.created_at desc limit 1), p.godown_id) as "godownId",
           coalesce((select sum(e.quantity) from erp_rm_entries e where e.source_type = 'purchase' and e.source_id = p.id), 0)::float8 as "lotQty",
           coalesce((select sum(l.total_use) from erp_sfg_lines l where l.rm_lot_no = p.lot_no), 0)::float8 as consumed,
           (case when n.drum_ownership = 'naked' and p.drum_ownership is null then n.naked_drums else coalesce(p.drums, n.drums) end)::int as drums,
           (n.drum_ownership = 'naked' and p.drum_ownership is null) as naked,
           coalesce(n.drum_type, 'plastic') as "drumType", n.empty_drum_weight::float8 as tare,
           s.drum_ownership as "sOwn", n.drum_ownership as "iOwn", p.drum_ownership as "pOwn",
           (n.created_at >= ${since}::timestamptz) as "inwardNew"
      from erp_purchases p
      join i on i.purchase_id = p.id
      join erp_suppliers s on s.id = p.supplier_id
      join erp_raw_materials m on m.id = p.raw_material_id and m.material_type = 'Chemical'
      left join erp_inward n on n.id = i.inward_id
     where ${inwardId ? sql`n.id = ${inwardId}` : sql`true`}`);
  return rows.map((r) => ({
    ...(r as unknown as Lot),
    prNumber: Number(r.prNumber), lotQty: Number(r.lotQty), consumed: Number(r.consumed), drums: Number(r.drums ?? 0), naked: !!r.naked,
    tare: r.tare == null ? null : Number(r.tare), inwardNew: !!r.inwardNew,
  }));
}

/**
 * Holds `want` of Mahek's empty drums filled for one Naked line, taking or
 * releasing the difference. `strict` refuses when there are not enough (a GRN
 * being saved); otherwise it takes what there is.
 */
async function holdFilled(tx: Tx, inwardId: string, want: number, type: DrumType, godownId: string, by: string | null, strict: boolean) {
  const held = await q<{ id: string; type: DrumType; godownId: string }>(tx, sql`
    select id, drum_type as type, godown_id as "godownId" from erp_empty_drums where fill_inward_id = ${inwardId} and status = 'filled' order by recorded_at, drum_no for update`);
  const keep = held.filter((d) => d.type === type && d.godownId === godownId).slice(0, Math.max(0, want));
  for (const d of held.filter((h) => !keep.some((k) => k.id === h.id))) {
    await tx.update(erpEmptyDrums).set({ status: "available", fillInwardId: null, updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${d.id}`);
    await event(tx, d.id, "naked_emptied", "filled", "available", by, "Emptied, or the Naked line changed");
  }
  const need = want - keep.length;
  if (need <= 0) return;
  const free = await q<{ id: string }>(tx, sql`
    select id from erp_empty_drums where status = 'available' and drum_type = ${type} and godown_id = ${godownId}
     order by recorded_at, drum_no limit ${need} for update`);
  if (strict && free.length < need) throw new DrumShortfall(nakedShortfall(DRUM_TYPE_LABEL[type], free.length + keep.length, want)!);
  for (const d of free) {
    await tx.update(erpEmptyDrums).set({ status: "filled", fillInwardId: inwardId, updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${d.id}`);
    await event(tx, d.id, "naked_filled", "available", "filled", by, "Filled with a Naked delivery");
  }
}

/**
 * A Naked GRN line just saved, changed or removed: hold exactly the drums it
 * still fills. A corrected count is worked through what has been used, never
 * added or subtracted blind. Run inside the GRN's own transaction, so a shortfall
 * (`DrumShortfall`) takes the whole save with it. Lines from before go-live
 * are inside the physical count and hold nothing.
 */
export async function reconcileNakedLine(tx: Tx, inwardId: string, by: string | null): Promise<void> {
  const g = await drumGolive(tx);
  if (!g) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('erp:drum-stock'))`);
  const [n] = await q<{ own: string | null; drums: number | null; type: DrumType | null; godownId: string; inwardNew: boolean }>(tx, sql`
    select drum_ownership as own, naked_drums as drums, drum_type as type, godown_id as "godownId", (created_at >= ${g.loadedAt}::timestamptz) as "inwardNew"
      from erp_inward where id = ${inwardId}`);
  if (n && !n.inwardNew) return;
  const naked = n?.own === "naked" ? Number(n.drums ?? 0) : 0;
  const [lot] = await lots(tx, g.loadedAt, inwardId);
  const emptied = lot?.naked ? emptiedDrums({ lotQty: lot.lotQty, drums: lot.drums, consumed: lot.consumed }) : 0;
  await holdFilled(tx, inwardId, Math.max(0, naked - emptied), n?.type ?? "plastic", n?.godownId ?? "", by, true);
}

/** Brings the drum records up to what consumption says. Safe to call before any read. */
export async function syncDrumStock(): Promise<void> {
  const g = await drumGolive();
  if (!g) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('erp:drum-stock'))`);
    const base = new Map((await tx.select().from(erpDrumLotBaselines)).map((b) => [b.purchaseId, b.emptied]));
    const recorded = await q<{ purchaseId: string; n: number; taken: number[] }>(tx, sql`
      select purchase_id as "purchaseId", (count(*) filter (where recorded_at >= ${g.loadedAt}::timestamptz and status <> 'weighed'))::int as n,
             array_agg(seq) filter (where seq is not null) as taken
        from erp_empty_drums where purchase_id is not null and status <> 'cancelled' group by 1`);
    const have = new Map(recorded.map((r) => [r.purchaseId, r]));
    for (const lot of await lots(tx, g.loadedAt)) {
      if (lot.drums <= 0) continue;
      const emptied = emptiedDrums({ lotQty: lot.lotQty, drums: lot.drums, consumed: lot.consumed });
      /* A Naked line received since go-live fills existing drums; the same records come back. */
      if (lot.naked && lot.inwardNew) {
        await holdFilled(tx, lot.inwardId!, Math.max(0, lot.drums - emptied), lot.drumType, await inwardGodown(tx, lot.inwardId!), null, false);
        continue;
      }
      const target = Math.max(0, Math.min(lot.drums, emptied) - (base.get(lot.purchaseId) ?? 0));
      const h = have.get(lot.purchaseId);
      const now = h?.n ?? 0;
      if (target > now) {
        const taken = (h?.taken ?? []).map(Number);
        const ownership = lot.naked ? "mahek" : ownershipOf(lot.pOwn ?? lot.iOwn, lot.sOwn);
        /* A drum already weighed becomes stock before any new record is made. */
        const waiting = await q<{ id: string }>(tx, sql`
          select id from erp_empty_drums where purchase_id = ${lot.purchaseId} and status = 'weighed' order by seq limit ${target - now} for update`);
        for (const w of waiting) {
          const status = statusOnEmpty(ownership);
          await tx.update(erpEmptyDrums).set({ status, reviewReason: status === "review" ? "Ownership is not recorded on the GRN or the supplier" : null, recordedAt: new Date(), updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${w.id}`);
          await event(tx, w.id, "emptied", "weighed", status, null, "Its share of the lot has been used");
        }
        for (let i = now + waiting.length; i < target; i++) {
          const seq = nextDrumSeq(lot.drums, taken);
          if (seq == null) break;
          taken.push(seq);
          const id = erpId("drum");
          const status = statusOnEmpty(ownership);
          await tx.insert(erpEmptyDrums).values({
            id, drumNo: await nextNumber(tx, "emptyDrum"), purchaseId: lot.purchaseId, lotNo: lot.lotNo, inwardId: lot.inwardId, prNumber: lot.prNumber,
            supplierId: lot.supplierId, rawMaterialId: lot.rawMaterialId, godownId: lot.godownId, seq, ownership, drumType: lot.drumType,
            declaredTareKg: lot.tare, status, source: "consumption", reviewReason: status === "review" ? "Ownership is not recorded on the GRN or the supplier" : null,
          });
          await event(tx, id, "emptied", null, status, null, "Its share of the lot has been used");
        }
      } else if (target < now) {
        /* Consumption was corrected downwards: take back only untouched ones this worked out itself. */
        const extra = await q<{ id: string; status: DrumStatus; kg: number | null }>(tx, sql`
          select id, status, actual_kg::float8 as kg from erp_empty_drums
           where purchase_id = ${lot.purchaseId} and source <> 'opening' and status in ('available', 'returnable', 'review') and recorded_at >= ${g.loadedAt}::timestamptz
           order by recorded_at desc, drum_no desc limit ${now - target} for update`);
        for (const d of extra) {
          /* A weighing is kept: the drum goes back to waiting, not away. */
          const to: DrumStatus = d.kg == null ? "cancelled" : "weighed";
          await tx.update(erpEmptyDrums).set({ status: to, updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${d.id}`);
          await event(tx, d.id, "consumption_reversed", d.status, to, null, "Less of the lot is now recorded as used");
        }
      }
    }
    await boughtDrums(tx, g.loadedAt);
    await reclaimLent(tx);
  });
}

/**
 * EMPTY DRUMS BOUGHT (a GRN of a Drum material, received since the count) are
 * Mahek's stock, once: as many records as the register took into stock. A
 * voided or reduced purchase takes unsold ones out again.
 */
async function boughtDrums(tx: Tx, since: string): Promise<void> {
  const rows = await q<{ id: string; target: number; have: number; godownId: string | null; type: DrumType | null }>(tx, sql`
    with bought as (
      select p.id, floor(coalesce((select sum(e.quantity) from erp_rm_entries e where e.source_type = 'purchase' and e.source_id = p.id), 0))::int as target,
             p.godown_id, n.drum_type
        from erp_purchases p
        join erp_raw_materials m on m.id = p.raw_material_id and m.material_type = 'Drum'
        join erp_inward n on n.id = p.inward_id
       where n.created_at >= ${since}::timestamptz
    ), held as (
      select bought_purchase_id as id, count(*)::int as have from erp_empty_drums where bought_purchase_id is not null and status <> 'cancelled' group by 1
    )
    select coalesce(b.id, h.id) as id, coalesce(b.target, 0) as target, coalesce(h.have, 0) as have, b.godown_id as "godownId", b.drum_type as type
      from bought b full join held h on h.id = b.id`);
  for (const r of rows) {
    const [target, have] = [Number(r.target), Number(r.have)];
    for (let i = have; i < target; i++) {
      const id = erpId("drum");
      await tx.insert(erpEmptyDrums).values({ id, drumNo: await nextNumber(tx, "emptyDrum"), boughtPurchaseId: r.id, godownId: r.godownId!, ownership: "mahek", drumType: r.type ?? "plastic", status: "available", source: "purchase" });
      await event(tx, id, "bought", null, "available", null, "Bought empty on a GRN");
    }
    if (target >= have) continue;
    const extra = await q<{ id: string }>(tx, sql`
      select id from erp_empty_drums where bought_purchase_id = ${r.id} and status = 'available' order by recorded_at desc, drum_no desc limit ${have - target} for update`);
    for (const x of extra) {
      await tx.update(erpEmptyDrums).set({ status: "cancelled", updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${x.id}`);
      await event(tx, x.id, "purchase_reversed", "available", "cancelled", null, "The purchase was reduced or voided");
    }
  }
}

/**
 * Mahek lent drums to cover a supplier's excess return: the same number of that
 * supplier's drums, of the same type, become Mahek's as they empty. A cancelled
 * return gives back what it had reclaimed, where those are still in stock.
 */
export async function reclaimLent(tx: Tx): Promise<void> {
  const rows = await q<{ supplierId: string; type: DrumType; lent: number; got: number }>(tx, sql`
    with lent as (
      select lent_to_supplier_id as s, drum_type as t, count(*)::int as n from erp_empty_drums where lent_to_supplier_id is not null group by 1, 2
    ), got as (
      select reclaimed_from_supplier_id as s, drum_type as t, count(*)::int as n from erp_empty_drums
       where reclaimed_from_supplier_id is not null and status <> 'cancelled' group by 1, 2
    )
    select coalesce(l.s, g.s) as "supplierId", coalesce(l.t, g.t) as type, coalesce(l.n, 0) as lent, coalesce(g.n, 0) as got
      from lent l full join got g on g.s = l.s and g.t = l.t`);
  for (const r of rows) {
    const owed = Number(r.lent) - Number(r.got);
    if (owed > 0) {
      const mine = await q<{ id: string }>(tx, sql`
        select id from erp_empty_drums where status = 'returnable' and supplier_id = ${r.supplierId} and drum_type = ${r.type}
         order by recorded_at, drum_no limit ${owed} for update`);
      for (const d of mine) {
        await tx.update(erpEmptyDrums).set({ status: "available", ownership: "mahek", reclaimedFromSupplierId: r.supplierId, updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${d.id}`);
        await event(tx, d.id, "reclaimed", "returnable", "available", null, "Mahek's, in place of a drum sent to this supplier");
      }
    } else if (owed < 0) {
      const back = await q<{ id: string }>(tx, sql`
        select id from erp_empty_drums where status = 'available' and reclaimed_from_supplier_id = ${r.supplierId} and drum_type = ${r.type}
         order by recorded_at desc, drum_no desc limit ${-owed} for update`);
      for (const d of back) {
        await tx.update(erpEmptyDrums).set({ status: "returnable", ownership: "returnable", reclaimedFromSupplierId: null, updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${d.id}`);
        await event(tx, d.id, "reclaim_reversed", "available", "returnable", null, "The return that lent a drum was cancelled");
      }
    }
  }
}

async function inwardGodown(tx: Tx, inwardId: string): Promise<string> {
  const [r] = await q<{ g: string }>(tx, sql`select godown_id as g from erp_inward where id = ${inwardId}`);
  return r?.g ?? "";
}

export type CountLine = { supplierId: string | null; type: DrumType; count: number };

/**
 * THE GO-LIVE COUNT, once. The yard count replaces every empty drum recorded
 * before it (kept in history, marked adjusted), and each lot notes how many of
 * its drums were already empty, so none is counted twice.
 */
export async function loadDrumCount(actorId: string, x: { countedOn: string; godownId: string; lines: CountLine[] }): Promise<{ loaded: number; replaced: number } | { error: string }> {
  const lines = x.lines.filter((l) => l.count > 0);
  if (lines.some((l) => !Number.isInteger(l.count))) return { error: "Drums are counted in whole numbers." };
  if (!lines.length) return { error: "Enter at least one count." };
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('erp:drum-stock'))`);
    if (await drumGolive(tx)) return { error: "The go-live count is already loaded. Use a write-off or opening correction for a difference." };

    const old = await q<{ id: string; status: DrumStatus }>(tx, sql`select id, status from erp_empty_drums where status in ('available', 'returnable', 'review') for update`);
    for (const d of old) {
      await tx.update(erpEmptyDrums).set({ status: "adjusted", updatedAt: new Date() }).where(sql`${erpEmptyDrums.id} = ${d.id}`);
      await event(tx, d.id, "replaced_by_count", d.status, "adjusted", actorId, `Replaced by the physical count of ${x.countedOn}`);
    }

    const recorded = new Map(
      (await q<{ purchaseId: string; n: number }>(tx, sql`select purchase_id as "purchaseId", count(*)::int as n from erp_empty_drums where purchase_id is not null and status <> 'cancelled' group by 1`)).map((r) => [r.purchaseId, r.n]),
    );
    for (const lot of await lots(tx, null)) {
      if (lot.drums <= 0) continue;
      const emptied = Math.min(lot.drums, Math.max(emptiedDrums({ lotQty: lot.lotQty, drums: lot.drums, consumed: lot.consumed }), recorded.get(lot.purchaseId) ?? 0));
      if (emptied > 0) await tx.insert(erpDrumLotBaselines).values({ purchaseId: lot.purchaseId, emptied }).onConflictDoNothing();
    }

    /* Written before the drums, so each counted drum is dated at or after it. */
    await tx.insert(erpDrumGolive).values({ id: "golive", countedOn: x.countedOn, loadedById: actorId });
    let loaded = 0;
    for (const l of lines) {
      const ownership = l.supplierId ? "returnable" : "mahek";
      for (let i = 0; i < l.count; i++) {
        const id = erpId("drum");
        const status = statusOnEmpty(ownership);
        await tx.insert(erpEmptyDrums).values({ id, drumNo: await nextNumber(tx, "emptyDrum"), godownId: x.godownId, supplierId: l.supplierId, ownership, drumType: l.type, status, source: "opening", recordedById: actorId });
        await event(tx, id, "opening", null, status, actorId, `Go-live count of ${x.countedOn}`);
        loaded++;
      }
    }
    return { loaded, replaced: old.length };
  });
}
