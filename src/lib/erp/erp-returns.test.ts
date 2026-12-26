/**
 * Material returns, end to end, against a real database through the real
 * screen handlers:
 *
 *   vendor:   GRN lot → purchase return → approval (owner above the limit)
 *             → debit note (no stock) → return outward → confirmed (stock minus)
 *   customer: dispatched line → return → inward (quarantine) → credit note
 *             → QC: reuse into the same FG lot, rework into SFG, chemical scrap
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
import {
  appAccess,
  appSettings,
  complaints,
  customers,
  erpBatchCodes,
  erpCustomerReturns,
  erpDebitNotes,
  erpReturnDispositions,
  erpReworkOrders,
  erpFgEntries,
  erpFgFills,
  erpOrderDetails,
  erpOrders,
  erpPackEntries,
  erpPackLines,
  erpProductPacking,
  erpPurchaseReturns,
  erpPurchases,
  erpRawMaterials,
  erpRmEntries,
  erpSfgLines,
  erpSuppliers,
  erpUserPowers,
  finishedGoods,
  productBrands,
  productFormulations,
  products,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { erpContext } from "@/lib/erp/access";
import { lineOption, lotOption, returnableLines, returnableLots, returnsSummary } from "@/lib/erp/returns";
import { screenModule } from "@/lib/erp/screens";
import { fgLots, fgRates, packBatchCosting, packLots, rmLots, sfgLots, sfgRates } from "@/lib/erp/stock";
import { traceCode } from "@/lib/erp/traceability";
import { impactPart } from "@/lib/erp/ui";
import { impactReport } from "@/lib/impact/registry";
import { IMPACT_FIELD, type ImpactReport } from "@/lib/impact/types";
import { testPhone } from "@/lib/test-phone";

/** The report the impact modal shows, and the payload it sends back with the act — typed exactly as asked. */
async function confirmed(kind: string, recordId: string): Promise<{ report: ImpactReport; values: Record<string, string> }> {
  const r = await impactReport(kind, recordId);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return { report: r.data, values: { [IMPACT_FIELD]: JSON.stringify({ typed: r.data.confirmWord, fingerprint: r.data.fingerprint }) } };
}

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const BHW = "erpg_bhiwandi";
const tag = randomUUID().slice(0, 6);

async function makeUser(name: string, level: "associate" | "manager" | "admin") {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@returns.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2).toUpperCase() })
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
const msg = (r: { ok: boolean; fieldErrors?: { message: string }[]; error?: string; message?: string }) => (r.ok ? (r.message ?? "ok") : (r.fieldErrors?.[0]?.message ?? r.error ?? "?"));
async function setting(key: string, value: unknown) {
  await db.insert(appSettings).values({ key, value, valueType: "integer", category: "erp", label: key }).onConflictDoUpdate({ target: appSettings.key, set: { value } });
  invalidateConfig();
}
const stockOf = async (lot: string) => (await rmLots()).filter((l) => l.lotNo === lot).reduce((a, l) => a + l.stock, 0);

let admin: typeof users.$inferSelect;
let clerk: typeof users.$inferSelect;
let head: typeof users.$inferSelect;
let fgId = "";

before(async () => {
  await db.execute(sql`
    truncate users, customers, complaints, erp_suppliers, erp_raw_materials, erp_purchases, erp_rm_entries, erp_user_powers, erp_orders, erp_batch_codes,
             erp_order_details, erp_fg_entries, erp_sfg_entries, erp_sfg_qc, erp_scrap_entries, erp_units, erp_unit_events, erp_purchase_returns,
             erp_debit_notes, erp_return_outwards, erp_customer_returns, erp_return_dispositions, erp_rework_orders, erp_waste_disposals,
             audit_log restart identity cascade`);
  await db.execute(sql`update erp_series set last = 0`);
  await setting("erp.returns.ownerApprovalPaise", 10_000_000);
  admin = await makeUser("Kavita Owner", "admin");
  clerk = await makeUser("Ravi Stores", "associate");
  head = await makeUser("Pooja Head", "manager");
  await db.insert(erpUserPowers).values([
    { userId: head.id, power: "returnApprove", grantedById: admin.id },
    { userId: head.id, power: "returnQc", grantedById: admin.id },
    { userId: head.id, power: "viewPurchaseMoney", grantedById: admin.id },
  ]);

  await db.execute(sql`insert into erp_transporters (id, name) values ('etr_returns_shree', 'Shree Roadways') on conflict do nothing`);

  /* A raw-material lot of 100 L at ₹100 a litre + 18% GST, all on the shelf. */
  await db.insert(erpSuppliers).values({ id: "sup_a", name: "Solvent Supplier A", partyCode: "SA" });
  await db.insert(erpRawMaterials).values({ id: "rm_tol", serialNo: 1, name: "Toluene", code: "TOL", unit: "Litre", materialType: "Chemical" });
  for (const [pid, lot] of [
    ["pur_a", "SA-TOL-1"],
    ["pur_b", "SA-TOL-2"],
  ])
    await db.insert(erpPurchases).values({ id: pid, prNumber: pid === "pur_a" ? 501 : 502, purchaseDate: "2026-09-01", supplierId: "sup_a", rawMaterialId: "rm_tol", lotNo: lot, quantity: 100, unit: "Litre", godownId: BHW, ratePaise: 10_000, gstBp: 1800, billNumber: "SA/77", source: "manual" } as typeof erpPurchases.$inferInsert);
  await db.insert(erpRmEntries).values([
    { id: id("rme"), sourceType: "purchase", sourceId: "pur_a", entryDate: "2026-09-01", rawMaterialId: "rm_tol", lotNo: "SA-TOL-1", godownId: BHW, quantity: 100 },
    { id: id("rme"), sourceType: "purchase", sourceId: "pur_b", entryDate: "2026-09-01", rawMaterialId: "rm_tol", lotNo: "SA-TOL-2", godownId: BHW, quantity: 100 },
  ]);

  /* A dispatched order line: 10 loose 1 L cans of lot FG9BH at ₹200 a can. */
  const fId = id("form");
  const bId = id("brand");
  fgId = id("fg");
  const sku = id("sku");
  await db.insert(productFormulations).values({ id: fId, name: `RTN Nano ${tag}`, slug: `rtn-${tag}` });
  await db.insert(productBrands).values({ id: bId, name: `RTN Nano ${tag}`, slug: `rtn-b-${tag}`, formulationId: fId });
  await db.insert(finishedGoods).values({ id: fgId, name: `RTN Nano 1 L ${tag}`, slug: `rtn-fg-${tag}`, brandId: bId, formulationId: fId, millilitres: 1000 });
  await db.insert(products).values({ id: sku, name: `RTN Nano ${tag} - 1 Liter (Loose)`, finishedGoodId: fgId, brandId: bId, formulationId: fId, millilitresPerCan: 1000, cansPerBox: 1 });
  await db.insert(customers).values({ id: "cus_r", name: "Return Paints", city: "Pune", phone: "9876500777", kind: "customer" });
  await db.insert(erpFgEntries).values({ id: id("efe"), sourceType: "fill", sourceId: id("fill"), entryDate: "2026-09-02", finishedGoodId: fgId, lotCode: "FG9BH", godownId: BHW, quantity: 30, skuId: sku });
  await db.insert(erpOrders).values({ id: "ord_r", orderNo: 91, orderDate: "2026-09-03", godownId: BHW, billingCustomerId: "cus_r", deliveryCustomerId: "cus_r", skuId: sku, qtyCans: 10, ratePaise: 20_000, tallyBillNo: "MMI/26-27/9", status: "Ready" } as typeof erpOrders.$inferInsert);
  await db.insert(erpBatchCodes).values({ id: id("ebc"), orderId: "ord_r", lotFrom: "fg", lotCode: "FG9BH", finishedGoodId: fgId, godownId: BHW, quantity: 10 });
  await db.insert(erpOrderDetails).values({ orderId: "ord_r", gstBp: 1800, dispatchStatus: "Dispatched", dispatchDate: "2026-09-04" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("vendor side", () => {
  test("a purchase return is linked to its GRN lot and cannot exceed what is there", async () => {
    const lot = (await returnableLots()).find((l) => l.lotNo === "SA-TOL-1")!;
    assert.equal(lot.returnable, 100);
    const c = await as(clerk);
    const over = await mod("vendorReturns").forms!.new(c, { lot: lotOption(lot), date: "2026-10-01", qty: "120", reason: "Quality defect" }, []);
    assert.equal(over.ok, false, "more than the lot received is refused");
    const r = await mod("vendorReturns").forms!.new(c, { lot: lotOption(lot), date: "2026-10-01", qty: "20", reason: "Quality defect", remarks: "Cloudy" }, []);
    assert.ok(r.ok, msg(r));
    const [ret] = await db.select().from(erpPurchaseReturns).where(eq(erpPurchaseReturns.lotNo, "SA-TOL-1"));
    assert.equal(Number(ret.totalPaise), 236_000, "20 L × ₹100 + 18% GST");
    assert.equal(ret.needsOwner, false);
  });

  test("approval issues the debit note and moves no stock; the raiser cannot approve their own", async () => {
    const [ret] = await db.select().from(erpPurchaseReturns).where(eq(erpPurchaseReturns.lotNo, "SA-TOL-1"));
    assert.equal((await mod("vendorReturns").actions!.approve(await as(clerk), ret.id, {})).ok, false);
    const ok = await mod("vendorReturns").actions!.approve(await as(head), ret.id, {});
    assert.ok(ok.ok, msg(ok));
    const [dn] = await db.select().from(erpDebitNotes).where(eq(erpDebitNotes.purchaseReturnId, ret.id));
    assert.equal(dn.status, "issued");
    assert.equal(Number(dn.totalPaise), 236_000);
    assert.equal(await stockOf("SA-TOL-1"), 100, "a debit note is financial only");
  });

  test("stock leaves only when the outward is confirmed, and a reversal gives it back", async () => {
    const [ret] = await db.select().from(erpPurchaseReturns).where(eq(erpPurchaseReturns.lotNo, "SA-TOL-1"));
    const h = await as(head);
    const unlisted = await mod("vendorReturns").actions!.prepareOutward(h, ret.id, { godown: "Bhiwandi", date: "2026-10-02", transporter: "Some Tempo", vehicle: "MH04 1234" });
    assert.match(msg(unlisted), /"Some Tempo" is not on the transporter list/, "the transporter comes from ERP → Logistics → Transporters");
    const prep = await mod("vendorReturns").actions!.prepareOutward(h, ret.id, { godown: "Bhiwandi", date: "2026-10-02", transporter: "shree roadways", vehicle: "MH04 1234" });
    assert.ok(prep.ok, msg(prep));
    assert.equal(await stockOf("SA-TOL-1"), 100, "a prepared outward changes nothing");
    const conf = await mod("vendorReturns").actions!.confirmOutward(h, ret.id, {});
    assert.ok(conf.ok, msg(conf));
    assert.equal(await stockOf("SA-TOL-1"), 80);
    assert.match(msg(await mod("vendorReturns").actions!.reverseOutward(h, ret.id, { reason: "Lorry turned back at the gate" })), /Check what this affects/, "a reversal is confirmed through the impact modal");
    const back = await confirmed("erp-return-outward-reverse", ret.id);
    const lotBack = back.report.items.find((i) => i.effect === "changed" && /come back into lot SA-TOL-1/.test(i.label));
    assert.equal(lotBack?.count, 20, "the report names the stock coming back");
    assert.ok(back.report.items.some((i) => i.app === "Accounts" && i.effect === "kept" && /debit note DN-\d+ stays issued/.test(i.label)), "and that the debit note does not go with it");
    const rev = await mod("vendorReturns").actions!.reverseOutward(h, ret.id, { reason: "Lorry turned back at the gate", ...back.values });
    assert.ok(rev.ok, msg(rev));
    assert.equal(await stockOf("SA-TOL-1"), 100);
    assert.ok((await mod("vendorReturns").actions!.prepareOutward(h, ret.id, { godown: "Bhiwandi", date: "2026-10-03" })).ok);
    assert.ok((await mod("vendorReturns").actions!.confirmOutward(h, ret.id, {})).ok);
    assert.equal(await stockOf("SA-TOL-1"), 80);
    const trace = await traceCode("SA-TOL-1");
    assert.ok(trace?.forward.some((f) => f.stage === "Material returns" && f.rows.some((r) => /PRN-1/.test(r.text))), "the lot's trace shows its return");
  });

  test("above the limit the owner approves too, and only the owner", async () => {
    await setting("erp.returns.ownerApprovalPaise", 100_000);
    const lot = (await returnableLots()).find((l) => l.lotNo === "SA-TOL-2")!;
    assert.ok((await mod("vendorReturns").forms!.new(await as(clerk), { lot: lotOption(lot), date: "2026-10-04", qty: "10", reason: "Damaged material" }, [])).ok);
    const [ret] = await db.select().from(erpPurchaseReturns).where(eq(erpPurchaseReturns.lotNo, "SA-TOL-2"));
    assert.ok((await mod("vendorReturns").actions!.approve(await as(head), ret.id, {})).ok);
    assert.equal((await db.select().from(erpDebitNotes).where(eq(erpDebitNotes.purchaseReturnId, ret.id))).length, 0, "no debit note before the owner");
    assert.equal((await mod("vendorReturns").actions!.ownerApprove(await as(head), ret.id, {})).ok, false);
    const own = await mod("vendorReturns").actions!.ownerApprove(await as(admin), ret.id, {});
    assert.ok(own.ok, msg(own));
    assert.equal((await db.select().from(erpDebitNotes).where(eq(erpDebitNotes.purchaseReturnId, ret.id))).length, 1);
    const withDn = await confirmed("erp-vendor-return", ret.id);
    assert.ok(withDn.report.items.some((i) => i.app === "Accounts" && /debit note DN-\d+ cancelled/.test(i.label)), JSON.stringify(withDn.report.items));
    const cancel = await mod("vendorReturns").actions!.cancel(await as(head), ret.id, { reason: "Supplier replaced it instead", ...withDn.values });
    assert.ok(cancel.ok, msg(cancel));
    const [dn] = await db.select().from(erpDebitNotes).where(eq(erpDebitNotes.purchaseReturnId, ret.id));
    assert.equal(dn.status, "cancelled", "cancelled with its return, and kept");
    await setting("erp.returns.ownerApprovalPaise", 10_000_000);
  });
});

describe("customer side", () => {
  const fgStock = async () => (await fgLots()).filter((l) => l.lotCode === "FG9BH").reduce((a, l) => a + l.stock, 0);

  test("a return is linked to the dispatched line and cannot exceed what was sent", async () => {
    const line = (await returnableLines()).find((l) => l.lotCode === "FG9BH")!;
    assert.equal(line.sent, 10);
    const c = await as(clerk);
    assert.equal((await mod("customerReturns").forms!.new(c, { line: lineOption(line), date: "2026-10-05", qty: "11", reason: "Quality defect" }, [])).ok, false);
    const r = await mod("customerReturns").forms!.new(c, { line: lineOption(line), date: "2026-10-05", qty: "4", reason: "Quality defect", remarks: "Settled in the can" }, []);
    assert.ok(r.ok, msg(r));
    const [ret] = await db.select().from(erpCustomerReturns);
    assert.equal(Number(ret.totalPaise), 94_400, "4 cans × ₹200 + 18% GST");
  });

  test("received into quarantine, not saleable; no credit note until QC has decided", async () => {
    const before = await fgStock();
    const [ret] = await db.select().from(erpCustomerReturns);
    const h = await as(head);
    const rec = await mod("customerReturns").actions!.receive(h, ret.id, { qty: "4", godown: "Bhiwandi" });
    assert.ok(rec.ok, msg(rec));
    assert.equal(await fgStock(), before, "quarantine is not FG stock");
    assert.match(msg(await mod("customerReturns").actions!.approveCredit(await as(admin), ret.id, {})), /QC decides everything received first/);
  });

  test("QC splits it: 2 reused into the same lot, 1 reworked into SFG, 1 to chemical scrap", async () => {
    const before = await fgStock();
    const [ret] = await db.select().from(erpCustomerReturns);
    const h = await as(head);
    assert.equal((await mod("returnQc").actions!.decide(await as(clerk), ret.id, { kind: "Reusable as is", qty: "2", godown: "Bhiwandi" })).ok, false, "QC needs the power");
    assert.ok((await mod("returnQc").actions!.decide(h, ret.id, { kind: "Reusable as is", qty: "2", godown: "Bhiwandi" })).ok);
    assert.equal(await fgStock(), before + 2, "back into the existing FG lot");
    assert.equal((await mod("returnQc").actions!.decide(h, ret.id, { kind: "Rework", qty: "5", godown: "Bhiwandi" })).ok, false, "more than is left in quarantine");
    assert.ok((await mod("returnQc").actions!.decide(h, ret.id, { kind: "Rework", qty: "1", godown: "Bhiwandi" })).ok);
    assert.ok((await mod("returnQc").actions!.decide(h, ret.id, { kind: "Chemical scrap", qty: "1", godown: "Bhiwandi", scrapKg: "0.9" })).ok);
    const [w] = (await db.execute(sql`select id, sfg_lot_code as lot from erp_rework_orders`)) as unknown as { id: string; lot: string }[];
    assert.equal((await mod("reworkOrders").actions!.complete(h, w.id, { output: "2", operator: "Mixer" })).ok, false, "more out than in is refused");
    const done = await mod("reworkOrders").actions!.complete(h, w.id, { output: "0.8", operator: "Mixer", date: "2026-10-06" });
    assert.ok(done.ok, msg(done));
    const [sfg] = (await db.execute(sql`select quantity::float8 as q from erp_sfg_entries where source_type = 'rework'`)) as unknown as { q: number }[];
    assert.equal(sfg.q, 0.8);
    const [qc] = (await db.execute(sql`select status from erp_sfg_qc where lot_code = ${w.lot}`)) as unknown as { status: string }[];
    assert.equal(qc.status, "Pending", "reworked SFG waits for SFG QC");
    const [scrap] = (await db.execute(sql`select category, quantity::float8 as q from erp_scrap_entries`)) as unknown as { category: string; q: number }[];
    assert.equal(scrap.category, "Chemical Scrap");
    const s = await returnsSummary();
    assert.equal(s.customer.pendingQc, 0);
    assert.equal(s.customer.recoveredLitres, 2.8);
  });

  test("once QC has decided it all, the credit note goes to Accounts and moves no stock", async () => {
    const before = await fgStock();
    const [ret] = await db.select().from(erpCustomerReturns);
    const cn = await mod("customerReturns").actions!.approveCredit(await as(admin), ret.id, {});
    assert.ok(cn.ok, msg(cn));
    const [r2] = await db.select().from(erpCustomerReturns);
    const [cm] = await db.select().from(complaints).where(eq(complaints.id, r2.complaintId!));
    assert.equal(cm.requestCn, true);
    assert.equal(Number(cm.cnAmount), 94_400);
    assert.equal(await fgStock(), before);
  });

  test("the transport cost takes 0, and changes after receipt only with the returns power", async () => {
    const [ret] = await db.select().from(erpCustomerReturns);
    const act = async (who: typeof users.$inferSelect, transportCost: string) => mod("customerReturns").actions!.editTransport(await as(who), ret.id, { transportCost, transportNote: "Paid at the gate" });
    assert.equal((await act(clerk, "900")).ok, false);
    assert.equal((await act(head, "-1")).ok, false);
    assert.ok((await act(head, "0")).ok);
    const r = await act(head, "900");
    assert.ok(r.ok, msg(r));
    const [now] = await db.select().from(erpCustomerReturns).where(eq(erpCustomerReturns.id, ret.id));
    assert.equal(Number(now.transportCostPaise), 90_000);
    assert.equal(Number(now.totalPaise), Number(ret.totalPaise), "never on the credit note");
  });

  test("a short receipt is credited on what arrived, and the rest is free to return again", async () => {
    const line = async () => (await returnableLines()).find((l) => l.lotCode === "FG9BH")!;
    const before = (await line()).returned;
    const made = await mod("customerReturns").forms!.new(await as(clerk), { line: lineOption(await line()), date: "2026-10-07", qty: "3", reason: "Quality defect" }, []);
    assert.ok(made.ok, msg(made));
    assert.equal((await line()).returned, before + 3, "until it arrives, the whole quantity is claimed");
    const ret = (await db.select().from(erpCustomerReturns)).find((r) => Number(r.quantity) === 3)!;
    const h = await as(head);
    const rec = await mod("customerReturns").actions!.receive(h, ret.id, { qty: "2", godown: "Bhiwandi" });
    assert.match(msg(rec), /1 short/);
    assert.equal((await line()).returned, before + 2);
    assert.ok((await mod("returnQc").actions!.decide(h, ret.id, { kind: "Waste disposal", qty: "2", wasteReason: "Contaminated on the way back" })).ok);
    assert.ok((await mod("customerReturns").actions!.approveCredit(await as(admin), ret.id, {})).ok);
    const after = (await db.select().from(erpCustomerReturns).where(eq(erpCustomerReturns.id, ret.id)))[0];
    assert.equal(Number(after.totalPaise), 47_200, "2 cans × ₹200 + 18% GST, not the 3 recorded");
    const [cm] = await db.select().from(complaints).where(eq(complaints.id, after.complaintId!));
    assert.equal(Number(cm.cnAmount), 47_200);
  });

  test("a reuse decision can be reversed while its stock is still there", async () => {
    const before = await fgStock();
    const [ret] = await db.select().from(erpCustomerReturns);
    const rows = (await mod("customerReturns").load(await as(head))).rows;
    const row = rows.find((r) => r.id === ret.id)!;
    const action = row.actions!.find((a) => a.id === "reverseDecision")!;
    const choice = action.prompt!.fields[0].opts!.find((o) => /Reusable/.test(o))!;
    assert.equal(action.impact?.withValue, "decision", "the report is about the decision the prompt picks");
    const undo = await confirmed("erp-qc-decision", impactPart(ret.id, choice));
    assert.ok(undo.report.items.some((i) => i.effect === "deleted" && /cans leave FG lot FG9BH/.test(i.label) && i.count === 2), JSON.stringify(undo.report.items));
    assert.match(msg(await mod("customerReturns").actions!.reverseDecision(await as(head), ret.id, { decision: choice, reason: "QC re-tested, it is not fit" })), /Check what this affects/);
    const rev = await mod("customerReturns").actions!.reverseDecision(await as(head), ret.id, { decision: choice, reason: "QC re-tested, it is not fit", ...undo.values });
    assert.ok(rev.ok, msg(rev));
    assert.equal(await fgStock(), before - 2);
  });

  test("a line that went out with no lot allocated — the Taken Order history — can be returned against the batch on the cans", async () => {
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const sku = (await db.select().from(erpOrders).where(eq(erpOrders.id, "ord_r")))[0].skuId;
    await db.insert(erpOrders).values([
      { id: "ord_h", orderNo: 92, orderDate: day(5), godownId: BHW, billingCustomerId: "cus_r", deliveryCustomerId: "cus_r", skuId: sku, qtyCans: 6, ratePaise: 20_000, tallyBillNo: "MMI/26-27/10", status: "Ready", entryStatus: "Done", source: "sheet" },
      { id: "ord_old", orderNo: 93, orderDate: day(400), godownId: BHW, billingCustomerId: "cus_r", deliveryCustomerId: "cus_r", skuId: sku, qtyCans: 6, ratePaise: 20_000, status: "Ready", entryStatus: "Done", source: "sheet" },
      { id: "ord_open", orderNo: 94, orderDate: day(5), godownId: BHW, billingCustomerId: "cus_r", deliveryCustomerId: "cus_r", skuId: sku, qtyCans: 6, ratePaise: 20_000, status: "Under Process" },
    ] as (typeof erpOrders.$inferInsert)[]);
    const lines = await returnableLines();
    const line = lines.find((l) => l.orderId === "ord_h")!;
    assert.ok(line, "a sheet line marked Ready and Done is offered though it has no batch codes");
    assert.equal(line.lotCode, null);
    assert.equal(line.sent, 6, "in cans");
    assert.ok(!lines.some((l) => l.orderId === "ord_old"), "older than erp.returns.unallocatedDays is not offered");
    assert.ok(!lines.some((l) => l.orderId === "ord_open"), "a line still being worked has not gone out");

    const form = (await mod("customerReturns").load(await as(clerk))).spec.newForm!;
    assert.ok(form.header.find((f) => f.k === "line")!.opts!.includes(lineOption(line)), "the form offers it");
    const box = form.header.find((f) => f.k === "batch")!;
    assert.ok(box, "and asks for the batch off the label");
    const product = form.header.find((f) => f.k === "product")!.fillBy!.map[lineOption(line)];
    assert.equal(box.optsBy!.by, "product", "listed once per product: a list per line is too big to send on the real book");
    assert.ok(box.optsBy!.map[product].includes("FG9BH"), "the product's batches are offered");

    const c = await as(clerk);
    const noBatch = await mod("customerReturns").forms!.new(c, { line: lineOption(line), date: "2026-10-07", qty: "2", reason: "Quality defect" }, []);
    assert.match(msg(noBatch), /batch printed on the returned cans/);
    const typed = await mod("customerReturns").forms!.new(c, { line: lineOption(line), date: "2026-10-07", qty: "2", reason: "Quality defect", batch: "fg5bh" }, []);
    assert.match(msg(typed), /no batch FG5BH of this product/, "a batch nobody made is refused");
    await db.insert(erpFgEntries).values({ id: id("efe"), sourceType: "opening", sourceId: id("open"), entryDate: "2026-09-01", finishedGoodId: fgId, lotCode: "FG5BH", godownId: BHW, quantity: 1 });
    const r = await mod("customerReturns").forms!.new(c, { line: lineOption(line), date: "2026-10-07", qty: "2", reason: "Quality defect", batch: "fg5bh" }, []);
    assert.ok(r.ok, msg(r));
    const [ret] = await db.select().from(erpCustomerReturns).where(eq(erpCustomerReturns.orderId, "ord_h"));
    assert.equal(ret.batchCodeId, null);
    assert.equal(ret.lotCode, "FG5BH");
    assert.equal(Number(ret.totalPaise), 47_200, "2 cans × ₹200 + 18% GST");
    assert.equal((await returnableLines()).find((l) => l.orderId === "ord_h")!.returned, 2, "what is returned counts against the line");
    const rows = (await mod("customerReturns").load(await as(head))).rows;
    assert.ok(rows.some((x) => x.id === ret.id), "and it is on the Returns list");
    const rec = await mod("customerReturns").actions!.receive(await as(head), ret.id, { qty: "2", godown: "Bhiwandi" });
    assert.ok(rec.ok, msg(rec));
    assert.ok((await mod("returnQc").load(await as(head))).rows.some((x) => x.id === ret.id), "received, it waits in Quarantine & QC");
  });

  test("every returns screen loads, and the order's trace shows the return", async () => {
    const a = await as(admin);
    for (const k of ["vendorReturns", "debitNotes", "returnOutwards", "customerReturns", "returnQc", "reworkOrders", "wasteDisposals"]) {
      const l = await mod(k).load(a);
      assert.equal(l.spec.screen, k);
    }
    const t = await traceCode("FG9BH");
    assert.ok(t?.forward.some((f) => f.stage === "Material returns"), "the FG lot's trace shows its customer return");
  });
});

describe("cost of returned cans", () => {
  test("a lot repacked from returned cans costs what its batch did, without the box; an intact box keeps it", async () => {
    await db.execute(sql`truncate erp_fg_fills, erp_pack_lines, erp_sfg_lines`);
    const [p] = await db.select().from(products).where(eq(products.finishedGoodId, fgId));
    const formulationId = p.formulationId!;
    await db.insert(erpRawMaterials).values({ id: "rm_can", serialNo: 2, name: "Can 1 L", code: "CAN", unit: "Unit", materialType: "Packing", pricePaise: 2_000 } as typeof erpRawMaterials.$inferInsert);
    await db.insert(erpProductPacking).values({ productId: p.id, emptyBoxesRequired: 1, boxRatePaise: 3_400 } as typeof erpProductPacking.$inferInsert);
    await db.insert(erpSfgLines).values({ id: id("esl"), sfgNo: 1, batchDate: "2026-09-02", godownId: BHW, formulationId, batches: 1, rawMaterialId: "rm_tol", rmLotNo: "SA-TOL-1", qtyPerBatch: 40, totalUse: 40, lotCode: "SFGC" });
    await db.insert(erpFgFills).values({ id: id("fill"), fgNum: 1, fillDate: "2026-09-02", godownId: BHW, formulationId, sfgLotCode: "SFGC", finishedGoodId: fgId, canSize: 1, canUseId: "rm_can", packingType: "Can", cans: 40, lotCode: "FGC" });
    const pack = (batchSerial: number, batchNo: string, fgLotCode: string, cans: number) =>
      db.insert(erpPackLines).values({ id: id("epl"), batchSerial, batchNo, packDate: "2026-09-03", godownId: BHW, finishedGoodId: fgId, skuId: p.id, boxes: 1, fgLotCode, cans });
    const back = (lotCode: string, quantity: number) =>
      db.insert(erpFgEntries).values({ id: id("efe"), sourceType: "return", sourceId: id("erd"), entryDate: "2026-09-05", finishedGoodId: fgId, lotCode, godownId: BHW, quantity, skuId: p.id });
    const perCan = async (lot: string) => (await fgRates([lot])).get(`${fgId}|${lot}`)?.perCanPaise;

    await pack(1, "FPC1", "FGC", 32);
    const original = (await perCan("FGC"))!;
    assert.ok(original > 0);
    const intact = (await packBatchCosting(["FPC1"])).get("FPC1")!.amountPaise;
    assert.equal(intact, 32 * original + 3_400, "a box that stays a box keeps its cost");
    assert.equal(await perCan("FPC1"), undefined, "nothing returned yet");

    await back("FPC1", 32);
    assert.equal(await perCan("FPC1"), original, "no box in the can cost");
    await pack(2, "FPC2", "FPC1", 32);
    assert.equal((await packBatchCosting(["FPC2"])).get("FPC2")!.amountPaise, 32 * original + 3_400, "the new box, once");
    await back("FPC2", 8);
    assert.equal(await perCan("FPC2"), original, "returned and repacked twice");

    await back("TYPEDWRONG", 2);
    assert.equal(await perCan("TYPEDWRONG"), undefined, "a batch that matches nothing is not costed at zero");
  });

  test("return transport joins the cost of what is reused or reworked, over the whole lot; scrap carries none", async () => {
    const [p] = await db.select().from(products).where(eq(products.finishedGoodId, fgId));
    const rate = async (lot: string) => (await fgRates([lot])).get(`${fgId}|${lot}`)!;
    const before = (await rate("FGC")).perCanPaise!;
    const thinner = (await sfgRates(["SFGC"])).get("SFGC")!;
    await db.insert(erpCustomerReturns).values({ id: "ecr_t", returnNo: 900, returnDate: "2026-09-06", customerId: "cus_r", orderId: "ord_r", skuId: p.id, finishedGoodId: fgId, lotFrom: "fg", lotCode: "FGC", quantity: 10, unit: "Cans", litres: 10, reasonCode: "other", receivedQty: 10, transportCostPaise: 90_000 });
    const decide = (i: string, kind: "reuse" | "rework" | "scrap", quantity: number) => db.insert(erpReturnDispositions).values({ id: i, customerReturnId: "ecr_t", kind, quantity, litres: quantity, godownId: BHW });
    await decide("erd_t1", "reuse", 4);
    assert.equal((await rate("FGC")).perCanPaise, before + 900, "4 of 10 cans carry ₹360, over the 40 cans of the lot");
    assert.equal((await rate("FGC")).transportPerCanPaise, 900);
    await decide("erd_t2", "scrap", 2);
    assert.equal((await rate("FGC")).perCanPaise, before + 900, "what is scrapped adds nothing");
    await decide("erd_t3", "rework", 4);
    await db.insert(erpReworkOrders).values({ id: "erw_t", reworkNo: 900, dispositionId: "erd_t3", customerReturnId: "ecr_t", formulationId: p.formulationId!, godownId: BHW, inputLitres: 4, outputLitres: 2, sfgLotCode: "RW900", status: "completed" });
    assert.equal((await sfgRates(["RW900"])).get("RW900"), Math.round((thinner * 4 + 36_000) / 2), "the thinner that went in and its ₹360, over the 2 L recovered");
    await db.update(erpCustomerReturns).set({ transportCostPaise: 0 }).where(eq(erpCustomerReturns.id, "ecr_t"));
    assert.equal((await rate("FGC")).perCanPaise, before, "0 is an answer");
    assert.equal((await sfgRates(["RW900"])).get("RW900"), thinner * 2);
  });
});

describe("return inspection", () => {
  const stock = async (item: string) => (await rmLots()).filter((l) => l.rawMaterialId === item).reduce((a, l) => a + l.stock, 0);
  const thinner = async () => (await sfgLots()).filter((l) => l.lotCode === "SFGN").reduce((a, l) => a + l.stock, 0);
  const boxes = async () => (await packLots()).filter((l) => l.batchNo === "FPX").reduce((a, l) => a + l.stock, 0);
  const cans = async () => (await fgLots()).filter((l) => l.lotCode === "FGX").reduce((a, l) => a + l.stock, 0);
  const batchCost = async () => (await packBatchCosting(["FPX"])).get("FPX")!.amountPaise!;
  const scrap = async (category: string) =>
    Number(((await db.execute(sql`select coalesce(sum(quantity), 0)::float8 as q from erp_scrap_entries where category = ${category} and status = 'active'`)) as unknown as { q: number }[])[0].q);
  const act = async (who: typeof users.$inferSelect, name: string, rid: string, v: Record<string, string> = {}) => mod("customerReturns").actions![name](await as(who), rid, v);
  let sku = "";

  /** A dispatched line of 3 boxes of 4 one-litre cans, and the return of all of them, received. */
  async function returned(orderNo: number): Promise<string> {
    const oid = `ord_x${orderNo}`;
    await db.insert(erpOrders).values({ id: oid, orderNo, orderDate: "2026-09-10", godownId: BHW, billingCustomerId: "cus_r", deliveryCustomerId: "cus_r", skuId: sku, qtyCans: 12, ratePaise: 20_000, status: "Ready" } as typeof erpOrders.$inferInsert);
    await db.insert(erpBatchCodes).values({ id: id("ebc"), orderId: oid, lotFrom: "pack", lotCode: "FPX", finishedGoodId: fgId, godownId: BHW, quantity: 3 });
    await db.insert(erpOrderDetails).values({ orderId: oid, gstBp: 1800, dispatchStatus: "Dispatched", dispatchDate: "2026-09-11" });
    const line = (await returnableLines()).find((l) => l.orderId === oid)!;
    const made = await mod("customerReturns").forms!.new(await as(clerk), { line: lineOption(line), date: "2026-10-10", qty: "3", reason: "Damaged / leaking" }, []);
    assert.ok(made.ok, msg(made));
    const [ret] = await db.select().from(erpCustomerReturns).where(eq(erpCustomerReturns.orderId, oid));
    assert.equal((await act(clerk, "receive", ret.id, { qty: "3", godown: "Bhiwandi" })).ok, false, "receiving needs a power");
    assert.ok((await act(head, "receive", ret.id, { qty: "3", godown: "Bhiwandi" })).ok);
    return ret.id;
  }
  const inspect = async (rid: string, v: Record<string, string>) => mod("returnQc").actions!.decide(await as(head), rid, { kind: "Reusable as is", qty: "3", godown: "Bhiwandi", ...v });
  const DAMAGE = { tornBoxes: "1", damagedCans: "1", spoiledLitres: "1", damageReason: "Damaged in transport", fault: "Transporter", sfgLot: "SFGN · 10 L" };

  before(async () => {
    await db.execute(sql`truncate erp_fg_fills, erp_pack_lines, erp_sfg_lines, erp_fg_entries, erp_pack_entries, erp_sfg_entries, erp_sfg_qc, erp_scrap_entries, erp_batch_codes, erp_customer_returns cascade`);
    const [p] = await db.select().from(products).where(eq(products.finishedGoodId, fgId));
    const formulationId = p.formulationId!;
    sku = id("sku");
    await db.insert(products).values({ id: sku, name: `RTN Box ${tag}`, finishedGoodId: fgId, brandId: p.brandId, formulationId, millilitresPerCan: 1000, cansPerBox: 4 });
    await db.execute(sql`delete from erp_raw_materials where id in ('rm_can', 'rm_box')`);
    await db.insert(erpRawMaterials).values([
      { id: "rm_can", serialNo: 2, name: "Can 1 L", code: "CAN", unit: "Unit", materialType: "Packing", pricePaise: 2_000 },
      { id: "rm_box", serialNo: 3, name: "Box of four", code: "BOX4", unit: "Unit", materialType: "Packing" },
    ] as (typeof erpRawMaterials.$inferInsert)[]);
    await db.update(erpRawMaterials).set({ density: 0.8 }).where(eq(erpRawMaterials.id, "rm_tol"));
    await db.insert(erpProductPacking).values({ productId: sku, boxType: "Box of four", emptyBoxesRequired: 1, boxRatePaise: 3_400 } as typeof erpProductPacking.$inferInsert);
    await db.insert(erpRmEntries).values([
      { id: id("rme"), sourceType: "opening", sourceId: id("o"), entryDate: "2026-09-01", rawMaterialId: "rm_can", lotNo: "CAN-1", godownId: BHW, quantity: 100 },
      { id: id("rme"), sourceType: "opening", sourceId: id("o"), entryDate: "2026-09-01", rawMaterialId: "rm_box", lotNo: "BOX-1", godownId: BHW, quantity: 4 },
      { id: id("rme"), sourceType: "purchase", sourceId: "pur_c", entryDate: "2026-09-01", rawMaterialId: "rm_tol", lotNo: "SA-TOL-3", godownId: BHW, quantity: 100 },
    ]);
    await db.insert(erpPurchases).values({ id: "pur_c", prNumber: 503, purchaseDate: "2026-09-01", supplierId: "sup_a", rawMaterialId: "rm_tol", lotNo: "SA-TOL-3", quantity: 100, unit: "Litre", godownId: BHW, ratePaise: 15_000, gstBp: 1800, source: "manual" } as typeof erpPurchases.$inferInsert);
    for (const [no, lot, rm] of [
      [1, "SFGC", "SA-TOL-1"],
      [2, "SFGN", "SA-TOL-3"],
    ] as const)
      await db.insert(erpSfgLines).values({ id: id("esl"), sfgNo: no, batchDate: "2026-09-02", godownId: BHW, formulationId, batches: 1, rawMaterialId: "rm_tol", rmLotNo: rm, qtyPerBatch: 10, totalUse: 10, lotCode: lot });
    await db.execute(sql`insert into erp_sfg_entries (id, source_type, source_id, entry_date, formulation_id, lot_code, godown_id, quantity) values (${id("ese")}, 'opening', ${id("o")}, '2026-09-02', ${formulationId}, 'SFGN', ${BHW}, 10)`);
    await db.execute(sql`insert into erp_sfg_qc (lot_code, status) values ('SFGN', 'Approved')`);
    await db.insert(erpFgFills).values({ id: id("fill"), fgNum: 1, fillDate: "2026-09-02", godownId: BHW, formulationId, sfgLotCode: "SFGC", finishedGoodId: fgId, canSize: 1, canUseId: "rm_can", packingType: "Can", cans: 12, lotCode: "FGX" });
    await db.insert(erpFgEntries).values({ id: id("efe"), sourceType: "fill", sourceId: id("fill"), entryDate: "2026-09-02", finishedGoodId: fgId, lotCode: "FGX", godownId: BHW, quantity: 12, canUseId: "rm_can", packingType: "Can", skuId: sku });
    await db.insert(erpPackLines).values({ id: id("epl"), batchSerial: 1, batchNo: "FPX", packDate: "2026-09-03", godownId: BHW, finishedGoodId: fgId, skuId: sku, boxes: 3, fgLotCode: "FGX", cans: 12 });
    await db.insert(erpPackEntries).values({ id: id("epe"), sourceType: "batch", sourceId: "FPX", entryDate: "2026-09-03", skuId: sku, batchNo: "FPX", godownId: BHW, boxes: 3 });
  });

  test("damaged material goes to scrap, replacements leave stock, the rest waits for QC; undo puts it all back", async () => {
    const rid = await returned(201);
    const [was, box, can, sfg, held] = [await batchCost(), await stock("rm_box"), await stock("rm_can"), await thinner(), await boxes()];
    assert.match(msg(await inspect(rid, { ...DAMAGE, damageReason: "" })), /what happened/);
    assert.match(msg(await inspect(rid, { ...DAMAGE, tornBoxes: "4" })), /Only 3 boxes/);
    const r = await inspect(rid, DAMAGE);
    assert.ok(r.ok, msg(r));
    assert.equal(await boxes(), held + 1, "3 back, 2 of them affected (one by the can, one by the thinner)");
    assert.equal(await stock("rm_box"), box - 1);
    assert.equal(await stock("rm_can"), can - 1);
    assert.equal(await thinner(), sfg - 1);
    assert.equal(await scrap("Packing scrap"), 2, "one torn box and one can");
    assert.equal(await scrap("Chemical Scrap"), 0.8, "1 L at density 0.8");
    assert.equal(await batchCost(), was + (15_000 - 10_000), "the replacement thinner costs more than what was spoiled, and the batch carries the difference");

    assert.equal((await act(clerk, "passQc", rid)).ok, false, "QC needs the power");
    const passed = await act(head, "passQc", rid);
    assert.ok(passed.ok, msg(passed));
    assert.equal(await boxes(), held + 3);

    const rows = (await mod("customerReturns").load(await as(head))).rows;
    const choice = rows.find((x) => x.id === rid)!.actions!.find((a) => a.id === "reverseDecision")!.prompt!.fields[0].opts![0];
    const undo = await confirmed("erp-qc-decision", impactPart(rid, choice));
    const back = await act(head, "reverseDecision", rid, { decision: choice, reason: "Inspected the wrong return", ...undo.values });
    assert.ok(back.ok, msg(back));
    assert.deepEqual([await boxes(), await stock("rm_box"), await stock("rm_can"), await thinner(), await scrap("Packing scrap"), await scrap("Chemical Scrap"), await batchCost()], [held, box, can, sfg, 0, 0, was]);
  });

  test("short of boxes: sound material is posted, its box cans stay loose, and adding the box later makes them up", async () => {
    await db.execute(sql`update erp_rm_entries set quantity = 0.001 where lot_no = 'BOX-1'`);
    const rid = await returned(202);
    const [b0, c0] = [await boxes(), await cans()];
    const r = await inspect(rid, { tornBoxes: "1", damageReason: "Damaged in transport", fault: "Transporter" });
    assert.match(msg(r), /replacement pending, short of 1 Box of four/);
    assert.equal(await boxes(), b0 + 2);
    assert.equal(await cans(), c0 + 4, "the torn box's sound cans are loose stock");
    assert.match(msg(await act(head, "addReplacement", rid)), /Still short/);
    await db.execute(sql`update erp_rm_entries set quantity = 4 where lot_no = 'BOX-1'`);
    const added = await act(head, "addReplacement", rid);
    assert.ok(added.ok, msg(added));
    assert.equal(await boxes(), b0 + 3, "a new box needs no QC");
    assert.equal(await cans(), c0, "and the loose cans went into it");
  });
});
