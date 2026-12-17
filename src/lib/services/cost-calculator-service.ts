import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, costCalculations, costCalculationVersions, customers, productFormulations } from "@/db/schema";
import { requireSection } from "@/lib/command-centre/access";
import { marginRules } from "@/lib/services/margin-service";
import { searchCustomers, shopRates } from "@/lib/services/price-list-service";
import { perLitrePaise } from "@/lib/engines/price-math";
import { purchaseFigures } from "@/lib/erp/engines/purchase";
import { orderType } from "@/lib/erp/engines/sales";
import { today } from "@/lib/recompute";
import { APP_TIMEZONE } from "@/lib/business-date";
import {
  calculate,
  invoiceRatePerLitre,
  versionName,
  type CalcInput,
  type Calculation,
  type MarginBands,
  type RecipeUnit,
} from "@/lib/engines/cost-calculator";

/* ---------------------------------------------------------------------------
 * HQ → COST CALCULATOR — the reads and the one write.
 *
 * READ-ONLY on the ERP. Every source is read where the ERP keeps it:
 *
 *   product         product_formulations with a live recipe (the SFG product)
 *   recipe          erp_recipes, retired_at null — qty per batch, material's unit
 *   raw-material ₹  the LATEST erp_purchases row with a rate for that item id,
 *                   by purchase date then PR number; its litre rate through
 *                   `purchaseFigures`, which is what the purchase screen shows.
 *                   (A purchase has no cancelled or rejected status in the ERP;
 *                   a rate of zero or none is not a valid rate and is skipped.)
 *   SKUs            products, active, filed under the formulation directly or
 *                   through its finished good — the Admin Console's SKUs. Only
 *                   these; a pack nobody configured never appears.
 *   container ₹     the latest purchase of the SKU's configured can/drum item
 *                   (erp_product_packing.can_use_material_id), per piece
 *   outer box       erp_product_packing.box_rate_paise × empty boxes ÷ cans a box
 *   customer ₹      the latest BILLED erp_orders line for that customer and SKU
 *                   (a Tally bill number, not cancelled), else their price list
 *                   (`shopRates`), else blank
 *
 * The ONLY write is a version in cost_calculation_versions. Every entry point
 * asks `requireSection("costing")`, which only an HQ admin passes, so a server
 * action posted by anybody else is refused before it reads a single cost.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

export async function requireCostCalculator() {
  return requireSection("costing");
}

/* ------------------------------------------------------------- the shapes */

export type ProductOption = { id: string; name: string; category: string | null };

export type CostLineSource = {
  materialId: string;
  name: string;
  unit: RecipeUnit;
  density: number | null;
  qty: number;
  ratePaise: number | null;
  rateDate: string | null;
  lotNo: string | null;
};

export type CostSkuSource = {
  skuId: string;
  name: string;
  /** The brand it sells under — one formulation is often Mahek, Melody and Astar packs at once. */
  brand: string | null;
  litres: number;
  /** "12 cans a box", "Loose", "Drum". */
  packing: string;
  containerMaterialId: string | null;
  containerName: string | null;
  containerRatePaise: number | null;
  containerRateDate: string | null;
  /** The outer box's share per container, paise. */
  boxPaise: number;
};

export type MaterialOption = { materialId: string; name: string; unit: RecipeUnit; density: number | null; ratePaise: number | null };

export type CostProduct = {
  formulationId: string;
  name: string;
  category: string | null;
  lines: CostLineSource[];
  skus: CostSkuSource[];
  materials: MaterialOption[];
};

export type RateSource = "invoice" | "list" | "none";
export type CustomerRate = { skuId: string; ratePaise: number | null; source: RateSource };

export type HistoryRow = {
  id: string;
  calculationId: string;
  version: number;
  name: string;
  productName: string;
  formulationId: string;
  customerName: string | null;
  orderMarginPercent: number | null;
  /** The working day it was saved on, in the app's zone. */
  createdAt: string;
  createdBy: string;
};

/* -------------------------------------------------------------- reading */

export async function productOptions(): Promise<ProductOption[]> {
  await requireCostCalculator();
  const rows = await db.execute<{ id: string; name: string; category: string | null }>(sql`
    select f.id, f.name, c.name as category
      from product_formulations f
      left join product_categories c on c.id = f.category_id
     where f.active
       and exists (select 1 from erp_recipes r where r.formulation_id = f.id and r.retired_at is null)
     order by f.name
  `);
  return [...rows];
}

type RateRow = { material_id: string; rate: string | number; unit: string; density: string | number | null; purchase_date: string; lot_no: string };

/** The latest valid purchase of each item: its rate per litre (Kg, Litre) or per piece (Pcs). */
async function latestRates(materialIds: string[]): Promise<Map<string, { ratePaise: number; date: string; lotNo: string }>> {
  if (!materialIds.length) return new Map();
  const rows = await db.execute<RateRow>(sql`
    select distinct on (p.raw_material_id)
           p.raw_material_id as material_id, p.rate_paise as rate, p.unit, p.density,
           to_char(p.purchase_date, 'YYYY-MM-DD') as purchase_date, p.lot_no
      from erp_purchases p
     where p.raw_material_id in (${sql.join(materialIds.map((v) => sql`${v}`), sql`, `)})
       and p.rate_paise is not null and p.rate_paise > 0
     order by p.raw_material_id, p.purchase_date desc, p.pr_number desc, p.created_at desc
  `);
  const out = new Map<string, { ratePaise: number; date: string; lotNo: string }>();
  for (const r of rows) {
    const rate = Number(r.rate);
    const litre =
      r.unit === "Pcs"
        ? rate
        : purchaseFigures({ quantity: 0, unit: r.unit, ratePaise: rate, density: r.density == null ? null : Number(r.density), feedAdjustedLitre: 0, feedAdjustedAmountPaise: 0, gstBp: 0, drums: null }).literRatePaise;
    /* A kg purchase with no density has no litre rate: it is left out, not read as zero. */
    if (litre != null && litre > 0) out.set(r.material_id, { ratePaise: litre, date: r.purchase_date, lotNo: r.lot_no });
  }
  return out;
}

function unitOf(u: string): RecipeUnit {
  return u === "Kg" ? "Kg" : u === "Unit" ? "Unit" : "Litre";
}

export async function loadProduct(formulationId: string): Promise<CostProduct | null> {
  await requireCostCalculator();
  const [f] = await db.execute<{ id: string; name: string; category: string | null }>(sql`
    select f.id, f.name, c.name as category
      from product_formulations f left join product_categories c on c.id = f.category_id
     where f.id = ${formulationId}
  `);
  if (!f) return null;

  const [recipe, skus, materials] = await Promise.all([
    db.execute<{ material_id: string; name: string; unit: string; density: string | number | null; qty: string | number }>(sql`
      select r.raw_material_id as material_id, m.name, m.unit, m.density, r.qty_per_batch as qty
        from erp_recipes r join erp_raw_materials m on m.id = r.raw_material_id
       where r.formulation_id = ${formulationId} and r.retired_at is null
       order by r.qty_per_batch desc, m.name
    `),
    db.execute<{
      id: string; name: string; brand: string | null; ml: number; cans_per_box: number; packing: string | null;
      can_id: string | null; can_name: string | null; box_rate: string | number | null; empty_boxes: number | null; box_type: string | null;
    }>(sql`
      select p.id, p.name, b.name as brand, p.millilitres_per_can as ml, p.cans_per_box, p.packing,
             pk.can_use_material_id as can_id, cm.name as can_name, pk.box_rate_paise as box_rate,
             pk.empty_boxes_required as empty_boxes, pk.box_type
        from products p
        left join finished_goods fg on fg.id = p.finished_good_id
        left join product_brands b on b.id = p.brand_id
        left join erp_product_packing pk on pk.product_id = p.id
        left join erp_raw_materials cm on cm.id = pk.can_use_material_id
       where p.active and p.millilitres_per_can > 0
         and coalesce(p.formulation_id, fg.formulation_id) = ${formulationId}
       order by b.name nulls last, p.millilitres_per_can, p.name
    `),
    db.execute<{ id: string; name: string; unit: string; density: string | number | null }>(sql`
      select id, name, unit, density from erp_raw_materials
       where active and material_type = 'Chemical'
       order by name
    `),
  ]);

  const ids = [...new Set([...recipe.map((r) => r.material_id), ...skus.map((s) => s.can_id).filter((x): x is string => !!x), ...materials.map((m) => m.id)])];
  const rates = await latestRates(ids);

  return {
    formulationId: f.id,
    name: f.name,
    category: f.category,
    lines: recipe.map((r) => {
      const rate = rates.get(r.material_id);
      return {
        materialId: r.material_id,
        name: r.name,
        unit: unitOf(r.unit),
        density: r.density == null ? null : Number(r.density),
        qty: Number(r.qty),
        ratePaise: rate?.ratePaise ?? null,
        rateDate: rate?.date ?? null,
        lotNo: rate?.lotNo ?? null,
      };
    }),
    skus: skus.map((s) => {
      const can = s.can_id ? rates.get(s.can_id) : undefined;
      const perBox = Math.max(1, Number(s.cans_per_box) || 1);
      const boxes = Number(s.empty_boxes ?? 0);
      const type = orderType(s.box_type);
      return {
        skuId: s.id,
        name: s.name,
        brand: s.brand,
        litres: Number(s.ml) / 1000,
        packing: type === "Drum" ? "Drum" : perBox > 1 ? `${perBox} a box` : (s.packing?.trim() || "Loose"),
        containerMaterialId: s.can_id,
        containerName: s.can_name,
        containerRatePaise: can?.ratePaise ?? null,
        containerRateDate: can?.date ?? null,
        /* Whole paise, so the box is a figure somebody can type back unchanged. */
        boxPaise: s.box_rate != null && boxes > 0 ? Math.round((Number(s.box_rate) * boxes) / perBox) : 0,
      };
    }),
    materials: materials.map((m) => ({
      materialId: m.id,
      name: m.name,
      unit: unitOf(m.unit),
      density: m.density == null ? null : Number(m.density),
      ratePaise: rates.get(m.id)?.ratePaise ?? null,
    })),
  };
}

export async function costBands(): Promise<MarginBands> {
  const r = await marginRules();
  return { healthyAtOrAbove: r.healthyAtOrAbove, fairAtOrAbove: r.fairAtOrAbove, thinAtOrAbove: r.thinAtOrAbove, floorPercent: r.floorPercent };
}

export async function findCustomers(q: string) {
  await requireCostCalculator();
  return searchCustomers(q, 12);
}

/**
 * Each SKU's selling rate for one customer, by the PRD's priority: the latest
 * valid tax invoice, else their price list, else blank. Matched by ids only.
 */
export async function customerRates(customerId: string, skuIds: string[]): Promise<CustomerRate[]> {
  await requireCostCalculator();
  if (!skuIds.length) return [];
  const billed = await db.execute<{ sku_id: string; rate: string | number; discount_bp: number | null; box_type: string | null; ml: number }>(sql`
    select distinct on (o.sku_id) o.sku_id, o.rate_paise as rate, o.discount_bp, pk.box_type, p.millilitres_per_can as ml
      from erp_orders o
      join products p on p.id = o.sku_id
      left join erp_product_packing pk on pk.product_id = o.sku_id
     where o.billing_customer_id = ${customerId}
       and o.sku_id in (${sql.join(skuIds.map((v) => sql`${v}`), sql`, `)})
       and nullif(trim(o.tally_bill_no), '') is not null
       and o.status <> 'Cancel'
       and o.rate_paise > 0
     order by o.sku_id, coalesce(o.invoice_date, o.order_date) desc, o.order_no desc
  `);
  const fromBill = new Map<string, number>();
  for (const b of billed) {
    const r = invoiceRatePerLitre({ ratePaise: Number(b.rate), discountBp: b.discount_bp, perLitreLine: orderType(b.box_type) === "Drum", litresPerCan: Number(b.ml) / 1000 });
    if (r != null) fromBill.set(b.sku_id, r);
  }
  const rest = skuIds.filter((s) => !fromBill.has(s));
  const list = rest.length ? (await shopRates(customerId, rest, await today())).rates : {};
  const ml = rest.length
    ? new Map((await db.execute<{ id: string; ml: number }>(sql`select id, millilitres_per_can as ml from products where id in (${sql.join(rest.map((v) => sql`${v}`), sql`, `)})`)).map((r) => [r.id, Number(r.ml)]))
    : new Map<string, number>();
  return skuIds.map((skuId) => {
    const b = fromBill.get(skuId);
    if (b != null) return { skuId, ratePaise: b, source: "invoice" as const };
    const l = list[skuId];
    const perL = l && l.offered ? perLitrePaise(l.rateExGstPaise, ml.get(skuId) ?? null) : null;
    if (perL != null && perL > 0) return { skuId, ratePaise: perL, source: "list" as const };
    return { skuId, ratePaise: null, source: "none" as const };
  });
}

/* ------------------------------------------------------------ the snapshot */

const n = z.number().finite();
const nn = n.nullable();

export const snapshotInput = z.object({
  calculationId: z.string().min(1).nullable(),
  product: z.object({ formulationId: z.string().min(1), name: z.string().min(1), category: z.string().nullable() }),
  customer: z.object({ id: z.string().min(1), name: z.string().min(1) }).nullable(),
  input: z.object({
    lines: z
      .array(
        z.object({
          materialId: z.string().min(1),
          name: z.string().min(1),
          unit: z.enum(["Kg", "Litre", "Unit"]),
          density: nn,
          erpQty: nn,
          erpRatePaise: nn,
          simQty: nn,
          simRatePaise: nn,
          added: z.boolean(),
          removed: z.boolean(),
        }),
      )
      .min(1)
      .max(200),
    skus: z
      .array(
        z.object({
          skuId: z.string().min(1),
          name: z.string().min(1),
          litres: n.positive(),
          erpContainerPaise: nn,
          simContainerPaise: nn,
          erpBoxPaise: n,
          simBoxPaise: nn,
          sellPaise: nn,
          qtyLitres: nn,
          selected: z.boolean(),
          shown: z.boolean(),
        }),
      )
      .min(1)
      .max(100),
    transportPaise: nn,
    overheadPaise: nn,
  }),
  skuMeta: z.record(z.string(), z.object({ packing: z.string(), brand: z.string().nullable().optional(), containerName: z.string().nullable(), containerMaterialId: z.string().nullable(), rateSource: z.enum(["invoice", "list", "none", "manual"]).nullable() })),
  ratesAsOf: z.record(z.string(), z.object({ date: z.string(), lotNo: z.string().nullable() }).nullable()),
  targets: z.object({ mode: z.enum(["margin", "profit"]), value: nn }),
  view: z.enum(["table", "share"]),
});

export type SnapshotInput = z.infer<typeof snapshotInput>;
/** What is stored: what was sent, without the group id, and the engine's outputs from it. */
export type CostSnapshot = Omit<SnapshotInput, "calculationId"> & { v: 1; bands: MarginBands; outputs: Calculation };

/**
 * SAVE: the next version of a calculation, or Version 1 of a new one.
 *
 * The outputs are the server's, worked out from the inputs sent, never the
 * browser's — so what History shows is always what those inputs give. A
 * version is inserted, never updated; the group row is locked while the next
 * number is taken so two saves at once cannot both be Version 3.
 */
export async function saveVersion(raw: unknown): Promise<{ id: string; calculationId: string; version: number; name: string }> {
  const { user } = await requireCostCalculator();
  const parsed = snapshotInput.safeParse(raw);
  if (!parsed.success) throw new Error("That calculation could not be read — reload the page and try again.");
  const s = parsed.data;
  const bands = await costBands();
  const outputs = calculate(s.input as CalcInput, bands);
  if (s.targets.mode === "margin" && s.targets.value != null && (s.targets.value >= 100 || s.targets.value < 0)) {
    throw new Error("A target margin must be at least 0% and under 100%.");
  }
  if (outputs.problems.length) throw new Error(`Not saved: ${outputs.problems.join("; ")}.`);
  const [form] = await db.select({ id: productFormulations.id }).from(productFormulations).where(eq(productFormulations.id, s.product.formulationId));
  if (!form) throw new Error("That product is no longer in the product master.");
  if (s.customer) {
    const [c] = await db.select({ id: customers.id }).from(customers).where(eq(customers.id, s.customer.id));
    if (!c) throw new Error("That customer is no longer on the books.");
  }
  const day = await today();

  return db.transaction(async (tx) => {
    let calculationId = s.calculationId;
    let productName = s.product.name;
    if (calculationId) {
      const [g] = await tx.execute<{ id: string; formulation_id: string; product_name: string }>(sql`
        select id, formulation_id, product_name from cost_calculations where id = ${calculationId} for update
      `);
      if (!g) throw new Error("That calculation no longer exists.");
      if (g.formulation_id !== s.product.formulationId) throw new Error("A calculation stays on one product — start a new one for a different product.");
      productName = g.product_name;
    } else {
      calculationId = id("ccalc");
      await tx.insert(costCalculations).values({ id: calculationId, formulationId: s.product.formulationId, productName, createdById: user.id });
    }
    const [{ next }] = await tx.execute<{ next: number }>(sql`
      select coalesce(max(version), 0) + 1 as next from cost_calculation_versions where calculation_id = ${calculationId}
    `);
    const version = Number(next);
    const name = versionName(productName, day, version);
    const snapshot: CostSnapshot = { v: 1, product: s.product, customer: s.customer, input: s.input, skuMeta: s.skuMeta, ratesAsOf: s.ratesAsOf, targets: s.targets, view: s.view, bands, outputs };
    const vid = id("ccver");
    await tx.insert(costCalculationVersions).values({
      id: vid,
      calculationId,
      version,
      name,
      customerId: s.customer?.id ?? null,
      customerName: s.customer?.name ?? null,
      snapshot,
      orderMarginPercent: outputs.order.marginPercent,
      createdById: user.id,
    });
    await tx.insert(auditLog).values({ id: id("aud"), actorId: user.id, actorApp: "founder", action: "costcalc.save", entityType: "cost_calculation_version", entityId: vid, afterState: { name, calculationId, version } });
    return { id: vid, calculationId, version, name };
  });
}

export async function history(limit = 200): Promise<HistoryRow[]> {
  await requireCostCalculator();
  const rows = await db.execute<{
    id: string; calculation_id: string; version: number; name: string; product_name: string; formulation_id: string;
    customer_name: string | null; order_margin_percent: number | null; created_at: string; created_by: string | null;
  }>(sql`
    select v.id, v.calculation_id, v.version, v.name, c.product_name, c.formulation_id, v.customer_name,
           v.order_margin_percent, to_char(v.created_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD') as created_at,
           u.name as created_by
      from cost_calculation_versions v
      join cost_calculations c on c.id = v.calculation_id
      left join users u on u.id = v.created_by_id
     order by v.created_at desc
     limit ${limit}
  `);
  return rows.map((r) => ({
    id: r.id,
    calculationId: r.calculation_id,
    version: Number(r.version),
    name: r.name,
    productName: r.product_name,
    formulationId: r.formulation_id,
    customerName: r.customer_name,
    orderMarginPercent: r.order_margin_percent == null ? null : Number(r.order_margin_percent),
    createdAt: r.created_at,
    createdBy: r.created_by ?? "—",
  }));
}

/**
 * OPEN a saved version: its own inputs, exactly as saved — never refreshed
 * with today's purchase rates (PRD §12). Logged, because a confidential
 * calculation being read is worth knowing about.
 */
export async function openVersion(versionId: string): Promise<{ calculationId: string; version: number; nextVersion: number; name: string; snapshot: CostSnapshot } | null> {
  const { user } = await requireCostCalculator();
  const [v] = await db
    .select({ id: costCalculationVersions.id, calculationId: costCalculationVersions.calculationId, version: costCalculationVersions.version, name: costCalculationVersions.name, snapshot: costCalculationVersions.snapshot })
    .from(costCalculationVersions)
    .where(eq(costCalculationVersions.id, versionId));
  if (!v) return null;
  const [{ top }] = await db.execute<{ top: number }>(sql`select max(version) as top from cost_calculation_versions where calculation_id = ${v.calculationId}`);
  await db.insert(auditLog).values({ id: id("aud"), actorId: user.id, actorApp: "founder", action: "costcalc.open", entityType: "cost_calculation_version", entityId: v.id });
  return { calculationId: v.calculationId, version: v.version, nextVersion: Number(top) + 1, name: v.name, snapshot: v.snapshot as CostSnapshot };
}

/** Kept for tests and the integration journey: every version of one calculation, oldest first. */
export async function versionsOf(calculationId: string) {
  await requireCostCalculator();
  return db
    .select({ id: costCalculationVersions.id, version: costCalculationVersions.version, name: costCalculationVersions.name, snapshot: costCalculationVersions.snapshot })
    .from(costCalculationVersions)
    .where(and(eq(costCalculationVersions.calculationId, calculationId)))
    .orderBy(desc(costCalculationVersions.version));
}
