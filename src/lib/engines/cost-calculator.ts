/* ---------------------------------------------------------------------------
 * THE OWNER'S COST CALCULATOR — the arithmetic, PURE.
 *
 * HQ → Cost calculator simulates a product's cost and price without touching
 * a single ERP record (PRD "Mahek ONE — Cost Calculator", 14 Dec 2026). The
 * same function adds up the screen as somebody types, re-adds it on the server
 * when a version is saved, and re-adds it when a saved version is opened — so
 * the three can never disagree, and a saved version's outputs are always the
 * outputs of its own saved inputs.
 *
 * Money is paise. Per-litre figures stay unrounded floats all the way through
 * and are rounded only on the way to the screen (`lib/format.ts`).
 *
 * THE RECIPE BASIS IS THE ERP'S, NOT A PERCENTAGE. `erp_recipes` holds what
 * one BATCH takes of each raw material, in that material's own unit — Kg,
 * Litre or Unit. So the BOM cost per litre is the batch's cost over the
 * batch's litres:
 *
 *   litres(line) = qty            for a Litre line
 *                = qty ÷ density  for a Kg line (no density: it cannot be costed)
 *                = 0              for a Unit line (a piece adds cost, not volume)
 *   cost(line)   = litres × ₹/L   (Kg and Litre — the purchase's litre rate)
 *                = qty × ₹/unit   (Unit)
 *   BOM ₹/L      = Σ cost ÷ Σ litres
 *
 * which IS the PRD's illustrative "Σ share% × rate" for a recipe whose lines
 * happen to add to 100 litres. Nothing represents a process loss or yield in
 * the ERP today, so none is applied.
 * ------------------------------------------------------------------------- */

export type RecipeUnit = "Kg" | "Litre" | "Unit";

export type RecipeLine = {
  materialId: string;
  name: string;
  unit: RecipeUnit;
  /** Kg per litre, from the Raw Material master. Needed only on a Kg line. */
  density: number | null;
  /** What the ERP recipe says one batch takes. Null on a line the simulation added. */
  erpQty: number | null;
  /** The latest valid purchase's ₹/L (₹/unit on a Unit line), in paise. Null: never bought. */
  erpRatePaise: number | null;
  simQty: number | null;
  simRatePaise: number | null;
  /** Not in the ERP recipe — picked from the Raw Material master for this simulation. */
  added: boolean;
  /** In the ERP recipe, left out of this simulation. */
  removed: boolean;
};

export type SkuInput = {
  skuId: string;
  name: string;
  /** Litres in one container. */
  litres: number;
  /** The combined container (can, tin, jerry can, drum) — cap and label included. Paise per pack. */
  erpContainerPaise: number | null;
  simContainerPaise: number | null;
  /** The outer box's share, per container. Paise. */
  erpBoxPaise: number;
  simBoxPaise: number | null;
  /** ₹/L ex-GST, ex-freight, in paise. Null is BLANK, never zero. */
  sellPaise: number | null;
  /** Litres in the enquiry. */
  qtyLitres: number | null;
  /** In the profit table and the order. */
  selected: boolean;
  /** On the customer share sheet. */
  shown: boolean;
};

export type CalcInput = {
  lines: RecipeLine[];
  skus: SkuInput[];
  transportPaise: number | null;
  overheadPaise: number | null;
};

export type MarginBands = {
  healthyAtOrAbove: number;
  fairAtOrAbove: number;
  thinAtOrAbove: number;
  /** The floor a price must not fall below (12% when this shipped). */
  floorPercent: number;
};

export type Band = "healthy" | "fair" | "thin" | "loss" | "none";

export type Bom = {
  /** Litres in the batch. */
  litres: number;
  /** Paise per litre; null where the batch cannot be costed. */
  perLitrePaise: number | null;
  /** Why it cannot, in words — one per line at fault. */
  gaps: string[];
};

export type SkuResult = {
  skuId: string;
  name: string;
  litres: number;
  packErpPaise: number | null;
  packSimPaise: number | null;
  totalErpPaise: number | null;
  totalSimPaise: number | null;
  /** Total simulated − total ERP, per litre. */
  changePaise: number | null;
  changePercent: number | null;
  sellPaise: number | null;
  contributionPaise: number | null;
  marginPercent: number | null;
  band: Band;
  /** The price that restores the floor margin, where the current price falls below it. */
  floorPricePaise: number | null;
  belowFloor: boolean;
  qtyLitres: number;
};

export type OrderTotals = {
  litres: number;
  salesPaise: number;
  costPaise: number;
  contributionPaise: number;
  marginPercent: number | null;
  /** SKUs with a quantity and no selling price — the totals leave them out of sales and contribution. */
  unpriced: string[];
};

export type Calculation = {
  bomErp: Bom;
  bomSim: Bom;
  bomChangePaise: number | null;
  bomChangePercent: number | null;
  skus: SkuResult[];
  order: OrderTotals;
  /** Empty: it can be saved. */
  problems: string[];
};

const finite = (n: number | null | undefined): n is number => n != null && Number.isFinite(n);

/** The litres a quantity of a line is, or null where it cannot be said (Kg with no density). */
export function lineLitres(unit: RecipeUnit, qty: number, density: number | null): number | null {
  if (unit === "Litre") return qty;
  if (unit === "Unit") return 0;
  return finite(density) && density > 0 ? qty / density : null;
}

export function bomCost(lines: RecipeLine[], side: "erp" | "sim"): Bom {
  let litres = 0;
  let cost = 0;
  const gaps: string[] = [];
  for (const l of lines) {
    if (side === "erp" ? l.added : l.removed) continue;
    const qty = side === "erp" ? l.erpQty : l.simQty;
    const rate = side === "erp" ? l.erpRatePaise : l.simRatePaise;
    if (!finite(qty) || qty < 0) {
      gaps.push(`${l.name} has no quantity`);
      continue;
    }
    if (qty === 0) continue;
    const L = lineLitres(l.unit, qty, l.density);
    if (L == null) {
      gaps.push(`${l.name} is in kg with no density`);
      continue;
    }
    if (!finite(rate) || rate < 0) {
      gaps.push(side === "erp" ? `${l.name} has never been bought` : `${l.name} has no rate`);
      continue;
    }
    litres += L;
    cost += l.unit === "Unit" ? qty * rate : L * rate;
  }
  if (!(litres > 0) && !gaps.length) gaps.push("the recipe has no litres in it");
  return { litres, perLitrePaise: gaps.length || !(litres > 0) ? null : cost / litres, gaps };
}

/** Packing per litre: (container + outer box share) ÷ litres in the container. */
export function packPerLitre(containerPaise: number | null, boxPaise: number | null, litres: number): number | null {
  if (!finite(containerPaise) || !(litres > 0)) return null;
  return (containerPaise + (finite(boxPaise) ? boxPaise : 0)) / litres;
}

export function bandOf(marginPercent: number | null, b: MarginBands): Band {
  if (!finite(marginPercent)) return "none";
  if (marginPercent >= b.healthyAtOrAbove) return "healthy";
  if (marginPercent >= b.fairAtOrAbove) return "fair";
  if (marginPercent >= b.thinAtOrAbove) return "thin";
  return "loss";
}

/** The price that earns `marginPercent` on `costPaise`. Null for a margin of 100% or more, which no price earns. */
export function priceForMargin(costPaise: number | null, marginPercent: number): number | null {
  if (!finite(costPaise) || !finite(marginPercent) || marginPercent >= 100) return null;
  return costPaise / (1 - marginPercent / 100);
}

export function priceForProfit(costPaise: number | null, profitPaise: number): number | null {
  if (!finite(costPaise) || !finite(profitPaise)) return null;
  return costPaise + profitPaise;
}

export function marginOf(sellPaise: number | null, costPaise: number | null): number | null {
  if (!finite(sellPaise) || !finite(costPaise) || sellPaise <= 0) return null;
  return ((sellPaise - costPaise) / sellPaise) * 100;
}

export function calculate(input: CalcInput, bands: MarginBands): Calculation {
  const bomErp = bomCost(input.lines, "erp");
  const bomSim = bomCost(input.lines, "sim");
  const other = (finite(input.transportPaise) ? input.transportPaise : 0) + (finite(input.overheadPaise) ? input.overheadPaise : 0);
  const bomChangePaise = finite(bomErp.perLitrePaise) && finite(bomSim.perLitrePaise) ? bomSim.perLitrePaise - bomErp.perLitrePaise : null;
  const bomChangePercent = finite(bomChangePaise) && bomErp.perLitrePaise ? (bomChangePaise / bomErp.perLitrePaise) * 100 : null;

  const skus = input.skus.map((s): SkuResult => {
    const packErpPaise = packPerLitre(s.erpContainerPaise, s.erpBoxPaise, s.litres);
    const packSimPaise = packPerLitre(s.simContainerPaise, s.simBoxPaise, s.litres);
    const totalErpPaise = finite(bomErp.perLitrePaise) && finite(packErpPaise) ? bomErp.perLitrePaise + packErpPaise + other : null;
    const totalSimPaise = finite(bomSim.perLitrePaise) && finite(packSimPaise) ? bomSim.perLitrePaise + packSimPaise + other : null;
    const changePaise = finite(totalErpPaise) && finite(totalSimPaise) ? totalSimPaise - totalErpPaise : null;
    const sell = finite(s.sellPaise) && s.sellPaise > 0 ? s.sellPaise : null;
    const contributionPaise = sell != null && finite(totalSimPaise) ? sell - totalSimPaise : null;
    const marginPercent = marginOf(sell, totalSimPaise);
    const belowFloor = finite(marginPercent) && marginPercent < bands.floorPercent;
    return {
      skuId: s.skuId,
      name: s.name,
      litres: s.litres,
      packErpPaise,
      packSimPaise,
      totalErpPaise,
      totalSimPaise,
      changePaise,
      changePercent: finite(changePaise) && totalErpPaise ? (changePaise / totalErpPaise) * 100 : null,
      sellPaise: sell,
      contributionPaise,
      marginPercent,
      band: bandOf(marginPercent, bands),
      floorPricePaise: priceForMargin(totalSimPaise, bands.floorPercent),
      belowFloor,
      qtyLitres: s.selected && finite(s.qtyLitres) && s.qtyLitres > 0 ? s.qtyLitres : 0,
    };
  });

  const order = orderTotals(skus.filter((_, i) => input.skus[i]!.selected));
  return { bomErp, bomSim, bomChangePaise, bomChangePercent, skus, order, problems: problemsOf(input, bomSim) };
}

/**
 * The order's figures. A quantity changes how much, never how much a litre
 * costs: nothing here gives a bulk enquiry a lower cost per litre, because no
 * configured rule says by how much (PRD §11).
 */
export function orderTotals(rows: SkuResult[]): OrderTotals {
  const withQty = rows.filter((r) => r.qtyLitres > 0);
  const priced = withQty.filter((r) => r.sellPaise != null && finite(r.totalSimPaise));
  const salesPaise = priced.reduce((a, r) => a + r.qtyLitres * r.sellPaise!, 0);
  const pricedCost = priced.reduce((a, r) => a + r.qtyLitres * r.totalSimPaise!, 0);
  const costPaise = withQty.reduce((a, r) => a + r.qtyLitres * (r.totalSimPaise ?? 0), 0);
  const contributionPaise = salesPaise - pricedCost;
  return {
    litres: withQty.reduce((a, r) => a + r.qtyLitres, 0),
    salesPaise,
    costPaise,
    contributionPaise,
    marginPercent: salesPaise > 0 ? (contributionPaise / salesPaise) * 100 : null,
    unpriced: withQty.filter((r) => r.sellPaise == null).map((r) => r.name),
  };
}

/** What stops a save, in words. The ERP side is never at fault: it is what it is. */
export function problemsOf(input: CalcInput, bomSim: Bom): string[] {
  const out: string[] = [];
  const neg = (n: number | null) => n != null && (!Number.isFinite(n) || n < 0);
  for (const l of input.lines) {
    if (l.removed) continue;
    if (neg(l.simQty)) out.push(`${l.name}: a quantity cannot be negative`);
    if (neg(l.simRatePaise)) out.push(`${l.name}: a rate cannot be negative`);
  }
  for (const g of bomSim.gaps) out.push(`Recipe: ${g}`);
  for (const s of input.skus) {
    if (neg(s.simContainerPaise) || neg(s.simBoxPaise)) out.push(`${s.name}: a packing cost cannot be negative`);
    if (neg(s.sellPaise)) out.push(`${s.name}: a selling price cannot be negative`);
    if (neg(s.qtyLitres)) out.push(`${s.name}: a quantity cannot be negative`);
  }
  if (neg(input.transportPaise)) out.push("Transport cannot be negative");
  if (neg(input.overheadPaise)) out.push("Manufacturing overhead cannot be negative");
  if (!input.skus.some((s) => s.selected)) out.push("Tick at least one SKU");
  return out;
}

/* ------------------------------------------------- the advanced comparisons */

/** The price that keeps the ERP-cost ₹/L contribution after the simulated cost change. */
export function keepContributionPrice(r: SkuResult): number | null {
  if (r.sellPaise == null || !finite(r.totalErpPaise) || !finite(r.totalSimPaise)) return null;
  return r.totalSimPaise + (r.sellPaise - r.totalErpPaise);
}

/** The price that keeps the ERP-cost margin % after the simulated cost change. */
export function keepMarginPrice(r: SkuResult): number | null {
  const m = marginOf(r.sellPaise, r.totalErpPaise);
  return m == null ? null : priceForMargin(r.totalSimPaise, m);
}

/* ------------------------------------------------ a customer's selling rate */

/**
 * A billed ERP order line's rate as ₹/L ex-GST, ex-freight (PRD §9).
 *
 * An ERP line's rate is per CAN for a can or box line and per LITRE for a drum
 * (what `billFigures` multiplies it by); GST and the transport charge are
 * added on top of it, never inside it, so they need no taking out. The line's
 * own discount comes off, because it is what the customer actually pays.
 */
export function invoiceRatePerLitre(p: { ratePaise: number; discountBp: number | null; perLitreLine: boolean; litresPerCan: number }): number | null {
  if (!(p.ratePaise > 0)) return null;
  const net = p.ratePaise * (1 - (p.discountBp ?? 0) / 10000);
  if (p.perLitreLine) return net;
  return p.litresPerCan > 0 ? net / p.litresPerCan : null;
}

/* ---------------------------------------------------------------- the name */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "M73 PU Thinner — 14 Dec 2026 — Version 1". */
export function versionName(product: string, isoDay: string, version: number): string {
  const [y, m, d] = isoDay.split("-").map(Number);
  return `${product} — ${d} ${MONTHS[(m ?? 1) - 1]} ${y} — Version ${version}`;
}
