import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import type { ErpContext } from "../access";
import { drumGolive, lots, type Lot } from "../drum-stock";
import { drumHistories, drumRows, type DrumHistoryLine, type DrumRow } from "../drums";
import { tareEstimate } from "../engines/drum-ledger";
import { DRUM_STATUS_LABEL, DRUM_TYPE_LABEL, OWNERSHIP_LABEL, drumLabel, nextDrumSeq, ownershipOf, tareVariance, type DrumOwnership } from "../engines/drums";
import { erpLink } from "../registry";
import type { ScreenModule } from "../server";
import type { ColSpec, FormSpec, ListRow } from "../ui";
import { fd, nf } from "../ui";

/* ---------------------------------------------------------------------------
 * THE GRN-WISE TABS of Empty Drum and New Empty Drum Weight. Each is read off
 * the same drum records and lots as the drum-by-drum lists behind it, so the
 * two can never count differently.
 * ------------------------------------------------------------------------- */

type LotView = Lot & {
  supplier: string; material: string; godown: string; receivedOn: string;
  records: DrumRow[];
  /** Drums still holding material (or, for a Naked line, still filled). */
  filled: number; empty: number; sold: number; returned: number;
  ownership: DrumOwnership | null;
  weighed: DrumRow[];
};

const EMPTY_NOW = ["available", "returnable", "review"];

/** Every chemical lot that brought (or filled) drums and is being followed, with where its drums are. */
async function lotViews(): Promise<{ lots: LotView[]; rows: DrumRow[] }> {
  const rows = await drumRows();
  const [live, config] = await Promise.all([drumGolive(), getConfig()]);
  const [all, names, bases] = await Promise.all([
    lots(db, live?.loadedAt ?? null),
    db.execute(sql`
      select p.id, s.name as supplier, m.name as material, g.name as godown, p.purchase_date::text as "on"
        from erp_purchases p join erp_suppliers s on s.id = p.supplier_id join erp_raw_materials m on m.id = p.raw_material_id join erp_godowns g on g.id = p.godown_id`) as unknown as Promise<{ id: string; supplier: string; material: string; godown: string; on: string }[]>,
    db.execute(sql`select purchase_id as id, emptied from erp_drum_lot_baselines`) as unknown as Promise<{ id: string; emptied: number }[]>,
  ]);
  const name = new Map(Array.from(names).map((n) => [n.id, n]));
  const base = new Map(Array.from(bases).map((b) => [b.id, Number(b.emptied)]));
  const byLot = new Map<string, DrumRow[]>();
  for (const r of rows) if (r.purchaseId && r.status !== "cancelled") byLot.set(r.purchaseId, [...(byLot.get(r.purchaseId) ?? []), r]);
  const from = config["erp.drums.inUseFrom"];
  const out: LotView[] = [];
  for (const l of all) {
    const n = name.get(l.purchaseId);
    const records = byLot.get(l.purchaseId) ?? [];
    if (!n || l.drums <= 0 || (!records.length && n.on < from)) continue;
    const nakedHeld = l.naked && l.inwardNew ? rows.filter((r) => r.fillInwardId === l.inwardId && r.status === "filled").length : null;
    /* Since the count, records from before it are inside it; the lot's baseline stands for them. */
    const since = records.filter((r) => r.status !== "weighed" && (!live || new Date(r.recordedAt) >= new Date(live.loadedAt)));
    out.push({
      ...l,
      supplier: n.supplier, material: n.material, godown: n.godown, receivedOn: n.on,
      records,
      filled: nakedHeld ?? Math.max(0, l.drums - since.length - (base.get(l.purchaseId) ?? 0)),
      empty: nakedHeld != null ? 0 : records.filter((r) => EMPTY_NOW.includes(r.status)).length,
      sold: nakedHeld != null ? 0 : records.filter((r) => r.status === "sold").length,
      returned: nakedHeld != null ? 0 : records.filter((r) => r.status === "returned").length,
      ownership: l.naked ? "mahek" : ownershipOf(l.pOwn ?? l.iOwn, l.sOwn),
      weighed: records.filter((r) => r.actualKg != null),
    });
  }
  return { lots: out.sort((a, b) => b.receivedOn.localeCompare(a.receivedOn) || b.prNumber - a.prNumber), rows };
}

const ownText = (o: DrumOwnership | null) => (o ? OWNERSHIP_LABEL[o] : "Needs review");
const kg = (n: number | null) => (n == null ? "—" : `${nf(n)} kg`);

/** Drums with no chemical lot behind them: counted or added as opening stock, or bought empty. */
const noLotName = (r: DrumRow) => (r.source === "purchase" ? "Drums bought" : "Opening count");

/** The same, grouped by where they came from, godown, type and owner. */
function openingGroups(rows: DrumRow[]) {
  const groups = new Map<string, DrumRow[]>();
  for (const r of rows) {
    if (r.purchaseId || r.status === "cancelled" || r.status === "adjusted") continue;
    const k = `${r.source === "purchase" ? "bought" : "count"}|${r.godownId}|${r.drumType}|${r.ownership}|${r.supplierId ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups].map(([key, g]) => ({
    key, g, first: g[0],
    filled: g.filter((r) => r.status === "filled").length,
    empty: g.filter((r) => EMPTY_NOW.includes(r.status)).length,
    sold: g.filter((r) => r.status === "sold").length,
    returned: g.filter((r) => r.status === "returned").length,
  }));
}

const CORRECTION = /corrected|owner changed|classified|written off|cancelled|replaced|taken/i;
const drumLines = (records: DrumRow[], hist?: Map<string, DrumHistoryLine[]>) => ({
  kind: "scrap" as const,
  data: { figures: [], sections: [...(hist ? [{ title: "Correction history", empty: "No corrections.", lines: records.flatMap((d) => (hist.get(d.id) ?? []).filter((h) => CORRECTION.test(h.text)).map((h) => ({ text: `${drumLabel(d.drumNo)} · ${h.text}`, sub: [calendarDate(new Date(h.at)), h.by, h.note].filter(Boolean).join(" · ") }))) }] : []), { title: "Drums recorded", empty: "None recorded yet.", lines: records.map((d) => ({ text: `${drumLabel(d.drumNo)} · ${DRUM_STATUS_LABEL[d.status]}`, sub: `${DRUM_TYPE_LABEL[d.drumType]} · ${kg(d.actualKg)} · ${d.godown}` })) }] },
});

const drumMahek: ScreenModule = {
  key: "drumMahek",
  async load() {
    const { lots: all, rows } = await lotViews();
    const cols: ColSpec[] = [
      { k: "grn", l: "GRN", t: "mono" }, { k: "supplier", l: "Supplier", t: "t" }, { k: "material", l: "Material", t: "b" }, { k: "godown", l: "Godown", t: "t" },
      { k: "type", l: "Drum type", t: "s" }, { k: "total", l: "Total drums", t: "n" }, { k: "filled", l: "Filled / in use", t: "n" }, { k: "empty", l: "Empty available", t: "n" },
      { k: "sold", l: "Scrap sold", t: "n" }, { k: "balance", l: "Current balance", t: "n" },
    ];
    const mine = all.filter((l) => l.ownership === "mahek");
    const listed: ListRow[] = [
      ...mine.map((l) => ({
        id: l.purchaseId,
        v: { grn: `PR ${l.prNumber}${l.naked ? " · Naked" : ""}`, supplier: l.supplier, material: l.material, godown: l.godown, type: DRUM_TYPE_LABEL[l.drumType], total: l.drums, filled: l.filled, empty: l.empty, sold: l.sold, balance: l.filled + l.empty },
        flags: [],
        title: `PR ${l.prNumber} · ${l.material} · ${l.lotNo}`,
        fields: [{ l: "Received", v: fd(l.receivedOn) }, ...(l.naked ? [{ l: "Naked", v: "Filled into Mahek's own drums. Drums emptied go back to the stock they came from." }] : [])],
        panel: drumLines(l.records),
      })),
      ...openingGroups(rows.filter((r) => r.ownership === "mahek")).map((o) => ({
        id: `opening:${o.key}`,
        v: { grn: noLotName(o.first), supplier: null, material: null, godown: o.first.godown, type: DRUM_TYPE_LABEL[o.first.drumType], total: o.g.length, filled: o.filled, empty: o.empty, sold: o.sold, balance: o.filled + o.empty },
        flags: [],
        title: `${noLotName(o.first)} · ${DRUM_TYPE_LABEL[o.first.drumType]} · ${o.first.godown}`,
        panel: drumLines(o.g),
      })),
    ];
    return {
      spec: {
        screen: "drumMahek", cols, hidden: [], groups: ["type", "supplier", "godown", "material"], chips: "type", godownKey: "godown",
        stats: [
          { l: "GRNs" },
          { l: "Filled / in use", kind: "sum", k: "filled", u: "drums", tone: "info" },
          { l: "Empty available", kind: "sum", k: "empty", u: "drums", tone: "success" },
          { l: "Scrap sold", kind: "sum", k: "sold", u: "drums" },
        ],
        filters: ["supplier", "godown", "material", "type"], readOnly: true, download: true,
        noDataLine: "No Mahek-owned drums yet.",
      },
      rows: listed,
    };
  },
};

const drumMaster: ScreenModule = {
  key: "drumMaster",
  async load() {
    const { lots: all, rows } = await lotViews();
    const hist = await drumHistories(rows.map((d) => d.id));
    const status = (filled: number, empty: number) => (filled && empty ? "Part empty" : filled ? "In use" : empty ? "Empty in stock" : "All gone");
    const cols: ColSpec[] = [
      { k: "grn", l: "GRN", t: "mono" }, { k: "supplier", l: "Supplier", t: "b" }, { k: "total", l: "Total drums", t: "n" }, { k: "empty", l: "Empty drums", t: "n" },
      { k: "type", l: "Drum type", t: "s" }, { k: "ownership", l: "Ownership", t: "s" }, { k: "status", l: "Status", t: "s" },
    ];
    const listed: ListRow[] = [
      ...all.map((l) => ({
        id: l.purchaseId,
        v: { grn: `PR ${l.prNumber}${l.naked ? " · Naked" : ""}`, supplier: l.supplier, total: l.drums, empty: l.empty, type: DRUM_TYPE_LABEL[l.drumType], ownership: ownText(l.ownership), status: status(l.filled, l.empty) },
        flags: [],
        title: `PR ${l.prNumber} · ${l.material} · ${l.lotNo}`,
        fields: [
          { l: "Material", v: l.material }, { l: "Lot", v: l.lotNo }, { l: "Filled", v: String(l.filled) }, { l: "Empty", v: String(l.empty) },
          { l: "Sold", v: String(l.sold) }, { l: "Returned", v: String(l.returned) }, { l: "Balance", v: String(l.filled + l.empty) },
        ],
        panel: drumLines(l.records, hist),
      })),
      ...openingGroups(rows).map((o) => ({
        id: `opening:${o.key}`,
        v: { grn: noLotName(o.first), supplier: o.first.supplier, total: o.g.length, empty: o.empty, type: DRUM_TYPE_LABEL[o.first.drumType], ownership: ownText(o.first.ownership), status: status(o.filled, o.empty) },
        flags: [],
        title: `${noLotName(o.first)} · ${DRUM_TYPE_LABEL[o.first.drumType]} · ${o.first.godown}`,
        fields: [{ l: "Sold", v: String(o.sold) }, { l: "Returned", v: String(o.returned) }, { l: "Balance", v: String(o.filled + o.empty) }],
        panel: drumLines(o.g, hist),
      })),
    ];
    return {
      spec: {
        screen: "drumMaster", cols, hidden: [], groups: ["supplier", "ownership", "type", "status"], chips: "status",
        stats: [{ l: "GRNs" }, { l: "Total drums", kind: "sum", k: "total", u: "drums" }, { l: "Empty drums", kind: "sum", k: "empty", u: "drums", tone: "success" }],
        filters: ["supplier", "ownership", "type", "status"], readOnly: true, download: true,
        noDataLine: "No drums yet.",
      },
      rows: listed,
    };
  },
};

/** The three weight tabs, given the empty-drum entry form and its save from the drum screens. */
export function weightScreens(deps: { emptyForm: (ctx: ErpContext) => Promise<FormSpec>; saveEmpty: (ctx: ErpContext, h: Record<string, string>) => ReturnType<NonNullable<ScreenModule["forms"]>[string]>; drumActions: ScreenModule["actions"]; mayCorrect: (ctx: ErpContext) => string }): ScreenModule[] {
  const entry: ScreenModule = {
    key: "drumWeighEntry",
    async load(ctx) {
      const [{ lots: all }, base] = await Promise.all([lotViews(), deps.emptyForm(ctx)]);
      const form = { ...base, screen: "drumWeighEntry", title: "Weigh an empty drum" };
      const cols: ColSpec[] = [
        { k: "grn", l: "GRN", t: "mono" }, { k: "supplier", l: "Supplier", t: "t" }, { k: "material", l: "Material", t: "b" }, { k: "lot", l: "Lot", t: "mono" },
        { k: "type", l: "Drum type", t: "s" }, { k: "declared", l: "Declared empty weight", t: "n", u: " kg" }, { k: "total", l: "Total drums", t: "n" },
        { k: "weighed", l: "Already weighed", t: "n" }, { k: "pending", l: "Pending", t: "n" }, { k: "next", l: "Next drum", t: "n" },
      ];
      const rows: ListRow[] = all
        .filter((l) => !l.naked && l.weighed.length < l.drums)
        .map((l) => ({
          id: l.purchaseId,
          v: {
            grn: `PR ${l.prNumber}`, supplier: l.supplier, material: l.material, lot: l.lotNo, type: DRUM_TYPE_LABEL[l.drumType], declared: l.tare, total: l.drums,
            weighed: l.weighed.length, pending: l.drums - l.weighed.length, next: nextDrumSeq(l.drums, l.weighed.map((d) => d.seq ?? 0)),
          },
          flags: [],
          title: `PR ${l.prNumber} · ${l.material} · ${l.lotNo}`,
          actions: [{ id: "weigh", l: "Enter weight", primary: true, why: "", form: { ...form, init: { ...form.init, code: l.lotNo } } }],
        }));
      return {
        spec: {
          screen: "drumWeighEntry", cols, hidden: [], groups: ["supplier", "material"], newForm: form, newLabel: "Scan and weigh",
          stats: [{ l: "Lots" }, { l: "Pending weighing", kind: "sum", k: "pending", u: "drums", tone: "warn" }],
          filters: ["supplier", "material", "type"], noDataLine: "No drums are waiting to be weighed.",
        },
        rows,
      };
    },
    forms: { empty: deps.saveEmpty },
  };

  const variation: ScreenModule = {
    key: "drumVariance",
    async load() {
      const { lots: all } = await lotViews();
      const cols: ColSpec[] = [
        { k: "supplier", l: "Supplier", t: "b" }, { k: "material", l: "Material", t: "t" }, { k: "grn", l: "GRN", t: "mono" }, { k: "lot", l: "Lot", t: "mono" },
        { k: "declared", l: "Declared tare", t: "n", u: " kg" }, { k: "average", l: "Measured average", t: "n", u: " kg" }, { k: "coverage", l: "Coverage", t: "n", u: "%" },
        { k: "difference", l: "Estimated difference", t: "n", u: " kg" }, { k: "confidence", l: "Confidence", t: "s" }, { k: "rating", l: "Vendor rating", t: "s" }, { k: "last", l: "Last weighed", t: "d" },
      ];
      const rows: ListRow[] = all
        .filter((l) => !l.naked)
        .map((l) => {
          const e = tareEstimate(l.tare, l.weighed.map((d) => d.actualKg!), l.drums);
          const used = l.lotQty > 0 && l.consumed >= l.lotQty - 1e-6;
          const last = l.weighed.map((d) => d.emptiedOn).sort().at(-1) ?? null;
          return {
            id: l.purchaseId,
            v: {
              supplier: l.supplier, material: l.material, grn: `PR ${l.prNumber}`, lot: l.lotNo, declared: l.tare, average: e.averageKg, coverage: e.coveragePct,
              difference: e.differenceKg, confidence: e.confidence,
              /* A contribution counts only once the whole lot is used and at least one drum was measured. */
              rating: used && l.weighed.length && e.differenceKg != null ? "Counts" : "Not yet",
              last,
            },
            flags: [],
            title: `${l.supplier} · ${l.material} · ${l.lotNo}`,
            header: e.differenceKg == null ? "Unknown" : `${e.differenceKg > 0 ? "+" : ""}${nf(e.differenceKg)} kg estimated over ${l.drums} drums`,
            fields: [{ l: "Weighed", v: `${l.weighed.length} of ${l.drums}` }, { l: "What it means", v: "An estimate from the drums weighed. It is not proof of anything taken." }],
          };
        });
      return {
        spec: {
          screen: "drumVariance", cols, hidden: [], groups: ["supplier", "material"], chips: "confidence",
          stats: [{ l: "Lots" }, { l: "Estimated difference", kind: "sum", k: "difference", missing: "not weighed" }, { l: "Not weighed", where: { k: "confidence", in: ["Unknown"] }, tone: "warn" }],
          filters: ["supplier", "material", "confidence", "rating"], readOnly: true, download: true,
          noDataLine: "No lots with drums yet.",
        },
        rows,
      };
    },
  };

  const history: ScreenModule = {
    key: "drumWeights",
    async load(ctx) {
      const rows = (await drumRows()).filter((d) => d.actualKg != null && d.status !== "cancelled");
      const cols: ColSpec[] = [
        { k: "grn", l: "GRN", t: "mono" }, { k: "supplier", l: "Supplier", t: "b" }, { k: "seq", l: "Drum of lot", t: "n" }, { k: "drum", l: "Drum", t: "mono" },
        { k: "declared", l: "Declared tare", t: "n", u: " kg" }, { k: "kg", l: "Actual tare", t: "n", u: " kg" }, { k: "variance", l: "Variation", t: "n", u: " kg" },
        { k: "on", l: "Date", t: "d" }, { k: "by", l: "Recorded by", t: "t" },
      ];
      const why = deps.mayCorrect(ctx);
      return {
        spec: {
          screen: "drumWeights", cols, hidden: [], groups: ["supplier", "grn"],
          stats: [{ l: "Weighings" }, { l: "Suppliers", kind: "distinct", k: "supplier" }],
          filters: ["supplier", "variance"], download: true, noDataLine: "No drums weighed yet.",
          tools: [{ id: "entry", l: "Weigh a drum", href: erpLink("drumWeighEntry"), why: "" }],
        },
        rows: rows.map((d) => ({
          id: d.id,
          v: {
            grn: d.prNumber == null ? null : `PR ${d.prNumber}`, supplier: d.supplier, seq: d.seq, drum: drumLabel(d.drumNo), declared: d.declaredTareKg, kg: d.actualKg,
            variance: tareVariance(d.actualKg, d.declaredTareKg)?.kg ?? null, on: calendarDate(new Date(d.recordedAt)), by: d.by,
          },
          flags: [],
          title: `${drumLabel(d.drumNo)} · ${d.supplier ?? ""}`,
          actions: [
            {
              id: "weight", l: "Correct weight", why,
              prompt: { title: `Correct ${drumLabel(d.drumNo)}'s weight`, sub: `Recorded at ${kg(d.actualKg)}. The original stays in its history.`, submit: "Correct", fields: [{ k: "kg", l: "Correct weight (kg)", t: "num", req: true, min: 0.001 }, { k: "reason", l: "Reason", t: "area", req: true }] },
            },
          ],
        })),
      };
    },
    actions: deps.drumActions,
  };

  return [entry, variation, history];
}

export const DRUM_GRN_SCREENS: ScreenModule[] = [drumMahek, drumMaster];
