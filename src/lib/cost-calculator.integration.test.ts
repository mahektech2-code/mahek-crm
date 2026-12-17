/**
 * HQ → COST CALCULATOR — against the database (PRD acceptance 1, 2, 5, 7, 13,
 * 14 and 15).
 *
 * The owner reads a product's real recipe, its configured SKUs only and the
 * latest rates; saves version 1 and then 2 of one calculation; a newer
 * purchase changes what a fresh load reads and never what a saved version
 * holds; a customer's rate comes from their last invoice before their price
 * list; and an HQ delegate who is not an admin is refused every call.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  costCalculationVersions,
  customers,
  erpOrders,
  erpProductPacking,
  erpPurchases,
  erpRawMaterials,
  erpRecipes,
  erpSuppliers,
  productFormulations,
  products,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { customerRates, loadProduct, openVersion, productOptions, saveVersion, type CostProduct, type SnapshotInput } from "@/lib/services/cost-calculator-service";
import { founderAccess } from "@/lib/command-centre/access";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function person(name: string, hq: "associate" | "manager" | "admin") {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${randomUUID().slice(0, 8)}@test.local`,
      phone: `98332${String(Math.floor(Math.random() * 1e5)).padStart(5, "0")}`,
      passwordHash: "x",
      role: hq === "admin" ? "manager" : hq,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u!.id, app: "founder", role: hq });
  return u!;
}

async function as(u: typeof users.$inferSelect) {
  const [fresh] = await db.select().from(users).where(eq(users.id, u.id));
  setTestUser(fresh!);
}

let serial = 1;
let pr = 1;
async function material(name: string, unit: "Kg" | "Litre" | "Unit", type = "Chemical", density: number | null = null) {
  const mid = id("rm");
  await db.insert(erpRawMaterials).values({ id: mid, serialNo: serial++, name, unit, materialType: type, density });
  return mid;
}
async function buy(materialId: string, ratePaise: number, date: string, unit: "Kg" | "Litre" | "Pcs" = "Litre", density: number | null = null) {
  const n = pr++;
  await db.insert(erpPurchases).values({ id: id("pur"), prNumber: n, purchaseDate: date, supplierId: "sup1", rawMaterialId: materialId, lotNo: `LOT${n}`, quantity: 100, unit, ratePaise, density, godownId: GODOWN, source: "manual" });
}

/** The desk's own snapshot, from a loaded product, untouched except where `edit` says. */
function snapshotOf(p: CostProduct, calculationId: string | null, edit?: (s: SnapshotInput) => void): SnapshotInput {
  const s: SnapshotInput = {
    calculationId,
    product: { formulationId: p.formulationId, name: p.name, category: p.category },
    customer: null,
    input: {
      lines: p.lines.map((l) => ({ materialId: l.materialId, name: l.name, unit: l.unit, density: l.density, erpQty: l.qty, erpRatePaise: l.ratePaise, simQty: l.qty, simRatePaise: l.ratePaise, added: false, removed: false })),
      skus: p.skus.map((k) => ({ skuId: k.skuId, name: k.name, litres: k.litres, erpContainerPaise: k.containerRatePaise, simContainerPaise: k.containerRatePaise, erpBoxPaise: k.boxPaise, simBoxPaise: k.boxPaise, sellPaise: 15000, qtyLitres: 100, selected: true, shown: true })),
      transportPaise: 0,
      overheadPaise: 0,
    },
    skuMeta: Object.fromEntries(p.skus.map((k) => [k.skuId, { packing: k.packing, containerName: k.containerName, containerMaterialId: k.containerMaterialId, rateSource: null }])),
    ratesAsOf: Object.fromEntries(p.lines.map((l) => [l.materialId, l.rateDate ? { date: l.rateDate, lotNo: l.lotNo } : null])),
    targets: { mode: "margin", value: 20 },
    view: "table",
  };
  edit?.(s);
  return s;
}

/* The godown the migrations seed. erp_godowns is never truncated here: the
   suites after this one (order products, drums) use these seeded rows. */
const GODOWN = "erpg_bhiwandi";

let xylene = "";
let tin = "";

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table cost_calculation_versions, cost_calculations, erp_orders, erp_product_packing, erp_recipes,
      erp_purchases, erp_raw_materials, erp_suppliers, products, product_formulations,
      customers, app_module_access, app_screen_access, app_access, notifications, sessions, audit_log, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  await db.insert(erpSuppliers).values({ id: "sup1", name: "Solvent House" });
  await db.insert(productFormulations).values({ id: "f73", name: "M73 PU Thinner", slug: "m73puthinner" });
  await db.insert(productFormulations).values({ id: "fno", name: "No recipe yet", slug: "norecipeyet" });

  xylene = await material("Mixed Xylene", "Litre");
  const ba = await material("Butyl Acetate", "Kg", "Chemical", 0.88);
  tin = await material("20 L tin (printed)", "Unit", "Can");
  const plastic = await material("20 L HDPE jerry can", "Unit", "Can");
  await db.insert(erpRecipes).values([
    { id: id("rcp"), formulationId: "f73", rawMaterialId: xylene, qtyPerBatch: 60 },
    { id: id("rcp"), formulationId: "f73", rawMaterialId: ba, qtyPerBatch: 35.2 }, // 40 L at 0.88
  ]);
  await buy(xylene, 9000, "2026-11-01");
  await buy(xylene, 10000, "2026-12-01"); // the latest: ₹100/L
  await buy(ba, 12320, "2026-12-01", "Kg", 0.88); // ₹123.20/kg → ₹108.42/L by purchaseFigures (rate × density)
  await buy(tin, 16500, "2026-12-02", "Pcs");
  await buy(plastic, 11800, "2026-12-02", "Pcs");

  await db.insert(products).values([
    { id: "sku-tin", name: "M73 PU Thinner 20 L Tin", formulationId: "f73", millilitresPerCan: 20000, cansPerBox: 1 },
    { id: "sku-pl", name: "M73 PU Thinner 20 L Plastic", formulationId: "f73", millilitresPerCan: 20000, cansPerBox: 1 },
    { id: "sku-old", name: "M73 PU Thinner 10 L", formulationId: "f73", millilitresPerCan: 10000, cansPerBox: 1, active: false },
  ]);
  await db.insert(erpProductPacking).values([
    { productId: "sku-tin", canUseMaterialId: tin },
    { productId: "sku-pl", canUseMaterialId: plastic },
  ]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("the owner reads the real recipe, the configured SKUs only and the latest rates (acceptance 1, 2, 5)", async () => {
  await as(await person("Owner", "admin"));
  const opts = await productOptions();
  assert.deepEqual(opts.map((o) => o.id), ["f73"], "a product with no recipe is not offered");
  const p = (await loadProduct("f73"))!;
  assert.equal(p.lines.length, 2);
  assert.equal(p.lines.find((l) => l.materialId === xylene)!.ratePaise, 10000, "the latest purchase, not the earlier one");
  assert.deepEqual(p.skus.map((s) => s.skuId).sort(), ["sku-pl", "sku-tin"], "the inactive 10 L is absent; Tin and Plastic stay distinct");
  const t = p.skus.find((s) => s.skuId === "sku-tin")!;
  assert.equal(t.containerRatePaise, 16500, "the configured can's latest purchase, per piece");
  assert.equal(t.boxPaise, 0);
});

test("save makes version 1, then version 2; a saved version keeps its rates after a newer purchase (acceptance 13, 14)", async () => {
  await as(await person("Owner", "admin"));
  const p = (await loadProduct("f73"))!;
  const v1 = await saveVersion(snapshotOf(p, null));
  assert.equal(v1.version, 1);
  assert.match(v1.name, /^M73 PU Thinner — \d+ \w{3} \d{4} — Version 1$/);

  await buy(xylene, 12000, "2026-12-10"); // a newer purchase after the save
  const fresh = (await loadProduct("f73"))!;
  assert.equal(fresh.lines.find((l) => l.materialId === xylene)!.ratePaise, 12000, "a fresh load reads the new rate");
  const opened = (await openVersion(v1.id))!;
  const saved = opened.snapshot.input.lines.find((l) => l.materialId === xylene)!;
  assert.equal(saved.erpRatePaise, 10000, "the saved version still says ₹100");
  assert.equal(opened.nextVersion, 2);

  const v2 = await saveVersion(snapshotOf(p, v1.calculationId, (s) => (s.input.lines[0]!.simRatePaise = 11000)));
  assert.equal(v2.version, 2);
  assert.equal(v2.calculationId, v1.calculationId);
  const rows = await db.select().from(costCalculationVersions).where(eq(costCalculationVersions.calculationId, v1.calculationId));
  assert.equal(rows.length, 2, "version 1 is still there, unchanged");
  const first = rows.find((r) => r.version === 1)!;
  assert.equal((first.snapshot as { input: { lines: { simRatePaise: number }[] } }).input.lines[0]!.simRatePaise, 10000);
});

test("a save the engine refuses writes nothing (acceptance 4)", async () => {
  await as(await person("Owner", "admin"));
  const p = (await loadProduct("f73"))!;
  await assert.rejects(saveVersion(snapshotOf(p, null, (s) => s.input.lines.forEach((l) => (l.removed = true)))), /Not saved/);
  assert.equal((await db.select().from(costCalculationVersions)).length, 0);
});

test("a customer's rate: last invoice first, then nothing (acceptance 7)", async () => {
  await as(await person("Owner", "admin"));
  await db.insert(customers).values({ id: "c1", name: "Shree Ganesh Paints", phone: "9000000001", city: "Pune", kind: "customer" });
  await db.insert(erpOrders).values([
    { id: id("ord"), orderNo: 1, orderDate: "2026-11-01", godownId: GODOWN, billingCustomerId: "c1", deliveryCustomerId: "c1", skuId: "sku-tin", qtyCans: 5, ratePaise: 260000, tallyBillNo: "MMI/1" },
    { id: id("ord"), orderNo: 2, orderDate: "2026-12-01", godownId: GODOWN, billingCustomerId: "c1", deliveryCustomerId: "c1", skuId: "sku-tin", qtyCans: 5, ratePaise: 280000, discountBp: 500, tallyBillNo: "MMI/2" },
    { id: id("ord"), orderNo: 3, orderDate: "2026-12-05", godownId: GODOWN, billingCustomerId: "c1", deliveryCustomerId: "c1", skuId: "sku-tin", qtyCans: 5, ratePaise: 999900 }, // not billed: no Tally number
  ] as (typeof erpOrders.$inferInsert)[]);
  const rates = await customerRates("c1", ["sku-tin", "sku-pl"]);
  const t = rates.find((r) => r.skuId === "sku-tin")!;
  assert.equal(t.source, "invoice");
  assert.equal(t.ratePaise, (280000 * 0.95) / 20, "the latest billed line, less its discount, per litre");
  assert.deepEqual(rates.find((r) => r.skuId === "sku-pl"), { skuId: "sku-pl", ratePaise: null, source: "none" });
});

test("an HQ delegate who is not an admin is refused every call (acceptance 15)", async () => {
  const owner = await person("Owner", "admin");
  await as(owner);
  const product = (await loadProduct("f73"))!;
  const v1 = await saveVersion(snapshotOf(product, null));
  for (const level of ["manager", "associate"] as const) {
    await as(await person(`Delegate ${level}`, level));
    assert.equal((await founderAccess()).allowed.includes("costing"), false);
    await assert.rejects(productOptions(), /not part of your access/);
    await assert.rejects(loadProduct("f73"), /not part of your access/);
    await assert.rejects(openVersion(v1.id), /not part of your access/);
    await assert.rejects(customerRates("c1", ["sku-tin"]), /not part of your access/);
    await assert.rejects(saveVersion(snapshotOf(product, null)), /not part of your access/);
  }
  assert.equal((await db.select().from(costCalculationVersions)).length, 1, "nothing was saved by a delegate");
});
