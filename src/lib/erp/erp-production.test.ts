/**
 * ERP phase 3 — SFG batches, FG filling, packing, transfers and re-order
 * levels, against a real database through the real handlers.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { refValues } from "@/lib/erp/refs";
import {
  appAccess,
  erpFgFills,
  erpFgEntries,
  erpFgLevels,
  erpPackEntries,
  erpPackLines,
  erpProductPacking,
  erpRecipes,
  erpRmLevels,
  erpSfgEntries,
  erpRawMaterials,
  erpSfgLines,
  erpSuppliers,
  finishedGoods,
  notifications,
  productBrands,
  productFormulations,
  products,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { approvedPoLine } from "@/lib/erp/po-fixture";
import { fgLots, packLots, rmLots, rmLotStock, sfgLots } from "@/lib/erp/stock";
import { runErpAlerts } from "@/lib/erp/alerts";
import { erpNavCounts } from "@/lib/erp/counts";
import "@/lib/erp/calcs";
import { runCalc } from "@/lib/erp/calc";
import { impactReport } from "@/lib/impact/registry";
import { IMPACT_FIELD, type ImpactReport } from "@/lib/impact/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = "2026-09-20";

async function makeUser(name: string, level: "associate" | "manager" | "admin") {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\s/g, ".")}@erp.test`,
      phone: testPhone(),
      passwordHash: "x",
      role: level,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "erp", role: level });
  return u;
}

async function as(u: typeof users.$inferSelect) {
  setTestUser(u);
  return erpContext();
}

const mod = (k: string) => {
  const m = screenModule(k);
  if (!m) throw new Error(`no module ${k}`);
  return m;
};

const fieldMsg = (r: { ok: boolean; fieldErrors?: { message: string }[]; error?: string }) =>
  r.ok ? "ok" : (r.fieldErrors?.[0]?.message ?? r.error ?? "?");

let admin: typeof users.$inferSelect;
let clerk: typeof users.$inferSelect;
const tag = randomUUID().slice(0, 6);
const SFG = `ERPT Thinner ${tag}`;
const FG = `ERPT Thinner 5 L ${tag}`;
const LOOSE = `ERPT Thinner ${tag} - 5 Liter (Loose)`;
const BOXED = `ERPT Thinner ${tag} - 5 Liter (4 Can/Box)`;
let fgId = "";

async function purchase(item: string, qty: string, unit: string, rate: string) {
  const ctx = await as(admin);
  const po = await approvedPoLine("Asian Solvents", item, Number(qty));
  const r = await mod("register").forms!.new(ctx, { date: TODAY, po: po.po, poLine: po.poLine, qty, unit, rate, gst: "18", company: "Mahek Marketing India", godown: "Bhiwandi" }, []);
  assert.ok(r.ok, JSON.stringify(r));
}

before(async () => {
  await db.execute(sql`
    truncate users, erp_raw_materials, erp_suppliers, erp_inward, erp_tests, erp_purchases, erp_rm_entries,
             erp_sfg_lines, erp_sfg_entries, erp_fg_fills, erp_fg_entries, erp_pack_lines, erp_pack_entries,
             erp_transfers, erp_rm_levels, erp_fg_levels, erp_requisitions, erp_user_powers, erp_godown_staff,
             erp_user_settings, erp_sfg_qc, erp_units, erp_unit_events, audit_log restart identity cascade`);
  await db.execute(sql`update erp_series set last = 0`);
  admin = await makeUser("Kavita Admin", "admin");
  clerk = await makeUser("Deepa Clerk", "associate");
  await db.insert(erpSuppliers).values({ id: "sup_a", name: "Asian Solvents", partyCode: "AS" });
  await db.insert(erpRawMaterials).values([
    { id: "rm_tol", serialNo: 1, name: "Toluene", code: "TOL", unit: "Litre", materialType: "Chemical", density: 0.87, testingList: [] },
    { id: "rm_can", serialNo: 2, name: "Tin can 5L", code: "CAN5", unit: "Unit", materialType: "Can", testingList: [], pricePaise: 3000 },
    { id: "rm_box", serialNo: 3, name: "Box6", code: "BX6", unit: "Unit", materialType: "Box", testingList: [], pricePaise: 2500 },
  ]);
  const fId = id("form");
  const bId = id("brand");
  fgId = id("fg");
  await db.insert(productFormulations).values({ id: fId, name: SFG, slug: `erpt-${tag}` });
  await db.insert(productBrands).values({ id: bId, name: `ERPT ${tag}`, slug: `erpt-b-${tag}`, formulationId: fId });
  await db.insert(finishedGoods).values({ id: fgId, name: FG, slug: `erpt-fg-${tag}`, brandId: bId, formulationId: fId, millilitres: 5000 });
  const looseId = id("sku");
  const boxedId = id("sku");
  await db.insert(products).values([
    { id: looseId, name: LOOSE, finishedGoodId: fgId, brandId: bId, formulationId: fId, millilitresPerCan: 5000, cansPerBox: 1 },
    { id: boxedId, name: BOXED, finishedGoodId: fgId, brandId: bId, formulationId: fId, millilitresPerCan: 5000, cansPerBox: 4 },
  ]);
  await db.insert(erpProductPacking).values([
    { productId: looseId, canUseMaterialId: "rm_can", emptyBoxesRequired: 0 },
    { productId: boxedId, canUseMaterialId: "rm_can", emptyBoxesRequired: 1, boxType: "Box6", boxRatePaise: 2500 },
  ]);
  await purchase("Toluene", "1000", "Litre", "100");
  await purchase("Tin can 5L", "100", "Pcs", "30");
  await purchase("Box6", "50", "Pcs", "25");
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("semi-finished", () => {
  test("two lines on one lot in one save cannot spend more than the lot holds (A-09)", async () => {
    const ctx = await as(admin);
    const r = await mod("sfgBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", product: SFG, batches: "2" }, [
      { item: "Toluene", lot: "ASTOL1", qty: "300" },
      { item: "Toluene", lot: "ASTOL1", qty: "300" },
    ]);
    assert.equal(fieldMsg(r), "There is not enough stock in this lot.");
    assert.equal((await db.select().from(erpSfgLines)).length, 0, "a refused batch writes nothing");
  });

  test("a batch consumes batches × quantity, and puts that less the loss into SFG stock", async () => {
    const ctx = await as(admin);
    const r = await mod("sfgBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", product: SFG, batches: "2" }, [{ item: "Toluene", lot: "ASTOL1", qty: "200", adjusted: "10" }]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), 600);
    const [lot] = await sfgLots();
    assert.equal(lot.lotCode, "1ASTOL1");
    assert.equal(lot.stock, 390);
    assert.equal(lot.ratePaise, 10000, "₹100 a litre in, ₹100 a litre out");
  });

  test("a cans item is never consumed by a batch", async () => {
    const ctx = await as(admin);
    const r = await mod("sfgBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", product: SFG, batches: "1" }, [{ item: "Tin can 5L", lot: "ASCAN52", qty: "1" }]);
    assert.ok(!r.ok);
  });
});

describe("filling", () => {
  test("an SFG lot is filled only once QC approves it, and only the QC approver decides", async () => {
    const base = { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "1" };
    assert.equal(fieldMsg(await mod("fgFill").forms!.new(await as(admin), base, [])), "SFG lot 1ASTOL1 is waiting for QC approval.");
    const form = await mod("fgFill").load(await as(admin));
    const lotField = form.spec.newForm!.header.find((f) => f.k === "sfgLot")!;
    assert.deepEqual(Object.values(lotField.optsBy!.map).flat(), [], "a lot waiting for QC is not offered");
    const [line] = await db.select().from(erpSfgLines);
    const refused = await mod("sfgBatches").actions!.qcApprove(await as(clerk), line.id, {});
    assert.equal(refused.ok, false, "a clerk without the QC power cannot approve");
    assert.equal(fieldMsg(await mod("sfgBatches").actions!.qcReject(await as(admin), line.id, {})), "Say why the lot failed QC");
    /* The bulk path: a clerk is refused and is not even offered it; a reject
       needs its reason; approving two lines of one batch decides its ONE lot. */
    assert.equal((await mod("sfgBatches").load(await as(clerk))).spec.bulk, undefined, "no bulk QC for somebody without the power");
    assert.ok((await mod("sfgBatches").load(await as(admin))).spec.bulk?.some((b) => b.id === "qcApprove"));
    assert.equal((await mod("sfgBatches").bulk!.qcApprove(await as(clerk), [line.id], {})).ok, false);
    assert.equal(fieldMsg(await mod("sfgBatches").bulk!.qcReject(await as(admin), [line.id], {})), "Say why the lots failed QC");
    const all = await db.select().from(erpSfgLines);
    const bulk = await mod("sfgBatches").bulk!.qcReject(await as(admin), all.map((l) => l.id), { note: "Hazy" });
    assert.ok(bulk.ok, JSON.stringify(bulk));
    assert.equal((await mod("sfgBatches").bulk!.qcReject(await as(admin), all.map((l) => l.id), { note: "Hazy" })).ok, false, "already rejected");
    /* The Testing list's active values are asked for the same evidence a
       purchase test records, and nothing is required: an empty approval goes
       through. What IS given has to make sense, and is stored with the verdict. */
    const tests = await refValues("testingList");
    assert.ok(tests.length > 0, "the seeded Testing list has values");
    if (tests.includes("Density"))
      assert.equal(fieldMsg(await mod("sfgBatches").actions!.qcApprove(await as(admin), line.id, { density: "9" })), "Density value must be between 0.5 and 1.5");
    const ok = await mod("sfgBatches").actions!.qcApprove(await as(admin), line.id, { ...(tests.includes("Smell") ? { smell: "Good" } : {}), note: "Viscosity 18 s, clear" });
    assert.ok(ok.ok, JSON.stringify(ok));
    const [stored] = (await db.execute(sql`select evidence from erp_sfg_qc where lot_code = ${line.lotCode}`)) as unknown as { evidence: { smell?: string; photos: Record<string, string> } }[];
    if (tests.includes("Smell")) assert.equal(stored.evidence.smell, "Good");
    assert.deepEqual(stored.evidence.photos, {});
    const prompt = (await mod("sfgBatches").load(await as(admin))).spec.bulk!.find((b) => b.id === "qcApprove")!.prompt!;
    assert.ok(prompt.fields.every((f) => !f.req && f.untagged), "nothing is required and nothing says optional");
    assert.ok(prompt.fields.some((f) => f.t === "photo"), "the prompt takes photographs, as Lot testing does");
    const after = await mod("fgFill").load(await as(admin));
    assert.deepEqual(Object.values(after.spec.newForm!.header.find((f) => f.k === "sfgLot")!.optsBy!.map).flat(), ["1ASTOL1"]);
  });

  test("each failed check says its own thing (A-11)", async () => {
    const ctx = await as(admin);
    const base = { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L" };
    assert.equal(fieldMsg(await mod("fgFill").forms!.new(ctx, { ...base, cans: "80" }, [])), "There is not enough SFG in this lot.");
    assert.equal(fieldMsg(await mod("fgFill").forms!.new(ctx, { ...base, cans: "0" }, [])), "Cans must be above 0.");
  });

  test("a fill posts its cans net of the ones lost (A-12), costed from SFG and the can", async () => {
    const ctx = await as(admin);
    const r = await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "40", adjusted: "2" }, []);
    assert.ok(r.ok, JSON.stringify(r));
    const [lot] = await fgLots();
    assert.equal(lot.lotCode, "FG1BH");
    assert.equal(lot.stock, 38);
    assert.equal(lot.sku, LOOSE, "the loose SKU of the product is what these cans sell as");
    assert.equal(lot.perCanPaise, (10000 * 200 + 40 * 3000) / 40);
    assert.equal((await sfgLots())[0].stock, 190);
  });
});

describe("packing", () => {
  test("a line cannot draw more cans than its lot holds", async () => {
    const ctx = await as(admin);
    const r = await mod("packBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "10", lot: "FG1BH" }, []);
    assert.equal(fieldMsg(r), "There is not enough stock in this lot.");
  });

  test("a batch reaches packing stock only when its lines draw exactly its cans, once", async () => {
    const ctx = await as(admin);
    const first = await mod("packBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "10", lot: "FG1BH", cans: "30" }, []);
    assert.ok(first.ok, JSON.stringify(first));
    assert.equal((await db.select().from(erpPackEntries)).length, 0, "incomplete: nothing in stock");
    const counts = await erpNavCounts(ctx);
    assert.equal(counts.packBatches, 1);

    const fill = await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "12" }, []);
    assert.ok(fill.ok);
    const more = await mod("packBatches").forms!.more(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "10", lot: "FG2BH", serialFixed: "1" }, []);
    assert.ok(more.ok, JSON.stringify(more));
    const packs = await packLots();
    assert.deepEqual(packs.map((p) => [p.batchNo, p.stock]), [["FP1BH", 10]]);
    const boxes = (await db.execute(sql`select id, seq, status, cans from erp_units where lot_code = 'FP1BH' order by seq`)) as unknown as { id: string; seq: number; status: string; cans: number }[];
    assert.equal(boxes.length, 10, "a complete batch mints one box id per box");
    assert.ok(boxes.every((b) => b.status === "available" && Number(b.cans) === 4 && /^BX-\d{6}-\d{6}$/.test(b.id)));
    assert.equal((await fgLots()).find((l) => l.lotCode === "FG2BH")?.stock, 2);

    const over = await mod("packBatches").forms!.more(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "10", lot: "FG2BH", serialFixed: "1", cans: "1" }, []);
    assert.equal(fieldMsg(over), "This batch already has all its cans.");
    assert.equal((await db.select().from(erpPackEntries)).length, 1);
  });
});

describe("transfers", () => {
  test("moves boxes between godowns, and refuses the same godown or more than the lot holds", async () => {
    const ctx = await as(admin);
    const base = { date: TODAY, type: "FG Packing", from: "Bhiwandi", item: BOXED, lot: "FP1BH" };
    assert.equal(fieldMsg(await mod("transfers").forms!.new(ctx, { ...base, qty: "3", to: "Bhiwandi" }, [])), "Pick a different godown to move it to.");
    assert.equal(fieldMsg(await mod("transfers").forms!.new(ctx, { ...base, qty: "11", to: "Ambernath" }, [])), "Enter a quantity above 0 and no more than the lot holds.");
    const ok = await mod("transfers").forms!.new(ctx, { ...base, qty: "3", to: "Ambernath" }, []);
    assert.ok(ok.ok, JSON.stringify(ok));
    const packs = await packLots();
    assert.deepEqual(packs.map((p) => [p.godown, p.stock]).sort(), [["Ambernath", 3], ["Bhiwandi", 7]]);
    const where = (await db.execute(sql`select g.name as godown, count(*)::int as n from erp_units u join erp_godowns g on g.id = u.godown_id where u.lot_code = 'FP1BH' group by 1 order by 1`)) as unknown as { godown: string; n: number }[];
    assert.deepEqual(where.map((w) => [w.godown, Number(w.n)]), [["Ambernath", 3], ["Bhiwandi", 7]], "the boxes go with the stock");
  });

  test("writing stock off needs the lost-stock power", async () => {
    const c = await as(clerk);
    const base = { date: TODAY, type: "Purchase", from: "Bhiwandi", item: "Toluene", lot: "ASTOL1", qty: "5", to: "Item Lost Record" };
    assert.ok(!(await mod("transfers").forms!.new(c, base, [])).ok);
    const a = await as(admin);
    assert.ok((await mod("transfers").forms!.new(a, base, [])).ok);
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), 595);
    const { rows } = await mod("transfers").load(a);
    assert.ok(rows.find((r) => r.v.to === "Item Lost Record")?.flags.includes("lost"));
  });
});

describe("re-order levels", () => {
  test("a can level counts stock less cans already filled; a box level less boxes already packed", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("rmLevels").forms!.new(ctx, { godown: "Bhiwandi", type: "Can", item: "Tin can 5L", min: "50", max: "100", status: "Follow" }, [])).ok);
    assert.ok((await mod("rmLevels").forms!.new(ctx, { godown: "Bhiwandi", type: "Box", item: "Box6", min: "10", max: "60", status: "Follow" }, [])).ok);
    const dup = await mod("rmLevels").forms!.new(ctx, { godown: "Bhiwandi", type: "Can", item: "Tin can 5L", min: "1", max: "2", status: "Follow" }, []);
    assert.equal(fieldMsg(dup), "That item already has a level at this godown.");
    const { rows } = await mod("rmLevels").load(ctx);
    const can = rows.find((r) => r.v.item === "Tin can 5L");
    const box = rows.find((r) => r.v.item === "Box6");
    assert.equal(can?.v.available, 100 - 52);
    assert.equal(can?.v.required, 52);
    assert.equal(box?.v.available, 50 - 10);
    /* Below MINIMUM is what lists a level: the can (48 < 50) is listed, the box
       (40, above its minimum of 10 though under its maximum of 60) is not. */
    const reorder = await mod("reorderRm").load(ctx);
    assert.deepEqual(reorder.rows.map((r) => r.v.item).sort(), ["Tin can 5L"]);
  });

  test("a requisition's present quantity is the level's available figure", async () => {
    const ctx = await as(admin);
    const made = await mod("requisitions").forms!.new(ctx, { date: TODAY, requiredBy: TODAY, department: "Production Head", godown: "Bhiwandi", type: "Can", item: "Tin can 5L", required: "60", priority: "Urgent" }, []);
    assert.ok(made.ok);
    const toluene = await mod("requisitions").forms!.new(ctx, { date: TODAY, requiredBy: TODAY, department: "Production Head", godown: "Bhiwandi", type: "Chemical", item: "Toluene", required: "60", priority: "Urgent" }, []);
    assert.ok(toluene.ok);
    const { rows } = await mod("requisitions").load(ctx);
    assert.equal(rows.find((r) => r.v.item === "Tin can 5L")?.v.present, 48);
    assert.equal(rows.find((r) => r.v.item === "Toluene")?.v.present, "no level set");
  });

  test("the requisition form shows each lot on hand, at this godown and elsewhere, and offers no finished goods", async () => {
    const ctx = await as(admin);
    const { spec } = await mod("requisitions").load(ctx);
    const form = spec.newForm!;
    /* The categories are offered per department now; no department is offered a finished good. */
    const byDept = form.line!.find((f) => f.k === "item")!.optsBy!.map;
    const typeOf = form.data!.typeOf as Record<string, string>;
    assert.ok(Object.keys(byDept).length);
    for (const opts of Object.values(byDept)) assert.ok(opts.every((i) => typeOf[i] !== "Finish Good"));
    const lots = (await rmLots()).filter((l) => l.item === "Toluene" && l.stock > 0);
    assert.ok(lots.length, "the fixture holds Toluene");
    const godown = lots[0].godown;
    const shown = runCalc("requisitions.onHand", { h: { item: "Toluene", godown }, l: {}, lines: [], i: -1, data: form.data ?? {} });
    for (const l of lots.filter((x) => x.godown === godown)) assert.ok(shown.includes(`Lot ${l.lotNo} ·`), shown);
    assert.match(runCalc("requisitions.onHand", { h: { item: "Toluene", godown: "Nowhere" }, l: {}, lines: [], i: -1, data: form.data ?? {} }), /^None at Nowhere\nElsewhere · /);
    const fg = await mod("requisitions").forms!.new(ctx, { date: TODAY, requiredBy: TODAY, department: "Production Head", godown: "Bhiwandi", type: "Finish Good", item: BOXED, required: "5", priority: "Urgent" }, []);
    assert.ok(!fg.ok && fg.fieldErrors?.[0].field === "type", JSON.stringify(fg));
  });

  test("a boxed SKU's level reads packing stock", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("fgLevels").forms!.new(ctx, { godown: "Bhiwandi", sku: BOXED, min: "10", status: "Follow" }, [])).ok);
    const { rows } = await mod("reorderFg").load(ctx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].v.available, 7);
    assert.equal(rows[0].v.kind, "FG Packing Inventory");
  });
});

describe("costs stay behind their power", () => {
  test("a clerk sees no SFG rate, FG costing or stock value", async () => {
    const c = await as(clerk);
    for (const k of ["sfgBatches", "fgFill", "packBatches", "sfgStock", "fgStock", "packStock"]) {
      const { spec, rows } = await mod(k).load(c);
      const money = spec.cols.filter((x) => x.t === "m");
      assert.equal(money.length, 0, `${k} shows no money column`);
      for (const r of rows) for (const key of ["rate", "costing", "sfgRate", "value", "amount"]) assert.ok(!(key in r.v), `${k} sends no ${key}`);
    }
    const fills = await db.select().from(erpFgFills).where(eq(erpFgFills.lotCode, "FG1BH"));
    assert.equal(fills.length, 1);
  });
});

describe("what filling and packing use comes out of stock (A-30)", () => {
  test("the cans filled and the boxes packed leave their lots, and a level does not count them twice", async () => {
    const lots = await rmLots();
    const can = lots.filter((l) => l.item === "Tin can 5L" && l.godownId === "erpg_bhiwandi").reduce((n, l) => n + l.stock, 0);
    const box = lots.filter((l) => l.item === "Box6" && l.godownId === "erpg_bhiwandi").reduce((n, l) => n + l.stock, 0);
    assert.equal(can, 100 - 52, "52 cans were filled");
    assert.equal(box, 50 - 10, "one batch of 10 boxes was packed");
    const ctx = await as(admin);
    const level = (await mod("rmLevels").load(ctx)).rows.find((r) => r.v.item === "Tin can 5L");
    assert.equal(level?.v.available, 48, "the level reads the lot stock as it stands");
  });

  test("a packing batch is refused when the empty boxes are not at the godown", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "20" }, [])).ok);
    const lot = (await fgLots()).find((l) => l.stock >= 4)!.lotCode;
    const refused = await mod("packBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "41", lot, cans: "4" }, []);
    assert.match(fieldMsg(refused), /^Low Box Quantity · 41 Box6 needed, 40 at Bhiwandi/);
    const fits = await mod("packBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "5", lot, cans: "4" }, []);
    assert.ok(fits.ok, JSON.stringify(fits));
  });
});

describe("recipes", () => {
  test("a recipe starts a batch with its lines, and a batch that used more than it allows is flagged", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("recipes").forms!.new(ctx, { product: SFG }, [{ item: "Toluene", qty: "200" }])).ok);
    const [r] = (await mod("recipes").load(ctx)).rows;
    const start = await mod("recipes").formLoaders!.start(ctx, r.id);
    assert.equal(start?.screen, "sfgBatches");
    assert.equal(start?.init?.product, SFG);
    assert.deepEqual(start?.initLines, [{ item: "Toluene", qty: "200" }]);
    /* A blank New SFG batch lays out the same lines when the product is picked. */
    const blank = (await mod("sfgBatches").load(ctx)).spec.newForm!;
    assert.equal(blank.linesFrom?.by, "product");
    assert.deepEqual(blank.linesFrom?.map[SFG], start?.initLines);
    assert.equal(blank.linesFrom?.set?.batches, "1");
    /* The batch made earlier used 400 over 2 batches: exactly the recipe. */
    const line = () => mod("sfgBatches").load(ctx).then((x) => x.rows.find((y) => y.v.item === "Toluene")!);
    assert.ok(!(await line()).flags.includes("overRecipe"));
    assert.ok((await mod("recipes").actions!.qty(ctx, r.id, { qty: "150" })).ok);
    assert.ok((await line()).flags.includes("overRecipe"), "400 against 300 and a 5% tolerance");
    const c = await as(clerk);
    assert.ok(!(await mod("recipes").actions!.qty(c, r.id, { qty: "1" })).ok, "a manager sets a recipe");
  });

  test("Edit recipe opens every line, and saving writes exactly what the form shows", async () => {
    const ctx = await as(admin);
    await db.insert(erpRawMaterials).values({ id: "rm_xyl", serialNo: 99, name: "Xylene", code: "XYL", unit: "Litre", materialType: "Chemical", testingList: [] }).onConflictDoNothing();
    assert.ok((await mod("recipes").forms!.new(ctx, { product: SFG }, [{ item: "Toluene", qty: "200" }])).ok);
    const [r] = (await mod("recipes").load(ctx)).rows.filter((x) => x.v.product === SFG);
    const form = await mod("recipes").formLoaders!.edit(ctx, r.id);
    assert.equal(form?.id, "edit");
    assert.equal(form?.init?.product, SFG);
    assert.deepEqual(form?.initLines?.map((l) => l.item), ["Toluene"]);
    assert.ok(form?.line?.find((f) => f.k === "item")?.opts?.includes("Xylene"));
    assert.ok(!form?.line?.find((f) => f.k === "item")?.opts?.includes("Tin can 5L"), "cans are never a recipe line");

    /* Add one, change nothing, then swap: what the form shows is the recipe. */
    const added = await mod("recipes").forms!.edit(ctx, {}, [{ item: "Toluene", qty: "200" }, { item: "Xylene", qty: "50", note: "last" }], r.id);
    assert.ok(added.ok, JSON.stringify(added));
    const lines = async () => (await mod("recipes").load(ctx)).rows.filter((x) => x.v.product === SFG).map((x) => `${x.v.item}:${x.v.qty}`).sort();
    assert.deepEqual(await lines(), ["Toluene:200", "Xylene:50"]);
    const same = await mod("recipes").forms!.edit(ctx, {}, [{ item: "Toluene", qty: "200" }, { item: "Xylene", qty: "50", note: "last" }], r.id);
    assert.equal(same.ok && same.message, "Nothing changed");
    const swapped = await mod("recipes").forms!.edit(ctx, {}, [{ item: "Xylene", qty: "60" }], r.id);
    assert.ok(swapped.ok && /Toluene taken out/.test(swapped.message ?? ""), JSON.stringify(swapped));
    assert.deepEqual(await lines(), ["Xylene:60"]);

    /* Refused: a material twice, nothing at all, a clerk, and a recipe whose line went while the form was open. */
    const xyl = (await mod("recipes").load(ctx)).rows.find((x) => x.v.product === SFG)!;
    assert.ok(!(await mod("recipes").forms!.edit(ctx, {}, [{ item: "Xylene", qty: "1" }, { item: "Xylene", qty: "2" }], xyl.id)).ok);
    assert.ok(!(await mod("recipes").forms!.edit(ctx, {}, [], xyl.id)).ok);
    assert.ok(!(await mod("recipes").forms!.edit(await as(clerk), {}, [{ item: "Xylene", qty: "1" }], xyl.id)).ok);
    assert.equal(await mod("recipes").formLoaders!.edit(await as(clerk), xyl.id), null);
    assert.ok(!(await mod("recipes").forms!.edit(ctx, {}, [{ item: "Xylene", qty: "1" }], r.id)).ok, "Toluene's line id no longer exists");
    assert.deepEqual(await lines(), ["Xylene:60"]);

    /* Back to the one Toluene line the deletes below expect. */
    assert.ok((await mod("recipes").forms!.edit(ctx, {}, [{ item: "Toluene", qty: "150" }], xyl.id)).ok);
    assert.deepEqual(await lines(), ["Toluene:150"]);
  });
});

describe("low stock reaches the people who would buy", () => {
  test("a new below-level alert tells whoever works at that godown, once", async () => {
    await db.execute(sql`insert into erp_godown_staff (godown_id, user_id) values ('erpg_bhiwandi', ${clerk.id}) on conflict do nothing`);
    await runErpAlerts();
    const mine = await db.select().from(notifications).where(eq(notifications.userId, clerk.id));
    assert.ok(mine.some((n) => n.title === "Below re-order level: Tin can 5L"), JSON.stringify(mine.map((n) => n.title)));
    const count = mine.length;
    await runErpAlerts();
    assert.equal((await db.select().from(notifications).where(eq(notifications.userId, clerk.id))).length, count, "an alert already open tells nobody again");
  });
});

/* ------------------------------------------------------------------ deletes */

/** The report the modal shows, and the payload the modal sends back with it. */
async function impact(kind: string, recordId: string): Promise<{ report: ImpactReport; values: Record<string, string> }> {
  const r = await impactReport(kind, recordId);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return { report: r.data, values: { [IMPACT_FIELD]: JSON.stringify({ typed: r.data.confirmWord, fingerprint: r.data.fingerprint }) } };
}
const item = (r: ImpactReport, effect: string, label: RegExp) => r.items.find((i) => i.effect === effect && label.test(i.label));

describe("a production delete says what moves first, and takes its own stock with it", () => {
  test("an SFG line whose SFG has been filled is refused, and says why before anybody types", async () => {
    const ctx = await as(admin);
    const [first] = await db.select().from(erpSfgLines).where(eq(erpSfgLines.lotCode, "1ASTOL1"));
    const { report, values } = await impact("erp-sfg-line", first.id);
    assert.match(report.blockers[0] ?? "", /already been filled into cans or moved on/);
    const r = await mod("sfgBatches").actions!.delete(ctx, first.id, values);
    assert.equal(r.ok ? "ok" : r.code, "rule_violation");
    assert.equal((await db.select().from(erpSfgLines).where(eq(erpSfgLines.id, first.id))).length, 1);
  });

  test("an SFG line gives its raw material back AND takes its SFG out — no orphaned entry", async () => {
    const ctx = await as(admin);
    const rmBefore = await rmLotStock("ASTOL1", "erpg_bhiwandi");
    const made = await mod("sfgBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", product: SFG, batches: "1" }, [{ item: "Toluene", lot: "ASTOL1", qty: "100" }]);
    assert.ok(made.ok, JSON.stringify(made));
    const [line] = await db.select().from(erpSfgLines).orderBy(sql`created_at desc`).limit(1);
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), rmBefore - 100);

    const { report, values } = await impact("erp-sfg-line", line.id);
    assert.equal(report.confirmWord, `SFG ${line.sfgNo}`);
    assert.deepEqual(report.blockers, []);
    assert.equal(item(report, "changed", /Toluene \(lot ASTOL1\) go back into raw-material stock/)?.count, 100);
    assert.equal(item(report, "deleted", new RegExp(`leave SFG lot ${line.lotCode}`))?.count, 100);

    assert.equal((await mod("sfgBatches").actions!.delete(ctx, line.id, {})).ok, false, "no confirmation, no delete");
    const stale = await mod("sfgBatches").actions!.delete(ctx, line.id, { [IMPACT_FIELD]: JSON.stringify({ typed: `SFG ${line.sfgNo}`, fingerprint: "1:stale" }) });
    assert.equal(stale.ok ? "ok" : stale.code, "conflict");
    const r = await mod("sfgBatches").actions!.delete(ctx, line.id, values);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), rmBefore);
    assert.equal((await sfgLots()).some((l) => l.lotCode === line.lotCode), false, "its SFG left stock with it");
    assert.equal((await db.select().from(erpSfgEntries).where(eq(erpSfgEntries.sourceId, line.id))).length, 0);
  });

  test("a filling gives back its SFG and cans, takes its own cans out, and is refused once they were packed", async () => {
    const ctx = await as(admin);
    /* FG2BH's cans went into FP1BH: that filling cannot be taken back. */
    const [packed] = await db.select().from(erpFgFills).where(eq(erpFgFills.lotCode, "FG2BH"));
    assert.match((await impact("erp-fg-fill", packed.id)).report.blockers[0] ?? "", /already been packed into boxes/);

    const sfgBefore = (await sfgLots()).find((l) => l.lotCode === "1ASTOL1")!.stock;
    assert.ok((await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "2" }, [])).ok);
    const [fill] = await db.select().from(erpFgFills).orderBy(sql`created_at desc`).limit(1);
    const { report, values } = await impact("erp-fg-fill", fill.id);
    assert.equal(report.confirmWord, fill.lotCode);
    assert.equal(item(report, "changed", /back into SFG lot 1ASTOL1/)?.count, 10);
    assert.equal(item(report, "changed", /empty Tin can 5L/)?.count, 2);
    assert.equal(item(report, "deleted", new RegExp(`leave FG lot ${fill.lotCode}`))?.count, 2);
    const r = await mod("fgFill").actions!.delete(ctx, fill.id, values);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await sfgLots()).find((l) => l.lotCode === "1ASTOL1")!.stock, sfgBefore);
    assert.equal((await fgLots()).some((l) => l.lotCode === fill.lotCode), false);
    assert.equal((await db.select().from(erpFgEntries).where(eq(erpFgEntries.sourceId, fill.id))).length, 0);
  });

  test("deleting the LAST line of a complete batch takes its boxes out and cancels their ids", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "4" }, [])).ok);
    const [fill] = await db.select().from(erpFgFills).orderBy(sql`created_at desc`).limit(1);
    assert.ok((await mod("packBatches").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", fg: FG, sku: BOXED, boxes: "1", lot: fill.lotCode, cans: "4" }, [])).ok);
    const [line] = await db.select().from(erpPackLines).where(eq(erpPackLines.fgLotCode, fill.lotCode));
    assert.equal((await packLots()).find((l) => l.batchNo === line.batchNo)?.stock, 1);

    const { report, values } = await impact("erp-pack-line", line.id);
    assert.equal(report.confirmWord, line.batchNo);
    assert.equal(item(report, "changed", new RegExp(`back into FG lot ${fill.lotCode}`))?.count, 4);
    assert.equal(item(report, "deleted", /leave packing stock/)?.count, 1);
    assert.equal(item(report, "changed", /box id/)?.count, 1);
    assert.equal(item(report, "changed", /empty Box6 boxes/)?.count, 1);
    const r = await mod("packBatches").actions!.delete(ctx, line.id, values);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await packLots()).some((l) => l.batchNo === line.batchNo), false, "no entry left counting the boxes");
    assert.equal((await db.select().from(erpPackEntries).where(eq(erpPackEntries.batchNo, line.batchNo))).length, 0);
    const units = (await db.execute(sql`select status from erp_units where lot_code = ${line.batchNo}`)) as unknown as { status: string }[];
    assert.deepEqual(units.map((u) => u.status), ["cancelled"]);
  });

  test("removing a recipe line names the Factory's batch sheet, and a level names its re-order line and requirements", async () => {
    const ctx = await as(admin);
    const [rcp] = await db.select().from(erpRecipes);
    const recipe = await impact("erp-recipe-line", rcp.id);
    assert.equal(recipe.report.confirmWord, "Toluene");
    assert.match(item(recipe.report, "changed", /batch sheet/)?.note ?? "", /only line/);
    assert.ok((item(recipe.report, "kept", /SFG batch/)?.count ?? 0) >= 1);
    assert.equal((await mod("recipes").actions!.remove(ctx, rcp.id, {})).ok, false);
    assert.ok((await mod("recipes").actions!.remove(ctx, rcp.id, recipe.values)).ok);
    assert.equal((await db.select().from(erpRecipes)).length, 0);

    const [can] = await db.select().from(erpRmLevels).where(eq(erpRmLevels.rawMaterialId, "rm_can"));
    const level = await impact("erp-rm-level", can.id);
    assert.equal(level.report.confirmWord, "Tin can 5L");
    assert.equal(item(level.report, "deleted", /Re-order raw items/)?.count, 1);
    assert.equal(item(level.report, "changed", /open requirement/)?.count, 1);
    assert.ok((await mod("rmLevels").actions!.delete(ctx, can.id, level.values)).ok);
    assert.equal((await db.select().from(erpRmLevels).where(eq(erpRmLevels.id, can.id))).length, 0);

    const [boxed] = await db.select().from(erpFgLevels);
    const fgLevel = await impact("erp-fg-level", boxed.id);
    assert.equal(item(fgLevel.report, "deleted", /Re-order finished goods/)?.count, 1);
    assert.equal((await mod("fgLevels").actions!.delete(ctx, boxed.id, {})).ok, false);
    assert.ok((await mod("fgLevels").actions!.delete(ctx, boxed.id, fgLevel.values)).ok);
  });

  test("an ERP manager — the Production Head — may delete a wrong production entry, a clerk may not", async () => {
    const head = await makeUser("Ankit Head", "manager");
    const ctx = await as(head);
    const [line] = await db.select().from(erpSfgLines).limit(1);
    const row = (await mod("sfgBatches").load(ctx)).rows.find((x) => x.id === line.id);
    const del = row?.actions?.find((a) => a.id === "delete");
    assert.ok(del, "the Delete action is on the row");
    assert.equal(del?.why ?? "", "", "and not disabled for a manager");
    const r = await impactReport("erp-sfg-line", line.id);
    assert.ok(r.ok, r.ok ? "" : r.error);
    await as(clerk);
    assert.equal((await mod("sfgBatches").actions!.delete(await as(clerk), line.id, {})).ok, false, "a clerk is refused");
  });

  test("a clerk cannot read what an administrator's delete would touch", async () => {
    await as(clerk);
    const [line] = await db.select().from(erpSfgLines).limit(1);
    const r = await impactReport("erp-sfg-line", line.id);
    assert.equal(r.ok ? "ok" : r.code, "not_permitted");
  });
});

describe("a transfer is cancelled whole, and only while nothing used what it delivered", () => {
  const transfer = async (lot: string, to: string, qty: string, from = "Bhiwandi") => {
    const ctx = await as(admin);
    const r = await mod("transfers").forms!.new(ctx, { date: TODAY, type: "Purchase", from, item: "Toluene", lot, qty, to }, []);
    assert.ok(r.ok, JSON.stringify(r));
    const [t] = (await db.execute(sql`select id from erp_transfers where lot_no = ${lot} and to_godown_id = (select id from erp_godowns where name = ${to}) order by created_at desc limit 1`)) as unknown as { id: string }[];
    return t.id;
  };

  test("cancelling puts the stock back where it was, after the modal is answered", async () => {
    const ctx = await as(admin);
    const before = await rmLotStock("ASTOL1", "erpg_bhiwandi");
    const id = await transfer("ASTOL1", "Ambernath", "20");
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), before - 20);
    const { report, values } = await impact("erp-transfer-cancel", id);
    assert.equal(report.blockers.length, 0);
    assert.equal(item(report, "deleted", /transfer record/)?.count, 1);
    assert.equal((await mod("transfers").actions!.cancel(ctx, id, {})).ok, false, "refused without the confirmation");
    const done = await mod("transfers").actions!.cancel(ctx, id, values);
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), before);
    assert.equal(await rmLotStock("ASTOL1", "erpg_ambernath"), 0);
    assert.equal(((await db.execute(sql`select 1 from erp_transfers where id = ${id}`)) as unknown as unknown[]).length, 0);
    assert.equal(((await db.execute(sql`select 1 from erp_rm_entries where source_type = 'transfer' and source_id = ${id}`)) as unknown as unknown[]).length, 0);
    const [a] = (await db.execute(sql`select count(*)::int as n from audit_log where action = 'erp.transfer.cancel' and entity_id = ${id}`)) as unknown as { n: number }[];
    assert.equal(Number(a.n), 1);
  });

  test("a transfer whose lot moved on from the destination is refused, and the modal says why", async () => {
    const ctx = await as(admin);
    const id = await transfer("ASTOL1", "Ambernath", "10");
    await transfer("ASTOL1", "Bhiwandi", "4", "Ambernath");
    const { report } = await impact("erp-transfer-cancel", id);
    assert.match(report.blockers[0] ?? "", /moved on/);
    const r = await mod("transfers").actions!.cancel(ctx, id, { [IMPACT_FIELD]: JSON.stringify({ typed: "CANCEL", fingerprint: report.fingerprint }) });
    assert.equal(r.ok ? "ok" : r.code, "rule_violation");
    const row = (await mod("transfers").load(ctx)).rows.find((x) => x.id === id);
    assert.match(row?.actions?.find((x) => x.id === "cancel")?.why ?? "", /can no longer be cancelled/);
  });

  test("cancelling a write-off needs the lost-stock power, and a clerk cannot even read it", async () => {
    const id = await transfer("ASTOL1", "Item Lost Record", "2");
    const c = await as(clerk);
    const peek = await impactReport("erp-transfer-cancel", id);
    assert.equal(peek.ok ? "ok" : peek.code, "not_permitted");
    assert.equal((await mod("transfers").actions!.cancel(c, id, { [IMPACT_FIELD]: JSON.stringify({ typed: "CANCEL", fingerprint: "x" }) })).ok, false);
    const ctx = await as(admin);
    const before = await rmLotStock("ASTOL1", "erpg_bhiwandi");
    const { values } = await impact("erp-transfer-cancel", id);
    assert.ok((await mod("transfers").actions!.cancel(ctx, id, values)).ok);
    assert.equal(await rmLotStock("ASTOL1", "erpg_bhiwandi"), before + 2);
  });

  test("boxes a cancelled transfer moved go back with it", async () => {
    const ctx = await as(admin);
    const r = await mod("transfers").forms!.new(ctx, { date: TODAY, type: "FG Packing", from: "Bhiwandi", item: BOXED, lot: "FP1BH", qty: "2", to: "Ambernath" }, []);
    assert.ok(r.ok, JSON.stringify(r));
    const [t] = (await db.execute(sql`select id from erp_transfers where lot_no = 'FP1BH' order by created_at desc limit 1`)) as unknown as { id: string }[];
    const bhiwandi = async () => {
      const [w] = (await db.execute(sql`select count(*)::int as n from erp_units u where u.lot_code = 'FP1BH' and u.godown_id = 'erpg_bhiwandi' and u.status = 'available'`)) as unknown as { n: number }[];
      return Number(w.n);
    };
    const before = await bhiwandi();
    const { report, values } = await impact("erp-transfer-cancel", t.id);
    assert.equal(item(report, "changed", /box/)?.count, 2);
    assert.ok((await mod("transfers").actions!.cancel(ctx, t.id, values)).ok);
    assert.equal(await bhiwandi(), before + 2);
  });
});

describe("a whole recipe is retired and restored, and nothing made to it changes", () => {
  test("retiring takes it off new batches; restoring brings it back", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("recipes").forms!.new(ctx, { product: SFG }, [{ item: "Toluene", qty: "100" }])).ok);
    const [rcp] = await db.select().from(erpRecipes);
    const { report, values } = await impact("erp-recipe-retire", rcp.id);
    assert.ok((item(report, "kept", /SFG batch/)?.count ?? 0) >= 1);
    assert.equal((await mod("recipes").actions!.retire(ctx, rcp.id, {})).ok, false, "refused without the confirmation");
    assert.equal((await mod("recipes").actions!.retire(await as(clerk), rcp.id, values)).ok, false, "a manager sets a recipe");
    assert.ok((await mod("recipes").actions!.retire(await as(admin), rcp.id, values)).ok);
    assert.ok((await db.select().from(erpRecipes))[0].retiredAt);
    assert.ok((await db.select().from(erpSfgLines)).length > 0, "the batches made to it are untouched");
    assert.equal(await mod("recipes").formLoaders!.start(ctx, rcp.id), null, "a retired recipe starts no batch");
    const qty = await mod("recipes").actions!.qty(ctx, rcp.id, { qty: "5" });
    assert.match(qty.ok ? "" : qty.error, /retired/);
    assert.match(fieldMsg(await mod("recipes").forms!.new(ctx, { product: SFG }, [{ item: "Toluene", qty: "1" }])), /retired/);
    const row = (await mod("recipes").load(ctx)).rows.find((x) => x.id === rcp.id);
    assert.ok(row?.flags.includes("retired"));
    assert.deepEqual(row?.actions?.map((a) => a.id), ["restore"]);
    const again = await impactReport("erp-recipe-retire", rcp.id);
    assert.ok(again.ok && again.data.blockers.length === 1, "already retired");
    assert.ok((await mod("recipes").actions!.restore(ctx, rcp.id, {})).ok);
    assert.equal((await db.select().from(erpRecipes))[0].retiredAt, null);
    assert.ok(await mod("recipes").formLoaders!.start(ctx, rcp.id));
  });
});

describe("a filling is edited from its row: its cans and its losses", () => {
  test("more cans need the SFG; fewer give it back; the row offers Edit and the form is the filling's own", async () => {
    const ctx = await as(admin);
    /* The suite has drawn the lot and the cans down by now: top both up, as a later batch and purchase would. */
    await db.execute(sql`insert into erp_sfg_entries (id, source_type, source_id, entry_date, formulation_id, lot_code, godown_id, quantity)
      select ${id("sfe")}, 'manual', ${id("src")}, ${TODAY}, formulation_id, lot_code, godown_id, 200 from erp_sfg_entries where lot_code = '1ASTOL1' limit 1`);
    await db.execute(sql`insert into erp_rm_entries (id, source_type, source_id, entry_date, raw_material_id, lot_no, godown_id, quantity)
      select ${id("rme")}, 'purchase', ${id("pur")}, ${TODAY}, 'rm_can', 'TOPUP-CAN', godown_id, 50 from erp_sfg_entries where lot_code = '1ASTOL1' limit 1`);
    const made = await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: "1ASTOL1", fg: FG, size: "5", canUse: "Tin can 5L", cans: "4" }, []);
    assert.ok(made.ok, JSON.stringify(made));
    const [fill] = await db.select().from(erpFgFills).orderBy(sql`created_at desc`).limit(1);
    const row = (await mod("fgFill").load(ctx)).rows.find((x) => x.id === fill.id);
    assert.ok(row?.actions?.some((a) => a.id === "edit" && a.loadsForm));
    const form = await mod("fgFill").formLoaders!.edit(ctx, fill.id);
    assert.deepEqual(form?.init, { cans: "4", adjusted: "0" });

    const sfgBefore = (await sfgLots()).find((l) => l.lotCode === "1ASTOL1")!.stock;
    assert.match(fieldMsg(await mod("fgFill").forms!.edit(ctx, { cans: "100000", adjusted: "0" }, [], fill.id)), /not enough SFG/);
    assert.match(fieldMsg(await mod("fgFill").forms!.edit(ctx, { cans: "4", adjusted: "5" }, [], fill.id)), /between 0 and the cans filled/);

    const grown = await mod("fgFill").forms!.edit(ctx, { cans: "6", adjusted: "1" }, [], fill.id);
    assert.ok(grown.ok, JSON.stringify(grown));
    assert.equal((await sfgLots()).find((l) => l.lotCode === "1ASTOL1")!.stock, sfgBefore - 10, "two more 5 L cans of SFG");
    assert.equal((await fgLots()).find((l) => l.lotCode === fill.lotCode)?.stock, 5);

    const shrunk = await mod("fgFill").forms!.edit(ctx, { cans: "2", adjusted: "0" }, [], fill.id);
    assert.ok(shrunk.ok, JSON.stringify(shrunk));
    assert.equal((await sfgLots()).find((l) => l.lotCode === "1ASTOL1")!.stock, sfgBefore + 10);
    assert.equal((await fgLots()).find((l) => l.lotCode === fill.lotCode)?.stock, 2);
    const [a] = (await db.execute(sql`select count(*)::int as n from audit_log where action = 'erp.fg.edit' and entity_id = ${fill.id}`)) as unknown as { n: number }[];
    assert.equal(Number(a.n), 2);
  });

  test("a filling whose cans were packed cannot shrink below what was packed", async () => {
    const ctx = await as(admin);
    const [packed] = await db.select().from(erpFgFills).where(eq(erpFgFills.lotCode, "FG2BH"));
    const r = await mod("fgFill").forms!.edit(ctx, { cans: "1", adjusted: "0" }, [], packed.id);
    assert.match(fieldMsg(r), /already been packed or moved on/);
  });
});

describe("the bottom of a tank", () => {
  /* A lot of its own, so the figures above are untouched: 10.5 L, approved. */
  const LOT = `RES${tag}`.toUpperCase();
  const fId = async () => (await db.select({ id: productFormulations.id }).from(productFormulations).where(eq(productFormulations.name, SFG)))[0].id;

  test("a filling that leaves under a litre writes the rest off to Item Lost Record, and the lot is empty", async () => {
    await db.insert(erpSfgEntries).values({ id: id("sfe"), sourceType: "sfg", sourceId: id("src"), entryDate: TODAY, formulationId: await fId(), lotCode: LOT, godownId: "erpg_bhiwandi", quantity: 10.5 });
    await db.execute(sql`insert into erp_sfg_qc (lot_code, status) values (${LOT}, 'Approved')`);
    const ctx = await as(admin);
    const r = await mod("fgFill").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: LOT, fg: FG, size: "5", canUse: "Tin can 5L", cans: "2" }, []);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.message ?? "", /last 0\.5 L of .* written off/);
    assert.equal((await sfgLots()).find((l) => l.lotCode === LOT)?.stock ?? 0, 0, "nothing left to offer the floor");
    const [t] = (await db.execute(sql`
      select t.quantity::float8 as qty, g.name as "to" from erp_transfers t join erp_godowns g on g.id = t.to_godown_id
       where t.lot_no = ${LOT} and t.item_type = 'Semi Finished'`)) as unknown as { qty: number; to: string }[];
    assert.deepEqual(t, { qty: 0.5, to: "Item Lost Record" });
  });

  test("a filling that leaves a litre or more writes nothing off", async () => {
    const lot = `${LOT}B`;
    await db.insert(erpSfgEntries).values({ id: id("sfe"), sourceType: "sfg", sourceId: id("src"), entryDate: TODAY, formulationId: await fId(), lotCode: lot, godownId: "erpg_bhiwandi", quantity: 11 });
    await db.execute(sql`insert into erp_sfg_qc (lot_code, status) values (${lot}, 'Approved')`);
    const r = await mod("fgFill").forms!.new(await as(admin), { date: TODAY, godown: "Bhiwandi", sfg: SFG, sfgLot: lot, fg: FG, size: "5", canUse: "Tin can 5L", cans: "2" }, []);
    assert.ok(r.ok && !/written off/.test(r.message ?? ""), JSON.stringify(r));
    assert.equal((await sfgLots()).find((l) => l.lotCode === lot)?.stock, 1);
  });
});

describe("SFG products and their Testing list", () => {
  const A = `ERPT Listed ${tag}`;
  const B = `ERPT Unlisted ${tag}`;
  const photo = async (by: string) => {
    const fid = id("att");
    await db.execute(sql`
      insert into attachments (id, filename, stored_ref, content_type, size_bytes, status, uploaded_by_id)
      values (${fid}, 'qc.png', ${fid}, 'image/png', 10, 'uploading', ${by})`);
    return fid;
  };
  const batch = async (product: string) => {
    const lot = (await rmLots()).find((l) => l.item === "Toluene" && l.godown === "Bhiwandi" && l.stock >= 20);
    assert.ok(lot, "there is toluene to make a batch from");
    const r = await mod("sfgBatches").forms!.new(await as(admin), { date: TODAY, godown: "Bhiwandi", product, batches: "1" }, [{ item: "Toluene", lot: lot.lotNo, qty: "5" }]);
    assert.ok(r.ok, JSON.stringify(r));
    const [line] = (await db.execute(sql`
      select l.id, l.lot_code as lot from erp_sfg_lines l join product_formulations f on f.id = l.formulation_id
       where f.name = ${product} order by l.sfg_no desc limit 1`)) as unknown as { id: string; lot: string }[];
    return line;
  };
  const status = async (lot: string) =>
    ((await db.execute(sql`select status from erp_sfg_qc where lot_code = ${lot}`)) as unknown as { status: string }[])[0]?.status ?? "Pending";

  test("a manager adds one with its tests, an associate does not, and a name is used once", async () => {
    await purchase("Toluene", "500", "Litre", "100");
    const refused = await mod("sfgProducts").forms!.new(await as(clerk), { name: A, testingList: "Smell" }, []);
    assert.equal(refused.ok, false);
    assert.ok((await mod("sfgProducts").forms!.new(await as(admin), { name: A, testingList: "Smell|Density", remark: "For the test" }, [])).ok);
    assert.ok((await mod("sfgProducts").forms!.new(await as(admin), { name: B, testingList: "" }, [])).ok);
    assert.equal(fieldMsg(await mod("sfgProducts").forms!.new(await as(admin), { name: A.toLowerCase(), testingList: "" }, [])), "Another SFG product already has that name.");
    assert.equal(fieldMsg(await mod("sfgProducts").forms!.new(await as(admin), { name: `${A} two`, testingList: "Invented" }, [])), "Invented is not on the Testing list.");

    const listed = await mod("sfgProducts").load(await as(admin));
    const row = listed.rows.find((r) => r.v.name === A)!;
    assert.equal(row.v.tests, "Smell, Density");
    assert.equal(row.v.status, "Active");
    assert.equal(listed.rows.find((r) => r.v.name === B)!.v.tests, "—");
    const form = await mod("sfgProducts").formLoaders!.edit(await as(admin), row.id);
    assert.equal(form!.init!.testingList, "Smell|Density");
    assert.equal((await mod("sfgProducts").load(await as(clerk))).spec.newForm, undefined);
  });

  test("QC approve asks for that product's tests and nothing else, and refuses until each is recorded", async () => {
    const line = await batch(A);
    const loaded = await mod("sfgBatches").load(await as(admin));
    const prompt = loaded.rows.find((r) => r.id === line.id)!.actions!.find((a) => a.id === "qcApprove")!.prompt!;
    assert.deepEqual(prompt.fields.map((f) => f.k).sort(), ["density", "densityPhoto", "note", "smell", "video"]);
    assert.deepEqual(prompt.fields.filter((f) => f.req).map((f) => f.k).sort(), ["density", "densityPhoto", "smell"]);

    const act = mod("sfgBatches").actions!;
    assert.equal(fieldMsg(await act.qcApprove(await as(admin), line.id, {})), "Smell is required to approve");
    assert.equal(fieldMsg(await act.qcApprove(await as(admin), line.id, { smell: "Good" })), "Density value is required to approve");
    assert.equal(fieldMsg(await act.qcApprove(await as(admin), line.id, { smell: "Good", density: "0.87" })), "Density photo is required to approve");
    assert.equal(await status(line.lot), "Pending", "a refused approval writes nothing");
    const ok = await act.qcApprove(await as(admin), line.id, { smell: "Good", density: "0.87", densityPhoto: await photo(admin.id) });
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.equal(await status(line.lot), "Approved");
  });

  test("a reject needs only its reason, and a product with no list is approved as before", async () => {
    const line = await batch(A);
    assert.ok((await mod("sfgBatches").actions!.qcReject(await as(admin), line.id, { note: "Hazy" })).ok);
    assert.equal(await status(line.lot), "Rejected");
    const free = await batch(B);
    assert.ok((await mod("sfgBatches").actions!.qcApprove(await as(admin), free.id, {})).ok);
    assert.equal(await status(free.lot), "Approved");
  });

  test("bulk approve holds the same rule, and will not mix a listed product with another", async () => {
    const [a, b] = [await batch(A), await batch(B)];
    const bulk = mod("sfgBatches").bulk!;
    const mixed = await bulk.qcApprove(await as(admin), [a.id, b.id], {});
    assert.ok(!mixed.ok && /has its own Testing list/.test(mixed.error), JSON.stringify(mixed));
    assert.equal(await status(b.lot), "Pending");
    assert.equal(fieldMsg(await bulk.qcApprove(await as(admin), [a.id], {})), "Smell is required to approve");
    assert.ok((await bulk.qcApprove(await as(admin), [a.id], { smell: "Good", density: "0.9", densityPhoto: await photo(admin.id) })).ok);
    assert.equal(await status(a.lot), "Approved");
    assert.ok((await bulk.qcReject(await as(admin), [b.id], { note: "Off" })).ok);
  });

  test("the Factory phone asks the same product's tests", async () => {
    const { sfgLotProducts } = await import("@/lib/erp/qc");
    const { testsAsked } = await import("@/lib/erp/engines/sfg-tests");
    const line = await batch(A);
    const p = (await sfgLotProducts([line.lot])).get(line.lot);
    assert.equal(p?.name, A);
    assert.deepEqual(testsAsked(await refValues("testingList"), p!.testingList).tests, ["Smell", "Density"]);
  });

  test("renaming is the catalogue's rename, and Retire takes it off New SFG batch until restored", async () => {
    const row = (await mod("sfgProducts").load(await as(admin))).rows.find((r) => r.v.name === B)!;
    assert.ok((await mod("sfgProducts").forms!.edit(await as(admin), { name: `${B} Renamed`, testingList: "PH" }, [], row.id)).ok);
    const [f] = await db.select().from(productFormulations).where(eq(productFormulations.id, row.id));
    assert.equal(f.name, `${B} Renamed`);
    assert.deepEqual(f.testingList, ["PH"]);
    assert.equal(f.formerSlugs.length, 1);
    assert.ok(f.editedAt);

    const offered = async () => (await mod("sfgBatches").load(await as(admin))).spec.newForm!.header.find((x) => x.k === "product")!.opts!;
    assert.ok((await offered()).includes(f.name));
    assert.equal((await mod("sfgProducts").actions!.retire(await as(clerk), row.id, {})).ok, false);
    assert.ok((await mod("sfgProducts").actions!.retire(await as(admin), row.id, {})).ok);
    assert.ok(!(await offered()).includes(f.name));
    assert.ok((await mod("sfgProducts").actions!.restore(await as(admin), row.id, {})).ok);
    assert.ok((await offered()).includes(f.name));
  });
});
