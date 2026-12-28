/**
 * Porter as "Delivered by": the order form, Dispatch details, Confirm dispatch
 * and Transport, against a real database through the real handlers.
 *
 *   npm run test:integration
 */
import { billIt } from "@/lib/erp/test-bill";
import { placeOrder } from "./test-orders";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  customers,
  erpCustomerProfiles,
  erpFgEntries,
  erpOrderDetails,
  erpOrders,
  erpProductPacking,
  erpTransports,
  erpTrips,
  finishedGoods,
  productBrands,
  productFormulations,
  products,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { attachInvoicePdf } from "@/lib/erp/invoice-fixture";
import { testPhone } from "@/lib/test-phone";
import { markDelivered } from "./logistics";
import { CLOSED, isPorter } from "./engines/logistics";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = "2026-09-20";
const tag = randomUUID().slice(0, 6);
const LOOSE = `ERPP Thinner ${tag} - 1 Liter (Loose)`;

async function makeUser(name: string, level: "associate" | "admin") {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@erp.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2).toUpperCase() })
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
let clerk: typeof users.$inferSelect;

before(async () => {
  await db.execute(sql`
    truncate users, customers, price_lists, erp_customer_profiles, erp_orders, erp_batch_codes, erp_order_details, erp_fg_entries,
             erp_pack_entries, erp_pack_lines, erp_fg_fills, erp_transfers, erp_user_powers, erp_godown_staff, erp_user_settings,
             erp_order_reviews, erp_bill_requests, audit_log restart identity cascade`);
  await db.execute(sql`update erp_series set last = 0`);
  admin = await makeUser("Kavita Admin", "admin");
  clerk = await makeUser("Deepa Clerk", "associate");

  const fId = id("form");
  const bId = id("brand");
  const fgId = id("fg");
  const skuId = id("sku");
  await db.insert(productFormulations).values({ id: fId, name: `ERPP Thinner ${tag}`, slug: `erpp-${tag}` });
  await db.insert(productBrands).values({ id: bId, name: `ERPP ${tag}`, slug: `erpp-b-${tag}`, formulationId: fId });
  await db.insert(finishedGoods).values({ id: fgId, name: `ERPP Thinner 1 L ${tag}`, slug: `erpp-fg-${tag}`, brandId: bId, formulationId: fId, millilitres: 1000 });
  await db.insert(products).values({ id: skuId, name: LOOSE, finishedGoodId: fgId, brandId: bId, formulationId: fId, millilitresPerCan: 1000, cansPerBox: 1, weightGrams: 1100 });
  await db.insert(erpProductPacking).values({ productId: skuId, emptyBoxesRequired: 0 });
  await db.insert(customers).values({ id: "cus_shree", name: "Shree Paints", city: "Pune", phone: "9876500001", kind: "customer", area: "Pune", creditDays: 30, deliveryType: "Door Delivery", freightTerm: "Paid" });
  await db.insert(erpCustomerProfiles).values({ customerId: "cus_shree", weightType: "With Weight" });
  await db.insert(erpFgEntries).values({ id: id("fge"), sourceType: "fill", sourceId: "fin_p", entryDate: TODAY, finishedGoodId: fgId, lotCode: "FG1BH", godownId: "erpg_bhiwandi", quantity: 30, packingType: "Can", skuId });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("delivered by Porter", () => {
  let lineId = "";
  let orderNo = 0;
  const line = async () => (await db.select().from(erpOrders).where(eq(erpOrders.id, lineId)))[0];
  const transport = async () => (await db.select().from(erpTransports).where(eq(erpTransports.orderNo, orderNo)))[0];
  const editBase = async () => {
    const o = await line();
    return { status: o.status, delivery: "Shree Paints", qty: "5", rate: "300", dispatchOn: o.dispatchOn ?? "", transport: "0", deliveredBy: "Porter" };
  };

  test("the order takes Porter, with the vehicle number still optional", async () => {
    const ctx = await as(admin);
    const placed = await placeOrder(ctx, { source: "Phone", date: TODAY, godown: "Bhiwandi", billing: "Shree Paints", deliveredBy: "Porter" }, [{ sku: LOOSE, qty: "5", rate: "300" }]);
    assert.ok(placed.ok, JSON.stringify(placed));
    orderNo = placed.orderNo!;
    const [o] = await db.select().from(erpOrders).where(eq(erpOrders.orderNo, orderNo));
    lineId = o.id;
    assert.ok(isPorter(o.transporter));
    assert.equal(o.vehicleNo, null);
  });

  test("Dispatch details offers the vehicle number and saves it", async () => {
    const ctx = await as(admin);
    assert.ok((await mod("orders").actions!.ready(ctx, lineId, {})).ok);
    const form = await mod("orders").formLoaders!.edit(ctx, lineId);
    
    assert.match(JSON.stringify(form), /vehicleNo/);
    const r = await mod("orders").forms!.edit(ctx, { ...(await editBase()), vehicleNo: "mh04ab1111" }, [], lineId);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match((await line()).vehicleNo!, /MH ?04 ?AB ?1111/);
  });

  test("Confirm dispatch refuses without a vehicle number, and records it with one", async () => {
    const ctx = await as(admin);
    const lot = await mod("orders").forms!.allocate(ctx, { lot: "FG1BH", qty: "5" }, [], lineId);
    assert.ok(lot.ok, JSON.stringify(lot));
    assert.ok((await billIt(ctx, [lineId], { invoiceNo: "MMI/26-27/501", invoiceDate: TODAY })).ok);
    await attachInvoicePdf(lineId, admin.id);
    await db.update(erpOrderDetails).set({ createdById: clerk.id }).where(eq(erpOrderDetails.orderId, lineId));
    const ok = await mod("orders").actions!.approveInvoice(ctx, lineId, {});
    assert.ok(ok.ok, JSON.stringify(ok));
    await db.update(erpOrders).set({ vehicleNo: null }).where(eq(erpOrders.id, lineId));
    const bare = await mod("orderDetails").actions!.verify(ctx, lineId, { date: TODAY });
    assert.match(msg(bare), /vehicle/i);
    const sent = await mod("orderDetails").actions!.verify(ctx, lineId, { date: TODAY, vehicle: "MH 04 AB 1111" });
    assert.ok(sent.ok, JSON.stringify(sent));
    const t = await transport();
    assert.ok(isPorter(t.transporter));
    assert.equal(t.vehicleNo, "MH 04 AB 1111");
    assert.ok(t.tripId, "it is on that vehicle's trip");
  });

  test("a changed vehicle after dispatch moves the consignment to the new vehicle's trip", async () => {
    const ctx = await as(admin);
    const before = await transport();
    const r = await mod("orderDetails").forms!.edit(ctx, { ...(await editBase()), vehicleNo: "MH 04 CD 2222" }, [], lineId);
    assert.ok(r.ok, JSON.stringify(r));
    const t = await transport();
    assert.equal(t.vehicleNo, "MH 04 CD 2222");
    assert.notEqual(t.tripId, before.tripId);
    const [trip] = await db.select().from(erpTrips).where(eq(erpTrips.id, t.tripId!));
    assert.match(JSON.stringify(trip), /MH 04 CD 2222/);
    const [d] = await db.select().from(erpOrderDetails).where(eq(erpOrderDetails.orderId, lineId));
    assert.equal(d.vehicleNo, "MH 04 CD 2222");
    const blank = await mod("orderDetails").forms!.edit(ctx, { ...(await editBase()), vehicleNo: "" }, [], lineId);
    assert.match(msg(blank), /vehicle number/);
  });

  test("delivery needs the customer-signed copy, and afterwards Porter cannot be changed", async () => {
    const ctx = await as(admin);
    const t = await transport();
    const bare = await markDelivered(ctx, [t.id], { date: TODAY });
    assert.match(msg(bare), /signed copy/);
    await db.update(erpTransports).set({ materialStage: CLOSED }).where(eq(erpTransports.id, t.id));
    const late = await mod("orderDetails").forms!.edit(ctx, { ...(await editBase()), vehicleNo: "MH 04 EF 3333" }, [], lineId);
    assert.match(msg(late), /delivered/);
  });
});
