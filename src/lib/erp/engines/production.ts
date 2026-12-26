/* ---------------------------------------------------------------------------
 * Production and re-order arithmetic (spec §7–§10), PURE: the form previews
 * it, the server stores it and every report reads it through these functions,
 * so the three can never disagree.
 *
 * Money is paise; quantities are litres, cans or boxes as the stage says.
 * ------------------------------------------------------------------------- */

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/* ================================================================== SFG */

/** A batch line's consumption of its raw-material lot: batches × quantity per batch. */
export function sfgTotalUse(batches: number, qtyPerBatch: number): number {
  return r3(batches * qtyPerBatch);
}

/** What a batch line puts into SFG stock: its consumption less what was lost (spec §7.1). */
export function sfgYield(totalUse: number, litresAdjusted: number): number {
  return r3(totalUse - (litresAdjusted || 0));
}

/** The SFG lot code: the batch's first line names it, SFG No & its raw-material lot. */
export function sfgLotCode(sfgNo: number, firstRmLot: string): string {
  return `${sfgNo}${firstRmLot}`;
}

/**
 * The SFG rate of a lot: Σ purchase costing ÷ Σ consumption over its lines.
 * Null where a line's raw-material rate is unknown — a rate averaged over the
 * lines that happen to have one would be a lower number wearing the same name.
 */
export function sfgRate(lines: { totalUse: number; rmRatePaise: number | null }[]): number | null {
  let cost = 0;
  let use = 0;
  for (const l of lines) {
    if (l.rmRatePaise == null) return null;
    cost += l.rmRatePaise * l.totalUse;
    use += l.totalUse;
  }
  return use > 0 ? Math.round(cost / use) : null;
}

/* =================================================================== FG */

/** The FG lot code: "FG" & FG Num & the godown's first two letters, upper-cased. */
export function fgLotCode(fgNum: number, godownName: string): string {
  return `FG${fgNum}${godownName.slice(0, 2).toUpperCase()}`;
}

/** The packing-batch number: "FP" & Batch Serial & the godown's first two letters. */
export function packBatchNo(serial: number, godownName: string): string {
  return `FP${serial}${godownName.slice(0, 2).toUpperCase()}`;
}

export type FillFigures = {
  useLitres: number;
  /** What the fill puts into FG stock: net of cans lost (spec §14 A-12). */
  cansAvailable: number;
  costingPaise: number | null;
  /** Per can for a can, per litre otherwise (spec §8.2). */
  ratePaise: number | null;
  rateBasis: "can" | "litre";
};

export function fillFigures(p: {
  canSize: number;
  cans: number;
  canAdjusted: number;
  packingType: string;
  sfgRatePaise: number | null;
  /** The can or drum item's price; a Naket fill costs no packing. */
  packingRatePaise: number | null;
}): FillFigures {
  const useLitres = r3(p.canSize * p.cans);
  const cansAvailable = p.cans - (p.canAdjusted || 0);
  const packing = p.packingType === "Naket" ? 0 : p.packingRatePaise;
  const costingPaise = p.sfgRatePaise == null || packing == null ? null : Math.round(p.sfgRatePaise * useLitres + p.cans * packing);
  const rateBasis = p.packingType === "Can" ? "can" : "litre";
  const ratePaise =
    costingPaise == null ? null : rateBasis === "can" ? (p.cans > 0 ? Math.round(costingPaise / p.cans) : null) : useLitres > 0 ? Math.round(costingPaise / useLitres) : null;
  return { useLitres, cansAvailable, costingPaise, ratePaise, rateBasis };
}

/**
 * Why a fill cannot be saved, in the source's words — one message per failed
 * check (spec §14 A-11), or null.
 */
export function fillRefusal(p: { useLitres: number; sfgAvailable: number; cans: number; packingAvailable: number | null; packingType: string }): string | null {
  if (!(p.cans > 0)) return "Cans must be above 0.";
  if (!(p.sfgAvailable > 0) || p.useLitres > p.sfgAvailable + 1e-9) return "There is not enough SFG in this lot.";
  if (p.packingType !== "Naket") {
    if (p.packingAvailable == null || p.packingAvailable <= 0) return "No packing of this kind is available here.";
    /* One empty can (or drum) a can filled: having some is not having enough,
       and a fill past the stock drove the can item below zero. */
    if (p.cans > p.packingAvailable + 1e-9) return `Only ${Math.floor(p.packingAvailable + 1e-9)} of this packing ${p.packingAvailable === 1 ? "is" : "are"} available here; ${p.cans} needed.`;
  }
  return null;
}

/**
 * What is left at the bottom of an SFG tank after a filling, to write off:
 * more than nothing but less than `residue` litres cannot fill a can, and
 * kept as stock it sat on the floor's list as a lot nobody could use. Null
 * when there is nothing to write off — an empty lot, a lot still worth
 * filling from, or the setting at 0. Rounded to the millilitre so the
 * write-off leaves the lot at exactly zero rather than a float's dust.
 */
export function sfgResidue(left: number, residue: number): number | null {
  const l = Math.round(left * 1000) / 1000;
  return residue > 0 && l > 0 && l < residue ? l : null;
}

/* ============================================================== packing */

export type PackLine = { id: string; cans: number };

export type BatchState = {
  totalCans: number;
  usedCans: number;
  remaining: number;
  complete: boolean;
};

/** Where a packing batch stands: every line draws cans towards boxes × cans per box. */
export function batchState(boxes: number, cansPerBox: number, lines: PackLine[]): BatchState {
  const totalCans = boxes * cansPerBox;
  const usedCans = lines.reduce((a, l) => a + l.cans, 0);
  return { totalCans, usedCans, remaining: totalCans - usedCans, complete: totalCans > 0 && usedCans === totalCans };
}

/** A can lot's cost before it is turned into a rate. `unknown` means some part of it has none. */
export type LotCost = { cost: number; cans: number; litres: number; basis: string; unknown: boolean };

/** One packing line, as far as a returned lot needs it: which can lot went into which batch. */
export type PackedFrom = { batchNo: string; finishedGoodId: string; fgLotCode: string; cans: number };

/**
 * The cost of cans that came back out of a packing batch. A goods return puts
 * them into can stock under the BATCH number, which no filling record carries,
 * so their cost is what went into that batch: each source lot's cost per can,
 * weighted by the cans drawn. The empty box is not part of it — repacking pays
 * for a new one, and an intact box never becomes cans.
 *
 * A source lot may itself have come back from an earlier batch, so this follows
 * the chain. A batch that matches nothing is left out, and one with a source of
 * unknown or zero cost is unknown: never read as free.
 */
export function returnedLotCosts(filled: Map<string, LotCost>, returned: string[], packed: PackedFrom[], extra: Map<string, number> = new Map()): Map<string, LotCost> {
  const lines = new Map<string, PackedFrom[]>();
  for (const l of packed) {
    const k = `${l.finishedGoodId}|${l.batchNo}`;
    const a = lines.get(k);
    if (a) a.push(l);
    else lines.set(k, [l]);
  }
  /* `extra` is paise added to a lot as a whole — its return transport — so whatever is packed out of it carries its share. */
  const out = new Map([...filled].map(([k, v]) => [k, extra.has(k) ? { ...v, cost: v.cost + extra.get(k)! } : v]));
  const seen = new Set<string>();
  const isReturned = new Set(returned);
  const resolve = (key: string): LotCost | undefined => {
    const have = out.get(key);
    if (have || seen.has(key) || !isReturned.has(key)) return have;
    seen.add(key);
    const from = lines.get(key);
    if (!from) return undefined;
    const sum: LotCost = { cost: 0, cans: 0, litres: 0, basis: "can", unknown: false };
    for (const l of from) {
      const src = resolve(`${l.finishedGoodId}|${l.fgLotCode}`);
      sum.cans += l.cans;
      if (!src || src.unknown || src.cans <= 0 || src.cost <= 0) {
        sum.unknown = true;
        continue;
      }
      sum.cost += (src.cost / src.cans) * l.cans;
      sum.litres += (src.litres / src.cans) * l.cans;
      sum.basis = src.basis;
    }
    sum.cost += extra.get(key) ?? 0;
    out.set(key, sum);
    return sum;
  };
  for (const key of returned) resolve(key);
  return out;
}

/** Empty boxes a batch consumes, and what they cost. */
export function boxFigures(boxes: number, emptyBoxesRequired: number, boxRatePaise: number | null) {
  const emptyBoxes = boxes * (emptyBoxesRequired || 0);
  return { emptyBoxes, boxAmountPaise: boxRatePaise == null ? null : Math.round(emptyBoxes * boxRatePaise) };
}

/**
 * Each line's packing costing: its cans at their FG lot's per-can rate, plus a
 * share of the batch's box amount by cans (spec §14 A-13) — so a two-line
 * batch pays for its boxes once, not twice.
 */
export function packCosting(
  lines: { id: string; cans: number; fgRatePaise: number | null }[],
  boxAmountPaise: number | null,
): Map<string, number | null> {
  const total = lines.reduce((a, l) => a + l.cans, 0);
  const out = new Map<string, number | null>();
  for (const l of lines) {
    if (l.fgRatePaise == null || boxAmountPaise == null || total <= 0) out.set(l.id, null);
    else out.set(l.id, Math.round(l.fgRatePaise * l.cans + (boxAmountPaise * l.cans) / total));
  }
  return out;
}

/* =============================================================== levels */

/**
 * "Of minimum" of a raw-material level: available ÷ minimum × 100, the same
 * reading finished goods use, so 100 means exactly at the minimum on both.
 */
export function rmReorderPercent(available: number | null, min: number): number | null {
  return available == null ? null : fgReorderPercent(available, min);
}

/** What to buy to reach the maximum; blank when already at or above it. */
export function rmRequired(available: number | null, max: number): number | null {
  if (available == null) return null;
  const need = r3(max - available);
  return need > 0 ? need : null;
}

/** "Of minimum" of a finished-goods level: available ÷ minimum × 100. */
export function fgReorderPercent(available: number, min: number): number | null {
  return min > 0 ? Math.round((available / min) * 1000) / 10 : null;
}

/* ============================================================ suggestions */

export type LevelSuggestion = { min: number; max: number; perDay: number; recentPerDay: number; basis: string; swing: string | null };

/**
 * AI-7's suggested level, DETERMINISTIC: average daily use over the look-back,
 * times the cover days, rounded up to whole units. Where the last 30 days run
 * at under half or over one and a half times the look-back rate it says so,
 * because a level set from a slack quarter runs out in a busy month.
 */
export function suggestLevel(p: { used: number; lookbackDays: number; recentUsed: number; recentDays: number; minCover: number; maxCover: number; unit: string }): LevelSuggestion | null {
  if (p.used <= 0 || p.lookbackDays <= 0) return null;
  const perDay = p.used / p.lookbackDays;
  const recentPerDay = p.recentDays > 0 ? p.recentUsed / p.recentDays : perDay;
  const round = (v: number) => Math.round(v * 10) / 10;
  const ratio = perDay > 0 ? recentPerDay / perDay : 1;
  const swing = ratio > 1.5 ? `The last ${p.recentDays} days ran at ${round(recentPerDay)} ${p.unit}/day, well above the ${p.lookbackDays}-day average.` : ratio < 0.5 ? `The last ${p.recentDays} days ran at ${round(recentPerDay)} ${p.unit}/day, well below the ${p.lookbackDays}-day average.` : null;
  return {
    min: Math.ceil(perDay * p.minCover),
    max: Math.ceil(perDay * p.maxCover),
    perDay: round(perDay),
    recentPerDay: round(recentPerDay),
    basis: `Used ${round(perDay)} ${p.unit}/day over ${p.lookbackDays} days; ${p.minCover}–${p.maxCover} days' cover.`,
    swing,
  };
}
