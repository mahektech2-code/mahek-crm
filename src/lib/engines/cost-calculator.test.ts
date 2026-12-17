import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bomCost,
  calculate,
  invoiceRatePerLitre,
  keepContributionPrice,
  keepMarginPrice,
  priceForMargin,
  priceForProfit,
  versionName,
  type CalcInput,
  type MarginBands,
  type RecipeLine,
  type SkuInput,
} from "./cost-calculator";

const BANDS: MarginBands = { healthyAtOrAbove: 20, fairAtOrAbove: 12, thinAtOrAbove: 8, floorPercent: 12 };

const line = (o: Partial<RecipeLine> & Pick<RecipeLine, "materialId" | "name">): RecipeLine => ({
  unit: "Litre",
  density: null,
  erpQty: 0,
  erpRatePaise: 0,
  simQty: o.erpQty ?? 0,
  simRatePaise: o.erpRatePaise ?? 0,
  added: false,
  removed: false,
  ...o,
});

const sku = (o: Partial<SkuInput> & Pick<SkuInput, "skuId" | "name" | "litres">): SkuInput => ({
  erpContainerPaise: 0,
  simContainerPaise: o.erpContainerPaise ?? 0,
  erpBoxPaise: 0,
  simBoxPaise: o.erpBoxPaise ?? 0,
  sellPaise: null,
  qtyLitres: null,
  selected: true,
  shown: true,
  ...o,
});

/* 60 L of xylene at ₹100/L and 40 L of toluene at ₹90/L: ₹96/L. */
const recipe = (): RecipeLine[] => [
  line({ materialId: "x", name: "Mixed Xylene", erpQty: 60, erpRatePaise: 10000 }),
  line({ materialId: "t", name: "Toluene", erpQty: 40, erpRatePaise: 9000 }),
];

const input = (o: Partial<CalcInput> = {}): CalcInput => ({
  lines: recipe(),
  skus: [
    sku({ skuId: "tin20", name: "20 L Tin", litres: 20, erpContainerPaise: 16000, sellPaise: 13000 }),
    sku({ skuId: "pl20", name: "20 L Plastic", litres: 20, erpContainerPaise: 12000, sellPaise: 13000 }),
  ],
  transportPaise: 0,
  overheadPaise: 0,
  ...o,
});

test("a litre recipe costs its litre-weighted average", () => {
  const b = bomCost(recipe(), "erp");
  assert.equal(b.litres, 100);
  assert.equal(b.perLitrePaise, 9600);
});

test("a kg line becomes litres by density, and is costed at its litre rate", () => {
  /* 44 kg at density 0.88 is 50 L; at ₹140/L that is ₹7,000 over 50 L. With 50 L of a ₹100/L solvent: ₹120/L. */
  const b = bomCost([line({ materialId: "ba", name: "Butyl Acetate", unit: "Kg", density: 0.88, erpQty: 44, erpRatePaise: 14000 }), line({ materialId: "s", name: "S", erpQty: 50, erpRatePaise: 10000 })], "erp");
  assert.ok(Math.abs(b.litres - 100) < 1e-9);
  assert.ok(Math.abs(b.perLitrePaise! - 12000) < 1e-6);
});

test("a kg line without a density cannot be costed, and says so", () => {
  const b = bomCost([line({ materialId: "ba", name: "Butyl Acetate", unit: "Kg", density: null, erpQty: 44, erpRatePaise: 14000 })], "erp");
  assert.equal(b.perLitrePaise, null);
  assert.deepEqual(b.gaps, ["Butyl Acetate is in kg with no density"]);
});

test("changing a raw-material rate moves BOM, every SKU's total, the change and the margin (acceptance 3)", () => {
  const base = calculate(input(), BANDS);
  const lines = recipe();
  lines[0]!.simRatePaise = 11000; // xylene ₹100 → ₹110
  const c = calculate(input({ lines }), BANDS);
  assert.equal(c.bomSim.perLitrePaise, 10200);
  assert.equal(c.bomChangePaise, 600);
  for (const [i, r] of c.skus.entries()) {
    assert.equal(r.changePaise, 600);
    assert.ok(r.marginPercent! < base.skus[i]!.marginPercent!);
  }
});

test("adding and removing lines changes only the simulation (acceptance 4)", () => {
  const lines = [...recipe(), line({ materialId: "m", name: "Methanol", erpQty: null, erpRatePaise: 4000, simQty: 20, simRatePaise: 4000, added: true })];
  lines[1]!.removed = true;
  const c = calculate(input({ lines }), BANDS);
  assert.equal(c.bomErp.perLitrePaise, 9600, "the ERP side ignores the added line and keeps the removed one");
  /* 60 L × ₹100 + 20 L × ₹40 over 80 L = ₹85. */
  assert.equal(c.bomSim.perLitrePaise, 8500);
});

test("a simulated recipe with nothing in it refuses to save", () => {
  const lines = recipe().map((l) => ({ ...l, removed: true }));
  const c = calculate(input({ lines }), BANDS);
  assert.ok(c.problems.some((p) => p.includes("no litres")));
});

test("negative inputs refuse to save", () => {
  const lines = recipe();
  lines[0]!.simRatePaise = -1;
  const c = calculate(input({ lines, transportPaise: -5 }), BANDS);
  assert.ok(c.problems.includes("Mixed Xylene: a rate cannot be negative"));
  assert.ok(c.problems.includes("Transport cannot be negative"));
});

test("packing is container plus box, per litre, never a separate cap or label (acceptance 5)", () => {
  const c = calculate(input({ skus: [sku({ skuId: "t1", name: "1 L Tin", litres: 1, erpContainerPaise: 1400, erpBoxPaise: 350 })] }), BANDS);
  assert.equal(c.skus[0]!.packErpPaise, 1750);
  assert.equal(c.skus[0]!.totalErpPaise, 9600 + 1750);
});

test("contribution and margin, and a missing price stays blank (PRD §7)", () => {
  const c = calculate(input(), BANDS);
  const tin = c.skus[0]!;
  assert.equal(tin.totalSimPaise, 9600 + 800);
  assert.equal(tin.contributionPaise, 13000 - 10400);
  assert.ok(Math.abs(tin.marginPercent! - 20) < 1e-9);
  assert.equal(tin.band, "healthy");
  const blank = calculate(input({ skus: [sku({ skuId: "b", name: "B", litres: 20, erpContainerPaise: 0, sellPaise: null })] }), BANDS).skus[0]!;
  assert.equal(blank.contributionPaise, null);
  assert.equal(blank.marginPercent, null);
  assert.equal(blank.band, "none");
});

test("under the 12% floor it flags and names the floor price (acceptance 8)", () => {
  const c = calculate(input({ skus: [sku({ skuId: "t", name: "T", litres: 20, erpContainerPaise: 16000, sellPaise: 11000 })] }), BANDS);
  const r = c.skus[0]!;
  assert.equal(r.belowFloor, true);
  assert.ok(Math.abs(r.floorPricePaise! - 10400 / 0.88) < 1e-6);
});

test("target margin and target profit suggest the right price (acceptance 9)", () => {
  assert.equal(priceForMargin(8000, 20), 10000);
  assert.equal(priceForMargin(8000, 100), null);
  assert.equal(priceForProfit(8000, 1500), 9500);
});

test("advanced comparisons keep the old contribution or the old margin", () => {
  const lines = recipe();
  lines[0]!.simRatePaise = 11000;
  const r = calculate(input({ lines }), BANDS).skus[0]!; // ERP total 10400, sim 11000, sell 13000
  assert.equal(keepContributionPrice(r), 11000 + 2600);
  assert.ok(Math.abs(keepMarginPrice(r)! - 11000 / 0.8) < 1e-6);
});

test("the order reconciles, and quantity never lowers the cost per litre (acceptance 12)", () => {
  const skus = [
    sku({ skuId: "a", name: "A", litres: 20, erpContainerPaise: 16000, sellPaise: 13000, qtyLitres: 1000 }),
    sku({ skuId: "b", name: "B", litres: 20, erpContainerPaise: 12000, sellPaise: null, qtyLitres: 10 }),
    sku({ skuId: "c", name: "C", litres: 20, erpContainerPaise: 12000, sellPaise: 13000, qtyLitres: 500, selected: false }),
  ];
  const c = calculate(input({ skus }), BANDS);
  assert.equal(c.order.litres, 1010);
  assert.equal(c.order.salesPaise, 1000 * 13000);
  assert.equal(c.order.contributionPaise, 1000 * (13000 - 10400));
  assert.ok(Math.abs(c.order.marginPercent! - 20) < 1e-9);
  assert.deepEqual(c.order.unpriced, ["B"], "a positive quantity with no price marks the order incomplete");
  const small = calculate(input({ skus: [sku({ ...skus[0]!, qtyLitres: 10 })] }), BANDS);
  assert.equal(small.skus[0]!.totalSimPaise, c.skus[0]!.totalSimPaise);
});

test("an invoice rate becomes ₹/L ex-GST after its discount", () => {
  assert.equal(invoiceRatePerLitre({ ratePaise: 300000, discountBp: 1000, perLitreLine: false, litresPerCan: 20 }), 13500);
  assert.equal(invoiceRatePerLitre({ ratePaise: 9800, discountBp: null, perLitreLine: true, litresPerCan: 210 }), 9800);
  assert.equal(invoiceRatePerLitre({ ratePaise: 0, discountBp: null, perLitreLine: false, litresPerCan: 1 }), null);
});

test("the automatic name", () => {
  assert.equal(versionName("M73 PU Thinner", "2026-12-14", 1), "M73 PU Thinner — 14 Dec 2026 — Version 1");
});
