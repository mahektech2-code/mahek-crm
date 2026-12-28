/**
 * An administrator corrects or cancels a sales invoice, at any stage. Every
 * figure read from it is rebuilt, stock that left stays out, money received is
 * never lost, and nobody else may do it.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess, appSettings, attachments, auditLog, bills, complaints, customers, erpBatchCodes, erpCustomerProfiles, erpFgEntries, erpOrderDetails, erpOrders, erpProductPacking,
  finishedGoods, invoiceCorrections, mbosDeletions, orders, paymentReceipts, payments, productBrands, productFormulations, products, tallyEinvoices, tallyVouchers, users,
} from "@/db/schema";
import { applyInvoiceCorrectionAction, findInvoicePartiesAction } from "@/lib/actions/invoice-corrections";
import { previewImpact } from "@/lib/actions/impact";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import type { CancelDraft, EditDraft } from "@/lib/engines/invoice-correction";
import { erpContext } from "@/lib/erp/access";
import { attachInvoicePdf } from "@/lib/erp/invoice-fixture";
import { cancelledOrder, invoiceFileFor, publicOrderTracking } from "@/lib/erp/order-tracking";
import { returnableLines } from "@/lib/erp/returns";
import { screenModule } from "@/lib/erp/screens";
import { billIt } from "@/lib/erp/test-bill";
import { recomputeBillPaid, recomputeBillStatuses, recomputeOutstanding } from "@/lib/recompute";
import { deadInvoiceNumbers } from "@/lib/services/cancelled-invoices";
import { invoiceState } from "@/lib/services/invoice-correction-service";
import { clearAgreedCorrections, correctionList, correctionsOf, findInvoices } from "@/lib/services/invoice-corrections-read";
import { withoutResent } from "@/lib/services/lead-tombstone-rules";
import { actualsForPeriod } from "@/lib/services/performance-service";
import { testPhone } from "@/lib/test-phone";
import { placeOrder } from "./test-orders";

const tag = randomUUID().slice(0, 6);
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const SKU = `IVC Primer 1 L ${tag} (Loose)`;
const SKU2 = `IVC Enamel 1 L ${tag} (Loose)`;
const DAY = "2026-09-14";
type U = typeof users.$inferSelect;
let boss: U, erpAdmin: U, ledger: U, sku: string, sku2: string, fg: string;

async function makeUser(name: string, grants: [string, "associate" | "manager" | "admin"][]) {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@ivc.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX" }).returning();
  for (const [app, role] of grants) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: app as "erp", role });
  return u;
}
const mod = (k: string) => screenModule(k)!;
const erp = async () => {
  setTestUser(erpAdmin);
  return erpContext();
};
/** An order for `party`, allocated, billed and approved; dispatched too unless told not to be. */
async function invoice(no: string, party: string, qty: number, leave = true) {
  const ctx = await erp();
  const r = await placeOrder(ctx, { source: "Phone", date: "2026-09-10", godown: "Bhiwandi", billing: party }, [{ sku: SKU, qty: String(qty), rate: "100" }]);
  assert.ok(r.ok, JSON.stringify(r));
  const [o] = await db.select().from(erpOrders).orderBy(sql`${erpOrders.orderNo} desc`).limit(1);
  assert.equal(o.qtyCans, qty);
  assert.ok((await mod("orders").actions!.ready(ctx, o.id, {})).ok);
  const al = await mod("orders").forms!.allocate(ctx, { lot: "IVC1", qty: String(qty) }, [], o.id);
  assert.ok(al.ok, JSON.stringify(al));
  const b = await billIt(ctx, [o.id], { invoiceNo: no, invoiceDate: DAY });
  assert.ok(b.ok, JSON.stringify(b));
  await attachInvoicePdf(o.id, ctx.user.id);
  assert.ok((await mod("orders").actions!.approveInvoice(ctx, o.id, {})).ok);
  if (leave) {
    const s = await mod("orderDetails").actions!.verify(ctx, o.id, { date: DAY });
    assert.ok(s.ok, JSON.stringify(s));
  }
  return o;
}
const billOf = async (no: number) => (await db.select().from(bills).where(eq(bills.externalRef, `ERPBILL-${no}`)))[0];
const orderOf = async (no: number) => (await db.select().from(orders).where(eq(orders.externalRef, `ERP-${no}`)))[0];
const lineOf = async (lineId: string) => (await db.select().from(erpOrders).where(eq(erpOrders.id, lineId)))[0];
const cust = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];
async function pay(bill: { id: string; customerId: string }, amount: number, o: { status?: "confirmed" | "reported"; source?: string; key?: string; on?: string } = {}) {
  const rid = id("rcp");
  const on = o.on ?? "2026-09-20";
  await db.insert(paymentReceipts).values({ id: rid, customerId: bill.customerId, amount, receivedAt: on, mode: "Bank transfer", status: o.status ?? "confirmed", source: (o.source ?? "accounts") as "accounts", idempotencyKey: o.key ?? rid });
  await db.insert(payments).values({ id: id("pay"), receiptId: rid, billId: bill.id, customerId: bill.customerId, amount, paidAt: on, mode: "Bank transfer" });
  await recomputeBillPaid(bill.customerId);
  await recomputeBillStatuses();
  await recomputeOutstanding(bill.customerId);
  return rid;
}
/** What the customer holds of a line, as the returns form offers it. */
const outWith = async (lineId: string) => (await returnableLines()).filter((l) => l.orderId === lineId).map((l) => Number(l.sent) - Number(l.returned));
const linesOf = async (rid: string) => db.select().from(payments).where(eq(payments.receiptId, rid)).orderBy(payments.amount);

async function editDraft(ref: string, change: Partial<EditDraft> | ((d: EditDraft) => Partial<EditDraft>)): Promise<string> {
  const s = (await invoiceState(ref))!;
  assert.ok(s, `no invoice ${ref}`);
  const d: EditDraft = {
    act: "edit", ref: s.ref, stamp: s.stamp, customerId: s.customer.id, deliveryCustomerId: s.delivery?.id ?? null, invoiceNo: s.invoiceNo, invoiceDate: s.invoiceDate,
    lines: s.kind === "erp" ? s.lines.map((l) => ({ id: l.id, orderNo: l.orderNo, skuId: l.skuId, qtyCans: l.qtyCans, ratePaise: l.ratePaise, discountBp: l.discountBp, gstBp: l.gstBp, transportCostPaise: l.transportCostPaise })) : null,
    amountPaise: s.kind === "bill" ? s.amountPaise : null, fileId: null, reason: "Typed wrong", gst: null,
  };
  return JSON.stringify({ ...d, ...(typeof change === "function" ? change(d) : change) });
}
async function cancelDraft(ref: string, o: Partial<CancelDraft> = {}): Promise<string> {
  const s = (await invoiceState(ref))!;
  return JSON.stringify({ act: "cancel", ref: s.ref, stamp: s.stamp, undispatched: "bill_again", reason: "Raised by mistake", gst: null, ...o } satisfies CancelDraft);
}
/** Through the modal and the action, as the screen does it. */
async function act(raw: string, as: U = boss) {
  setTestUser(as);
  const report = await previewImpact("invoice-correction", raw);
  if (!report.ok) return report;
  return applyInvoiceCorrectionAction(raw, { typed: report.data.confirmWord, fingerprint: report.data.fingerprint });
}
async function must(raw: string) {
  const r = await act(raw);
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}
async function refused(raw: string, words: RegExp, as?: U) {
  const r = await act(raw, as);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, words);
}

before(async () => {
  await db.execute(sql`truncate users, customers, orders, bills, erp_customer_profiles, erp_orders, erp_batch_codes, erp_order_details, erp_fg_entries, erp_transports, erp_user_powers, erp_godown_staff, erp_user_settings, audit_log, invoice_corrections, mbos_deletions, tally_vouchers, tally_einvoices restart identity cascade`);
  await db.execute(sql`delete from app_settings`);
  await db.insert(appSettings).values({ key: "erp.orders.live", value: true, valueType: "boolean", category: "erp", label: "x" });
  invalidateConfig();
  await db.execute(sql`update erp_series set last = 0`);
  boss = await makeUser("Vikram Boss", [["admin", "admin"]]);
  erpAdmin = await makeUser("Kavita Erp", [["erp", "admin"]]);
  ledger = await makeUser("Deepa Ledger", [["accounts", "manager"]]);
  const f = id("form"), b = id("brand");
  fg = id("fg");
  const fg2 = id("fg");
  sku = id("sku");
  sku2 = id("sku");
  await db.insert(productFormulations).values({ id: f, name: `IVC ${tag}`, slug: `ivc-${tag}` });
  await db.insert(productBrands).values({ id: b, name: `IVC ${tag}`, slug: `ivc-b-${tag}`, formulationId: f });
  await db.insert(finishedGoods).values([
    { id: fg, name: `IVC Primer ${tag}`, slug: `ivc-1-${tag}`, brandId: b, formulationId: f, millilitres: 1000 },
    { id: fg2, name: `IVC Enamel ${tag}`, slug: `ivc-2-${tag}`, brandId: b, formulationId: f, millilitres: 1000 },
  ]);
  await db.insert(products).values([
    { id: sku, name: SKU, finishedGoodId: fg, brandId: b, formulationId: f, millilitresPerCan: 1000, cansPerBox: 1 },
    { id: sku2, name: SKU2, finishedGoodId: fg2, brandId: b, formulationId: f, millilitresPerCan: 1000, cansPerBox: 1 },
  ]);
  await db.insert(erpProductPacking).values([{ productId: sku, emptyBoxesRequired: 0 }, { productId: sku2, emptyBoxesRequired: 0 }]);
  await db.insert(customers).values([
    { id: "cus_a", name: "Asha Paints", city: "Pune", phone: "9876500001", kind: "customer", creditDays: 30, freightTerm: "Paid", salesAmId: ledger.id },
    { id: "cus_b", name: "Bharat Colours", city: "Nashik", phone: "9876500002", kind: "customer", creditDays: 30, freightTerm: "Paid" },
    { id: "cus_3p", name: "Third Shop", city: "Nashik", phone: "9876500003", kind: "customer", thirdParty: true },
  ]);
  await db.insert(erpCustomerProfiles).values([{ customerId: "cus_a" }, { customerId: "cus_b" }]);
  await db.insert(erpFgEntries).values({ id: id("fge"), sourceType: "fill", sourceId: "x", entryDate: "2026-08-01", finishedGoodId: fg, lotCode: "IVC1", godownId: "erpg_bhiwandi", quantity: 5000, packingType: "Can", skuId: sku });
});
after(async () => {
  await db.execute(sql`delete from app_settings`);
  invalidateConfig();
  setTestUser(null);
  await db.$client.end();
});

describe("who may", () => {
  test("not Accounts, not the ERP's own administrator; the reason and the preview are both required", async () => {
    const o = await invoice("IVC/1", "Asha Paints", 10);
    const raw = await editDraft(`erp:${o.orderNo}`, { invoiceNo: "IVC/1A" });
    for (const u of [ledger, erpAdmin]) {
      setTestUser(u);
      const seen = await previewImpact("invoice-correction", raw);
      assert.equal(seen.ok, false);
      const direct = await applyInvoiceCorrectionAction(raw, { typed: "IVC/1", fingerprint: "x" });
      assert.equal(direct.ok, false);
      assert.match((direct as { error: string }).error, /administrator/);
      assert.equal((await findInvoicePartiesAction("asha")).ok, false);
    }
    setTestUser(boss);
    const blind = await applyInvoiceCorrectionAction(raw, { typed: "IVC/1", fingerprint: "x" });
    assert.equal(blind.ok, false);
    const noReason = await act(await editDraft(`erp:${o.orderNo}`, { invoiceNo: "IVC/1A", reason: " " }));
    assert.equal(noReason.ok, false);
    assert.equal((await billOf(o.orderNo)).billNo, "IVC/1");
    assert.equal((await db.select().from(invoiceCorrections)).length, 0);
  });

  test("an approved invoice is no longer changed from the ERP", async () => {
    const o = await invoice("IVC/2", "Asha Paints", 5, false);
    const ctx = await erp();
    const change = await mod("orders").actions!.changeInvoice(ctx, o.id, { invoiceNo: "IVC/2X", invoiceDate: DAY });
    assert.equal(change.ok, false);
    assert.match((change as { error: string }).error, /administrator/);
    assert.equal((await mod("orderDetails").actions!.gst(ctx, o.id, { gst: "0%" })).ok, false);
    assert.equal((await lineOf(o.id)).tallyBillNo, "IVC/2");
  });
});

describe("a dispatched invoice corrected", () => {
  test("fewer cans: the bill shrinks, the excess goes on account, stock does not move", async () => {
    const o = await invoice("IVC/10", "Asha Paints", 100);
    const b = await billOf(o.orderNo);
    assert.equal(b.amount, 11_800_00);
    const old = await pay(b, 5_000_00, { on: "2026-09-18" });
    const late = await pay(b, 6_800_00, { on: "2026-09-25" });
    const before = await actualsForPeriod("2026-09");
    await must(await editDraft(`erp:${o.orderNo}`, (d) => ({ lines: [{ ...d.lines![0], qtyCans: 60 }] })));
    const now = await billOf(o.orderNo);
    assert.equal(now.id, b.id);
    assert.equal(now.amount, 7_080_00);
    assert.equal(now.paidAmount, 7_080_00);
    assert.equal(now.status, "paid");
    assert.equal((await linesOf(old))[0].billId, b.id);
    const split = await linesOf(late);
    assert.deepEqual(split.map((l) => [l.amount, l.billId]), [[2_080_00, b.id], [4_720_00, null]]);
    const l = await lineOf(o.id);
    assert.deepEqual([l.qtyCans, l.dispatchedQtyCans, l.status !== "Cancel"], [60, 100, true]);
    assert.equal((await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.orderId, o.id))).length, 1);
    assert.equal((await orderOf(o.orderNo)).totalAmount, 7_080_00);
    const after = await actualsForPeriod("2026-09");
    const rev = (m: Awaited<ReturnType<typeof actualsForPeriod>>) => m.get(ledger.id)?.revenuePaise ?? 0;
    assert.ok(rev(after) < rev(before), `${rev(before)} -> ${rev(after)}`);
    /* All 100 can still be returned: that is what the customer holds. */
    assert.deepEqual(await outWith(o.id), [100]);
  });

  test("a second quantity change keeps what physically left", async () => {
    const [{ no }] = (await db.execute(sql`select order_no as no from erp_orders where tally_bill_no = 'IVC/10'`)) as unknown as { no: number }[];
    await must(await editDraft(`erp:${no}`, (d) => ({ lines: [{ ...d.lines![0], qtyCans: 70 }] })));
    const [l] = await db.select().from(erpOrders).where(eq(erpOrders.orderNo, Number(no)));
    assert.deepEqual([l.qtyCans, l.dispatchedQtyCans], [70, 100]);
    assert.equal((await billOf(Number(no))).amount, 8_260_00);
  });

  test("number, date and GST", async () => {
    const o = await invoice("IVC/11", "Asha Paints", 10);
    await must(await editDraft(`erp:${o.orderNo}`, (d) => ({ invoiceNo: "IVC/11B", invoiceDate: "2026-09-01", lines: [{ ...d.lines![0], gstBp: 0 }] })));
    const b = await billOf(o.orderNo);
    assert.deepEqual([b.billNo, b.billDate, b.amount], ["IVC/11B", "2026-09-01", 1_000_00]);
    const [h] = await correctionsOf({ orderNos: [o.orderNo] });
    assert.deepEqual([h.kind, h.by, h.reason], ["edit", "Vikram Boss", "Typed wrong"]);
    assert.ok(h.changes.some((c) => c.field === "Invoice number" && c.before === "IVC/11" && c.after === "IVC/11B"));
    const [a] = await db.select().from(auditLog).where(and(eq(auditLog.action, "invoice.corrected"), eq(auditLog.entityId, "IVC/11")));
    assert.equal(a.actorId, boss.id);
    /* A number it moved away from is free; a second live holder is refused. */
    await refused(await editDraft(`erp:${o.orderNo}`, { invoiceNo: "IVC/10" }), /already on order/);
  });

  test("another product: the goods that left stay recorded, the new line bills", async () => {
    const o = await invoice("IVC/12", "Asha Paints", 20);
    await must(await editDraft(`erp:${o.orderNo}`, (d) => ({ lines: [{ ...d.lines![0], skuId: sku2 }] })));
    const ls = await db.select().from(erpOrders).where(eq(erpOrders.orderNo, o.orderNo));
    assert.equal(ls.length, 2);
    const was = ls.find((l) => l.id === o.id)!;
    const now = ls.find((l) => l.id !== o.id)!;
    assert.deepEqual([was.status, was.skuId, now.skuId, now.dispatchedQtyCans], ["Cancel", sku, sku2, 0]);
    assert.equal((await billOf(o.orderNo)).amount, 2_360_00);
    assert.equal((await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.orderId, o.id))).length, 1);
    assert.equal((await invoiceState(`erp:${o.orderNo}`))!.lines.length, 1);
  });

  test("another customer: one bill, moved; money stays with who paid it", async () => {
    const o = await invoice("IVC/13", "Asha Paints", 30);
    const b = await billOf(o.orderNo);
    const good = await pay(b, 1_000_00);
    const waiting = await pay(b, 500_00, { status: "reported" });
    const token = ((await db.execute(sql`select token from erp_order_tracking where order_no = ${o.orderNo} and revoked_at is null`)) as unknown as { token: string }[])[0]?.token;
    const [aWas, bWas] = [await cust("cus_a"), await cust("cus_b")];
    await refused(await editDraft(`erp:${o.orderNo}`, { customerId: "cus_3p" }), /third-party/);
    await must(await editDraft(`erp:${o.orderNo}`, { customerId: "cus_b", deliveryCustomerId: "cus_b" }));
    const now = await billOf(o.orderNo);
    assert.deepEqual([now.id, now.customerId, now.paidAmount, now.amount], [b.id, "cus_b", 0, 3_540_00]);
    assert.equal((await db.select().from(bills).where(eq(bills.billNo, "IVC/13"))).length, 1);
    for (const r of [good, waiting]) assert.deepEqual((await linesOf(r)).map((l) => [l.billId, l.customerId]), [[null, "cus_a"]]);
    assert.equal((await orderOf(o.orderNo)).customerId, "cus_b");
    assert.equal((await cust("cus_b")).outstanding - bWas.outstanding, 3_540_00);
    assert.ok((await cust("cus_a")).outstanding < aWas.outstanding);
    assert.equal((await db.select().from(mbosDeletions).where(and(eq(mbosDeletions.entity, "customer_bills"), eq(mbosDeletions.entityId, b.id)))).length, 1);
    assert.ok(token);
    assert.equal(await publicOrderTracking(token), null, "the old customer's link opens nothing");
  });
});

describe("a cancelled invoice", () => {
  test("after dispatch: the sale goes, the goods stay out, the number is spent, money is on account", async () => {
    const o = await invoice("IVC/20", "Bharat Colours", 40);
    const b = await billOf(o.orderNo);
    const r = await pay(b, 2_000_00);
    await db.insert(complaints).values({ id: id("cmp"), customerId: "cus_b", loggedByUserId: ledger.id, category: "other", description: "x", billId: b.id, slaDueAt: new Date() } as never);
    const was = (await cust("cus_b")).outstanding;
    await must(await cancelDraft(`erp:${o.orderNo}`));
    assert.equal(await billOf(o.orderNo), undefined);
    assert.equal((await orderOf(o.orderNo)).status, "cancelled");
    assert.deepEqual((await linesOf(r)).map((l) => [l.billId, l.amount]), [[null, 2_000_00]]);
    assert.ok((await cust("cus_b")).outstanding < was);
    const l = await lineOf(o.id);
    assert.equal(l.status, "Cancel");
    const [d] = await db.select().from(erpOrderDetails).where(eq(erpOrderDetails.orderId, o.id));
    assert.equal(d.dispatchStatus, "Dispatched");
    assert.equal((await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.orderId, o.id))).length, 1);
    assert.deepEqual(await outWith(o.id), [40], "still returnable, so it can come back into stock");
    assert.equal(await invoiceState(`erp:${o.orderNo}`), null);
    assert.ok((await deadInvoiceNumbers()).includes("IVC/20"));
    const [h] = await correctionsOf({ orderNos: [o.orderNo] });
    assert.deepEqual([h.kind, h.way, h.onAccountPaise], ["cancel", "after_dispatch", 2_000_00]);
    const [k] = (await db.execute(sql`select token from erp_order_tracking where order_no = ${o.orderNo} and revoked_at is null`)) as unknown as { token: string }[];
    assert.equal(await publicOrderTracking(k.token), null);
    assert.deepEqual(await cancelledOrder(k.token), { orderNo: o.orderNo, sent: true });
    /* Spent: refused on a new bill and on a correction alike. */
    const other = await invoice("IVC/21", "Bharat Colours", 5);
    await refused(await editDraft(`erp:${other.orderNo}`, { invoiceNo: "IVC/20" }), /was cancelled/);
    const ctx = await erp();
    await placeOrder(ctx, { source: "Phone", date: "2026-09-10", godown: "Bhiwandi", billing: "Bharat Colours" }, [{ sku: SKU, qty: "6", rate: "100" }]);
    const [n] = await db.select().from(erpOrders).orderBy(sql`${erpOrders.orderNo} desc`).limit(1);
    await mod("orders").actions!.ready(ctx, n.id, {});
    await mod("orders").forms!.allocate(ctx, { lot: "IVC1", qty: "6" }, [], n.id);
    const again = await billIt(ctx, [n.id], { invoiceNo: "ivc/20", invoiceDate: DAY });
    assert.equal(again.ok, false);
    assert.match((again as { error: string }).error, /was cancelled/);
  });

  test("before dispatch, billed again: back with Accounts, no number, no old PDF", async () => {
    const o = await invoice("IVC/22", "Asha Paints", 7, false);
    await must(await cancelDraft(`erp:${o.orderNo}`));
    const l = await lineOf(o.id);
    assert.deepEqual([l.tallyBillNo, l.entryStatus, l.status === "Cancel"], [null, "Not Done", false]);
    assert.equal((await db.select().from(erpOrderDetails).where(eq(erpOrderDetails.orderId, o.id))).length, 0);
    assert.equal(await invoiceFileFor(o.orderNo), null);
    assert.equal((await db.select().from(attachments).where(eq(attachments.parentId, `${o.orderNo} cancelled`))).length, 1);
    const [req] = (await db.execute(sql`select status from erp_bill_requests where order_no = ${o.orderNo} order by requested_at desc limit 1`)) as unknown as { status: string }[];
    assert.equal(req.status, "requested");
    assert.equal((await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.orderId, o.id))).length, 1, "its batches are kept for the new bill");
  });

  test("before dispatch, the order too: its batches are free", async () => {
    const o = await invoice("IVC/23", "Asha Paints", 8, false);
    await must(await cancelDraft(`erp:${o.orderNo}`, { undispatched: "order_too" }));
    assert.equal((await lineOf(o.id)).status, "Cancel");
    assert.equal((await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.orderId, o.id))).length, 0);
    assert.equal((await orderOf(o.orderNo)).status, "cancelled");
  });

  test("a credit note has to be cancelled first", async () => {
    const o = await invoice("IVC/24", "Asha Paints", 9);
    await pay(await billOf(o.orderNo), 100_00, { key: `creditnote:${id("c")}` });
    await refused(await cancelDraft(`erp:${o.orderNo}`), /credit note/i);
    await refused(await editDraft(`erp:${o.orderNo}`, { customerId: "cus_b" }), /credit note/i);
    assert.ok(await billOf(o.orderNo));
  });

  test("a form left open while the invoice moved is refused", async () => {
    const o = await invoice("IVC/25", "Asha Paints", 11);
    const stale = await cancelDraft(`erp:${o.orderNo}`);
    await must(await editDraft(`erp:${o.orderNo}`, { invoiceNo: "IVC/25B" }));
    await refused(stale, /changed since/);
    assert.ok(await billOf(o.orderNo));
  });
});

describe("GST and Tally", () => {
  const voucher = (number: string, o: Partial<typeof tallyVouchers.$inferInsert> = {}) => ({ guid: id("g"), company: "MMI", voucherNumber: number, voucherDate: DAY, voucherType: "Sales", party: "Asha Paints", amountPaise: 1_416_00, hash: "x", ...o });

  test("a live e-invoice has to be dealt with, and what was done is kept", async () => {
    const o = await invoice("IVC/30", "Asha Paints", 12);
    await db.insert(tallyVouchers).values(voucher("IVC/30"));
    await db.insert(tallyEinvoices).values({ company: "MMI", guid: id("g"), voucherNumber: "IVC/30", irn: "irn-1", hash: "x" } as never);
    await refused(await cancelDraft(`erp:${o.orderNo}`), /portal/);
    await must(await cancelDraft(`erp:${o.orderNo}`, { gst: { kind: "credit_note", reference: "CN-7" } }));
    const [h] = await correctionsOf({ orderNos: [o.orderNo] });
    assert.match(h.gst!, /CN-7/);
    assert.equal(h.tallyState, "pending");
    assert.match(h.tallyToDo!, /Cancel IVC\/30/);
  });

  test("it leaves the Tally list only once Tally agrees", async () => {
    await clearAgreedCorrections(new Date(Date.now() + 1000));
    assert.equal((await correctionList({ tally: true, q: "IVC/30" })).length, 1);
    await db.update(tallyVouchers).set({ cancelled: true }).where(eq(tallyVouchers.voucherNumber, "IVC/30"));
    await clearAgreedCorrections(new Date(0));
    assert.equal((await correctionList({ tally: true, q: "IVC/30" })).length, 1, "a read begun before the correction settles nothing");
    await clearAgreedCorrections(new Date(Date.now() + 1000));
    assert.equal((await correctionList({ tally: true, q: "IVC/30" })).length, 0);
    assert.equal((await correctionList({ q: "IVC/30" }))[0].tallyState, "done");
  });

  test("corrected twice: the later one waits, still wanting the first number gone", async () => {
    const o = await invoice("IVC/31", "Asha Paints", 12);
    await db.insert(tallyVouchers).values(voucher("IVC/31"));
    await must(await editDraft(`erp:${o.orderNo}`, { invoiceNo: "IVC/32" }));
    await must(await editDraft(`erp:${o.orderNo}`, { invoiceNo: "IVC/33" }));
    const rows = await correctionList({ tally: true, q: String(o.orderNo) });
    assert.deepEqual(rows.map((r) => r.invoiceNoAfter), ["IVC/33"]);
    assert.match(rows[0].tallyToDo!, /Change IVC\/31 to IVC\/33/);
    await db.update(tallyVouchers).set({ voucherNumber: "IVC/33" }).where(eq(tallyVouchers.voucherNumber, "IVC/31"));
    await clearAgreedCorrections(new Date(Date.now() + 1000));
    assert.equal((await correctionList({ tally: true, q: String(o.orderNo) })).length, 0);
  });
});

describe("a bill with no ERP order behind it", () => {
  test("its header is corrected and it is cancelled", async () => {
    await db.insert(orders).values({ id: "ord_old", customerId: "cus_a", totalAmount: 1_000_00, netAmountPaise: 900_00, orderedAt: new Date("2026-05-01T06:00:00Z"), externalRef: "SHEET-77", source: "external" } as never);
    await db.insert(bills).values({ id: "bil_old", customerId: "cus_a", orderId: "ord_old", billNo: "OLD/7", billDate: "2026-05-01", amount: 1_000_00, externalRef: "SHEETPAY-77", paymentPosition: "stated" });
    const real = await pay({ id: "bil_old", customerId: "cus_a" }, 300_00);
    await pay({ id: "bil_old", customerId: "cus_a" }, 700_00, { source: "sheet_import" });
    setTestUser(boss);
    assert.ok((await findInvoices("OLD/7")).some((h) => h.ref === "bill:bil_old"));
    await must(await editDraft("bill:bil_old", { amountPaise: 500_00, invoiceNo: "OLD/8", customerId: "cus_b" }));
    let [b] = await db.select().from(bills).where(eq(bills.id, "bil_old"));
    assert.deepEqual([b.billNo, b.amount, b.customerId, b.paidAmount], ["OLD/8", 500_00, "cus_b", 500_00]);
    assert.deepEqual((await linesOf(real)).map((l) => [l.billId, l.customerId]), [[null, "cus_a"]]);
    await must(await cancelDraft("bill:bil_old"));
    [b] = await db.select().from(bills).where(eq(bills.id, "bil_old"));
    assert.equal(b, undefined);
    assert.equal((await db.select().from(orders).where(eq(orders.id, "ord_old")))[0].status, "cancelled");
    assert.equal((await correctionsOf({ billId: "bil_old" })).length, 2);
  });
});

test("a pull that resends a moved bill does not also remove it", () => {
  const g = [{ entity: "customer_bills", ids: ["a", "b"] }, { entity: "leads", ids: ["a"] }];
  assert.deepEqual(withoutResent(g, "customer_bills", ["a"]), [{ entity: "customer_bills", ids: ["b"] }, { entity: "leads", ids: ["a"] }]);
});
