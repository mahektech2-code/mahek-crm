/**
 * CUSTOMER ORDER TRACKING, end to end, against a real database through the
 * real handlers: an order is verified (and its link and confirmation made), held
 * and resolved, billed with its PDF, its invoice approved, dispatched, carried,
 * delayed, delivered — and at every step the customer's page says only what
 * was recorded, and each message is written once.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { billIt } from "@/lib/erp/test-bill";
import { clearGates, placeOrder } from "./test-orders";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  attachments,
  customers,
  erpCustomerProfiles,
  erpFgEntries,
  erpOrderHolds,
  erpOrderMilestones,
  erpOrderRatings,
  erpOrderTracking,
  complaints,
  notifications,
  erpOrders,
  erpProductPacking,
  erpTransportMessages,
  erpTransports,
  finishedGoods,
  productBrands,
  productFormulations,
  products,
  users,
  whatsappServiceEvents,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { today } from "@/lib/erp/screens/common";
import { addDays } from "@/lib/erp/engines/logistics";
import * as L from "@/lib/erp/logistics";
import * as T from "@/lib/erp/order-tracking";
import * as R from "@/lib/erp/order-rating";
import { impactReport } from "@/lib/impact/registry";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const tag = randomUUID().slice(0, 6).toUpperCase();
const SKU = `ERPT Thinner ${tag} - 5 Liter (Loose)`;
const TODAY = today();

async function makeUser(name: string, level: "associate" | "admin") {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@track.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2).toUpperCase() })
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
const msg = (r: { ok: boolean; fieldErrors?: { message: string }[]; error?: string }) => (r.ok ? "ok" : (r.fieldErrors?.[0]?.message ?? r.error ?? "?"));

let admin: typeof users.$inferSelect;

async function takeOrder(qty: number, extra: Record<string, string> = {}) {
  const ctx = await as(admin);
  /* Through the Order Hub to its order number, waiting for Accounts — the moment the customer is told is theirs. */
  const r = await placeOrder(ctx, { date: TODAY, godown: "Bhiwandi", billing: "Shree Paints", source: "Phone", ...extra }, [{ sku: SKU, qty: String(qty), rate: "300" }], { gates: false });
  assert.ok(r.ok, JSON.stringify(r));
  const [o] = await db.select().from(erpOrders).where(sql`${erpOrders.qtyCans} = ${qty} and ${erpOrders.skuId} = (select id from products where name = ${SKU})`);
  return o;
}
const steps = async (orderNo: number) =>
  (await db.select().from(erpOrderMilestones).where(and(eq(erpOrderMilestones.orderNo, orderNo), isNull(erpOrderMilestones.withdrawnAt)))).map((m) => m.step).sort();
const orderMessages = async (orderNo: number) => db.select().from(erpTransportMessages).where(eq(erpTransportMessages.orderNo, orderNo));
const tokenOf = async (orderNo: number) => (await db.select().from(erpOrderTracking).where(and(eq(erpOrderTracking.orderNo, orderNo), isNull(erpOrderTracking.revokedAt))))[0];

before(async () => {
  /* The address links are built against — production reads its own. */
  process.env.APP_URL = "https://one.test";
  await db.execute(sql`
    truncate users, customers, erp_customer_profiles, erp_orders, erp_batch_codes, erp_order_details, erp_fg_entries,
             erp_pack_entries, erp_transport_allocations, erp_transport_payments, erp_trips, erp_order_reviews, erp_transports, erp_lrs,
             erp_transport_events, erp_transport_messages, erp_order_ratings, erp_order_tracking, erp_order_milestones, erp_order_holds,
             erp_user_powers, erp_godown_staff, erp_user_settings, audit_log restart identity cascade`);
  await db.execute(sql`update erp_series set last = 0`);
  admin = await makeUser("Kavita Admin", "admin");
  const fId = id("form");
  const bId = id("brand");
  const fgId = id("fg");
  const skuId = id("sku");
  await db.insert(productFormulations).values({ id: fId, name: `ERPT Thinner ${tag}`, slug: `erpt-${tag}` });
  await db.insert(productBrands).values({ id: bId, name: `ERPT ${tag}`, slug: `erpt-b-${tag}`, formulationId: fId });
  await db.insert(finishedGoods).values({ id: fgId, name: `ERPT Thinner - 5 Liter`, slug: `erpt-fg-${tag}`, brandId: bId, formulationId: fId, millilitres: 5000 });
  await db.insert(products).values({ id: skuId, name: SKU, finishedGoodId: fgId, brandId: bId, formulationId: fId, millilitresPerCan: 5000, cansPerBox: 1 });
  await db.insert(erpProductPacking).values({ productId: skuId, emptyBoxesRequired: 0 });
  await db.insert(customers).values({ id: "cus_shree", name: "Shree Paints", city: "Pune", phone: "9876500001", kind: "customer", area: "Pune", creditDays: 30, freightTerm: "Paid" });
  await db.insert(customers).values({ id: "cus_shop", name: "Ganesh Hardware", city: "Satara", phone: "9876500002", kind: "customer", area: "Satara", thirdParty: true });
  await db.insert(erpCustomerProfiles).values({ customerId: "cus_shree", transporter: "VRL" });
  await db.execute(sql`insert into erp_transporters (id, name) values ('etr_vrl_tracking', 'VRL') on conflict do nothing`);
  await db.insert(erpFgEntries).values({ id: id("fge"), sourceType: "fill", sourceId: "fin_x", entryDate: TODAY, finishedGoodId: fgId, lotCode: "FG7BH", godownId: "erpg_bhiwandi", quantity: 500, packingType: "Can", skuId });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

/* Midday on a day the floor works, so "preparing" does not depend on when the tests run. */
const WORKDAY = new Date(`${TODAY}T00:00:00Z`).getUTCDay() === 0 ? addDays(TODAY, 1) : TODAY;
const NOON = new Date(`${WORKDAY}T12:00:00+05:30`);
const noonOn = (day: string) => new Date(`${day}T12:00:00+05:30`);

/** Takes an order through to the door and marks it delivered today, telling the customer. */
async function deliveredOrder(qty: number, extra: Record<string, string> = {}) {
  const ctx = await as(admin);
  const o = await takeOrder(qty, extra);
  await clearGates(o.orderNo);
  assert.ok((await mod("orders").actions!.ready(ctx, o.id, {})).ok);
  assert.ok((await mod("orders").forms!.allocate(ctx, { lot: "FG7BH", qty: String(qty) }, [], o.id)).ok);
  const [pdf] = await db.insert(attachments).values({ id: id("att"), filename: `MMI-${qty}.pdf`, storedRef: `pg:${tag}${qty}`, contentType: "application/pdf", sizeBytes: 10, status: "available", uploadedById: admin.id }).returning();
  assert.ok((await billIt(ctx, [o.id], { invoiceNo: `MMI/${tag}/${qty}`, invoiceDate: TODAY, invoiceFile: pdf.id })).ok);
  assert.ok((await mod("orders").actions!.approveInvoice(ctx, o.id, {})).ok);
  assert.ok((await mod("orderDetails").actions!.verify(ctx, o.id, { date: TODAY })).ok);
  const [tr] = await db.select().from(erpTransports).where(eq(erpTransports.orderNo, o.orderNo));
  assert.ok((await L.markAtTransport(ctx, [tr.id])).ok);
  const up = await L.uploadLrs(ctx, [{ lrNo: `LRR-${tag}-${qty}`, lrDate: TODAY, transporter: "VRL", destination: "Pune", packages: qty }]);
  assert.ok(up.ok);
  assert.ok((await L.attachLr(ctx, up.data.ids[0], [tr.id])).ok);
  const t = await tokenOf(o.orderNo);
  assert.equal((await T.publicOrderTracking(t.token))!.rating, null, "no rating box before delivery");
  assert.equal((await R.submitRating(t.token, { stars: 5 })).ok, false, "nor can one be posted");
  assert.ok((await L.markDelivered(ctx, [tr.id], { date: TODAY, receivedBy: "Ramesh", notify: true })).ok);
  const told = (await db.select().from(erpTransportMessages).where(sql`${tr.id} = any(${erpTransportMessages.transportIds}) and ${erpTransportMessages.kind} = 'delivered'`));
  return { o, t, trId: tr.id, told };
}
const lowNotices = async (orderNo: number) => (await db.select().from(notifications)).filter((n) => n.title.startsWith("Low rating") && n.title.endsWith(`Order ${orderNo}`));

describe("customer order tracking", () => {
  test("from verification to delivery: one link, every step once, holds, documents and messages", async () => {
    const ctx = await as(admin);
    const o = await takeOrder(4);
    const no = o.orderNo;

    /* Numbered is not confirmed: no link, nothing told, until Accounts approve. */
    await T.syncOrderTracking([no]);
    assert.equal(await tokenOf(no), undefined);
    assert.deepEqual(await steps(no), []);

    /* Accounts approve: the link is made and the confirmation written — once. */
    await clearGates(no);
    const t = await tokenOf(no);
    assert.ok(t, "a link exists once the order is confirmed");
    assert.equal(t.backfilled, false);
    assert.equal(t.deliveryToken, null, "billing and delivery are one party, so one link");
    assert.deepEqual(await steps(no), ["confirmed", "preparing"]);
    let out = await orderMessages(no);
    assert.equal(out.length, 1);
    assert.equal(out[0].kind, "confirmed");
    assert.equal(out[0].status, "to_send", "no Wati template is named, so it waits to be sent by hand");
    assert.match(out[0].body, new RegExp(`Order Number: ${no}`));
    assert.match(out[0].body, /• ERPT Thinner \(5 L can\) — 4 Cans/);
    assert.match(out[0].body, new RegExp(`/t/${t.token}`));
    await T.syncOrderTracking([no]);
    await T.syncOrderTracking([no]);
    assert.equal((await orderMessages(no)).length, 1, "a step saved again is not told again");

    let page = (await T.publicOrderTracking(t.token, NOON))!;
    assert.equal(page.status.label, "Preparing Your Order");
    assert.equal(page.card.heading, "Preparing Your Order");
    assert.equal((await T.publicOrderTracking(t.token, new Date(`${WORKDAY}T19:00:00+05:30`)))!.status.label, "Scheduled for Preparation", "after hours");
    assert.equal(page.billNo, null, "no bill number before there is an invoice");
    assert.equal(page.billingParty, "Shree Paints", "the page says whose order it is");
    assert.equal(page.expectedOn, null, "no delivery date before anything says one");
    assert.deepEqual(page.products, [{ name: "ERPT Thinner", qty: 4, unit: "Cans", pack: "5 L can", measure: "20 Litre" }]);
    assert.equal(page.documents.invoice.available, false);
    assert.equal(page.documents.lr.detail, "Will appear here when available");

    /* On hold, with a reason the customer reads and a note they never do. */
    assert.equal(msg(await mod("orders").actions!.hold(ctx, o.id, { reason: "Other", customerText: "x" })), "Write the reason the customer will read");
    assert.ok((await mod("orders").actions!.hold(ctx, o.id, { reason: "Material shortage", customerText: "Your order is waiting for a material.", internalNote: "Toluene drums short", nextUpdateOn: addDays(TODAY, 2), notify: "Yes" })).ok);
    assert.equal((await db.select().from(erpOrders).where(eq(erpOrders.id, o.id)))[0].status, "Hold From Office");
    assert.match(msg(await mod("orders").actions!.hold(ctx, o.id, { reason: "Payment pending", customerText: "Waiting for your payment please." })), /already on hold/);
    page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.hold?.title, "Order On Hold");
    assert.equal(page.hold?.text, "Your order is waiting for a material.");
    assert.ok(!JSON.stringify(page).includes("Toluene"), "the internal note never reaches the customer's page");
    out = await orderMessages(no);
    assert.equal(out.filter((m) => m.kind === "hold").length, 1);
    assert.ok(!out.some((m) => m.body.includes("Toluene")));

    /* Resolved: back to Under Process, and both ends stay in the history. */
    assert.ok((await mod("orders").actions!.resolveHold(ctx, o.id, { resolution: "Materials received. Preparation resumed.", notify: "No" })).ok);
    assert.equal((await db.select().from(erpOrders).where(eq(erpOrders.id, o.id)))[0].status, "Under Process");
    page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.hold, null);
    assert.deepEqual(
      page.entries.filter((e) => e.type !== "step").map((e) => e.type),
      ["hold", "resolved"],
    );

    /* Ready, then billed with its PDF: the invoice is not the customer's until the checker approves it. */
    assert.ok((await mod("orders").actions!.ready(ctx, o.id, {})).ok);
    assert.ok((await steps(no)).includes("ready"));
    const [pdf] = await db
      .insert(attachments)
      .values({ id: id("att"), filename: "MMI-1.pdf", storedRef: `pg:${tag}`, contentType: "application/pdf", sizeBytes: 10, status: "available", uploadedById: admin.id })
      .returning();
    assert.ok((await mod("orders").forms!.allocate(ctx, { lot: "FG7BH", qty: "4" }, [], o.id)).ok);
    assert.ok((await billIt(ctx, [o.id], { invoiceNo: `MMI/${tag}/1`, invoiceDate: TODAY, invoiceFile: pdf.id })).ok);
    assert.equal((await db.select().from(attachments).where(eq(attachments.id, pdf.id)))[0].parentId, String(no), "the PDF is the order's");
    assert.equal((await steps(no)).includes("invoice"), false, "a bill waiting for its check is not shown");
    assert.equal(await T.publicDocument(t.token, "invoice"), null);
    assert.ok((await mod("orders").actions!.approveInvoice(ctx, o.id, {})).ok);
    assert.ok((await steps(no)).includes("invoice"));
    page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.status.label, "Invoice Available");
    assert.equal(page.documents.invoice.available, true);
    assert.equal(page.billNo, `MMI/${tag}/1`);
    assert.deepEqual(await T.publicDocument(t.token, "invoice"), { id: pdf.id });
    assert.equal(await T.publicDocument(t.token, "lr"), null, "no LR yet");
    assert.equal((await orderMessages(no)).filter((m) => m.kind === "invoice").length, 1);

    /* Dispatched: the consignment opens and the customer is told it left. */
    assert.ok((await mod("orderDetails").actions!.verify(ctx, o.id, { date: TODAY })).ok);
    assert.ok((await steps(no)).includes("dispatched"));
    assert.equal((await orderMessages(no)).filter((m) => m.kind === "dispatched").length, 1);
    const [tr] = await db.select().from(erpTransports).where(eq(erpTransports.orderNo, no));

    /* A consignment link sent before order tracking opens the order's page. */
    assert.equal(await T.orderLinkForConsignment(tr.trackToken!), t.token);

    /* The road. */
    assert.ok((await L.markAtTransport(ctx, [tr.id])).ok);
    assert.ok((await steps(no)).includes("at_transport"));
    const up = await L.uploadLrs(ctx, [{ lrNo: `LR-${tag}`, lrDate: TODAY, transporter: "VRL", destination: "Pune", packages: 4 }]);
    assert.ok(up.ok);
    assert.ok((await L.attachLr(ctx, up.data.ids[0], [tr.id], { expectedOn: addDays(TODAY, 4) })).ok);
    page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.status.label, "In Transit");
    assert.equal(page.expectedOn, addDays(TODAY, 4));
    assert.equal(page.lrNo, `LR-${tag}`);
    assert.ok(page.entries.some((e) => e.type === "step" && e.step === "lr" && e.state === "done"));
    const lrMessage = (await L.messages()).find((m) => m.kind === "lr");
    assert.match(lrMessage?.body ?? "", new RegExp(`/t/${t.token}`), "Logistics' own messages carry the order's link now");

    /* A delay the customer reads as one — its own sentence, the internal note kept back. */
    assert.ok((await L.raiseIssue(ctx, [tr.id], { issue: "Delayed", note: "driver drunk", expectedOn: addDays(TODAY, 6), notify: false })).ok);
    page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.hold?.title, "Delivery Delayed");
    assert.match(page.hold?.text ?? "", /The transporter has reported a delay/);
    assert.equal(page.expectedOn, addDays(TODAY, 4), "the date first given stays");
    assert.equal(page.card.revisedOn, addDays(TODAY, 6), "with the revised one beside it");
    assert.ok(!JSON.stringify(page).includes("drunk"));
    assert.ok((await L.clearIssue(ctx, [tr.id], "moving again")).ok);
    assert.equal((await T.publicOrderTracking(t.token))!.hold, null);

    /* 0296 — the route reaches the customer's page: where it left from and each city, never a call note. */
    assert.ok((await L.updateConsignment(ctx, [tr.id], { dispatchedFrom: "VRL Bhiwandi", cities: [{ city: "Nashik", on: TODAY }], destination: "Indore", note: "driver asleep", notify: false })).ok);
    page = (await T.publicOrderTracking(t.token))!;
    assert.deepEqual(page.route.map((r) => [r.from, r.city]), [[true, "VRL Bhiwandi"], [false, "Nashik"]]);
    assert.equal(page.destination, "Indore");
    assert.equal(page.pickup, null);
    assert.ok(!JSON.stringify(page).includes("asleep"));

    /* Out for delivery is reported; the destination office is not, and is never ticked. */
    assert.ok((await L.updateConsignment(ctx, [tr.id], { stage: "Out for Delivery", notify: false })).ok);
    assert.equal((await T.publicOrderTracking(t.token))!.status.label, "Out for Delivery");
    assert.ok((await L.markDelivered(ctx, [tr.id], { date: TODAY, receivedBy: "Ramesh", notify: false })).ok);
    page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.status.delivered, true);
    assert.equal(page.receivedBy, "Ramesh");
    assert.deepEqual(page.unreported, ["Reached Destination Transport Office"], "only what was not reported is named");
    assert.equal(page.entries.some((e) => e.type === "step" && e.step === "at_destination"), false);
    assert.deepEqual(await steps(no), ["at_transport", "confirmed", "delivered", "dispatched", "in_transit", "invoice", "lr", "out_for_delivery", "preparing", "ready"]);
    assert.equal(
      (await orderMessages(no)).filter((m) => m.kind === "confirmed" || m.kind === "invoice" || m.kind === "dispatched").length,
      3,
      "every order step was told exactly once",
    );
    assert.ok((await T.publicOrderTracking(t.token))!.status.lastUpdated, "the page counts opens and says when it changed");
    assert.ok((await tokenOf(no)).opens > 0);

    /* A new link retires the old one, and every consignment link sent before. */
    const fresh = await T.regenerateTracking(ctx, no);
    assert.ok(fresh.ok);
    assert.equal(await T.publicOrderTracking(t.token), null);
    assert.ok(await T.publicOrderTracking(fresh.data.token));
    assert.equal(await T.orderLinkForConsignment(tr.trackToken!), null);
    assert.equal(await T.consignmentLinkRetired(tr.trackToken!), true);
  });

  test("the order's link and the LR message carry the calculated expected day, with nothing typed", async () => {
    const ctx = await as(admin);
    /* One past delivery to this shop by VRL that took four days. */
    const past = id("lr");
    await db.execute(sql`insert into erp_lrs (id, lr_no, lr_date, transporter, status) values (${past}, ${`PAST-${tag}`}, ${addDays(TODAY, -60)}::date, 'VRL', 'assigned')`);
    await db.execute(sql`insert into erp_transports (id, order_no, billing_customer_id, lr_id, lr_no, transporter, material_stage, delivered_on) values (${id("etr")}, 987654, 'cus_shree', ${past}, ${`PAST-${tag}`}, 'VRL', 'Close - Received to Party', ${addDays(TODAY, -56)}::date)`);

    const o = await takeOrder(5);
    await clearGates(o.orderNo);
    assert.ok((await mod("orders").actions!.ready(ctx, o.id, {})).ok);
    assert.ok((await mod("orders").forms!.allocate(ctx, { lot: "FG7BH", qty: "5" }, [], o.id)).ok);
    const [pdf] = await db.insert(attachments).values({ id: id("att"), filename: "MMI-5.pdf", storedRef: `pg:${tag}5`, contentType: "application/pdf", sizeBytes: 10, status: "available", uploadedById: admin.id }).returning();
    assert.ok((await billIt(ctx, [o.id], { invoiceNo: `MMI/${tag}/5`, invoiceDate: TODAY, invoiceFile: pdf.id })).ok);
    assert.ok((await mod("orders").actions!.approveInvoice(ctx, o.id, {})).ok);
    assert.ok((await mod("orderDetails").actions!.verify(ctx, o.id, { date: TODAY })).ok);
    const [tr] = await db.select().from(erpTransports).where(eq(erpTransports.orderNo, o.orderNo));
    assert.ok((await L.markAtTransport(ctx, [tr.id])).ok);
    const up = await L.uploadLrs(ctx, [{ lrNo: `LRAUTO-${tag}`, lrDate: TODAY, transporter: "VRL", destination: "Pune", packages: 5 }]);
    assert.ok(up.ok);
    assert.ok((await L.attachLr(ctx, up.data.ids[0], [tr.id])).ok);

    const t = await tokenOf(o.orderNo);
    assert.equal((await T.publicOrderTracking(t.token))!.expectedOn, addDays(TODAY, 4));
    const lrMessage = (await db.select().from(erpTransportMessages).where(sql`${tr.id} = any(${erpTransportMessages.transportIds}) and ${erpTransportMessages.kind} = 'lr'`))[0];
    assert.match(lrMessage?.body ?? "", /Expected delivery: /);

    /* A delay with no new date: the expected day stays, and the days past it are counted from the next one. */
    assert.ok((await L.raiseIssue(ctx, [tr.id], { issue: "Delayed", notify: false })).ok);
    const due = addDays(TODAY, 4);
    assert.equal((await T.publicOrderTracking(t.token))!.expectedOn, due);
    assert.equal((await T.publicOrderTracking(t.token, noonOn(due)))!.card.delayedDays, 0);
    assert.equal((await T.publicOrderTracking(t.token, noonOn(addDays(due, 2))))!.card.delayedDays, 2);
  });

  test("a delivery party that is not the billing party gets its own link, which never shows the invoice", async () => {
    const o = await takeOrder(6, { delivery: "Ganesh Hardware" });
    await clearGates(o.orderNo);
    assert.equal(o.deliveryCustomerId, "cus_shop");
    const t = await tokenOf(o.orderNo);
    assert.ok(t.deliveryToken);
    const shop = (await T.publicOrderTracking(t.deliveryToken!))!;
    assert.equal(shop.billingParty, "Shree Paints", "the shop delivered to is told who placed the order");
    assert.equal(shop.view, "delivery");
    assert.equal(shop.documents.invoice.available, false);
    assert.equal(shop.documents.invoice.detail, "Sent to the party who placed the order.");
    assert.equal(shop.billNo, null);
    /* The confirmation is the buyer's alone. */
    const out = await orderMessages(o.orderNo);
    assert.deepEqual(out.map((m) => m.customerId), ["cus_shree"]);
  });

  test("an order is confirmed when Accounts approve it, not when the Order Hub numbers it", async () => {
    const o = await takeOrder(8);
    assert.equal(o.orderCheck, "Verified");
    assert.equal(o.accountsCheck, "Pending");
    await T.syncOrderTracking([o.orderNo]);
    assert.deepEqual(await steps(o.orderNo), []);
    await clearGates(o.orderNo);
    assert.deepEqual(await steps(o.orderNo), ["confirmed", "preparing"]);
    await T.syncOrderTracking([o.orderNo]);
    assert.equal((await orderMessages(o.orderNo)).filter((m) => m.kind === "confirmed").length, 1, "never told twice");
  });

  test("an order already under way is backfilled quietly — a link and its steps, nobody messaged", async () => {
    const o = await takeOrder(9);
    await db.execute(sql`update erp_orders set order_check = 'Verified', order_checked_at = now() - interval '3 days', accounts_check = 'Approved', accounts_checked_at = now() - interval '3 days', production_check = 'Cleared' where order_no = ${o.orderNo}`);
    const r = await T.backfillOrderTracking();
    assert.ok(r.links >= 1);
    const t = await tokenOf(o.orderNo);
    assert.equal(t.backfilled, true);
    assert.deepEqual(await steps(o.orderNo), ["confirmed", "preparing"]);
    assert.equal((await orderMessages(o.orderNo)).length, 0);
    const holds = await db.select().from(erpOrderHolds).where(eq(erpOrderHolds.orderNo, o.orderNo));
    assert.equal(holds.length, 0);
  });

  test("the confirmation goes through Wati as its own template, and a dispatch or hold never borrows it", async () => {
    const realFetch = globalThis.fetch;
    const realToken = process.env.WATI_API_TOKEN;
    const sends: string[] = [];
    process.env.WATI_API_TOKEN = "wati_test_token";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://live-mt-server.wati.io/")) return realFetch(input, init);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.includes("/messageTemplates/send")) {
        sends.push(String(init?.body));
        return json({ success: true, broadcast_id: "bc_1", recipients: [{ errors: [] }] });
      }
      return json({
        templates: [{ name: "order_confirmed_v1", status: "approved", custom_params: ["name", "order_no", "order_date", "items", "track_link"].map((name) => ({ name })) }],
        total: 1,
      });
    }) as typeof fetch;
    try {
      await db.insert(whatsappServiceEvents).values({ id: id("wse"), active: true, changedByName: "Founder" });
      const o = await takeOrder(7);
      assert.equal(sends.length, 0, "nothing goes before Accounts approve");
      await clearGates(o.orderNo);
      const t = await tokenOf(o.orderNo);
      const [m] = await orderMessages(o.orderNo);
      assert.equal(m.status, "sent", m.why ?? "");
      assert.equal(sends.length, 1);
      for (const part of ["order_confirmed_v1", "Shree Paints", String(o.orderNo), "ERPT Thinner (5 L can) — 7 Cans", `https://one.test/t/${t.token}`]) {
        assert.ok(sends[0].includes(part), `the send carries ${part}`);
      }

      const ctx = await as(admin);
      assert.ok((await mod("orders").actions!.hold(ctx, o.id, { reason: "Material shortage", customerText: "Your order is waiting for a material.", notify: "Yes" })).ok);
      const hold = (await orderMessages(o.orderNo)).find((x) => x.kind === "hold");
      assert.equal(hold?.status, "to_send", "a hold has no template of its own, so it waits to be sent by hand");
      assert.equal(sends.length, 1);
    } finally {
      globalThis.fetch = realFetch;
      if (realToken === undefined) delete process.env.WATI_API_TOKEN;
      else process.env.WATI_API_TOKEN = realToken;
      await db.delete(whatsappServiceEvents);
    }
  });
});

describe("the delivery record on the customer's page", () => {
  const ago = (n: number) => addDays(TODAY, -n);
  let n = 20;

  /** Ordered ten days ago, billed and dispatch-verified, sitting on its LR. */
  async function onTheRoad() {
    const ctx = await as(admin);
    const qty = ++n;
    const o = await takeOrder(qty);
    await clearGates(o.orderNo);
    assert.ok((await mod("orders").actions!.ready(ctx, o.id, {})).ok);
    assert.ok((await mod("orders").forms!.allocate(ctx, { lot: "FG7BH", qty: String(qty) }, [], o.id)).ok);
    const [pdf] = await db.insert(attachments).values({ id: id("att"), filename: "d.pdf", storedRef: `pg:${tag}d${qty}`, contentType: "application/pdf", sizeBytes: 10, status: "available", uploadedById: admin.id }).returning();
    assert.ok((await billIt(ctx, [o.id], { invoiceNo: `MMI/${tag}/${qty}`, invoiceDate: TODAY, invoiceFile: pdf.id })).ok);
    assert.ok((await mod("orders").actions!.approveInvoice(ctx, o.id, {})).ok);
    assert.ok((await mod("orderDetails").actions!.verify(ctx, o.id, { date: TODAY })).ok);
    await db.execute(sql`update erp_orders set order_date = ${ago(10)}::date where order_no = ${o.orderNo}`);
    await db.execute(sql`update erp_transports set bill_date = ${ago(9)}::date where order_no = ${o.orderNo}`);
    const [tr] = await db.select().from(erpTransports).where(eq(erpTransports.orderNo, o.orderNo));
    assert.ok((await L.markAtTransport(ctx, [tr.id])).ok);
    const up = await L.uploadLrs(ctx, [{ lrNo: `LRD-${tag}-${qty}`, lrDate: ago(9), transporter: "VRL", destination: "Pune", packages: 1 }]);
    assert.ok(up.ok);
    assert.ok((await L.attachLr(ctx, up.data.ids[0], [tr.id], { notify: false })).ok);
    return { ctx, o, no: o.orderNo, tr, token: (await tokenOf(o.orderNo)).token };
  }
  const page = async (token: string) => (await T.publicOrderTracking(token))!;
  const deliveredRow = (p: Awaited<ReturnType<typeof page>>) => p.entries.find((e) => e.type === "step" && e.step === "delivered")!;
  const dayOf = (e: unknown) => (e as { day?: string | null }).day;
  const deliver = async (d: Awaited<ReturnType<typeof onTheRoad>>, date: string) =>
    assert.equal(msg(await L.markDelivered(d.ctx, [d.tr.id], { date, receivedBy: "Ramesh", notify: false })), "ok");

  test("on the road: no summary, no received row", async () => {
    const d = await onTheRoad();
    const p = await page(d.token);
    assert.equal(p.delivery, null);
    assert.equal(p.entries.some((e) => e.type === "received" || "day" in e), false);
  });

  test("entered days later: the page shows the day the goods arrived, 15th to 22nd style", async () => {
    const d = await onTheRoad();
    await deliver(d, ago(3));
    const p = await page(d.token);
    assert.deepEqual(p.delivery, { receivedOn: ago(10), deliveredOn: ago(3), days: 7 });
    assert.deepEqual([p.entries[0].type, dayOf(p.entries[0])], ["received", ago(10)]);
    assert.deepEqual([deliveredRow(p).at, dayOf(deliveredRow(p))], [null, ago(3)]);
  });

  test("reopened, the summary goes; delivered again, it takes the new day", async () => {
    const d = await onTheRoad();
    await deliver(d, ago(5));
    const rep = await impactReport("erp-delivery-reopen", d.tr.id);
    assert.ok(rep.ok, JSON.stringify(rep));
    assert.ok((await L.reopen(d.ctx, d.tr.id, "not received yet", { typed: rep.data.confirmWord, fingerprint: rep.data.fingerprint })).ok);
    let p = await page(d.token);
    assert.equal(p.delivery, null);
    assert.equal(p.status.delivered, false);
    assert.equal(p.entries.some((e) => e.type === "received"), false);
    await deliver(d, ago(1));
    p = await page(d.token);
    assert.deepEqual(p.delivery, { receivedOn: ago(10), deliveredOn: ago(1), days: 9 });
    assert.equal(dayOf(deliveredRow(p)), ago(1));
  });

  test("a split order arrives with its latest shipment; one without a day leaves it not recorded", async () => {
    const d = await onTheRoad();
    await deliver(d, ago(2));
    const second = id("etr");
    /* Raised later, arrived earlier. */
    await db.execute(sql`insert into erp_transports (id, order_no, billing_customer_id, transporter, material_stage, delivered_on, received_by, created_at) values (${second}, ${d.no}, 'cus_shree', 'VRL', 'Close - Received to Party', ${ago(6)}::date, 'Suresh', now() + interval '1 minute')`);
    let p = await page(d.token);
    assert.deepEqual(p.delivery, { receivedOn: ago(10), deliveredOn: ago(2), days: 8 });
    assert.match(p.card.text, /received by Ramesh/);
    await db.execute(sql`update erp_transports set delivered_on = null where id = ${second}`);
    p = await page(d.token);
    assert.deepEqual(p.delivery, { receivedOn: ago(10), deliveredOn: null, days: null });
    assert.equal(p.deliveredOn, null);
    assert.equal(p.card.deliveredOn, null);
    assert.deepEqual([deliveredRow(p).at, dayOf(deliveredRow(p))], [null, null]);
  });

  test("a line still at the factory: no summary, whatever the shipments say", async () => {
    const d = await onTheRoad();
    await deliver(d, ago(2));
    assert.ok((await page(d.token)).delivery);
    /* The same order number carries a second line that has not left. */
    await db.execute(sql`insert into erp_orders select (jsonb_populate_record(o, jsonb_build_object('id', ${id("eord")}::text, 'status', 'Under Process'))).* from erp_orders o where o.order_no = ${d.no} limit 1`);
    const p = await page(d.token);
    assert.equal(p.delivery, null);
    assert.equal(p.entries.some((e) => e.type === "received"), false);
  });

  test("the update form closes a shipment only with the day the goods arrived", async () => {
    const d = await onTheRoad();
    const values = { lr: "LR-X", stage: "Close - Received to Party", reminder: "", note: "" };
    const update = (v: Record<string, string>) => mod("transport").actions!.update(d.ctx, d.tr.id, v);
    assert.equal(msg(await update(values)), "Pick the day the party received it");
    assert.equal(msg(await update({ ...values, deliveredOn: addDays(TODAY, 1) })), "Delivery cannot be in the future");
    assert.match(msg(await update({ ...values, deliveredOn: ago(12) })), /cannot arrive before/);
    const row = async () => (await db.select().from(erpTransports).where(eq(erpTransports.id, d.tr.id)))[0];
    assert.notEqual((await row()).materialStage, "Close - Received to Party");
    assert.equal(msg(await update({ ...values, deliveredOn: ago(2) })), "ok");
    assert.equal((await row()).deliveredOn, ago(2));
    await T.syncOrderTracking([d.no]);
    assert.deepEqual((await page(d.token)).delivery, { receivedOn: ago(10), deliveredOn: ago(2), days: 8 });
    /* Once closed, its note can still be edited, and the day stays. */
    assert.equal(msg(await update({ ...values, note: "signed copy filed" })), "ok");
    assert.equal((await row()).deliveredOn, ago(2));
  });
});

describe("rate our service after delivery", () => {
  test("the billing party rates once, edits for 24 hours, and a low rating is told to the ERP admins and can become a complaint", async () => {
    const { o, t, trId, told } = await deliveredOrder(17);
    assert.equal(told.length, 1);
    assert.match(told[0].body, new RegExp(`Rate our service: https://one.test/t/${t.token}`));

    const page = (await T.publicOrderTracking(t.token))!;
    assert.equal(page.rating?.mode, "new");
    assert.equal((await R.submitRating(t.token, { stars: 9 })).ok, false);
    assert.equal((await R.submitRating("not-a-real-token-at-all", { stars: 5 })).ok, false);

    const first = new Date();
    assert.ok((await R.submitRating(t.token, { stars: 2, reasons: ["damaged", "late"], comment: "Two cans were leaking." }, first)).ok);
    assert.equal((await lowNotices(o.orderNo)).length, 1);
    assert.equal((await lowNotices(o.orderNo))[0].userId, admin.id);
    assert.equal((await T.publicOrderTracking(t.token))!.rating?.mode, "edit");

    /* An edit within the day changes the one row, and a low rating edited low is not told again. */
    assert.ok((await R.submitRating(t.token, { stars: 1, reasons: ["damaged"], comment: "Three, in fact." })).ok);
    const rows = await db.select().from(erpOrderRatings).where(eq(erpOrderRatings.orderNo, o.orderNo));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stars, 1);
    assert.equal((await lowNotices(o.orderNo)).length, 1);

    const later = new Date(first.getTime() + 25 * 3600_000);
    assert.equal((await T.publicOrderTracking(t.token, later))!.rating?.mode, "read");
    assert.equal((await R.submitRating(t.token, { stars: 5 }, later)).ok, false);
    const tooLate = noonOn(addDays(TODAY, 31));
    assert.equal((await T.publicOrderTracking(t.token, tooLate))!.rating, null, "gone after thirty days");

    const ctx = await as(admin);
    assert.ok((await R.raiseRatingComplaint(ctx, rows[0].id)).ok);
    assert.equal((await R.raiseRatingComplaint(ctx, rows[0].id)).ok, false, "once");
    const [c] = await db.select().from(complaints).where(eq(complaints.customerId, "cus_shree"));
    assert.match(c.description, /1 of 5/);

    /* Reopened: the card goes, the rating stays and says so. */
    const impact = await impactReport("erp-delivery-reopen", trId);
    assert.ok(impact.ok);
    assert.ok((await L.reopen(ctx, trId, "marked by mistake", { typed: impact.data.confirmWord, fingerprint: impact.data.fingerprint })).ok);
    assert.equal((await T.publicOrderTracking(t.token))!.rating, null);
    assert.equal((await R.submitRating(t.token, { stars: 5 })).ok, false);
    assert.equal((await R.listRatings({ orderNo: o.orderNo }))[0].reopened, true);
  });

  test("the delivery party sees no rating box, gets no rating line, and its link cannot post one", async () => {
    const { o, t, told } = await deliveredOrder(18, { delivery: "Ganesh Hardware" });
    assert.ok(t.deliveryToken);
    assert.equal(told.length, 2);
    for (const m of told) assert.equal(m.body.includes("Rate our service"), m.customerId === "cus_shree");
    assert.ok(!told.find((m) => m.customerId === "cus_shop")!.body.includes(t.token), "and never the billing party's link");
    assert.equal((await T.publicOrderTracking(t.deliveryToken!))!.rating, null);
    assert.equal((await R.submitRating(t.deliveryToken!, { stars: 1 })).ok, false);
    assert.equal((await db.select().from(erpOrderRatings).where(eq(erpOrderRatings.orderNo, o.orderNo))).length, 0);
    assert.equal((await T.publicOrderTracking(t.token))!.rating?.mode, "new");
  });

  test("with nobody holding ERP admin, a low rating goes to the Admin Console admins", async () => {
    const [boss] = await db.insert(users).values({ id: id("usr"), name: "Console Boss", email: "boss@track.test", phone: testPhone(), passwordHash: "x", role: "admin", initials: "CB" }).returning();
    await db.insert(appAccess).values({ id: id("aca"), userId: boss.id, app: "admin", role: "admin" });
    const { o, t } = await deliveredOrder(19);
    await db.update(users).set({ active: false }).where(eq(users.id, admin.id));
    try {
      assert.ok((await R.submitRating(t.token, { stars: 3 })).ok);
    } finally {
      await db.update(users).set({ active: true }).where(eq(users.id, admin.id));
    }
    const sent = await lowNotices(o.orderNo);
    assert.deepEqual(sent.map((n) => n.userId), [boss.id]);
    assert.equal(sent[0].href, null, "general, so it shows in whichever bell they read");
  });
});
