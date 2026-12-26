import { mixMade, nf } from "./rules";
import { historyKind, type Draft, type HistoryMade, type HistoryOrder, type HistoryWork } from "./types";

/* ---------------------------------------------------------------------------
 * A day's audit lines, grouped by what was made and what was loaded. PURE.
 *
 * The quantities, materials and lots come from the submission each save
 * stored, never from re-reading the sentence in the audit line. The rule that
 * matters: a line is either shown on a card or listed under `other` — nothing
 * the person did may fall between the two. Sign-ins and PIN lines are the one
 * exception, being no work.
 * ------------------------------------------------------------------------- */

export type HistoryRow = { at: string; action: string; text: string; task: string | null; extra: Record<string, unknown> };
export type HistorySave = { d: Draft; rows: [string, string][]; lot: string | null };
export type HistoryNames = {
  sfg: Map<string, string>;
  rm: Map<string, string>;
  /** Finished good id → the name on the can. */
  fg: Map<string, string>;
  /** Box product id → what it is. */
  box: Map<string, { name: string; cpb: number }>;
};
export type HistoryFacts = {
  /** Newest first, as the query returns them: two lines in one millisecond are ordered only by this. */
  rows: HistoryRow[];
  /** By submission key. */
  saves: Map<string, HistorySave>;
  names: HistoryNames;
  /** Task id → when the job was first started. */
  started: Map<string, string>;
  /** SFG lot → the quality verdict on it. */
  qc: Map<string, { status: string; at: string | null }>;
  orders: Map<number, { transporter: string | null; city: string | null }>;
};

/** "fgId:litres" → the id and the litres of one can. */
export const skuParts = (sku: string): [string, number] => {
  const i = sku.lastIndexOf(":");
  return [sku.slice(0, i), Number(sku.slice(i + 1)) || 0];
};
const sizeWords = (l: number) => (l < 1 ? Math.round(l * 1000) + " ml" : l + " L");

function madeCard(f: HistoryFacts, r: HistoryRow, save: HistorySave): HistoryMade | null {
  const proc = r.action.split(".")[1];
  const { d } = save;
  const { names } = f;
  const times: [string, string][] = [];
  const started = r.task ? f.started.get(r.task) : undefined;
  if (started) times.push(["Started", started]);
  times.push(["Saved", r.at]);
  const base = { id: String(r.extra.key), at: r.at, lot: save.lot, status: null, times };

  if (proc === "mixing") {
    const made = mixMade(d);
    const poured = (d.rm ?? []).reduce((a, x) => a + (x.qty ?? 0), 0);
    const v = save.lot ? f.qc.get(save.lot) : undefined;
    if (v?.status === "Approved" && v.at) times.push(["Approved", v.at]);
    if (v?.status === "Rejected" && v.at) times.push(["Rejected", v.at]);
    const task = r.text.match(/^Saved mixing batch (\S+)/)?.[1];
    return {
      ...base,
      proc,
      name: f.names.sfg.get(String(r.extra.item ?? "")) ?? "Base liquid " + (task ?? ""),
      qty: made,
      unit: "L",
      status: v?.status === "Approved" ? "Approved" : v?.status === "Rejected" ? "Rejected" : "Waiting for quality",
      facts: [["Made", nf(made) + " L"], ["Poured", nf(poured) + " L"], ["Batches", nf(d.batches ?? 1)]],
      used: (d.rm ?? []).map((x) => ({ name: names.rm.get(x.item) ?? "Material", lot: x.lot ?? "—", qty: nf(x.qty ?? 0) + " L" })),
    };
  }

  if (proc === "filling") {
    const [fgId, litres] = skuParts(d.sku ?? "");
    const filled = d.filled ?? 0, rej = d.rej ?? 0, good = filled - rej;
    const unit = litres >= 20 ? "drums" : "cans";
    return {
      ...base,
      proc,
      name: (names.fg.get(fgId) ?? "Filling") + (litres ? " " + sizeWords(litres) : ""),
      qty: good,
      unit,
      facts: [["Good " + unit, nf(good)], ["Rejected", nf(rej)], ...(rej && d.rejR ? [["Why", d.rejR] as [string, string]] : [])],
      used: d.sfg ? [{ name: "Base liquid", lot: d.sfg, qty: litres ? nf(filled * litres) + " L" : "" }] : [],
    };
  }

  if (proc === "packing") {
    const b = names.box.get(d.box ?? "");
    const boxes = d.boxes ?? 0;
    const full = save.rows.find(([k]) => k === "Full batches ready")?.[1];
    return {
      ...base,
      proc,
      name: b?.name ?? "Packing",
      qty: boxes,
      unit: "boxes",
      facts: [
        ["Boxes packed", nf(boxes)],
        ...(b?.cpb ? [["Cans used", nf(boxes * b.cpb)] as [string, string]] : []),
        ...(full != null ? [["Full batches ready", full] as [string, string]] : []),
        ...(save.lot ? [["Batch number", save.lot] as [string, string]] : []),
      ],
      used: (d.fg ?? []).map((g) => ({ name: "Filled cans", lot: g.lot, qty: "" })),
      lot: d.fg?.length ? d.fg.map((g) => g.lot).join(", ") : null,
    };
  }
  return null;
}

/** The box code of a loading line: recorded beside it, or the first word of an older sentence. */
const boxOf = (r: HistoryRow) => String(r.extra.box ?? r.text.split(" ")[0]);

export function historyWork(f: HistoryFacts): HistoryWork {
  const asc = [...f.rows].reverse();
  const used = new Set<HistoryRow>();
  const made: HistoryMade[] = [];
  const cardTasks = new Set<string>();
  const cardLots = new Set<string>();

  for (const r of asc) {
    if (!/^factory\.(mixing|filling|packing)\.save$/.test(r.action)) continue;
    const save = f.saves.get(String(r.extra.key ?? ""));
    const card = save ? madeCard(f, r, save) : null;
    if (!card) continue;
    made.push(card);
    used.add(r);
    if (r.task) cardTasks.add(r.task);
    if (card.proc === "mixing" && card.lot) cardLots.add(card.lot);
  }

  /* A box is on one order at a time: loaded again, it moves; taken off, it leaves. */
  const on = new Map<string, { order: number; sticker: string | null; at: string }>();
  for (const r of asc) {
    if (r.action === "factory.task.start" && r.task && cardTasks.has(r.task)) used.add(r);
    else if (r.action === "factory.qc.approve" && cardLots.has(String(r.extra.lot))) used.add(r);
    else if (r.action === "factory.dispatch.box" && Number(r.extra.order)) {
      on.set(boxOf(r), { order: Number(r.extra.order), sticker: r.extra.sticker ? String(r.extra.sticker) : null, at: r.at });
      used.add(r);
    } else if (r.action === "factory.dispatch.unbox") on.delete(boxOf(r));
  }

  const orders = new Map<number, HistoryOrder>();
  for (const [code, b] of [...on].sort((a, c) => a[1].at.localeCompare(c[1].at))) {
    const o = orders.get(b.order) ?? {
      order: b.order,
      from: b.at,
      at: b.at,
      transporter: f.orders.get(b.order)?.transporter ?? null,
      city: f.orders.get(b.order)?.city ?? null,
      boxes: [],
    };
    o.at = b.at;
    o.boxes.push({ code, sticker: b.sticker, at: b.at });
    orders.set(b.order, o);
  }

  return {
    made: made.reverse(),
    orders: [...orders.values()].sort((a, b) => b.at.localeCompare(a.at)),
    other: asc.filter((r) => !used.has(r) && historyKind(r.action) !== "in").reverse().map((r) => ({ at: r.at, kind: historyKind(r.action), text: r.text })),
  };
}
