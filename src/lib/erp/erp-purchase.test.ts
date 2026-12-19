/**
 * ERP purchase — the whole flow, against a real database through the real
 * handlers: requirement → purchase method (the item's rule) → PO number,
 * linked from the Quotation manager or created at the item's price, with no
 * approval → receipt (goods inward) → testing → register → raw-material stock.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, asc, desc, isNotNull, eq, inArray, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  appSettings,
  erpInward,
  erpPoCorrections,
  erpPoLines,
  erpPoShares,
  erpPrCosts,
  erpPurchaseOrders,
  erpPurchases,
  erpQuoteCells,
  erpQuoteColumns,
  erpQuoteRows,
  erpRawMaterials,
  erpRequisitions,
  erpRmEntries,
  erpSuppliers,
  erpTests,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { bulkOffers } from "@/lib/erp/bulk-fit";
import { subtabCounts } from "@/lib/erp/list-query";
import { purchaseStage } from "@/lib/erp/screens/purchase";
import { postsToStock } from "@/lib/erp/engines/purchase";
import { publicPoPdf } from "@/lib/erp/po-share";
import { rmLots, rmLotStock } from "@/lib/erp/stock";
import { erpNavCounts } from "@/lib/erp/counts";
import { invalidateConfig } from "@/lib/config/store";
import { approvedPo } from "@/lib/erp/po-fixture";
import { applyQuoteOps } from "@/lib/erp/quotes";
import { lookupRequirementPo, purchaseChoices } from "@/lib/erp/screens/requirement-po";
import { waitingBadge, waitingByColumn } from "@/lib/erp/engines/quote-panel";
import { getConfig } from "@/lib/config/store";
import type { GrnItem } from "@/lib/erp/engines/grn-pick";
import type { GrnNext } from "@/lib/erp/engines/goods-in";
import { calendarDate } from "@/lib/business-date";
import type { ShareOutcome } from "@/lib/erp/ui";
import { impactReport } from "@/lib/impact/registry";
import { IMPACT_FIELD } from "@/lib/impact/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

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

/** What the impact modal shows for a record, and what the act receives once the name is typed. */
async function impact(kind: string, recordId: string) {
  const r = await impactReport(kind, recordId);
  assert.ok(r.ok, r.ok ? "" : r.error);
  const confirmation = { typed: r.data.confirmWord, fingerprint: r.data.fingerprint };
  return { report: r.data, confirmation, values: { [IMPACT_FIELD]: JSON.stringify(confirmation) } };
}
const UNCONFIRMED = "Check what this affects and confirm it first.";
const labelled = <T extends { label: string }>(r: { items: T[] }, re: RegExp): T | undefined => r.items.find((i) => re.test(i.label));

/**
 * Goods received against a fresh approved PO for exactly these items — for the
 * tests whose subject is the gate itself (the scale, transport, costs) rather
 * than the flow that raised the PO.
 */
async function receive(h: Record<string, string>, lines: (Record<string, string> & { item: string })[], rates: Record<string, number> = {}) {
  const items = [...new Set(lines.map((l) => l.item))];
  const po = await approvedPo("Asian Solvents", items.map((item) => ({ item, quantity: 100000, ratePaise: rates[item] })));
  return mod("inward").forms!.new(await as(admin), { date: TODAY, godown: "Bhiwandi", po: po.po, ...h }, lines.map((l) => ({ ...l, poLine: po.lines[l.item] })));
}

let admin: typeof users.$inferSelect;
let clerk: typeof users.$inferSelect;
const TODAY = "2026-09-20";
const NONE = "No Transport Charges";

before(async () => {
  /* This suite is about the flow after the stock check; the check has its own suite (erp-stock-check). */
  await db
    .insert(appSettings)
    .values({ key: "erp.stockCheck.onRequirement", value: false, valueType: "boolean", category: "erp", label: "Count stock before every purchase requirement" })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: false } });
  invalidateConfig();
  await db.execute(
    sql`truncate users, erp_raw_materials, erp_suppliers, erp_inward, erp_tests, erp_purchases, erp_rm_entries, erp_requisitions, erp_quotations, erp_purchase_orders, erp_po_lines, erp_quote_cells, erp_quote_rows, erp_quote_columns, erp_user_powers, erp_godown_staff, erp_user_settings, audit_log restart identity cascade`,
  );
  await db.execute(sql`update erp_series set last = 1000 where key = 'pr'`);
  await db.execute(sql`update erp_series set last = 0 where key = 'po'`);
  admin = await makeUser("Kavita Admin", "admin");
  clerk = await makeUser("Deepa Clerk", "associate");
  await db.insert(erpSuppliers).values([
    { id: "sup_a", name: "Asian Solvents", partyCode: "AS", whatsapp: "9820012345", creditDays: 30 },
    { id: "sup_b", name: "Bharat Chemicals", partyCode: "BC" },
  ]);
  await db.insert(erpRawMaterials).values([
    /* The three purchase rules: chemicals bought on the Quotation manager, cans left to the
       buyer, and routine boxes bought direct at the price on the item — one with no price. */
    { id: "rm_tol", serialNo: 1, name: "Toluene", code: "TOL", unit: "Litre", materialType: "Chemical", density: 0.87, testingList: ["Smell", "Density"], purchaseMethod: "quotation" },
    { id: "rm_mek", serialNo: 2, name: "MEK", code: "MEK", unit: "Kg", materialType: "Chemical", density: 0.8, testingList: [], purchaseMethod: "quotation" },
    { id: "rm_can", serialNo: 3, name: "1 L Tin Can", code: "CAN1", unit: "Unit", materialType: "Can", testingList: [], purchaseMethod: "buyer" },
    { id: "rm_box", serialNo: 4, name: "Carton 12", code: "BOX12", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct", preferredSupplierId: "sup_a", pricePaise: 1450 },
    { id: "rm_plain", serialNo: 5, name: "Plain Carton", code: "BOXP", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct", preferredSupplierId: "sup_b" },
  ]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

/** The receipt form's labels for the flow's PO, filled in by the flow tests. */
let flowPo = "";
const flowLine: Record<string, string> = {};

describe("the purchase flow up to the PO", () => {
  const raise = async (item: string, type: string, qty: string) =>
    mod("requisitions").forms!.new(await as(clerk), { date: TODAY, requiredBy: "2026-09-30", department: "Production Head", godown: "Bhiwandi", type, item, required: qty, priority: "Medium" }, []);
  /* The flow's own requirements; fixtures elsewhere raise others for the same items. */
  const req = async (item: string) => (await db.select().from(erpRequisitions).where(sql`raw_material_id = ${item} and purchase_rule is not null and department = 'Production Head' and required_by = '2026-09-30'`))[0];
  const stage = async (item: string) => {
    const { rows } = await mod("requisitions").load(await as(admin));
    return rows.find((r) => r.v.item === item)?.v.stage;
  };
  const cell = (rowId: string, columnId: string) => ({ rowId, columnId });

  test("the item's purchase rule decides how the PO comes, the moment it is raised", async () => {
    assert.ok((await raise("Toluene", "Chemical", "400")).ok);
    assert.ok((await raise("MEK", "Chemical", "200")).ok);
    assert.ok((await raise("1 L Tin Can", "Can", "500")).ok);
    assert.ok((await raise("Carton 12", "Box", "1200")).ok);
    assert.equal(await stage("Toluene"), "Waiting for PO number", "quotation — bought on the Quotation manager");
    assert.equal(await stage("1 L Tin Can"), "Create or link PO", "buyer decision — either");
    assert.equal(await stage("Carton 12"), "Create PO", "direct purchase — no quotation");
    const box = await req("rm_box");
    assert.equal(box.purchaseRule, "direct");
    assert.equal(box.supplierId, "sup_a", "the item's default vendor");
    assert.equal((await req("rm_mek")).unit, "Kg", "a requirement is counted in the item's own purchase unit");
    assert.equal((await req("rm_can")).unit, "Pcs");
  });

  test("a requirement needs its date and department; finished goods are never bought", async () => {
    const c = await as(clerk);
    const noDate = await mod("requisitions").forms!.new(c, { date: TODAY, department: "Production Head", godown: "Bhiwandi", type: "Chemical", item: "MEK", required: "1", priority: "Medium" }, []);
    assert.ok(!noDate.ok && noDate.fieldErrors?.[0].field === "requiredBy");
    const fg = await mod("requisitions").forms!.new(c, { date: TODAY, requiredBy: TODAY, department: "Production Head", godown: "Bhiwandi", type: "Finish Good", item: "MEK", required: "1", priority: "Medium" }, []);
    assert.ok(!fg.ok && fg.fieldErrors?.[0].field === "type");
  });

  test("Purchase it on the Quotation manager makes the PO number — nobody types one", async () => {
    const a = await as(admin);
    await db.insert(erpQuoteColumns).values([
      { id: "eqc_toluene", position: 1, pack: "Drum", name: "Toluene", brand: "Reliance", rawMaterialId: "rm_tol" },
      { id: "eqc_mekdrum", position: 2, pack: "Drum", name: "MEK", brand: "", rawMaterialId: "rm_mek" },
      { id: "eqc_tincan", position: 3, pack: "Can", name: "1 L Tin", brand: "", rawMaterialId: "rm_can" },
    ]);
    await db.insert(erpQuoteRows).values({ id: "eqr_asian1", quoteDate: "2026-09-18", party: "Asian Solvents", supplierId: "sup_a" });
    await db.insert(erpQuoteCells).values([
      { rowId: "eqr_asian1", columnId: "eqc_toluene", value: "100", status: "ready" },
      { rowId: "eqr_asian1", columnId: "eqc_mekdrum", value: "90" },
      { rowId: "eqr_asian1", columnId: "eqc_tincan", value: "10" },
    ]);
    /* A typed PO number is ignored: the server makes it. */
    const bought = await applyQuoteOps(a, [{ op: "cell", ...cell("eqr_asian1", "eqc_toluene"), status: "po", drums: 2, poNo: "TYPED-99" } as never]);
    assert.ok(bought.ok, JSON.stringify(bought));
    assert.deepEqual(bought.data.minted, [{ rowId: "eqr_asian1", columnId: "eqc_toluene", poNo: "PO-1" }]);
    const [c1] = await db.select().from(erpQuoteCells).where(sql`column_id = 'eqc_toluene'`);
    assert.equal(c1.poNo, "PO-1");
    /* Editing the purchase keeps its number. */
    const again = await applyQuoteOps(a, [{ op: "cell", ...cell("eqr_asian1", "eqc_toluene"), status: "po", drums: 3 }]);
    assert.ok(again.ok && again.data.minted.length === 0);
    /* The other two were bought under the same number the old way, when the desk typed it. */
    await db.update(erpQuoteCells).set({ status: "po", poNo: "PO-1", drums: 1, poAt: new Date() }).where(sql`column_id in ('eqc_mekdrum', 'eqc_tincan')`);
  });

  test("a PO number is looked up and checked against the requirement before it is linked", async () => {
    const a = await as(admin);
    const tol = await req("rm_tol");
    const unknown = await lookupRequirementPo(a, tol.id, "PO-77");
    assert.ok(!unknown.ok && /No PO numbered PO-77/.test(unknown.fieldErrors?.[0].message ?? ""));
    const seen = await lookupRequirementPo(a, tol.id, " po-1 ");
    assert.ok(seen.ok, JSON.stringify(seen));
    assert.equal(seen.data.vendor, "Asian Solvents");
    assert.equal(seen.data.drums, 3);
    assert.match(seen.data.rate ?? "", /100/);
    /* The route is the item's rule: a direct item is not linked, a quotation item is not created. */
    const box = await req("rm_box");
    const wrongWay = await mod("requisitions").actions!.linkPo(a, box.id, { poNo: "PO-1" });
    assert.ok(!wrongWay.ok && /direct purchase/.test(wrongWay.error));
    const notCreated = await mod("requisitions").actions!.createPo(a, tol.id, { vendor: "Asian Solvents" });
    assert.ok(!notCreated.ok && /Quotation manager/.test(notCreated.error));
  });

  test("linking needs no approval: the PO is the same number, sent, ready to receive", async () => {
    const a = await as(admin);
    for (const item of ["rm_tol", "rm_mek", "rm_can"]) {
      const r = await mod("requisitions").actions!.linkPo(a, (await req(item)).id, { poNo: "PO-1" });
      assert.ok(r.ok, `${item}: ${JSON.stringify(r)}`);
    }
    const pos = await db.select().from(erpPurchaseOrders);
    assert.equal(pos.length, 1, "three requirements on one PO number are one PO");
    const [po] = pos;
    assert.equal(po.poNumber, 1, "the Quotation manager's number is the ERP's");
    assert.equal(po.qmPoNo, "PO-1");
    assert.equal(po.source, "quotation_manager");
    assert.equal(po.status, "Sent");
    const lines = await db.select().from(erpPoLines).orderBy(erpPoLines.sortOrder);
    assert.deepEqual(
      lines.map((l) => [l.rawMaterialId, l.quantity, l.ratePaise, l.gstBp, l.drums]),
      [
        ["rm_tol", 400, 10000, 1800, 3],
        ["rm_mek", 200, 9000, 1800, 1],
        ["rm_can", 500, 1000, 1800, 1],
      ],
    );
    assert.equal(await stage("Toluene"), "Waiting for goods");
    assert.equal((await req("rm_tol")).status, "Order Placed");
    const twice = await mod("requisitions").actions!.linkPo(a, (await req("rm_tol")).id, { poNo: "PO-1" });
    assert.ok(!twice.ok, "a requirement is on one PO");
  });

  test("a direct purchase creates its PO at the item's price — the amount is never typed", async () => {
    const a = await as(admin);
    const box = await req("rm_box");
    const r = await mod("requisitions").actions!.createPo(a, box.id, {
      vendor: "Asian Solvents",
      qty: "1200",
      deliverTo: "Bhiwandi",
      deliveryDate: "2099-09-30",
      terms: "30 days credit",
      rate: "1", // ignored: the rate is the item's
    });
    assert.ok(r.ok, JSON.stringify(r));
    const [po] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, (r.data as { poId: string }).poId));
    assert.equal(po.status, "Approved", "no approval");
    assert.equal(po.source, "erp");
    const [line] = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, po.id));
    assert.equal(line.ratePaise, 1450);
    assert.equal(line.quantity, 1200);
    assert.equal(await stage("Carton 12"), "Waiting for goods");
  });

  test("an item with no price in Raw materials is ordered at ₹0", async () => {
    const a = await as(admin);
    assert.ok((await raise("Plain Carton", "Box", "300")).ok);
    const plain = await req("rm_plain");
    const r = await mod("requisitions").actions!.createPo(a, plain.id, { vendor: "Bharat Chemicals", qty: "300", deliverTo: "Bhiwandi", deliveryDate: "2099-09-30", terms: "Advance" });
    assert.ok(r.ok && /no price on the item/.test(r.message ?? ""), JSON.stringify(r));
    const [line] = await db.select().from(erpPoLines).where(eq(erpPoLines.requisitionId, plain.id));
    assert.equal(line.ratePaise, 0);
  });

  test("sharing the PO: refused without purchase money, then sent, recorded, and its PDF opens from the link", async () => {
    const [po] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.poNumber, 1));
    const refused = await mod("purchaseOrders").actions!.share(await as(clerk), po.id, { channel: "whatsapp", to: '["vendor"]', message: "Hello" });
    assert.equal(refused.ok, false, "the PDF carries rates");
    await db.execute(sql`insert into erp_user_powers (user_id, power) values (${clerk.id}, 'viewPurchaseMoney') on conflict do nothing`);
    const row = (await mod("purchaseOrders").load(await as(clerk))).rows.find((r) => r.id === po.id)!;
    const share = row.actions!.find((a) => a.id === "share")!;
    assert.ok(share.share && !share.why);
    assert.deepEqual(share.share.recipients.map((r) => [r.key, r.checked]), [["vendor", true], ["godown", false]]);
    assert.match(share.share.message, /purchase order PO-1 for/);
    process.env.APP_URL = "https://one.test";
    const r = await mod("purchaseOrders").actions!.share(await as(clerk), po.id, { channel: "whatsapp", to: '["vendor"]', extra: "97000 11182", message: "Please confirm PO-1." });
    assert.ok(r.ok, JSON.stringify(r));
    const out = r.data as ShareOutcome;
    assert.match(out.link!, /^https:\/\/one\.test\/po\/[0-9a-f]{20}$/);
    assert.match(out.text, /Please confirm PO-1\.\n\nPurchase order \(PDF\): https:\/\/one\.test\/po\//);
    /* No Wati template is named, so each opens on the sender's own WhatsApp. */
    assert.deepEqual(out.results.map((x) => [x.status, x.href?.split("?")[0]]), [
      ["open", "https://wa.me/919820012345"],
      ["open", "https://wa.me/919700011182"],
    ]);
    const rows = await db.select().from(erpPoShares).where(eq(erpPoShares.poId, po.id));
    assert.deepEqual(rows.map((x) => [x.channel, x.status, x.address]).sort(), [
      ["whatsapp", "by_hand", "919700011182"],
      ["whatsapp", "by_hand", "919820012345"],
    ]);
    const [after] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.poNumber, 1));
    assert.equal(after.status, "Sent");
    assert.equal(after.sentVia, "WhatsApp");
    const pdf = await publicPoPdf(out.link!.split("/").pop()!);
    assert.ok(pdf && pdf.filename === "PO-1.pdf" && pdf.bytes.length > 1000);
    assert.equal(await publicPoPdf("0".repeat(20)), null, "a token that names nothing opens nothing");
    /* Email with no mail provider: opened in the mail app, the link in the body. The same link again. */
    const e = await mod("purchaseOrders").actions!.share(await as(clerk), po.id, { channel: "email", to: "[]", extra: "buyer@vendor.test", message: "PO attached." });
    assert.ok(e.ok, JSON.stringify(e));
    assert.equal((e.data as ShareOutcome).link, out.link);
    assert.match((e.data as ShareOutcome).results[0].href!, /^mailto:buyer@vendor\.test\?subject=/);
    const listed = (await mod("purchaseOrders").load(await as(clerk))).rows.find((x) => x.id === po.id)!;
    assert.match(String(listed.v.shared), /^Email to buyer@vendor\.test · /);
    delete process.env.APP_URL;
    const { spec } = await mod("inward").load(await as(admin));
    const po1 = spec.newForm!.header.find((f) => f.k === "po")!;
    assert.ok(po1.typed, "the GRN's PO number is typed");
    flowPo = po1.opts!.find((o) => o.startsWith("PO-1 "))!;
    assert.equal(flowPo, "PO-1 · Asian Solvents");
    for (const key of Object.keys(spec.newForm!.data!.pendingOf as object)) {
      const [label, line] = key.split("|");
      if (label === flowPo) flowLine[line.replace(/^\d+\. /, "")] = line;
    }
    /* The clerk goes back to having no purchase money for the tests that follow. */
    await db.execute(sql`delete from erp_user_powers where user_id = ${clerk.id}`);
  });
});

describe("inward", () => {
  test("one inward draws one PR for all its lines, and sends each where it is going as it is saved", async () => {
    const ctx = await as(admin);
    const r = await mod("inward").forms!.new(ctx, { date: TODAY, po: flowPo, godown: "Bhiwandi", transportMode: NONE }, [
      { poLine: flowLine["Toluene"], drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "2", qty: "360" },
      { poLine: flowLine["MEK"], drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", weight: "175", emptyDrum: "15" },
      { poLine: flowLine["1 L Tin Can"], qty: "500" },
    ]);
    assert.ok(r.ok, JSON.stringify(r));
    const rows = await db.select().from(erpInward).orderBy(erpInward.rawMaterialId);
    assert.deepEqual([...new Set(rows.map((x) => x.prNumber))], [1001]);
    const byItem = Object.fromEntries(rows.map((x) => [x.rawMaterialId, x]));
    assert.equal(byItem.rm_tol.testingRequired, true);
    assert.equal(byItem.rm_mek.testingRequired, false);
    assert.equal(byItem.rm_can.unit, "Unit");
    /* No "Send to Testing / Send to Purchase" press: the testing list decided. */
    assert.equal(byItem.rm_tol.routed, "Testing");
    assert.equal(byItem.rm_mek.routed, "Purchase");
    assert.equal(byItem.rm_can.routed, "Purchase");
    const counts = await erpNavCounts(ctx);
    assert.equal(counts.inward, 0, "nothing is left waiting to be routed");
    /* The receipt moves the PO and its requirements along. */
    const [po] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.poNumber, 1));
    assert.equal(po.status, "Partly received", "360 of 400 Toluene and 160 of 200 MEK");
    assert.equal(rows.every((x) => x.poLineId && x.poId === po.id), true);
    const [can] = await db.select().from(erpRequisitions).where(eq(erpRequisitions.rawMaterialId, "rm_can"));
    assert.equal(can.status, "Received", "500 of 500 tins");
  });

  test("a GRN takes the PO number as typed", async () => {
    const r = await mod("inward").forms!.new(await as(admin), { date: TODAY, po: "po-1", godown: "Bhiwandi", transportMode: NONE }, [{ poLine: flowLine["1 L Tin Can"], qty: "-4" }]);
    assert.ok(!r.ok && r.fieldErrors?.[0].message === "Quantity cannot be below 0.", "found by its bare number — and refused only for the minus quantity");
  });

  test("a minus quantity is refused in a sentence", async () => {
    const ctx = await as(admin);
    const r = await mod("inward").forms!.new(ctx, { date: TODAY, po: flowPo, godown: "Bhiwandi", transportMode: NONE }, [{ poLine: flowLine["1 L Tin Can"], qty: "-4" }]);
    assert.ok(!r.ok && r.fieldErrors?.[0].message === "Quantity cannot be below 0.");
  });

  test("a line routes once: a tested item cannot skip testing, and it cannot be sent again", async () => {
    const ctx = await as(admin);
    const [tol] = await db.select().from(erpInward).where(eq(erpInward.rawMaterialId, "rm_tol"));
    assert.ok(!(await mod("inward").actions!.toPurchase(ctx, tol.id, {})).ok);
    assert.ok(!(await mod("inward").actions!.toTesting(ctx, tol.id, {})).ok, "it was sent when it was saved");
  });

  test("an untested line goes straight to the register at the PO's rate, and so straight to stock", async () => {
    const ctx = await as(admin);
    const [mek] = await db.select().from(erpInward).where(eq(erpInward.rawMaterialId, "rm_mek"));
    const [p] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, mek.id));
    assert.equal(p.lotNo, "ASMEK1001");
    assert.equal(p.availableLitres, 200, "160 kg at density 0.8 is 200 litres");
    assert.equal(p.poNumber, "PO-1");
    assert.equal(p.ratePaise, 9000, "the PO line's rate");
    assert.equal(await rmLotStock("ASMEK1001", "erpg_bhiwandi"), 200);
    /* The bill's rate is entered over it, and the register says it differs from the PO. */
    const rated = await mod("register").actions!.rate(ctx, p.id, { rate: "92" });
    assert.ok(rated.ok);
    const { rows } = await mod("register").load(ctx);
    assert.ok(rows.find((r) => r.id === p.id)!.flags.includes("rateOffPo"));
    await mod("register").actions!.rate(ctx, p.id, { rate: "90" });
  });
});

describe("testing", () => {
  test("the verifier cannot pass a test whose evidence is missing, nor can a clerk decide it", async () => {
    const ctx = await as(admin);
    const form = await mod("testing").load(ctx);
    const line = (form.spec.newForm?.header.find((f) => f.k === "line")?.opts ?? [])[0];
    assert.equal(line, "PR 1001 · Toluene");
    const tester = form.spec.newForm?.header.find((f) => f.k === "tester");
    assert.equal(tester?.optLabels?.[admin.id], "Kavita Admin", "the Tester picker offers people, labelled with their names");
    assert.ok(!tester?.opts?.includes("Kavita Admin"), "and sends the person, never the name");
    const made = await mod("testing").forms!.new(ctx, { line, tester: admin.id, date: TODAY, godown: "Bhiwandi", smell: "Good" }, []);
    assert.ok(made.ok, JSON.stringify(made));
    const [t] = await db.select().from(erpTests);
    assert.equal(t.testerId, admin.id);
    const early = await mod("testing").actions!.verify(ctx, t.id, {});
    assert.ok(!early.ok && /density/.test(early.error));

    const c = await as(clerk);
    const refused = await mod("testing").actions!.verify(c, t.id, {});
    assert.ok(!refused.ok && refused.code === "not_permitted");
  });

  test("a density outside 0.5–1.5 is refused", async () => {
    const ctx = await as(admin);
    const [t] = await db.select().from(erpTests);
    const r = await mod("testing").forms!.edit(ctx, { smell: "Good", density: "2", tester: "Kavita Admin", date: TODAY }, [], t.id);
    assert.ok(!r.ok && r.fieldErrors?.[0].message === "Density must be between 0.5 and 1.5.");
  });

  test("verifying creates the register row once, carrying the tested density", async () => {
    const ctx = await as(admin);
    const [t] = await db.select().from(erpTests);
    const saved = await mod("testing").forms!.edit(ctx, { smell: "Good", density: "0.9", tester: admin.id, date: TODAY }, [], t.id);
    assert.ok(saved.ok);
    await db.update(erpTests).set({ densityPhotoId: "att_fake" }).where(eq(erpTests.id, t.id));
    const v = await mod("testing").actions!.verify(ctx, t.id, {});
    assert.ok(v.ok, JSON.stringify(v));
    const regs = await db.select().from(erpPurchases).where(eq(erpPurchases.testId, t.id));
    assert.equal(regs.length, 1);
    assert.equal(regs[0].lotNo, "ASTOL1001");
    assert.equal(regs[0].density, 0.9);
    assert.equal(regs[0].poNumber, "PO-1", "a tested lot carries the PO it was bought on");
    assert.equal(regs[0].ratePaise, 10000, "at the Quotation manager's rate");
    const again = await mod("testing").actions!.verify(ctx, t.id, {});
    assert.ok(!again.ok);
    assert.equal((await db.select().from(erpPurchases).where(eq(erpPurchases.testId, t.id))).length, 1);
  });
});

describe("register and stock", () => {
  test("a lot number already taken is refused with the source's message", async () => {
    const ctx = await as(admin);
    const po = await approvedPo("Asian Solvents", [{ item: "Toluene", quantity: 10 }]);
    const r = await mod("register").forms!.new(ctx, { pr: "1001", date: TODAY, po: po.po, poLine: po.lines["Toluene"], qty: "10", unit: "Litre", godown: "Bhiwandi" }, []);
    assert.ok(!r.ok && r.fieldErrors?.[0].message.startsWith("That PR number is already taken"));
  });

  test("a typed PR number of 0 is refused rather than saved as PR 0", async () => {
    const ctx = await as(admin);
    const po = await approvedPo("Asian Solvents", [{ item: "Toluene", quantity: 10 }]);
    for (const pr of ["0", "-3"]) {
      const r = await mod("register").forms!.new(ctx, { pr, date: TODAY, po: po.po, poLine: po.lines["Toluene"], qty: "10", unit: "Litre", godown: "Bhiwandi" }, []);
      assert.ok(!r.ok && r.fieldErrors?.[0].field === "pr", JSON.stringify(r));
    }
    assert.equal((await db.select().from(erpPurchases).where(eq(erpPurchases.prNumber, 0))).length, 0);
  });

  test("editing a posted purchase moves its stock entry with it", async () => {
    const ctx = await as(admin);
    const [tol] = await db.select().from(erpPurchases).where(eq(erpPurchases.lotNo, "ASTOL1001"));
    await mod("register").actions!.rate(ctx, tol.id, { rate: "120" });
    assert.equal(await rmLotStock("ASTOL1001", "erpg_bhiwandi"), 360);
    const edited = await mod("register").forms!.edit(
      ctx,
      { date: TODAY, qty: "360", unit: "Litre", feedLitre: "10", godown: "Ambernath", rate: "120", gst: "18", company: "Mahek Marketing India" },
      [],
      tol.id,
    );
    assert.ok(edited.ok, JSON.stringify(edited));
    assert.equal(await rmLotStock("ASTOL1001", "erpg_bhiwandi"), 0);
    assert.equal(await rmLotStock("ASTOL1001", "erpg_ambernath"), 350);
    assert.equal((await db.select().from(erpRmEntries).where(eq(erpRmEntries.sourceId, tol.id))).length, 1);
  });

  test("purchase money never reaches a clerk without the power, and a clerk cannot rate", async () => {
    const c = await as(clerk);
    const { spec, rows } = await mod("register").load(c);
    assert.ok(!spec.cols.some((x) => x.k === "rate" || x.k === "final"));
    assert.ok(rows.every((r) => !("rate" in r.v) && !("final" in r.v)));
    const [p] = await db.select().from(erpPurchases).limit(1);
    const r = await mod("register").actions!.rate(c, p.id, { rate: "1" });
    assert.ok(!r.ok && r.code === "not_permitted");
  });

  test("a purchase moves along one line: the bill and the status cannot disagree", async () => {
    const ctx = await as(admin);
    const [can] = await db.select().from(erpPurchases).where(eq(erpPurchases.rawMaterialId, "rm_can"));
    assert.equal(purchaseStage(can), "Arrived");
    assert.ok((await mod("register").actions!.billReceived(ctx, can.id, { billNo: "AS/77", billDate: "2026-09-10" })).ok);
    const [billed] = await db.select().from(erpPurchases).where(eq(erpPurchases.id, can.id));
    assert.equal(billed.status, "Invoice Received", "a bill in hand is the Invoice Received step");
    assert.equal(purchaseStage(billed), "Bill received");
    assert.ok((await mod("register").actions!.status(ctx, can.id, { status: "Purchase Verified" })).ok);
    assert.equal(purchaseStage((await db.select().from(erpPurchases).where(eq(erpPurchases.id, can.id)))[0]), "Verified");
    assert.ok(!(await mod("register").actions!.billNotReceived(ctx, can.id, {})).ok, "a verified purchase has its bill");
    assert.ok((await mod("register").actions!.reopen(ctx, can.id, {})).ok);
    assert.ok((await mod("register").actions!.billNotReceived(ctx, can.id, {})).ok);
    const [back] = await db.select().from(erpPurchases).where(eq(erpPurchases.id, can.id));
    assert.equal(back.billReceived, "Bill Not Received");
    assert.equal(purchaseStage(back), "Arrived");
  });

  test("only the verifier sets Purchase Verified", async () => {
    const ctx = await as(admin);
    await db.execute(sql`delete from erp_user_powers`);
    const [p] = await db.select().from(erpPurchases).limit(1);
    await db.update(erpPurchases).set({ status: "Pending", billReceived: null, billDate: null }).where(eq(erpPurchases.id, p.id));
    const unbilled = await mod("register").actions!.status(ctx, p.id, { status: "Purchase Verified" });
    assert.ok(!unbilled.ok && /invoice date/.test(unbilled.error), "verifying cannot record a bill without its date");
    assert.ok((await mod("register").actions!.billReceived(ctx, p.id, { billNo: "AS/1", billDate: "2026-09-10" })).ok);
    assert.ok((await mod("register").actions!.status(ctx, p.id, { status: "Purchase Verified" })).ok);
    await db.execute(sql`insert into erp_user_powers (user_id, power) values (${clerk.id}, 'viewPurchaseMoney')`);
    const c2 = await as(clerk);
    const r = await mod("register").actions!.status(c2, p.id, { status: "Purchase Verified" });
    assert.ok(!r.ok);
    const reopen = await mod("register").actions!.reopen(c2, p.id, {});
    assert.ok(!reopen.ok && reopen.code === "not_permitted");
  });

  test("the register's selection records one bill and verifies, and the bar offers both", async () => {
    const ctx = await as(admin);
    const reg = mod("register");
    const [first, ...rest] = await db.select().from(erpPurchases);
    assert.ok(rest.length >= 2, "the fixture has three purchases");
    /* A second party for one of them, so a selection can span two. */
    const before = rest[0].supplierId;
    await db.update(erpPurchases).set({ supplierId: first.supplierId === "sup_b" ? "sup_a" : "sup_b" }).where(eq(erpPurchases.id, rest[0].id));
    const others = [rest[0]];
    await db.update(erpPurchases).set({ status: "Pending", billReceived: null, billNumber: null, billDate: null });
    const offered = async (c: Awaited<ReturnType<typeof as>>, ids: string[]) => {
      const { spec, rows } = await reg.load(c);
      /* This test is about the bill and verifying; the shape-led actions have their own. */
      return bulkOffers(spec.bulk ?? [], rows, ids)
        .filter((o) => o.b.id === "billReceived" || o.b.id === "verifyMany")
        .map((o) => o.label);
    };

    /* Verify waits for the bill and its invoice date. */
    assert.deepEqual(await offered(ctx, [first.id]), ["Record the bill"]);
    assert.ok(!(await reg.bulk!.verifyMany(ctx, [first.id], {})).ok, "no bill recorded");

    /* One bill comes from one party. */
    const mixed = await reg.bulk!.billReceived(ctx, [first.id, others[0].id], { billNo: "AS/500", billDate: "2026-09-10" });
    assert.ok(!mixed.ok && mixed.code === "rule_violation");
    assert.ok(!(await reg.bulk!.billReceived(ctx, [first.id], { billNo: " " })).ok, "the number is required");

    /* A row with its bill keeps its number, and the count says so. */
    await db.update(erpPurchases).set({ billReceived: "Received", billNumber: "OLD/1", status: "Invoice Received" }).where(eq(erpPurchases.id, others[0].id));
    const billed = await reg.bulk!.billReceived(ctx, [first.id, others[0].id], { billNo: "AS/500", billDate: "2026-09-10" });
    assert.ok(billed.ok);
    assert.match(billed.message ?? "", /1 purchase · 1 already had a bill/);
    const after = async (id: string) => (await db.select().from(erpPurchases).where(eq(erpPurchases.id, id)))[0];
    assert.equal((await after(first.id)).billNumber, "AS/500");
    assert.equal(purchaseStage(await after(first.id)), "Bill received");
    assert.equal((await after(others[0].id)).billNumber, "OLD/1");
    assert.deepEqual(await offered(ctx, [first.id]), ["Verify purchase"], "nothing more to record");

    /* Verify: a verified row says so on the button count and is left alone. */
    assert.ok((await reg.bulk!.verifyMany(ctx, [first.id], {})).ok);
    assert.equal(purchaseStage(await after(first.id)), "Verified");
    assert.deepEqual(await offered(ctx, [first.id, others[0].id]), ["Verify purchase · 1 of 2"]);
    assert.deepEqual(await offered(ctx, [first.id]), [], "a verified row has nothing left to offer");
    const again = await reg.bulk!.verifyMany(ctx, [first.id, others[0].id], {});
    assert.ok(again.ok);
    assert.match(again.message ?? "", /1 purchase · 1 already verified/);
    assert.ok(!(await reg.bulk!.verifyMany(ctx, [first.id], {})).ok, "nothing left to verify");

    /* Money without the verifier power: the bill yes, Verify neither drawn nor allowed. */
    await db.execute(sql`delete from erp_user_powers`);
    await db.execute(sql`insert into erp_user_powers (user_id, power) values (${clerk.id}, 'viewPurchaseMoney')`);
    const c = await as(clerk);
    const third = rest[1];
    await db.update(erpPurchases).set({ billReceived: "Bill Not Received", status: "Pending" }).where(eq(erpPurchases.id, third.id));
    assert.deepEqual(await offered(c, [third.id]), ["Record the bill"]);
    const refused = await reg.bulk!.verifyMany(c, [third.id], {});
    assert.ok(!refused.ok && refused.code === "not_permitted");
    assert.notEqual((await after(third.id)).status, "Purchase Verified");
    await db.update(erpPurchases).set({ supplierId: before }).where(eq(erpPurchases.id, rest[0].id));
    await db.update(erpPurchases).set({ billReceived: third.billReceived, status: third.status }).where(eq(erpPurchases.id, third.id));
  });

  test("the Combined view names only columns the register has, and loads exactly the ticked rows", async () => {
    const ctx = await as(admin);
    for (const k of ["register", "inward"]) {
      const all = await mod(k).load(ctx);
      const c = all.spec.combined!;
      const have = new Set(all.spec.cols.map((x) => x.k));
      for (const key of [...c.cols, ...c.facts, ...c.totals.flatMap((t) => (t.k ? [t.k] : [])), ...(c.sumBy ? [c.sumBy.k, c.sumBy.by] : [])]) assert.ok(have.has(key), `${k}: ${key} is a column`);
      /* Goods in also lists what is expected at the gate (PO lines); the Combined view is over receipts. */
      const two = all.rows.filter((r) => r.v.kind !== "expected").slice(0, 2).map((r) => r.id);
      const picked = await mod(k).load(ctx, { pd: "all", window: { from: null, to: null }, ids: two, open: null, forms: "defer" });
      assert.deepEqual(picked.rows.map((r) => r.id).sort(), [...two].sort());
    }
  });

  test("available stock lists lots above zero, and the cost is hidden without its power", async () => {
    const lots = (await rmLots()).filter((l) => l.stock > 0);
    assert.deepEqual(lots.map((l) => [l.lotNo, l.godown, l.stock]).sort(), [
      /* Received on PO-1 at the PO's rate, so in stock without anybody rating it. */
      ["ASCAN11001", "Bhiwandi", 500],
      ["ASMEK1001", "Bhiwandi", 200],
      ["ASTOL1001", "Ambernath", 350],
    ]);
    const c = await as(clerk);
    const { spec } = await mod("rmStock").load(c);
    assert.ok(!spec.cols.some((x) => x.k === "value"));
    const a = await as(admin);
    const full = await mod("rmStock").load(a);
    const mek = full.rows.find((r) => r.v.lot === "ASMEK1001");
    assert.equal(mek?.v.rate, 7200, "₹90 a kg at density 0.8 is ₹72 a litre");
    /* A can is one total per godown with its lots folded under it; a chemical stays a lot. */
    assert.equal(mek?.id, "ASMEK1001|" + mek?.id.split("|")[1]);
    const can = full.rows.find((r) => r.sub?.some((x) => x.v.lot === "ASCAN11001"));
    assert.equal(can?.v.lot, "1 lot");
    assert.equal(can?.v.stock, 500);
    assert.ok(can?.id.startsWith("item|"));
    assert.equal(full.spec.fold?.parts, "By lot");
  });

  test("the log flags an entry whose purchase has gone", async () => {
    const ctx = await as(admin);
    const [mek] = await db.select().from(erpPurchases).where(eq(erpPurchases.lotNo, "ASMEK1001"));
    await db.delete(erpPurchases).where(eq(erpPurchases.id, mek.id));
    const { rows } = await mod("rmLog").load(ctx);
    assert.deepEqual(rows.find((r) => r.v.source === mek.id)?.flags, ["orphan"]);
  });
});

describe("transport and landing cost", () => {
  const ratePerKm = async (paise: number) => {
    await db
      .insert(appSettings)
      .values({ key: "erp.purchase.ownVehicleRatePerKmPaise", value: paise, valueType: "integer", category: "erp", label: "Own vehicle rate per km" })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: paise } });
    invalidateConfig();
  };
  const inward = async (h: Record<string, string>, lines: Record<string, string>[]) =>
    receive(h, lines as (Record<string, string> & { item: string })[]);
  const prOf = (r: { ok: boolean; message?: string }) => Number(/^PR (\d+)/.exec(r.message ?? "")?.[1]);

  after(async () => {
    await db.execute(sql`delete from app_settings where key = 'erp.purchase.ownVehicleRatePerKmPaise'`);
    invalidateConfig();
  });

  test("weight with drum is required for a kg item and optional for a litre one", async () => {
    const kg = await inward({ transportMode: "No Transport Charges" }, [{ type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "160" }]);
    assert.ok(!kg.ok && kg.fieldErrors?.[0].field === "l0.weight", JSON.stringify(kg));
    const noTare = await inward({ transportMode: "No Transport Charges" }, [{ type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", weight: "175" }]);
    assert.ok(!noTare.ok && noTare.fieldErrors?.[0].field === "l0.emptyDrum", JSON.stringify(noTare));
    const litre = await inward({ transportMode: "No Transport Charges" }, [{ type: "Chemical", item: "Toluene", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "180" }]);
    assert.ok(litre.ok, JSON.stringify(litre));
  });

  test("a chemical line must say Plastic or MS, and a Naked line how many of Mahek's drums it filled", async () => {
    const line = { type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drums: "1", weight: "175", emptyDrum: "15" };
    const untyped = await inward({ transportMode: NONE }, [line]);
    assert.ok(!untyped.ok && untyped.fieldErrors?.[0].field === "l0.drumType", JSON.stringify(untyped));
    const uncounted = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", drumOwner: "Naked", drumType: "MS / Metal Drum", qty: "1000" }]);
    assert.ok(!uncounted.ok && uncounted.fieldErrors?.[0].field === "l0.nakedDrums", JSON.stringify(uncounted));
    const saved = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", drumOwner: "Naked", drumType: "MS / Metal Drum", nakedDrums: "4", qty: "1000" }]);
    assert.ok(saved.ok, JSON.stringify(saved));
    const [row] = await db.select().from(erpInward).orderBy(sql`created_at desc`).limit(1);
    assert.equal(row.drumType, "ms");
    assert.equal(row.nakedDrums, 4);
    assert.equal(row.drums, null, "Mahek's own drums are never counted as drums that came with the goods");
  });

  test("whose the drums are must be chosen, and a naked line takes a typed quantity and no drums", async () => {
    const unsaid = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", drums: "1", weight: "175", emptyDrum: "15" }]);
    assert.ok(!unsaid.ok && unsaid.fieldErrors?.[0].field === "l0.drumOwner", JSON.stringify(unsaid));

    /* "As the supplier's master says" is an answer: it takes the supplier's, except where that is Naked. */
    const line = { type: "Chemical", item: "MEK", drumOwner: "As the supplier's master says", drumType: "Plastic Drum", drums: "1", weight: "175", emptyDrum: "15" };
    await db.update(erpSuppliers).set({ drumOwnership: "naked" }).where(eq(erpSuppliers.id, "sup_a"));
    const looseSupplier = await inward({ transportMode: NONE }, [line]);
    assert.ok(!looseSupplier.ok && looseSupplier.fieldErrors?.[0].field === "l0.drumOwner", JSON.stringify(looseSupplier));
    await db.update(erpSuppliers).set({ drumOwnership: "returnable" }).where(eq(erpSuppliers.id, "sup_a"));
    const copied = await inward({ transportMode: NONE }, [line]);
    assert.ok(copied.ok, JSON.stringify(copied));
    const [copy] = await db.select().from(erpInward).where(eq(erpInward.prNumber, prOf(copied)));
    assert.equal(copy.drumOwnership, "returnable");
    await db.delete(erpRmEntries).where(sql`source_id in (select id from erp_purchases where inward_id = ${copy.id})`);
    await db.delete(erpPurchases).where(eq(erpPurchases.inwardId, copy.id));
    await db.delete(erpInward).where(eq(erpInward.id, copy.id));
    await db.update(erpSuppliers).set({ drumOwnership: null }).where(eq(erpSuppliers.id, "sup_a"));

    const noQty = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", drumOwner: "Naked", drumType: "Plastic Drum", nakedDrums: "3" }]);
    assert.ok(!noQty.ok && noQty.fieldErrors?.[0].field === "l0.qty", JSON.stringify(noQty));

    /* Weights typed before Naked was chosen are neither stored nor used for the quantity. */
    const loose = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", drumOwner: "Naked", drumType: "Plastic Drum", nakedDrums: "3", drums: "3", weight: "175", emptyDrum: "15", qty: "1000" }]);
    assert.ok(loose.ok, JSON.stringify(loose));
    const [row] = await db.select().from(erpInward).where(eq(erpInward.prNumber, prOf(loose)));
    assert.equal(row.drumOwnership, "naked");
    assert.equal(row.quantity, 1000);
    assert.equal(row.drums, null);
    assert.equal(row.weightWithDrum, null);
    assert.equal(row.emptyDrumWeight, null);

    const form = (await mod("inward").formLoaders!.edit(await as(admin), row.id))!;
    assert.equal(form.init?.drumOwner, "Naked");
    const saved = await mod("inward").forms!.edit(await as(admin), { date: row.receivedDate, godown: "Bhiwandi", drumOwner: "Naked", drumType: "Plastic Drum", nakedDrums: "3", qty: "990" }, [], row.id);
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal((await db.select().from(erpInward).where(eq(erpInward.id, row.id)))[0].quantity, 990);

    /* Taken back out, so the tests below still count the lots they made. */
    await db.delete(erpRmEntries).where(sql`source_id in (select id from erp_purchases where inward_id = ${row.id})`);
    await db.delete(erpPurchases).where(eq(erpPurchases.inwardId, row.id));
    await db.delete(erpInward).where(eq(erpInward.id, row.id));
  });

  test("the drum answer cannot leave stock, drums or the owner wrong", async () => {
    const ctx = await as(admin);
    const made: string[] = [];
    const mk = async (l: Record<string, string>) => {
      const r = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", ...l }]);
      assert.ok(r.ok, JSON.stringify(r));
      const [row] = await db.select().from(erpInward).where(eq(erpInward.prNumber, prOf(r)));
      made.push(row.id);
      return row;
    };
    const get = async (rowId: string) => (await db.select().from(erpInward).where(eq(erpInward.id, rowId)))[0];
    const sup = (v: string | null) => db.update(erpSuppliers).set({ drumOwnership: v }).where(eq(erpSuppliers.id, "sup_a"));
    const drums = { drums: "5", weight: "1100", emptyDrum: "20" };
    const master = "As the supplier's master says";
    const at = { date: TODAY, godown: "Bhiwandi" };
    try {
      /* A drum already recorded empty holds the line: from the row's Edit and from a selection. */
      const row = await mk({ drumOwner: "Mahek owned", drumType: "Plastic Drum", ...drums });
      const [p] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, row.id));
      await db.execute(sql`insert into erp_empty_drums (id, drum_no, purchase_id, inward_id, lot_no, pr_number, supplier_id, raw_material_id, seq, godown_id, ownership, status, source, actual_kg)
        values ('test_naked_drum', 999999, ${p.id}, ${row.id}, ${p.lotNo}, ${p.prNumber}, ${p.supplierId}, ${p.rawMaterialId}, 1, ${p.godownId}, 'mahek', 'available', 'scan', 20)`);
      const held = await mod("inward").forms!.edit(ctx, { ...at, drumOwner: "Naked", drumType: "Plastic Drum", nakedDrums: "3", qty: "1000" }, [], row.id);
      assert.ok(!held.ok && /already recorded empty/.test(held.error ?? ""), JSON.stringify(held));
      const heldMany = await mod("inward").bulk!.editMany(ctx, [row.id], { drumOwner: "Naked", drumType: "Plastic Drum", nakedDrums: "3" });
      assert.ok(!heldMany.ok && /already recorded empty/.test(heldMany.error ?? ""), JSON.stringify(heldMany));
      assert.equal((await get(row.id)).drumOwnership, "mahek");
      assert.equal((await get(row.id)).drums, 5);
      await db.execute(sql`delete from erp_empty_drums where id = 'test_naked_drum'`);

      /* Coming back from Naked needs drums and weights, which a selection cannot ask for. */
      const loose = await mk({ drumOwner: "Naked", drumType: "Plastic Drum", nakedDrums: "3", qty: "1000" });
      for (const drumOwner of ["Mahek owned", "Supplier returnable", master]) {
        const many = await mod("inward").bulk!.editMany(ctx, [loose.id], { drumOwner });
        assert.ok(!many.ok && /received Naked/.test(many.error ?? ""), JSON.stringify(many));
      }
      assert.equal((await get(loose.id)).drumOwnership, "naked");

      /* The supplier's master is no answer where it says nothing, or says Naked. */
      for (const [value, why] of [[null, /no drum owner set/], ["naked", /marked Naked/]] as const) {
        await sup(value);
        const fresh = await inward({ transportMode: NONE }, [{ type: "Chemical", item: "MEK", drumOwner: master, drumType: "Plastic Drum", ...drums }]);
        assert.ok(!fresh.ok && why.test(fresh.error ?? ""), JSON.stringify(fresh));
        const edited = await mod("inward").forms!.edit(ctx, { ...at, drumOwner: master, drumType: "Plastic Drum", ...drums }, [], row.id);
        assert.ok(!edited.ok && why.test(edited.error ?? ""), JSON.stringify(edited));
        const many = await mod("inward").bulk!.editMany(ctx, [row.id], { drumOwner: master, drumType: "Plastic Drum" });
        assert.ok(!many.ok && why.test(many.error ?? ""), JSON.stringify(many));
        assert.equal((await get(row.id)).drumOwnership, "mahek");
      }
    } finally {
      await sup(null);
      await db.execute(sql`delete from erp_empty_drums where id = 'test_naked_drum'`);
      for (const rowId of made) {
        await db.execute(sql`delete from erp_rm_entries where source_id in (select id from erp_purchases where inward_id = ${rowId})`);
        await db.delete(erpPurchases).where(eq(erpPurchases.inwardId, rowId));
        await db.delete(erpInward).where(eq(erpInward.id, rowId));
      }
    }
  });

  test("our own vehicle is km × the approved rate, copied onto the PR; with no rate it is refused", async () => {
    await ratePerKm(0);
    const refused = await inward({ transportMode: "Mahek Own Vehicle", km: "40", tempo: "MH04 AB 1234" }, [{ type: "Can", item: "1 L Tin Can", qty: "10" }]);
    assert.ok(!refused.ok && refused.fieldErrors?.[0].field === "km", JSON.stringify(refused));
    await ratePerKm(1800);
    const noTempo = await inward({ transportMode: "Mahek Own Vehicle", km: "40" }, [{ type: "Can", item: "1 L Tin Can", qty: "10" }]);
    assert.ok(!noTempo.ok && noTempo.fieldErrors?.[0].field === "tempo");
    const r = await inward({ transportMode: "Mahek Own Vehicle", km: "42.5", tempo: "MH04 AB 1234", transportCost: "1" }, [{ type: "Can", item: "1 L Tin Can", qty: "10" }]);
    assert.ok(r.ok, JSON.stringify(r));
    const [c] = await db.select().from(erpPrCosts).where(eq(erpPrCosts.prNumber, prOf(r)));
    assert.equal(c.transportCostPaise, 76500, "42.5 km × ₹18 — a typed cost is ignored for our own vehicle");
    assert.equal(c.ratePerKmPaise, 1800);
    await ratePerKm(2500);
    const [still] = await db.select().from(erpPrCosts).where(eq(erpPrCosts.prNumber, prOf(r)));
    assert.equal(still.transportCostPaise, 76500, "a new rate never reprices a journey already made");
  });

  test("supplier freight and other cost are shared by value, and the stock rate is the landed rate", async () => {
    /* Each lot arrives at its PO line's rate: cans at ₹10, MEK at ₹90 a kg. */
    const r = await receive(
      { transportMode: "Supplier Transport", transportCost: "2360", tempo: "GJ05 X 9", otherCost: "640", otherNote: "Unloading" },
      [
        { type: "Can", item: "1 L Tin Can", qty: "100" },
        { type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", weight: "220", emptyDrum: "20" },
      ],
      { "1 L Tin Can": 1000, MEK: 9000 },
    );
    assert.ok(r.ok, JSON.stringify(r));
    const pr = prOf(r);
    const regs = await db.select().from(erpPurchases).where(eq(erpPurchases.prNumber, pr));
    const can = regs.find((x) => x.rawMaterialId === "rm_can")!;
    const mek = regs.find((x) => x.rawMaterialId === "rm_mek")!;
    assert.equal(can.ratePaise, 1000);
    const ctx = await as(admin);
    /* Cans ₹1,000 and MEK ₹18,000: the ₹3,000 splits 1:18. */
    const lots = await rmLots();
    assert.equal(lots.find((l) => l.lotNo === can.lotNo)?.ratePaise, 1158, "₹1,000 + ₹157.89 over 100 cans");
    assert.equal(lots.find((l) => l.lotNo === mek.lotNo)?.ratePaise, 8337, "(₹18,000 + ₹2,842.11) ÷ 200 kg is ₹104.21 a kg, × density 0.8");
    const { rows } = await mod("register").load(ctx);
    assert.equal(rows.find((x) => x.id === mek.id)?.v.landing, 2084211);
  });

  test("transport is recorded or corrected after the inward, once for the PR", async () => {
    const r = await inward({ transportMode: "No Transport Charges" }, [{ type: "Can", item: "1 L Tin Can", qty: "5" }]);
    const pr = prOf(r);
    const ctx = await as(admin);
    const fixed = await mod("inward").forms!.costs(ctx, { transportMode: "Third-Party Transport", transportCost: "500", tempo: "MH12 Z 1" }, [], String(pr));
    assert.ok(fixed.ok, JSON.stringify(fixed));
    const [c] = await db.select().from(erpPrCosts).where(eq(erpPrCosts.prNumber, pr));
    assert.equal(c.transportMode, "third_party");
    assert.equal(c.transportCostPaise, 50000);
    const missing = await mod("inward").forms!.costs(ctx, { transportMode: "Supplier Transport" }, [], String(pr));
    assert.ok(!missing.ok && missing.fieldErrors?.[0].field === "transportCost");
  });
});

describe("net quantity off the scale", () => {
  test("a kg line's weight without drum is weight with drum − drums × empty drum weight, whatever was typed", async () => {
    const ctx = await as(admin);
    void ctx;
    const r = await receive({ transportMode: NONE }, [
      { type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "4", weight: "872", emptyDrum: "18", qty: "999" },
    ]);
    assert.ok(r.ok, JSON.stringify(r));
    const pr = Number(/^PR (\d+)/.exec(r.message ?? "")?.[1]);
    const [line] = await db.select().from(erpInward).where(eq(erpInward.prNumber, pr));
    assert.equal(line.quantity, 800, "872 − 4 × 18");
    assert.equal(line.emptyDrumWeight, 18);
    const [reg] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    assert.equal(reg.quantity, 800, "the register gets the net, not the gross");
    assert.equal(reg.weightWithDrum, 872);
  });

  test("drums as heavy as the load is refused as a misread scale", async () => {
    const r = await receive({ transportMode: NONE }, [
      { type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "5", weight: "90", emptyDrum: "18" },
    ]);
    assert.ok(!r.ok && r.fieldErrors?.[0].field === "l0.weight", JSON.stringify(r));
  });
});

const req0 = async (item: string) => (await db.select().from(erpRequisitions).where(sql`raw_material_id = ${item} and purchase_rule is not null and department = 'Production Head' and required_by = '2026-09-30'`))[0];

describe("after the PO: cancelling, unlinking, closing short", () => {
  const raiseBox = async () =>
    mod("requisitions").forms!.new(await as(admin), { date: TODAY, requiredBy: "2026-10-30", department: "Production Head", godown: "Bhiwandi", type: "Box", item: "Carton 12", required: "50", priority: "Urgent" }, []);
  const openBox = async () => (await db.select().from(erpRequisitions).where(sql`raw_material_id = 'rm_box' and status = 'Pending' and required_by = '2026-10-30'`))[0];
  const createPo = async (reqId: string) => {
    const r = await mod("requisitions").actions!.createPo(await as(admin), reqId, { vendor: "Asian Solvents", qty: "50", deliverTo: "Bhiwandi", deliveryDate: "2099-10-30", terms: "Advance" });
    assert.ok(r.ok, JSON.stringify(r));
    return (r.data as { poId: string }).poId;
  };
  const stageOf = async (id: string) => (await mod("requisitions").load(await as(admin))).rows.find((r) => r.id === id)!.v.stage;

  test("a cancelled PO frees its requirement for a new one; a requirement on a live PO cannot be cancelled", async () => {
    assert.ok((await raiseBox()).ok);
    const req = await openBox();
    const po = await createPo(req.id);
    const a = await as(admin);
    const blocked = await mod("requisitions").actions!.cancel(a, req.id, { reason: "Not needed" });
    assert.ok(!blocked.ok, "it is on a PO");
    assert.match((await impact("erp-requirement-cancel", req.id)).report.blockers[0] ?? "", /cancel or send back the PO first/);
    /* Cancelling the PO asks first, and names the requirement that goes back to waiting. */
    const cancelPo = await mod("purchaseOrders").actions!.cancel(a, po, { reason: "Vendor out of stock" });
    assert.equal(cancelPo.ok ? "ok" : cancelPo.error, UNCONFIRMED);
    const first = await impact("erp-po-cancel", po);
    assert.equal(labelled(first.report, /go back to waiting for a PO/)?.count, 1, JSON.stringify(first.report.items));
    assert.ok((await mod("purchaseOrders").actions!.cancel(a, po, { reason: "Vendor out of stock", ...first.values })).ok);
    assert.equal(await stageOf(req.id), "Create PO");
    const second = await createPo(req.id);
    assert.ok(second, "a new PO for the same requirement");
    assert.ok((await mod("purchaseOrders").actions!.cancel(a, second, { reason: "Bought from the market", ...(await impact("erp-po-cancel", second)).values })).ok);
    assert.equal(((await mod("requisitions").actions!.cancel(a, req.id, { reason: "Bought from the market" })) as { error?: string }).error, UNCONFIRMED);
    const cancelling = await impact("erp-requirement-cancel", req.id);
    assert.match(cancelling.report.confirmWord, /^REQ-\d+$/);
    assert.ok(labelled(cancelling.report, /marked cancelled/), JSON.stringify(cancelling.report.items));
    assert.ok((await mod("requisitions").actions!.cancel(a, req.id, { reason: "Bought from the market", ...cancelling.values })).ok);
    assert.equal(await stageOf(req.id), "Cancelled");
  });

  test("a wrong Quotation manager PO number is unlinked while nothing has arrived", async () => {
    const a = await as(admin);
    assert.ok((await mod("requisitions").forms!.new(a, { date: TODAY, requiredBy: "2026-11-15", department: "Production Head", godown: "Bhiwandi", type: "Chemical", item: "MEK", required: "60", priority: "Medium" }, [])).ok);
    const [mek] = await db.select().from(erpRequisitions).where(sql`raw_material_id = 'rm_mek' and required_by = '2026-11-15'`);
    await db.insert(erpQuoteRows).values({ id: "eqr_bharat1", quoteDate: "2026-09-19", party: "Bharat Chemicals", supplierId: "sup_b" });
    const bought = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_bharat1", columnId: "eqc_mekdrum", value: "88", status: "po", drums: 1 }]);
    assert.ok(bought.ok, JSON.stringify(bought));
    const poNo = bought.data.minted[0].poNo;
    assert.ok((await mod("requisitions").actions!.linkPo(a, mek.id, { poNo })).ok);
    assert.equal(await stageOf(mek.id), "Waiting for goods");
    assert.equal(((await mod("requisitions").actions!.unlinkPo(a, mek.id, {})) as { error?: string }).error, UNCONFIRMED);
    const unlinking = await impact("erp-requirement-unlink", mek.id);
    assert.equal(unlinking.report.confirmWord, poNo);
    assert.ok(labelled(unlinking.report, /cancelled — this was its only line/), JSON.stringify(unlinking.report.items));
    assert.ok(labelled(unlinking.report, /rate bought on the Quotation manager/), "the sheet keeps the purchase, and the modal says so");
    assert.ok((await mod("requisitions").actions!.unlinkPo(a, mek.id, unlinking.values)).ok);
    assert.equal(await stageOf(mek.id), "Waiting for PO number");
    const [po] = await db.select().from(erpPurchaseOrders).where(sql`qm_po_no = ${poNo}`);
    assert.equal(po.status, "Cancelled", "a PO left with nothing on it is cancelled");
    /* And linked again — the same number, the same PO row. */
    assert.ok((await mod("requisitions").actions!.linkPo(a, mek.id, { poNo })).ok);
    const [back] = await db.select().from(erpPurchaseOrders).where(sql`qm_po_no = ${poNo}`);
    assert.equal(back.id, po.id);
    assert.equal(back.status, "Sent");
    assert.ok(!(await mod("requisitions").actions!.unlinkPo(a, (await req0("rm_tol")).id, {})).ok, "goods arrived against PO-1 — it stays");
    assert.match((await impact("erp-requirement-unlink", (await req0("rm_tol")).id)).report.blockers[0] ?? "", /Goods were received against PO-1/);
  });

  test("a partly received PO is closed short with a reason, and its requirements count as received", async () => {
    const [po] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.poNumber, 1));
    assert.equal(po.status, "Partly received");
    const a = await as(admin);
    assert.ok(!(await mod("purchaseOrders").actions!.cancel(a, po.id, { reason: "x" })).ok, "goods arrived — close it short instead");
    assert.equal((await impact("erp-po-cancel", po.id)).report.blockers[0], "PO-1 is Partly received.", "the modal refuses in the act's own words");
    assert.equal(((await mod("purchaseOrders").actions!.close(a, po.id, { reason: "Vendor short-shipped" })) as { error?: string }).error, UNCONFIRMED);
    const closing = await impact("erp-po-close", po.id);
    assert.ok((labelled(closing.report, /count as received, short or not/)?.count ?? 0) >= 1, JSON.stringify(closing.report.items));
    assert.ok((await mod("purchaseOrders").actions!.close(a, po.id, { reason: "Vendor short-shipped", ...closing.values })).ok);
    const [tol] = await db.select().from(erpRequisitions).where(sql`raw_material_id = 'rm_tol' and purchase_rule = 'quotation'`);
    assert.equal(tol.status, "Received");
    assert.equal(await stageOf(tol.id), "Closed short");
    const late = await mod("inward").forms!.new(a, { date: TODAY, po: flowPo, godown: "Bhiwandi", transportMode: NONE }, [{ poLine: flowLine["Toluene"], drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "40" }]);
    assert.ok(!late.ok && late.fieldErrors?.[0].field === "po", "nothing more is received on a closed PO");
  });

  test("no purchase is registered by hand without a PO", async () => {
    const r = await mod("register").forms!.new(await as(admin), { date: TODAY, qty: "10", unit: "Litre", godown: "Bhiwandi" }, []);
    assert.ok(!r.ok && r.fieldErrors?.[0].field === "po");
  });

  test("the item master carries the purchase rule and the default vendor", async () => {
    const a = await as(admin);
    const r = await mod("rawMaterials").forms!.edit(
      a,
      { name: "1 L Tin Can", code: "CAN1", unit: "Unit", materialType: "Can", purchaseMethod: "Direct purchase", preferredSupplier: "Bharat Chemicals" },
      [],
      "rm_can",
    );
    assert.ok(r.ok, JSON.stringify(r));
    const [can] = await db.select().from(erpRawMaterials).where(eq(erpRawMaterials.id, "rm_can"));
    assert.equal(can.purchaseMethod, "direct");
    assert.equal(can.preferredSupplierId, "sup_b");
  });
});

describe("one requirement, many items", () => {
  const head = { date: TODAY, requiredBy: "2026-12-01", department: "Production Head", godown: "Bhiwandi", priority: "For Stock", remarks: "Monthly stock-up" };
  const rowsOf = async (reqNo: number) =>
    db.select().from(erpRequisitions).where(sql`req_no = ${reqNo}`).orderBy(erpRequisitions.rawMaterialId);

  test("every item is raised under ONE number, each on its own row and its own rule", async () => {
    const r = await mod("requisitions").forms!.new(await as(admin), head, [
      { item: "Toluene", required: "400" },
      { item: "MEK", required: "120.5" },
      { item: "1 L Tin Can", required: "900" },
      { item: "", required: "" },
    ]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.message ?? "", /^REQ-\d+ raised · 3 items/);
    const reqNo = Number(/REQ-(\d+)/.exec(r.message!)![1]);
    const rows = await rowsOf(reqNo);
    assert.deepEqual(
      rows.map((x) => [x.rawMaterialId, x.requiredQty, x.unit, x.priority, x.remarks, x.department]),
      [
        ["rm_can", 900, "Pcs", "For Stock", "Monthly stock-up", "Production Head"],
        ["rm_mek", 120.5, "Kg", "For Stock", "Monthly stock-up", "Production Head"],
        ["rm_tol", 400, "Litre", "For Stock", "Monthly stock-up", "Production Head"],
      ],
      "the blank row is dropped; the header travels to every item",
    );
    assert.equal(rows[1].purchaseRule, "quotation", "each item copies its own rule");
    assert.equal(rows[2].purchaseRule, "quotation");
    /* The list names the requirement on each of its items. */
    const listed = (await mod("requisitions").load(await as(admin))).rows.filter((x) => x.v.reqNo === `REQ-${reqNo}`);
    assert.equal(listed.length, 3);
  });

  test("a bad line names its row and writes nothing — a requirement is never half raised", async () => {
    const before = (await db.select().from(erpRequisitions)).length;
    const dup = await mod("requisitions").forms!.new(await as(admin), head, [
      { item: "MEK", required: "10" },
      { item: "Toluene", required: "5" },
      { item: "MEK", required: "3" },
    ]);
    assert.ok(!dup.ok && dup.fieldErrors?.[0].field === "l2.item" && /line 1/.test(dup.fieldErrors[0].message), JSON.stringify(dup));
    const noQty = await mod("requisitions").forms!.new(await as(admin), head, [{ item: "MEK", required: "10" }, { item: "Toluene", required: "" }]);
    assert.ok(!noQty.ok && noQty.fieldErrors?.[0].field === "l1.required");
    const unknown = await mod("requisitions").forms!.new(await as(admin), head, [{ item: "Acetone", required: "1" }]);
    assert.ok(!unknown.ok && unknown.fieldErrors?.[0].field === "l0.item");
    const empty = await mod("requisitions").forms!.new(await as(admin), head, []);
    assert.ok(!empty.ok && /at least one item/.test(empty.error));
    assert.equal((await db.select().from(erpRequisitions)).length, before);
  });

  test("the form is a header and an item table, its search offering every item the department may ask for", async () => {
    const form = (await mod("requisitions").load(await as(admin))).spec.newForm!;
    assert.equal(form.lineLayout, "table");
    assert.deepEqual(form.line!.map((f) => f.k), ["item", "stock", "required", "unit", "rule"]);
    assert.ok(form.line!.find((f) => f.k === "item")!.optsBy!.map["Production Head"].includes("Toluene"));
    assert.equal((form.data!.ruleShortOf as Record<string, string>).Toluene, "Quotations");
  });
});

describe("the goods receipt starts from the item", () => {
  test("a receipt started from the item carries a line per PO, across one vendor's POs, and refuses a second vendor", async () => {
    const a = await approvedPo("Asian Solvents", [{ item: "Toluene", quantity: 10 }]);
    const b = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 10 }]);
    const c = await approvedPo("Bharat Chemicals", [{ item: "1 L Tin Can", quantity: 10 }]);
    const ctx = await as(admin);
    const { spec } = await mod("inward").load(ctx);
    assert.equal(spec.newForm!.flow, "grn");
    const grn = spec.newForm!.data!.grn as GrnItem[];
    const tol = grn.find((x) => x.item === "Toluene")!;
    assert.ok(tol.lines.some((l) => l.po === a.po && l.poLine === a.lines.Toluene), "the item offers its open PO line");
    const tins = grn.find((x) => x.item === "1 L Tin Can")!;
    assert.ok(tins.lines.some((l) => l.po === b.po) && tins.lines.some((l) => l.po === c.po), "both vendors' open lines are offered for the item");

    const mixed = await mod("inward").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", transportMode: NONE }, [
      { po: a.po, poLine: a.lines.Toluene, drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "5" },
      { po: c.po, poLine: c.lines["1 L Tin Can"], qty: "3" },
    ]);
    assert.ok(!mixed.ok && mixed.fieldErrors?.[0].field === "l1.poLine" && /one supplier/.test(mixed.fieldErrors[0].message), JSON.stringify(mixed));

    const r = await mod("inward").forms!.new(ctx, { date: TODAY, godown: "Bhiwandi", transportMode: NONE }, [
      { po: a.po, poLine: a.lines.Toluene, drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "5" },
      { po: b.po, poLine: b.lines["1 L Tin Can"], qty: "3" },
    ]);
    assert.ok(r.ok, JSON.stringify(r));
    const rows = await db.select().from(erpInward).where(inArray(erpInward.poId, [a.poId, b.poId]));
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((x) => x.prNumber)).size, 1, "one truck, one PR");
    assert.deepEqual(new Set(rows.map((x) => x.poId)), new Set([a.poId, b.poId]));
    const [pa] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, a.poId));
    const [pb] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, b.poId));
    assert.equal(pa.status, "Partly received");
    assert.equal(pb.status, "Partly received");
  });
});

describe("Purchase it on the Quotation manager writes the purchase order", () => {
  const order = (over: Record<string, unknown> = {}) => ({ qty: 300, godown: "Bhiwandi", deliveryDate: "2099-10-30", ...over });
  const poOf = async (poNo: string) => (await db.select().from(erpPurchaseOrders).where(sql`qm_po_no = ${poNo}`))[0];

  test("with nothing waiting, the purchase raises its requirement and the PO is sent, ready to receive", async () => {
    const a = await as(admin);
    await db.insert(erpQuoteRows).values({ id: "eqr_asian9", quoteDate: "2026-10-18", party: "Asian Solvents", supplierId: "sup_a" });
    await db.insert(erpQuoteCells).values({ rowId: "eqr_asian9", columnId: "eqc_toluene", value: "104", status: "ready" });
    const bought = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asian9", columnId: "eqc_toluene", status: "po", drums: 2, order: order() }]);
    assert.ok(bought.ok, JSON.stringify(bought));
    const [m] = bought.data.minted;
    assert.equal(m.ordered, true);
    const po = await poOf(m.poNo);
    assert.equal(po.status, "Sent", "no approval");
    assert.equal(po.source, "quotation_manager");
    assert.equal(po.supplierId, "sup_a");
    assert.equal(po.paymentTerms, "30 days credit");
    const [line] = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, po.id));
    assert.deepEqual([line.rawMaterialId, line.quantity, line.ratePaise, line.drums, line.quoteRowId], ["rm_tol", 300, 10400, 2, "eqr_asian9"]);
    const [req] = await db.select().from(erpRequisitions).where(eq(erpRequisitions.id, line.requisitionId));
    assert.equal(req.status, "Order Placed");
    assert.equal(req.supplierId, "sup_a");
    /* Changing the drums on the cell changes the line. */
    assert.ok((await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asian9", columnId: "eqc_toluene", status: "po", drums: 5 }])).ok);
    const [after1] = await db.select().from(erpPoLines).where(eq(erpPoLines.id, line.id));
    assert.equal(after1.drums, 5);
    /* Undoing the purchase cancels the PO and the requirement it raised — said first, in the modal. */
    const undo = { op: "cell" as const, rowId: "eqr_asian9", columnId: "eqc_toluene", status: "ready" as const, poNo: null };
    assert.equal(((await applyQuoteOps(a, [undo])) as { error?: string }).error, UNCONFIRMED);
    const undoing = await impact("erp-quote-purchase", "eqr_asian9:eqc_toluene");
    assert.equal(undoing.report.confirmWord, m.poNo);
    assert.ok(labelled(undoing.report, /cancelled — this was its only line/), JSON.stringify(undoing.report.items));
    assert.ok(labelled(undoing.report, /cancelled — this purchase raised it/), JSON.stringify(undoing.report.items));
    assert.ok((await applyQuoteOps(a, [{ ...undo, impact: undoing.confirmation }])).ok);
    assert.equal((await poOf(m.poNo)).status, "Cancelled");
    assert.equal((await db.select().from(erpRequisitions).where(eq(erpRequisitions.id, req.id)))[0].status, "Cancelled");
  });

  test("a requirement picked in the dialog is the one the PO answers, and goes back to waiting on undo", async () => {
    const a = await as(admin);
    assert.ok((await mod("requisitions").forms!.new(a, { date: TODAY, requiredBy: "2099-11-20", department: "Production Head", godown: "Bhiwandi", type: "Chemical", item: "MEK", required: "150", priority: "Medium" }, [])).ok);
    const [mek] = await db.select().from(erpRequisitions).where(sql`raw_material_id = 'rm_mek' and required_by = '2099-11-20'`);
    await db.insert(erpQuoteRows).values({ id: "eqr_bharat9", quoteDate: "2026-10-18", party: "Bharat Chemicals", supplierId: "sup_b" });
    await db.insert(erpQuoteCells).values({ rowId: "eqr_bharat9", columnId: "eqc_mekdrum", value: "91", status: "ready" });
    const bought = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_bharat9", columnId: "eqc_mekdrum", status: "po", drums: 1, order: order({ requisitionId: mek.id, qty: 150 }) }]);
    assert.ok(bought.ok, JSON.stringify(bought));
    const po = await poOf(bought.data.minted[0].poNo);
    const [line] = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, po.id));
    assert.equal(line.requisitionId, mek.id);
    const undoing = await impact("erp-quote-purchase", "eqr_bharat9:eqc_mekdrum");
    assert.ok(labelled(undoing.report, /goes back to waiting for a PO/), JSON.stringify(undoing.report.items));
    assert.ok((await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_bharat9", columnId: "eqc_mekdrum", status: "ready", poNo: null, impact: undoing.confirmation }])).ok);
    const [back] = await db.select().from(erpRequisitions).where(eq(erpRequisitions.id, mek.id));
    assert.equal(back.status, "Pending", "a requirement somebody raised is never cancelled by an undo");
  });

  test("the table reads what is waiting: each requirement by number on the columns of its raw material, and the PO's GST", async () => {
    const a = await as(admin);
    assert.ok((await mod("requisitions").forms!.new(a, { date: TODAY, requiredBy: "2099-12-07", department: "Production Head", godown: "Bhiwandi", type: "Chemical", item: "MEK", required: "640", priority: "Medium" }, [])).ok);
    const [mek] = await db.select().from(erpRequisitions).where(sql`raw_material_id = 'rm_mek' and required_by = '2099-12-07'`);
    const choices = await purchaseChoices(a);
    const offered = choices.openRequirements.find((r) => r.id === mek.id);
    assert.ok(offered, "a quotation requirement waiting for a PO is offered");
    assert.deepEqual([offered.reqNo, offered.department, offered.materialId, offered.qty, offered.unit], [mek.reqNo, "Production Head", "rm_mek", 640, mek.unit]);
    assert.equal(choices.gstPercent, (await getConfig())["erp.purchase.poGstPercent"]);
    /* The heading's badge: every column linked to MEK shows it; a column of another material does not. */
    const cols = await db.select({ id: erpQuoteColumns.id, rawMaterialId: erpQuoteColumns.rawMaterialId }).from(erpQuoteColumns);
    const waiting = waitingByColumn(cols, choices.openRequirements);
    assert.ok(waiting.get("eqc_mekdrum")?.some((r) => r.id === mek.id));
    assert.ok(!waiting.get("eqc_toluene")?.some((r) => r.id === mek.id));
    assert.match(waitingBadge(waiting.get("eqc_mekdrum")!.filter((r) => r.id === mek.id))!, new RegExp(`^REQ-${mek.reqNo} waiting$`));
    /* Bought against it, it is no longer waiting. */
    await db.insert(erpQuoteRows).values({ id: "eqr_bharatw", quoteDate: "2026-10-20", party: "Bharat Chemicals", supplierId: "sup_b" });
    await db.insert(erpQuoteCells).values({ rowId: "eqr_bharatw", columnId: "eqc_mekdrum", value: "90", status: "ready" });
    const bought = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_bharatw", columnId: "eqc_mekdrum", status: "po", drums: 4, order: order({ requisitionId: mek.id, qty: 640 }) }]);
    assert.ok(bought.ok, JSON.stringify(bought));
    assert.ok(!(await purchaseChoices(a)).openRequirements.some((r) => r.id === mek.id));
  });

  test("a second material from the same party goes on the same PO, and undoing one keeps the other", async () => {
    const a = await as(admin);
    await db.insert(erpQuoteRows).values([
      { id: "eqr_asianm", quoteDate: "2026-10-19", party: "Asian Solvents", supplierId: "sup_a" },
      { id: "eqr_asianm2", quoteDate: "2026-10-19", party: "Asian Solvents", supplierId: "sup_a" },
      { id: "eqr_bharatm", quoteDate: "2026-10-19", party: "Bharat Chemicals", supplierId: "sup_b" },
    ]);
    await db.insert(erpQuoteCells).values([
      { rowId: "eqr_asianm", columnId: "eqc_toluene", value: "104", status: "ready" },
      { rowId: "eqr_asianm", columnId: "eqc_mekdrum", value: "92", status: "ready" },
      { rowId: "eqr_asianm2", columnId: "eqc_toluene", value: "103", status: "ready" },
      { rowId: "eqr_bharatm", columnId: "eqc_mekdrum", value: "89", status: "ready" },
    ]);
    const first = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asianm", columnId: "eqc_toluene", status: "po", drums: 2, order: order() }]);
    assert.ok(first.ok, JSON.stringify(first));
    const poNo = first.data.minted[0].poNo;
    const offered = (await purchaseChoices(a)).openPos.find((p) => p.poNo === poNo);
    assert.ok(offered && offered.vendor === "Asian Solvents" && offered.materialIds.includes("rm_tol"), "the dialog offers it for the party's next material");

    const second = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asianm", columnId: "eqc_mekdrum", status: "po", drums: 1, order: order({ qty: 150, addTo: poNo }) }]);
    assert.ok(second.ok, JSON.stringify(second));
    assert.equal(second.data.minted[0].poNo, poNo, "no new number");
    const po = await poOf(poNo);
    const lines = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, po.id)).orderBy(erpPoLines.sortOrder);
    assert.deepEqual(lines.map((l) => [l.rawMaterialId, l.quantity]), [["rm_tol", 300], ["rm_mek", 150]]);

    const again = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asianm2", columnId: "eqc_toluene", status: "po", drums: 1, order: order({ addTo: poNo }) }]);
    assert.ok(!again.ok, "a PO carries a material once");
    const other = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_bharatm", columnId: "eqc_mekdrum", status: "po", drums: 1, order: order({ addTo: poNo }) }]);
    assert.ok(!other.ok, "never onto another vendor's PO");

    const undoing = await impact("erp-quote-purchase", "eqr_asianm:eqc_toluene");
    assert.ok(labelled(undoing.report, /rewritten without it/), JSON.stringify(undoing.report.items));
    assert.ok((await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asianm", columnId: "eqc_toluene", status: "ready", poNo: null, impact: undoing.confirmation }])).ok);
    const kept = await poOf(poNo);
    assert.equal(kept.status, "Sent", "the PO stays for the material still on it");
    assert.deepEqual((await db.select().from(erpPoLines).where(eq(erpPoLines.poId, kept.id))).map((l) => l.rawMaterialId), ["rm_mek"]);

    /* Deleting a row that holds a bought rate whose PO is still open is refused — the PO would go on
       receiving with nothing on the sheet saying where it was bought. Undo the purchase, and the row may go.
       A row holding none is the spreadsheet's own, and Ctrl+Z on a paste deletes rows without asking anybody. */
    assert.equal(((await applyQuoteOps(a, [{ op: "deleteRow", rowId: "eqr_asianm" }])) as { error?: string }).error, UNCONFIRMED);
    const refused = await impact("erp-quote-row", "eqr_asianm");
    assert.ok((refused.report.blockers[0] ?? "").includes(`still open on this row (${poNo})`), JSON.stringify(refused.report));
    const stillThere = await applyQuoteOps(a, [{ op: "deleteRow", rowId: "eqr_asianm", impact: refused.confirmation }]);
    assert.ok(!stillThere.ok, "a row is not deleted from under its open PO");
    assert.equal((await db.select().from(erpQuoteRows).where(sql`id = 'eqr_asianm' and deleted_at is null`)).length, 1);
    const undoMek = await impact("erp-quote-purchase", "eqr_asianm:eqc_mekdrum");
    assert.ok((await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_asianm", columnId: "eqc_mekdrum", status: "ready", poNo: null, impact: undoMek.confirmation }])).ok);
    assert.equal((await poOf(poNo)).status, "Cancelled", "its only line withdrawn, the PO is cancelled");
    const deleting = await impact("erp-quote-row", "eqr_asianm");
    assert.deepEqual(deleting.report.blockers, []);
    assert.equal(deleting.report.confirmWord, "Asian Solvents");
    assert.ok((await applyQuoteOps(a, [{ op: "deleteRow", rowId: "eqr_asianm", impact: deleting.confirmation }])).ok);
    assert.ok((await applyQuoteOps(a, [{ op: "deleteRow", rowId: "eqr_asianm2" }])).ok);
    const gone = await db.select().from(erpQuoteRows).where(sql`id in ('eqr_asianm', 'eqr_asianm2') and deleted_at is not null`);
    assert.equal(gone.length, 2);
  });

  test("a row whose party is not a supplier is refused, and nothing is bought", async () => {
    const a = await as(admin);
    await db.insert(erpQuoteRows).values({ id: "eqr_stranger", quoteDate: "2026-10-18", party: "Somebody New" });
    await db.insert(erpQuoteCells).values({ rowId: "eqr_stranger", columnId: "eqc_toluene", value: "99", status: "ready" });
    const r = await applyQuoteOps(a, [{ op: "cell", rowId: "eqr_stranger", columnId: "eqc_toluene", status: "po", drums: 1, order: order() }]);
    assert.ok(!r.ok);
    const [cell] = await db.select().from(erpQuoteCells).where(sql`row_id = 'eqr_stranger'`);
    assert.equal(cell.status, "ready");
    assert.equal(cell.poNo, null);
  });
});

describe("Create PO puts the vendor's other items on the same PO", () => {
  test("one requirement of several items becomes one PO; an item already given another vendor is refused", async () => {
    /* Items of this test's own, so nothing another test did to an item's vendor or price moves it. */
    await db.insert(erpRawMaterials).values([
      { id: "rm_lid", serialNo: 90, name: "Tin Lid", code: "LID1", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct", preferredSupplierId: "sup_a", pricePaise: 300 },
      { id: "rm_seal", serialNo: 91, name: "Seal Ring", code: "SEAL1", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct" },
    ]);
    const c = await as(clerk);
    const raised = await mod("requisitions").forms!.new(c, { date: TODAY, requiredBy: "2099-12-01", department: "Production Head", godown: "Bhiwandi", priority: "Medium" }, [
      { item: "Tin Lid", required: "100" },
      { item: "Seal Ring", required: "300" },
      { item: "Plain Carton", required: "40" },
    ]);
    assert.ok(raised.ok, JSON.stringify(raised));
    const mine = await db.select().from(erpRequisitions).where(sql`required_by = '2099-12-01'`);
    const of = (rm: string) => mine.find((r) => r.rawMaterialId === rm)!;
    assert.equal(new Set(mine.map((r) => r.reqNo)).size, 1, "one requirement number for its items");
    assert.deepEqual([of("rm_lid").supplierId, of("rm_seal").supplierId, of("rm_plain").supplierId], ["sup_a", null, "sup_b"]);

    const a = await as(admin);
    const { rows } = await mod("requisitions").load(a);
    const panel = rows.find((r) => r.id === of("rm_lid").id)!.panel as { data: { entry: { create: { others: { id: string; vendor: string | null }[] } } } };
    const offered = new Map(panel.data.entry.create.others.map((o) => [o.id, o.vendor]));
    assert.ok(offered.has(of("rm_seal").id) && offered.get(of("rm_plain").id) === "Bharat Chemicals", "Create PO offers the requirement's other items, with the vendor each already has");

    const base = { vendor: "Asian Solvents", qty: "100", deliverTo: "Bhiwandi", deliveryDate: "2099-12-01", terms: "30 days credit" };
    const wrong = await mod("requisitions").actions!.createPo(a, of("rm_lid").id, { ...base, also: JSON.stringify([{ id: of("rm_plain").id, qty: "40" }]) });
    assert.ok(!wrong.ok && wrong.fieldErrors?.[0].field === "also" && /Bharat Chemicals/.test(wrong.fieldErrors[0].message), JSON.stringify(wrong));

    const r = await mod("requisitions").actions!.createPo(a, of("rm_lid").id, { ...base, also: JSON.stringify([{ id: of("rm_seal").id, qty: "250" }]) });
    assert.ok(r.ok && /2 items/.test(r.message ?? ""), JSON.stringify(r));
    const poId = (r.data as { poId: string }).poId;
    const lines = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, poId)).orderBy(erpPoLines.sortOrder);
    assert.deepEqual(lines.map((l) => [l.rawMaterialId, l.quantity, l.ratePaise]), [["rm_lid", 100, 300], ["rm_seal", 250, 0]], "each at its own item's price");
    for (const rm of ["rm_lid", "rm_seal"]) {
      const [x] = await db.select().from(erpRequisitions).where(eq(erpRequisitions.id, of(rm).id));
      assert.equal(x.status, "Order Placed");
      assert.equal(x.supplierId, "sup_a");
    }
    assert.equal((await db.select().from(erpRequisitions).where(eq(erpRequisitions.id, of("rm_plain").id)))[0].status, "Pending", "the item left off stays waiting");
  });
});

describe("correcting a goods receipt", () => {
  /* There is more than one MEK line by now, and an update moves a row, so pick one and stay on it. */
  let mekId = "";
  const mekLine = async () => {
    mekId ||= (await db.select({ id: erpPurchases.inwardId }).from(erpPurchases).where(and(eq(erpPurchases.rawMaterialId, "rm_mek"), isNotNull(erpPurchases.inwardId), isNotNull(erpPurchases.weightWithDrum))).orderBy(erpPurchases.lotNo))[0].id!;
    return (await db.select().from(erpInward).where(eq(erpInward.id, mekId)))[0];
  };

  test("a row's edit carries on to the purchase and stock, and is never refused for its quantity", async () => {
    const ctx = await as(admin);
    const r = await mekLine();
    const row = (await mod("inward").load(ctx)).rows.find((x) => x.id === r.id);
    assert.ok(row?.actions?.some((a) => a.id === "edit" && a.loadsForm), "every line offers Edit");
    const form = (await mod("inward").formLoaders!.edit(ctx, r.id))!;
    assert.equal(form.init?.weight, String(r.weightWithDrum));

    const saved = await mod("inward").forms!.edit(ctx, { date: r.receivedDate, godown: "Bhiwandi", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", weight: "95", emptyDrum: "15", remark: "Rechecked on the scale" }, [], r.id);
    assert.ok(saved.ok, JSON.stringify(saved));
    const after = await mekLine();
    assert.equal(after.quantity, 80, "95 kg less one 15 kg drum");
    const [p] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, r.id));
    assert.equal(p.quantity, 80);
    assert.equal(p.weightWithDrum, 95);
    assert.equal(p.remark, "Rechecked on the scale");
    assert.equal(p.availableLitres, 100, "80 kg at density 0.8");
    const entries = await db.select().from(erpRmEntries).where(eq(erpRmEntries.sourceId, p.id));
    assert.equal(entries.find((e) => e.sourceType === "purchase")?.quantity, 100, "the stock entry follows");
  });

  test("a multi-select edit sets what the lines share and keeps what is left blank", async () => {
    const ctx = await as(admin);
    const r = await mekLine();
    assert.equal((await mod("inward").bulk!.editMany(ctx, [r.id], {})).ok, false, "nothing to change");
    const saved = await mod("inward").bulk!.editMany(ctx, [r.id], { date: "2026-08-01", remark: "Moved on paper" });
    assert.ok(saved.ok, JSON.stringify(saved));
    const after = await mekLine();
    assert.equal(after.receivedDate, "2026-08-01");
    assert.equal(after.remark, "Moved on paper");
    assert.equal(after.quantity, r.quantity, "quantity is the row's own");
    assert.equal(after.godownId, r.godownId, "a blank godown stays");
    const [p] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, r.id));
    assert.equal(p.purchaseDate, "2026-08-01");
    const { spec } = await mod("inward").load(ctx);
    assert.ok(spec.bulk?.some((b) => b.id === "editMany"), "the selection bar offers it");
  });

  test("a line sent to testing carries its corrected quantity onto the test", async () => {
    const ctx = await as(admin);
    const [r] = await db.select().from(erpInward).where(eq(erpInward.rawMaterialId, "rm_tol"));
    const [t] = await db.select().from(erpTests).where(eq(erpTests.inwardId, r.id));
    assert.ok(t, "the flow above tested this line");
    const saved = await mod("inward").forms!.edit(ctx, { date: r.receivedDate, godown: "Bhiwandi", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: String(r.drums ?? 1), qty: String(r.quantity - 1) }, [], r.id);
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal((await db.select().from(erpTests).where(eq(erpTests.id, t.id)))[0].quantity, r.quantity - 1);
  });
});

/* Last, because these receive goods of their own and the stock tests above count lots. */
describe("a selection, by its shape", () => {
  test("a register selection is offered what its shape allows: one item takes one rate, one party one bill", async () => {
    const ctx = await as(admin);
    const reg = mod("register");
    /* No rate yet on any of them: two receipts of one item, and a second item. */
    const unrated = { "1 L Tin Can": 0, "Plain Carton": 0 };
    for (const lines of [[{ item: "1 L Tin Can", qty: "10" }, { item: "Plain Carton", qty: "7" }], [{ item: "1 L Tin Can", qty: "5" }]]) {
      const got = await receive({ transportMode: NONE }, lines, unrated);
      assert.ok(got.ok, JSON.stringify(got));
    }
    const lots = await db.select().from(erpPurchases).where(inArray(erpPurchases.rawMaterialId, ["rm_can", "rm_plain"])).orderBy(desc(erpPurchases.createdAt));
    const fresh = lots.filter((l) => !postsToStock(l.ratePaise));
    const cans = fresh.filter((l) => l.rawMaterialId === "rm_can").slice(0, 2);
    const [carton] = fresh.filter((l) => l.rawMaterialId === "rm_plain");
    assert.equal(cans.length, 2);
    assert.ok(carton);
    const offered = async (ids: string[]) => {
      const { spec, rows } = await reg.load(ctx);
      return bulkOffers(spec.bulk ?? [], rows, ids).map((o) => o.b.id);
    };
    const sameItem = await offered(cans.map((l) => l.id));
    assert.ok(sameItem.includes("combined") && sameItem.includes("rate") && sameItem.includes("billReceived"), sameItem.join());
    const twoItems = await offered([cans[0].id, carton.id]);
    assert.ok(!twoItems.includes("rate"), "one rate does not fit two items");
    assert.ok(twoItems.includes("billReceived"), "one party, so one bill still fits");
    assert.ok(!twoItems.includes("status"), "a verifier is offered Verify purchase, not a second way to say it");

    const mixed = await reg.bulk!.rate(ctx, [cans[0].id, carton.id], { rate: "3" });
    assert.ok(!mixed.ok && mixed.code === "rule_violation");
    const rated = await reg.bulk!.rate(ctx, cans.map((l) => l.id), { rate: "3" });
    assert.ok(rated.ok, JSON.stringify(rated));
    assert.match(rated.message ?? "", /Rate saved on 2 purchases · 2 posted to stock/);
    for (const l of cans) assert.equal((await db.select().from(erpPurchases).where(eq(erpPurchases.id, l.id)))[0].ratePaise, 300);
    assert.ok(!(await reg.bulk!.rate(ctx, cans.map((l) => l.id), { rate: "4" })).ok, "a lot with its rate keeps it");
  });

  test("status, bill not received and back to pending, over a selection, keep the row's rules", async () => {
    const reg = mod("register");
    const lots = await db.select().from(erpPurchases).where(eq(erpPurchases.rawMaterialId, "rm_can"));
    const ids = lots.map((l) => l.id);
    await db.execute(sql`delete from erp_user_powers`);
    await db.execute(sql`insert into erp_user_powers (user_id, power) values (${clerk.id}, 'viewPurchaseMoney')`);
    const c = await as(clerk);
    assert.ok(!(await reg.bulk!.status(c, ids, { status: "Purchase Verified" })).ok, "only the verifier sets Purchase Verified");
    await db.update(erpPurchases).set({ status: "Pending", billReceived: null, billDate: null }).where(inArray(erpPurchases.id, ids));
    assert.ok(!(await reg.bulk!.status(c, ids, { status: "Purchase Matched" })).ok, "no bill recorded yet");
    await db.update(erpPurchases).set({ billDate: "2026-09-10" }).where(inArray(erpPurchases.id, ids));
    assert.ok((await reg.bulk!.status(c, ids, { status: "Purchase Matched" })).ok);
    const matched = await db.select().from(erpPurchases).where(inArray(erpPurchases.id, ids));
    assert.ok(matched.every((p) => p.status === "Purchase Matched" && p.billReceived === "Received"), "past Pending the bill is in hand");
    assert.ok(!(await reg.bulk!.billNotReceived(c, ids, {})).ok, "a purchase matched to its bill keeps it");
    assert.ok((await reg.bulk!.status(c, ids, { status: "Invoice Received" })).ok);
    const taken = await reg.bulk!.billNotReceived(c, ids, {});
    assert.ok(taken.ok);
    const back = await db.select().from(erpPurchases).where(inArray(erpPurchases.id, ids));
    assert.ok(back.every((p) => p.status === "Pending" && p.billReceived === "Bill Not Received"));
    const refused = await reg.bulk!.reopen(c, ids, {});
    assert.ok(!refused.ok && refused.code === "not_permitted", "only an admin sets a verified purchase back");
    const ctx = await as(admin);
    assert.ok((await reg.bulk!.verifyMany(ctx, ids, {})).ok);
    const reopened = await reg.bulk!.reopen(ctx, ids, {});
    assert.ok(reopened.ok);
    assert.ok((await db.select().from(erpPurchases).where(inArray(erpPurchases.id, ids))).every((p) => p.status === "Pending"));
  });

  test("a GRN selection: Transport & costs only for one PR's lines, and sending on goes line by line", async () => {
    const ctx = await as(admin);
    const inw = mod("inward");
    const a = await receive({ transportMode: NONE }, [{ item: "Toluene", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "20" }, { item: "1 L Tin Can", qty: "3" }]);
    const b = await receive({ transportMode: NONE }, [{ item: "1 L Tin Can", qty: "4" }]);
    assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
    const mine = await db.select().from(erpInward).orderBy(desc(erpInward.prNumber), asc(erpInward.rawMaterialId));
    const prB = mine[0].prNumber;
    const prA = mine.find((r) => r.prNumber < prB)!.prNumber;
    const ofA = mine.filter((r) => r.prNumber === prA);
    const ofB = mine.filter((r) => r.prNumber === prB);
    assert.equal(ofA.length, 2);
    const offers = async (ids: string[]) => {
      const { spec, rows } = await inw.load(ctx);
      return bulkOffers(spec.bulk ?? [], rows, ids);
    };
    const onePr = await offers(ofA.map((r) => r.id));
    const costs = onePr.find((o) => o.b.id === "costs");
    assert.ok(costs?.row && ofA.some((r) => r.id === costs.row!.id), "one PR: its own Transport & costs, run once");
    assert.ok(!(await offers([ofA[0].id, ofB[0].id])).some((o) => o.b.id === "costs"), "two PRs: not offered");

    /* An old line nobody sent on: the bulk act sends what can go and says what could not. */
    const tol = ofA.find((r) => r.rawMaterialId === "rm_tol")!;
    await db.update(erpInward).set({ routed: null, routedAt: null, routedById: null }).where(eq(erpInward.id, tol.id));
    const sent = await inw.bulk!.toTesting(ctx, [tol.id, ofB[0].id], {});
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.match(sent.message ?? "", /1 line sent to Testing · 1 already sent, or not needing testing/);
    assert.equal((await db.select().from(erpInward).where(eq(erpInward.id, tol.id)))[0].routed, "Testing");
    assert.ok(!(await inw.bulk!.toTesting(ctx, [tol.id], {})).ok, "nothing left to send");
    assert.ok(!(await inw.bulk!.toPurchase(ctx, [tol.id], {})).ok);
  });
});

describe("the goods receipt corrects the PO (0357)", () => {
  const grn = (ctx: Awaited<ReturnType<typeof as>>, po: string, line: Record<string, string>) =>
    mod("inward").forms!.new(ctx, { date: TODAY, po, godown: "Bhiwandi", transportMode: NONE }, [line]);
  const corrections = (poId: string) => db.select().from(erpPoCorrections).where(eq(erpPoCorrections.poId, poId)).orderBy(asc(erpPoCorrections.createdAt));
  const poRow = async (poId: string) => (await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, poId)))[0];

  test("more than ordered is received, and the extra is a correction line at the line's own rate", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 1000, ratePaise: 8950 }]);
    const r = await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "1150" });
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.message ?? "", /PO corrected: PO-\d+ \+150/);
    const [c, ...more] = await corrections(a.poId);
    assert.equal(more.length, 0);
    assert.equal(c.kind, "extra");
    assert.equal(c.quantity, 150);
    assert.equal(c.ratePaise, 8950, "the line's rate, copied");
    assert.equal(c.gstBp, 1800);
    const [line] = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, a.poId));
    assert.equal(line.quantity, 1000, "the original line is never edited");
    const po = await poRow(a.poId);
    assert.equal(po.status, "Received");
    assert.equal(po.revision, 1);
    const { rows } = await mod("purchaseOrders").load(ctx);
    const row = rows.find((x) => x.id === a.poId)!;
    assert.ok(row.flags?.includes("qtyDiffers"), "15% over the order is flagged");
    assert.match(String(row.v.received), /1,150 of 1,150 .*ordered 1,000/);

    /* Leaving the PO alone is a choice too: the goods are still received. */
    const b = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 100 }]);
    const left = await grn(ctx, b.po, { poLine: b.lines["1 L Tin Can"], qty: "104", extra: "Leave the PO as it is" });
    assert.ok(left.ok, JSON.stringify(left));
    assert.equal((await corrections(b.poId)).length, 0);
    assert.equal((await poRow(b.poId)).status, "Received");
    assert.ok(!(await mod("purchaseOrders").load(ctx)).rows.find((x) => x.id === b.poId)!.flags?.includes("qtyDiffers"), "4% is within 10%");
  });

  test("less: more is coming leaves the PO open; nothing more coming takes the rest off", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 1000 }]);
    const first = await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "300" });
    assert.ok(first.ok, JSON.stringify(first));
    assert.equal((await corrections(a.poId)).length, 0, "the default is that more is coming");
    assert.equal((await poRow(a.poId)).status, "Partly received");
    const last = await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "500", short: "That is everything: take the rest off the PO" });
    assert.ok(last.ok, JSON.stringify(last));
    const [c] = await corrections(a.poId);
    assert.equal(c.kind, "short");
    assert.equal(c.quantity, -200);
    const po = await poRow(a.poId);
    assert.equal(po.status, "Received", "800 of 1,000 − 200");
    const [req] = await db.select().from(erpRequisitions).innerJoin(erpPoLines, eq(erpPoLines.requisitionId, erpRequisitions.id)).where(eq(erpPoLines.poId, a.poId));
    assert.equal(req.erp_requisitions.status, "Received");

    /* A late truck on a PO received in full is still taken, as an extra. */
    const late = await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "50" });
    assert.ok(late.ok, JSON.stringify(late));
    assert.deepEqual((await corrections(a.poId)).map((x) => x.quantity), [-200, 50]);
    assert.equal((await poRow(a.poId)).revision, 2);
  });

  test("a correction is cancelled with a reason and stays; only an ERP administrator re-rates one", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 1000, ratePaise: 8950 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "1150" })).ok);
    const pos = mod("purchaseOrders");
    const label = "1a · 1 L Tin Can +150 Pcs";

    const refused = await pos.actions!.correctionRate(await as(clerk), a.poId, { correction: label, rate: "85", reason: "Agreed on the phone" });
    assert.ok(!refused.ok && /Only an ERP administrator/.test((refused as { error?: string }).error ?? ""), JSON.stringify(refused));
    const rerated = await pos.actions!.correctionRate(ctx, a.poId, { correction: label, rate: "85", reason: "Agreed on the phone" });
    assert.ok(rerated.ok, JSON.stringify(rerated));
    let [c] = await corrections(a.poId);
    assert.equal(c.ratePaise, 8500);
    assert.equal(c.originalRatePaise, 8950);
    assert.equal((await poRow(a.poId)).revision, 2);

    assert.ok(!(await pos.actions!.cancelCorrection(ctx, a.poId, { correction: label })).ok, "a reason is required");
    const cancelled = await pos.actions!.cancelCorrection(ctx, a.poId, { correction: label, reason: "Added on the wrong PO" });
    assert.ok(cancelled.ok, JSON.stringify(cancelled));
    [c] = await corrections(a.poId);
    assert.ok(c.cancelledAt, "kept, cancelled");
    assert.equal(c.cancelReason, "Added on the wrong PO");
    const po = await poRow(a.poId);
    assert.equal(po.revision, 3);
    assert.equal(po.status, "Received", "1,150 received against 1,000 is still in full");
    assert.ok(!(await pos.actions!.cancelCorrection(ctx, a.poId, { correction: label, reason: "again" })).ok, "only once");
  });
});

describe("voiding a mistaken goods inward line", () => {
  const grn = (ctx: Awaited<ReturnType<typeof as>>, po: string, line: Record<string, string>) =>
    mod("inward").forms!.new(ctx, { date: TODAY, po, godown: "Bhiwandi", transportMode: NONE }, [line]);
  const lineOf = async (poId: string) => (await db.select().from(erpInward).where(eq(erpInward.poId, poId)))[0];
  const poStatus = async (poId: string) => (await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, poId)))[0].status;
  const reason = { reason: "Received against the wrong PO" };

  test("the line, its lot and the stock it added go; the PO waits for goods again", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 1000, ratePaise: 8950 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "300" })).ok);
    assert.equal(await poStatus(a.poId), "Partly received");
    const line = await lineOf(a.poId);
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    assert.ok(lot, "the line went straight to the register");
    assert.equal((await db.select().from(erpRmEntries).where(eq(erpRmEntries.sourceId, lot.id))).length, 1);

    const { report, values } = await impact("erp-inward-void", line.id);
    assert.equal(report.blockers.length, 0);
    assert.equal(labelled(report, /purchase register lot/)?.count, 1);
    assert.equal(labelled(report, /stock entr/)?.count, 1);
    assert.equal(labelled(report, /received quantity/)?.effect, "changed");

    const noReason = await mod("inward").actions!.void(ctx, line.id, values);
    assert.equal(noReason.ok ? "ok" : noReason.fieldErrors?.[0]?.field, "reason");
    const unconfirmed = await mod("inward").actions!.void(ctx, line.id, reason);
    assert.equal(unconfirmed.ok ? "ok" : unconfirmed.error, UNCONFIRMED);
    const c = await as(clerk);
    assert.equal((await mod("inward").actions!.void(c, line.id, { ...reason, ...values })).ok, false, "a clerk without stock control");
    const peek = await impactReport("erp-inward-void", line.id);
    assert.equal(peek.ok ? "ok" : peek.code, "not_permitted");

    const done = await mod("inward").actions!.void(await as(admin), line.id, { ...reason, ...values });
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal((await db.select().from(erpInward).where(eq(erpInward.id, line.id))).length, 0);
    assert.equal((await db.select().from(erpPurchases).where(eq(erpPurchases.id, lot.id))).length, 0);
    assert.equal((await db.select().from(erpRmEntries).where(eq(erpRmEntries.sourceId, lot.id))).length, 0);
    assert.equal(await poStatus(a.poId), "Sent", "nothing received against it any more: waiting for goods");
    const [audit] = (await db.execute(sql`select before_state from audit_log where action = 'erp.inward.void' and entity_id = ${line.id}`)) as unknown as { before_state: unknown }[];
    assert.ok(audit, "the audit row keeps what was voided");
  });

  test("the PO corrections the line made are cancelled with the reason, and stay", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 1000, ratePaise: 8950 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "1150" })).ok);
    const line = await lineOf(a.poId);
    const { report, values } = await impact("erp-inward-void", line.id);
    assert.equal(labelled(report, /PO correction/)?.count, 1);
    assert.ok((await mod("inward").actions!.void(ctx, line.id, { ...reason, ...values })).ok);
    const [c] = await db.select().from(erpPoCorrections).where(eq(erpPoCorrections.poId, a.poId));
    assert.ok(c.cancelledAt);
    assert.match(c.cancelReason ?? "", /GRN line voided: Received against the wrong PO/);
  });

  test("a lot already moved, or billed, holds the line, and the modal says why", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 100, ratePaise: 8950 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "100" })).ok);
    const line = await lineOf(a.poId);
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    const billed = await mod("register").actions!.billReceived(ctx, lot.id, { billNo: "B-77", billDate: "2026-09-10" });
    assert.ok(billed.ok, JSON.stringify(billed));
    const held = await impact("erp-inward-void", line.id);
    assert.match(held.report.blockers[0] ?? "", /bill is recorded/);
    const r = await mod("inward").actions!.void(ctx, line.id, { ...reason, [IMPACT_FIELD]: JSON.stringify({ typed: "VOID", fingerprint: held.report.fingerprint }) });
    assert.equal(r.ok ? "ok" : r.code, "rule_violation");
    await db.update(erpPurchases).set({ status: "Pending", billReceived: null }).where(eq(erpPurchases.id, lot.id));

    const moved = await mod("transfers").forms!.new(ctx, { date: TODAY, type: "Purchase", from: "Bhiwandi", item: "1 L Tin Can", lot: lot.lotNo, qty: "5", to: "Ambernath" }, []);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.match((await impact("erp-inward-void", line.id)).report.blockers[0] ?? "", /moved to another godown/);
    assert.equal((await db.select().from(erpInward).where(eq(erpInward.id, line.id))).length, 1, "nothing was taken");
  });

  test("Register offers the same Void line on the lot, naming the GRN line it came from", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 50, ratePaise: 8950 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "50" })).ok);
    const line = await lineOf(a.poId);
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    const row = (await mod("register").load(ctx, { pd: "all", window: { from: null, to: null }, ids: [lot.id], open: null })).rows.find((x) => x.id === lot.id);
    const act = row?.actions?.find((x) => x.id === "void");
    assert.deepEqual(act?.impact, { kind: "erp-inward-void", id: line.id }, "the modal is asked about the GRN line");
    assert.equal(act?.why, "");

    const { values } = await impact("erp-inward-void", line.id);
    assert.equal((await mod("register").actions!.void(await as(clerk), lot.id, { ...reason, ...values })).ok, false, "a clerk without stock control");
    const unconfirmed = await mod("register").actions!.void(ctx, lot.id, reason);
    assert.equal(unconfirmed.ok ? "ok" : unconfirmed.error, UNCONFIRMED);
    const done = await mod("register").actions!.void(ctx, lot.id, { ...reason, ...values });
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal((await db.select().from(erpInward).where(eq(erpInward.id, line.id))).length, 0);
    assert.equal((await db.select().from(erpPurchases).where(eq(erpPurchases.id, lot.id))).length, 0);
  });
});

/* FULL EDIT (Nov 2026): everything typed is editable at every stage; what the system makes — numbers,
   statuses, the lot number — is worked out again, never typed. */
describe("full edit across purchase", () => {
  const grn = (ctx: Awaited<ReturnType<typeof as>>, po: string, line: Record<string, string>) =>
    mod("inward").forms!.new(ctx, { date: TODAY, po, godown: "Bhiwandi", transportMode: NONE }, [line]);
  const lineOf = async (poId: string) => (await db.select().from(erpInward).where(eq(erpInward.poId, poId)))[0];
  const poRow = async (poId: string) => (await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, poId)))[0];

  test("a goods receipt line moves to another PO, supplier and item; its lot is renumbered and stock follows", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 100, ratePaise: 8950 }]);
    const b = await approvedPo("Bharat Chemicals", [{ item: "Plain Carton", quantity: 100, ratePaise: 1200 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "40" })).ok);
    const line = await lineOf(a.poId);
    const [lotBefore] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    assert.match(lotBefore.lotNo, /^ASCAN1/);

    const form = (await mod("inward").formLoaders!.edit(ctx, line.id))!;
    assert.equal(form.init?.po, a.po, "the form opens on the PO the line is on");
    assert.equal(form.init?.poLine, a.lines["1 L Tin Can"]);
    const saved = await mod("inward").forms!.edit(ctx, { ...form.init, po: b.po, poLine: b.lines["Plain Carton"], qty: "40" }, [], line.id);
    assert.ok(saved.ok, JSON.stringify(saved));

    const moved = (await db.select().from(erpInward).where(eq(erpInward.id, line.id)))[0];
    assert.equal(moved.poId, b.poId);
    assert.equal(moved.supplierId, "sup_b");
    assert.equal(moved.rawMaterialId, "rm_plain");
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.id, lotBefore.id));
    assert.equal(lot.supplierId, "sup_b");
    assert.equal(lot.rawMaterialId, "rm_plain");
    assert.match(lot.lotNo, /^BCBOXP/, "the lot number is the new party and item's");
    const [entry] = await db.select().from(erpRmEntries).where(and(eq(erpRmEntries.sourceType, "purchase"), eq(erpRmEntries.sourceId, lot.id)));
    assert.equal(entry.lotNo, lot.lotNo, "the stock entry follows");
    assert.equal(entry.rawMaterialId, "rm_plain");
    assert.notEqual((await poRow(a.poId)).status, "Partly received", "the old PO waits for goods again");
    assert.equal((await poRow(b.poId)).status, "Partly received");
  });

  test("a lot something already names is not renumbered under it", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 100, ratePaise: 8950 }]);
    const b = await approvedPo("Bharat Chemicals", [{ item: "Plain Carton", quantity: 100, ratePaise: 1200 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "30" })).ok);
    const line = await lineOf(a.poId);
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    const t = await mod("transfers").forms!.new(ctx, { date: TODAY, type: "Purchase", from: "Bhiwandi", item: "1 L Tin Can", lot: lot.lotNo, qty: "5", to: "Ambernath" }, []);
    assert.ok(t.ok, JSON.stringify(t));
    const r = await mod("inward").forms!.edit(ctx, { po: b.po, poLine: b.lines["Plain Carton"], date: TODAY, godown: "Bhiwandi", qty: "30" }, [], line.id);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /moved to another godown/);
    assert.equal((await db.select().from(erpPurchases).where(eq(erpPurchases.id, lot.id)))[0].lotNo, lot.lotNo, "nothing changed");
  });

  test("a PO is edited after it was sent and received against — figures, and a new supplier carried onto the goods", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [
      { item: "1 L Tin Can", quantity: 100, ratePaise: 8950 },
      { item: "Carton 12", quantity: 50, ratePaise: 1450 },
    ]);
    await db.update(erpPurchaseOrders).set({ status: "Sent" }).where(eq(erpPurchaseOrders.id, a.poId));
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "20" })).ok);
    const row = (await mod("purchaseOrders").load(ctx)).rows.find((x) => x.id === a.poId);
    assert.ok(row?.actions?.some((x) => x.id === "edit" && !x.why), "Edit is offered on a received PO");

    const form = (await mod("purchaseOrders").formLoaders!.edit(ctx, a.poId))!;
    assert.ok(!form.header.find((f) => f.k === "vendor")?.readOnly, "the supplier can change");
    const lines = form.initLines!.map((l) => ({ ...l, qty: l.requirement.includes("Tin") ? "120" : l.qty, rate: l.requirement.includes("Tin") ? "91" : l.rate }));
    const before = await poRow(a.poId);
    const saved = await mod("purchaseOrders").forms!.edit(ctx, { ...form.init, vendor: "Bharat Chemicals" }, lines, a.poId);
    assert.ok(saved.ok, JSON.stringify(saved));

    const after = await poRow(a.poId);
    assert.equal(after.supplierId, "sup_b");
    assert.equal(after.poNumber, before.poNumber, "the number is the system's");
    assert.equal(after.revision, before.revision + 1, "a PO already with the supplier is revised");
    const pl = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, a.poId));
    const tin = pl.find((l) => l.rawMaterialId === "rm_can")!;
    assert.equal(tin.quantity, 120);
    assert.equal(tin.ratePaise, 9100);
    const line = await lineOf(a.poId);
    assert.equal(line.poLineId, tin.id, "the received line keeps its PO line");
    assert.equal(line.supplierId, "sup_b");
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    assert.match(lot.lotNo, /^BCCAN1/);
  });

  test("a PO item goods arrived on is not taken off", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [
      { item: "1 L Tin Can", quantity: 100, ratePaise: 8950 },
      { item: "Carton 12", quantity: 50, ratePaise: 1450 },
    ]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "10" })).ok);
    const form = (await mod("purchaseOrders").formLoaders!.edit(ctx, a.poId))!;
    const r = await mod("purchaseOrders").forms!.edit(ctx, form.init!, form.initLines!.filter((l) => !l.requirement.includes("Tin")), a.poId);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /Void those goods receipt lines first/);
    const ok2 = await mod("purchaseOrders").forms!.edit(ctx, form.init!, form.initLines!.filter((l) => !l.requirement.includes("Carton")), a.poId);
    assert.ok(ok2.ok, JSON.stringify(ok2));
    assert.equal((await db.select().from(erpPoLines).where(eq(erpPoLines.poId, a.poId))).length, 1, "the item with nothing received comes off");
  });

  test("a register lot moves to another PO line, and the GRN line it came from moves with it", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 100, ratePaise: 8950 }]);
    const b = await approvedPo("Asian Solvents", [{ item: "Carton 12", quantity: 100, ratePaise: 1450 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "25" })).ok);
    const line = await lineOf(a.poId);
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    const form = (await mod("register").formLoaders!.edit(ctx, lot.id))!;
    assert.equal(form.init?.po, a.po);
    assert.ok(!form.header.find((f) => f.k === "po")?.readOnly, "the PO is a pick on an edit");
    const saved = await mod("register").forms!.edit(ctx, { ...form.init, po: b.po, poLine: b.lines["Carton 12"] }, [], lot.id);
    assert.ok(saved.ok, JSON.stringify(saved));
    const [after] = await db.select().from(erpPurchases).where(eq(erpPurchases.id, lot.id));
    assert.equal(after.rawMaterialId, "rm_box");
    assert.equal(after.poId, b.poId);
    assert.match(after.lotNo, /^ASBOX12/);
    assert.equal((await db.select().from(erpInward).where(eq(erpInward.id, line.id)))[0].poLineId, after.poLineId);
  });

  test("a requirement on a PO is edited, item included: the PO line and what arrived on it follow", async () => {
    const ctx = await as(admin);
    const a = await approvedPo("Asian Solvents", [{ item: "1 L Tin Can", quantity: 100, ratePaise: 8950 }]);
    assert.ok((await grn(ctx, a.po, { poLine: a.lines["1 L Tin Can"], qty: "15" })).ok);
    const [pl] = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, a.poId));
    const row = (await mod("requisitions").load(ctx)).rows.find((x) => x.id === pl.requisitionId);
    assert.ok(row?.actions?.some((x) => x.id === "edit"), "Edit is offered on a requirement already on a PO");
    const form = (await mod("requisitions").formLoaders!.edit(ctx, pl.requisitionId))!;
    assert.ok(!form.header.find((f) => f.k === "item")?.readOnly, "the item can change");
    const saved = await mod("requisitions").forms!.edit(ctx, { ...form.init, item: "Carton 12", required: "90" }, [], pl.requisitionId);
    assert.ok(saved.ok, JSON.stringify(saved));
    const [req] = await db.select().from(erpRequisitions).where(eq(erpRequisitions.id, pl.requisitionId));
    assert.equal(req.rawMaterialId, "rm_box");
    assert.equal(req.requiredQty, 90);
    assert.equal((await db.select().from(erpPoLines).where(eq(erpPoLines.id, pl.id)))[0].rawMaterialId, "rm_box");
    const line = await lineOf(a.poId);
    assert.equal(line.rawMaterialId, "rm_box");
    const [lot] = await db.select().from(erpPurchases).where(eq(erpPurchases.inwardId, line.id));
    assert.match(lot.lotNo, /^ASBOX12/);
  });
});

describe("the Requirements list: sub-tabs, Create one PO, and the record's history", () => {
  type Panel = { whole?: boolean; data: { history: { at: string; text: string; open?: boolean }[]; summary: { qty: string; team: string | null; late: string | null }; po: { shared: string | null; progress: number } | null } };
  const grn = (ctx: Awaited<ReturnType<typeof as>>, po: string, line: Record<string, string>) =>
    mod("inward").forms!.new(ctx, { date: TODAY, po, godown: "Bhiwandi", transportMode: NONE }, [line]);

  test("each requirement is read under To order, On order, Received or Cancelled, and the counts are those rows", async () => {
    await db.insert(erpRawMaterials).values([
      { id: "rm_pail", serialNo: 95, name: "Steel Pail", code: "PAIL", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct", preferredSupplierId: "sup_a", pricePaise: 500 },
      { id: "rm_cap", serialNo: 96, name: "Pail Cap", code: "CAP", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct", preferredSupplierId: "sup_a" },
      { id: "rm_xyl", serialNo: 97, name: "Xylene", code: "XYL", unit: "Litre", materialType: "Chemical", testingList: [], purchaseMethod: "quotation" },
    ]);
    const raised = await mod("requisitions").forms!.new(await as(clerk), { date: TODAY, requiredBy: "2099-12-15", department: "Production Head", godown: "Bhiwandi", priority: "Medium", remarks: "For the pail line" }, [
      { item: "Steel Pail", required: "60" },
      { item: "Pail Cap", required: "60" },
      { item: "Xylene", required: "400" },
    ]);
    assert.ok(raised.ok, JSON.stringify(raised));
    const mine = await db.select().from(erpRequisitions).where(sql`required_by = '2099-12-15'`);
    const of = (rm: string) => mine.find((r) => r.rawMaterialId === rm)!;

    const a = await as(admin);
    let read = await mod("requisitions").load(a);
    const row = (rm: string) => read.rows.find((r) => r.id === of(rm).id)!;
    assert.deepEqual(read.spec.subtabs!.map((t) => t.l), ["To order", "On order", "Received", "Cancelled"], "the four sub-tabs, To order first — what the list opens on");
    const counts = () => Object.fromEntries(subtabCounts(read.spec, read.rows).map((c) => [c.id, c.n]));
    const bucketed = (b: string) => read.rows.filter((r) => r.v.bucket === b).length;
    assert.deepEqual(counts(), { toOrder: bucketed("toOrder"), onOrder: bucketed("onOrder"), received: bucketed("received"), cancelled: bucketed("cancelled") });
    assert.equal(read.rows.length, Object.values(counts()).reduce((x, y) => x + y, 0), "every requirement is under exactly one sub-tab");
    for (const rm of ["rm_pail", "rm_cap", "rm_xyl"]) assert.equal(row(rm).v.bucket, "toOrder");
    const before = counts();

    /* The row's next step: Create PO for a direct item, Link PO number for a quotation one — both started in the record. */
    const next = (rm: string) => row(rm).actions!.find((x) => x.primary)!;
    assert.deepEqual([next("rm_pail").id, next("rm_pail").opens], ["createPo", true]);
    assert.deepEqual([next("rm_xyl").id, next("rm_xyl").opens, next("rm_xyl").short], ["linkPo", true, "Link PO no."]);
    assert.equal(row("rm_pail").v.vendor, "Asian Solvents", "a direct item's supplier is the item's default until it has one");
    assert.equal(row("rm_xyl").v.vendor, "on Quotation manager");

    /* Create one PO: offered over requirements of one supplier, never across suppliers. */
    const bulk = read.spec.bulk!.find((b) => b.id === "createOnePo")!;
    assert.deepEqual([bulk.client, bulk.fits, bulk.same], ["startInRecord", "createPo", ["vendor"]]);
    assert.ok(bulkOffers([bulk], read.rows, [of("rm_pail").id, of("rm_cap").id]).length === 1, "two requirements of one supplier are offered one PO");
    assert.equal(bulkOffers([bulk], read.rows, [of("rm_pail").id, of("rm_xyl").id]).length, 0, "not across suppliers");

    /* What the record's Create PO sends with the other ticked requirement on it — one PO, a line each. */
    const made = await mod("requisitions").actions!.createPo(a, of("rm_pail").id, {
      vendor: "Asian Solvents",
      qty: "60",
      deliverTo: "Bhiwandi",
      deliveryDate: "2099-12-15",
      terms: "30 days credit",
      also: JSON.stringify([{ id: of("rm_cap").id, qty: "60" }]),
    });
    assert.ok(made.ok, JSON.stringify(made));
    const poId = (made.data as { poId: string }).poId;
    const lines = await db.select().from(erpPoLines).where(eq(erpPoLines.poId, poId)).orderBy(erpPoLines.sortOrder);
    assert.deepEqual(lines.map((l) => l.rawMaterialId), ["rm_pail", "rm_cap"], "one PO with both requirements as lines");

    /* The Xylene is cancelled, with a reason. */
    const confirm = await impact("erp-requirement-cancel", of("rm_xyl").id);
    assert.ok((await mod("requisitions").actions!.cancel(a, of("rm_xyl").id, { reason: "Bought elsewhere", ...confirm.values })).ok);

    read = await mod("requisitions").load(a);
    assert.equal(row("rm_pail").v.bucket, "onOrder");
    assert.equal(row("rm_cap").v.bucket, "onOrder");
    assert.equal(row("rm_xyl").v.bucket, "cancelled");
    const after = counts();
    assert.equal(after.toOrder, before.toOrder - 3);
    assert.equal(after.onOrder, before.onOrder + 2);
    assert.equal(after.cancelled, before.cancelled + 1);
    const receive = next("rm_pail");
    assert.deepEqual([receive.id, receive.on], ["receive", { screen: "purchaseOrders", id: poId }], "on order, the next step is the PO's Receive goods");

    /* Received in full at the gate: Received. */
    const [po] = await db.select().from(erpPurchaseOrders).where(eq(erpPurchaseOrders.id, poId));
    const got = await grn(a, `PO-${po.poNumber} · Asian Solvents`, { poLine: "1. Steel Pail", qty: "60" });
    assert.ok(got.ok, JSON.stringify(got));
    read = await mod("requisitions").load(a);
    assert.equal(row("rm_pail").v.bucket, "received");
    assert.equal(row("rm_cap").v.bucket, "onOrder", "its partner line is still waiting");
  });

  test("the record is whole: its facts down the side, and a history read from what happened", async () => {
    const a = await as(admin);
    const mine = await db.select().from(erpRequisitions).where(sql`required_by = '2099-12-15'`);
    const of = (rm: string) => mine.find((r) => r.rawMaterialId === rm)!;
    const { rows } = await mod("requisitions").load(a);
    const panel = (rm: string) => rows.find((r) => r.id === of(rm).id)!.panel as unknown as Panel;
    const rec = rows.find((r) => r.id === of("rm_pail").id)!;
    assert.equal(panel("rm_pail").whole, true, "no Details tab: the panel says every fact");
    assert.match(rec.ref ?? "", /^REQ-/);
    assert.equal(panel("rm_pail").data.summary.team, "Production Head");
    assert.equal(panel("rm_pail").data.summary.qty, "60");

    const said = (rm: string) => panel(rm).data.history.map((h) => h.text);
    const [po] = await db.select().from(erpPurchaseOrders).innerJoin(erpPoLines, eq(erpPoLines.poId, erpPurchaseOrders.id)).where(eq(erpPoLines.requisitionId, of("rm_pail").id));
    const name = `PO-${po.erp_purchase_orders.poNumber}`;
    assert.equal(said("rm_pail")[0], "Raised by Deepa Clerk for Production Head");
    assert.ok(said("rm_pail").includes(`${name} created with Asian Solvents by Kavita Admin`), said("rm_pail").join(" | "));
    assert.ok(said("rm_pail").some((t) => /^60 \w+ received at the gate · PR-\d+$/.test(t)), said("rm_pail").join(" | "));
    assert.ok(!panel("rm_pail").data.history.some((h) => h.open), "received in full: nothing is waiting");
    assert.equal(panel("rm_pail").data.po?.progress, 1);

    const cap = panel("rm_cap").data.history;
    assert.ok(cap.some((h) => h.text === `${name} created with Asian Solvents by Kavita Admin`), "the partner line's PO is in its history too");
    assert.deepEqual(cap[cap.length - 1], { at: "Waiting", text: "Goods at the gate", open: true });

    const xyl = said("rm_xyl");
    assert.ok(xyl.includes("Cancelled by Kavita Admin · Bought elsewhere"), xyl.join(" | "));
    assert.ok(!panel("rm_xyl").data.history.some((h) => h.open));
    /* In time order: raised first, cancelled after. */
    assert.ok(xyl.indexOf("Cancelled by Kavita Admin · Bought elsewhere") > 0);
  });
});

describe("Purchase orders and Goods in: sub-tabs, the gate, and what comes after a GRN", () => {
  const day = () => calendarDate(new Date());
  const shift = (n: number) => new Date(Date.parse(`${day()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const set = (poId: string, v: Partial<typeof erpPurchaseOrders.$inferInsert>) => db.update(erpPurchaseOrders).set(v).where(eq(erpPurchaseOrders.id, poId));
  const lineId = async (poId: string) => (await db.select().from(erpPoLines).where(eq(erpPoLines.poId, poId)))[0].id;
  const pos: Record<string, Awaited<ReturnType<typeof approvedPo>>> = {};
  type Start = { po: string; poLine: string; item: string };

  test("Purchase orders: To send · Waiting for goods · Part received · Done · Cancelled, each PO's next step and its delivery in words", async () => {
    await db.insert(erpSuppliers).values({ id: "sup_g", name: "Gate Traders", partyCode: "GT" });
    const a = await as(admin);
    /* Different items, so one GRN over the truck is three lots (a lot is supplier, item and PR). */
    const itemOf: Record<string, string> = { toSend: "Plain Carton", waiting: "Carton 12", part: "1 L Tin Can", done: "Carton 12", cancelled: "Carton 12" };
    for (const k of ["toSend", "waiting", "part", "done", "cancelled"]) pos[k] = await approvedPo("Gate Traders", [{ item: itemOf[k], quantity: k === "done" ? 50 : 100, ratePaise: 1000 }]);
    await set(pos.toSend.poId, { deliveryDate: day() });
    await set(pos.waiting.poId, { status: "Sent", deliveryDate: shift(-2) });
    await set(pos.part.poId, { status: "Sent", deliveryDate: shift(3) });
    await set(pos.cancelled.poId, { status: "Cancelled" });
    const got = (po: string, poLine: string, qty: string) => mod("inward").forms!.new(a, { date: day(), godown: "Bhiwandi", po, transportMode: NONE }, [{ poLine, qty }]);
    assert.ok((await got(pos.part.po, pos.part.lines["1 L Tin Can"], "40")).ok);
    assert.ok((await got(pos.done.po, pos.done.lines["Carton 12"], "50")).ok);

    const read = await mod("purchaseOrders").load(a);
    assert.deepEqual(read.spec.subtabs!.map((t) => t.l), ["To send", "Waiting for goods", "Part received", "Done", "Cancelled"], "the five sub-tabs, To send first");
    const counts = Object.fromEntries(subtabCounts(read.spec, read.rows).map((c) => [c.id, c.n]));
    for (const b of ["toSend", "waiting", "part", "done", "cancelled"]) assert.equal(counts[b], read.rows.filter((r) => r.v.bucket === b).length, b);
    assert.equal(read.rows.length, Object.values(counts).reduce((x, y) => x + y, 0), "every PO is under exactly one sub-tab");
    const row = (k: string) => read.rows.find((r) => r.id === pos[k].poId)!;
    for (const k of ["toSend", "waiting", "part", "done", "cancelled"]) assert.equal(row(k).v.bucket, k, k);
    const next = (k: string) => row(k).actions!.find((x) => x.primary && !x.tickHidden)?.id ?? null;
    assert.equal(next("toSend"), "share", "not yet with the supplier: Share…");
    assert.equal(next("waiting"), "receive", "goods owed: Receive");
    assert.equal(next("part"), "receive");
    assert.equal(next("done"), null, "done: no next step");
    assert.equal(row("waiting").actions!.find((x) => x.id === "receive")?.short, "Receive");
    /* Delivery is said against the business date. */
    assert.equal(row("toSend").v.dueWords, "today");
    assert.equal(row("waiting").v.late, "2 days late");
    assert.ok(row("waiting").flags.includes("deliveryLate"));
    assert.equal(row("part").v.dueWords, "in 3 days");
    assert.ok(row("part").flags.includes("dueSoon"));
    assert.equal(row("done").v.late, null, "nothing is late once it is done");
    assert.equal(row("done").v.dueWords, null);
    /* Received is read from the gate, never stored. */
    assert.equal(row("part").v.received, "40 of 100");
    assert.equal(row("part").v.progress, 0.4);
    assert.equal(row("done").v.progress, 1);
    /* The cards are the sub-tab's own: its name first, then value, late, due soon. */
    assert.deepEqual(read.spec.subtabs![1].view!.stats!.map((s) => s.l), ["Waiting for goods", "Value on order", "Delivery late", "Due in 3 days"]);
    /* The menu reads in blocks: print and receive, then the changes, then the take-backs. */
    const { menuBlock } = await import("@/lib/erp/action-ticks");
    const blocks = row("waiting").actions!.map((x) => menuBlock("purchaseOrders", x));
    assert.deepEqual([...blocks].sort(), blocks, `in block order: ${row("waiting").actions!.map((x) => x.id).join(", ")}`);
  });

  test("Expected at the gate: every PO line still to come, by supplier and godown, late first", async () => {
    const a = await as(admin);
    pos.amb = await approvedPo("Gate Traders", [{ item: "Plain Carton", quantity: 30, ratePaise: 500 }], { godown: "Ambernath" });
    await set(pos.amb.poId, { status: "Sent", deliveryDate: shift(-5) });
    const read = await mod("inward").load(a);
    const tab = read.spec.subtabs![0];
    assert.deepEqual(read.spec.subtabs!.map((t) => t.l), ["Expected at the gate", "Received today", "All receipts"]);
    assert.equal(tab.view?.groupAction, "receiveAll");
    const gate = read.rows.filter((r) => r.v.kind === "expected" && r.v.supplier === "Gate Traders");
    assert.deepEqual(
      gate.map((r) => r.id),
      [await lineId(pos.amb.poId), await lineId(pos.waiting.poId), await lineId(pos.toSend.poId), await lineId(pos.part.poId)],
      "the group with the most overdue line first; within a group late, then by due date; done and cancelled POs left out",
    );
    assert.equal(gate[0].v.group, "Gate Traders → Ambernath");
    assert.equal(gate[1].v.group, "Gate Traders → Bhiwandi");
    assert.equal(gate[1].v.late, "2 days late");
    assert.ok(gate[1].flags.includes("lateLine"));
    assert.equal(gate[2].v.dueWords, "today");
    assert.equal(gate[3].v.toCome, 60, "what is still to come, read against what arrived");
    assert.equal(gate[3].v.receivedQty, 40);
    assert.match(String(gate[1].v.groupLine), /^3 open lines · 1 late · ₹/);
    const counts = Object.fromEntries(subtabCounts(read.spec, read.rows).map((c) => [c.id, c.n]));
    assert.equal(counts.expected, read.rows.filter((r) => r.v.kind === "expected").length);
    assert.equal(counts.all, read.rows.filter((r) => r.v.kind !== "expected").length);
    assert.equal(counts.today, read.rows.filter((r) => r.v.kind === "receiptToday").length);
    assert.ok(counts.today >= 2, "today's two receipts are Received today");
    /* The row's next step and the group's: one line, or the whole truck. */
    assert.deepEqual(gate[1].actions!.filter((x) => x.loadsForm).map((x) => [x.id, x.l]), [["receive", "Receive"], ["receiveAll", "Receive from Gate Traders"]]);
  });

  test("Receive opens one GRN on that PO line; Receive from <supplier> on every open line of that delivery", async () => {
    const a = await as(admin);
    const one = await mod("inward").formLoaders!.receive(a, await lineId(pos.waiting.poId));
    assert.equal(one?.flow, "grn");
    assert.deepEqual(one!.data!.grnStart, [{ po: pos.waiting.po, poLine: pos.waiting.lines["Carton 12"], item: "Carton 12" }]);
    const truck = await mod("inward").formLoaders!.receiveAll(a, await lineId(pos.toSend.poId));
    const start = truck!.data!.grnStart as Start[];
    assert.deepEqual(start.map((s) => s.po), [pos.waiting.po, pos.toSend.po, pos.part.po], "Bhiwandi's three lines, never Ambernath's");
    assert.equal(truck!.init!.godown, "Bhiwandi");
    assert.equal(await mod("inward").formLoaders!.receive(a, await lineId(pos.done.poId)), null, "a line with nothing to come opens nothing");
    /* The GRN saves those lines as one receipt, and answers with what comes next for each. */
    const saved = await mod("inward").forms!.new(a, { date: day(), godown: "Bhiwandi", transportMode: NONE }, start.map((s) => ({ po: s.po, poLine: s.poLine, qty: "10" })));
    assert.ok(saved.ok, JSON.stringify(saved));
    const next = (saved.data as { next: GrnNext }).next;
    assert.equal(next.supplier, "Gate Traders");
    assert.equal(next.godown, "Bhiwandi");
    assert.deepEqual(next.pos, [pos.waiting.po, pos.toSend.po, pos.part.po].map((p) => p.split(" · ")[0]));
    assert.equal(next.lines.length, 3);
    for (const l of next.lines) {
      assert.deepEqual(l.labels, { kind: "none", label: "Not needed" }, "a carton or a can needs no drum label");
      assert.deepEqual(l.testing, { kind: "none", label: "Not required" });
      assert.equal(l.bill.kind, "record");
      assert.match((l.bill as { href: string }).href, /^\/erp\/bills\?open=/);
    }
    const [inward] = await db.select().from(erpInward).where(eq(erpInward.prNumber, next.pr)).limit(1);
    assert.ok(inward, "the PR the dialog names is the one saved");
    /* SAME TRUCK, MORE ITEMS keeps to its supplier: another supplier's goods are not added to this PR. */
    const other = await approvedPo("Bharat Chemicals", [{ item: "Plain Carton", quantity: 5 }]);
    const wrong = await mod("inward").forms!.new(a, { date: day(), godown: "Bhiwandi", pr: String(next.pr), prFixed: String(next.pr) }, [{ po: other.po, poLine: other.lines["Plain Carton"], qty: "5" }]);
    assert.ok(!wrong.ok && /another supplier/.test(wrong.error), JSON.stringify(wrong));
  });

  test("What's next for chemicals: labels wait for the test, or print now from the register; the bill only for who may record it", async () => {
    const a = await as(admin);
    const chem = await approvedPo("Gate Traders", [
      { item: "Toluene", quantity: 400, ratePaise: 9000 },
      { item: "MEK", quantity: 200, ratePaise: 9000 },
    ]);
    const saved = await mod("inward").forms!.new(a, { date: day(), godown: "Bhiwandi", po: chem.po, transportMode: NONE }, [
      { poLine: chem.lines.Toluene, drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "2", qty: "400" },
      { poLine: chem.lines.MEK, drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", weight: "220", emptyDrum: "20" },
    ]);
    assert.ok(saved.ok, JSON.stringify(saved));
    const [tol, mek] = (saved.data as { next: GrnNext }).next.lines;
    assert.equal(tol.item, "Toluene");
    assert.deepEqual(tol.testing, { kind: "waiting", label: "Sent to Mixing & Blending", tone: "warn" }, "a chemical with tests goes to the team that tests it");
    assert.deepEqual(tol.labels, { kind: "waiting", label: "After testing", tone: "neutral" }, "no lot in the register yet, so no label");
    assert.deepEqual(tol.bill, { kind: "waiting", label: "To come", tone: "neutral" });
    assert.match(tol.facts, /^400 Litre · 2 drums · lot GTTOL\d+ · PO-\d+$/);
    assert.equal(mek.labels.kind, "print");
    assert.equal(mek.labels.label, "Print 1 label");
    const [lot] = await db.select().from(erpPurchases).where(and(eq(erpPurchases.rawMaterialId, "rm_mek"), eq(erpPurchases.supplierId, "sup_g")));
    assert.equal((mek.labels as { href: string }).href, `/erp/print-labels?purchase=${lot.id}`, "the real label print for that purchase");
    assert.deepEqual(mek.testing, { kind: "none", label: "Not required" });

    /* Without purchase money the bill is not offered: Bills would refuse it. */
    await db.execute(sql`delete from erp_user_powers where user_id = ${clerk.id}`);
    const c = await as(clerk);
    const again = await approvedPo("Gate Traders", [{ item: "Carton 12", quantity: 10 }]);
    const plain = await mod("inward").forms!.new(c, { date: day(), godown: "Bhiwandi", po: again.po, transportMode: NONE }, [{ poLine: again.lines["Carton 12"], qty: "10" }]);
    assert.ok(plain.ok, JSON.stringify(plain));
    assert.deepEqual((plain.data as { next: GrnNext }).next.lines[0].bill, { kind: "waiting", label: "To come", tone: "neutral" });
  });
});
