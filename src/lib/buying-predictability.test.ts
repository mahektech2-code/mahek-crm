/**
 * BUYING PREDICTABILITY (requirement 12): the label is a derived cache over INVOICED
 * orders only, written by the recomputes, never for a lead or a third-party shop.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, bills, customers, orders, products, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { testPhone } from "@/lib/test-phone";
import { recomputeAllBuyingCycles, recomputeBuyingCycle } from "@/lib/recompute";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type U = typeof users.$inferSelect;
let salesman: U, manager: U, admin: U, sku: string;

async function person(name: string, role: "associate" | "manager" | "admin", app: "crm" | "admin", extra: Partial<typeof users.$inferInsert> = {}) {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@test.local`, phone: testPhone(), passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase(), ...extra })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app, role });
  return row;
}

async function shop(over: Partial<typeof customers.$inferInsert> = {}) {
  const [c] = await db
    .insert(customers)
    .values({
      id: id("cus"), name: `Shop ${randomUUID().slice(0, 5)}`, phone: testPhone(), city: "Nashik", kind: "customer",
      ownerId: salesman.id, salesAmId: salesman.id, status: "active", ...over,
    })
    .returning();
  return c;
}
const status = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

async function invoicedOrder(customerId: string, day: string) {
  const o = id("ord");
  await db.insert(orders).values({
    id: o, customerId, userId: salesman.id, status: "dispatched", totalAmount: 100000,
    orderedAt: new Date(`${day}T10:00:00+05:30`), approvedAt: new Date(), approvedById: admin.id, source: "crm",
  } as never);
  await db.insert(bills).values({ id: id("bil"), customerId, billNo: `B-${randomUUID().slice(0, 8)}`, orderId: o, billDate: day, amount: 100000 });
}
function datesFromGaps(start: string, gaps: number[]): string[] {
  let t = Date.parse(`${start}T00:00:00Z`);
  const out = [start];
  for (const g of gaps) {
    t += g * 86_400_000;
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/));
beforeEach(async () => {
  await db.execute(sql`
    truncate table customer_status_requests, payments, payment_receipts, bills, orders, notifications, audit_log,
      timeline_events, app_module_access, app_access, customers, products, users, app_settings
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  manager = await person("Manoj", "manager", "crm");
  admin = await person("Admin", "admin", "admin");
  salesman = await person("Mahesh", "associate", "crm", { reportsToId: manager.id });
  sku = id("prd");
  await db.insert(products).values({ id: sku, name: `PU Thinner ${randomUUID().slice(0, 5)}`, packing: "Loose", millilitresPerCan: 20000, cansPerBox: 1 });
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("Buying predictability is a derived cache over INVOICED orders", () => {
  test("the requirement's examples: gaps 19,21,20,18,22,20,21 Predictable; 5,40,10,65 Unpredictable", async () => {
    const a = await shop();
    for (const d of datesFromGaps("2026-01-01", [19, 21, 20, 18, 22, 20, 21])) await invoicedOrder(a.id, d);
    await recomputeBuyingCycle(a.id);
    assert.equal((await status(a.id)).cyclePredictability, "predictable");

    const b = await shop();
    for (const d of datesFromGaps("2026-01-01", [5, 40, 10, 65])) await invoicedOrder(b.id, d);
    await recomputeBuyingCycle(b.id);
    const row = await status(b.id);
    assert.equal(row.cyclePredictability, "unpredictable");
    assert.ok((row.cycleVariationPct ?? 0) > 50);
  });

  test("approved orders with no invoice are not counted, and fewer than 4 means no label", async () => {
    const c = await shop();
    for (const d of datesFromGaps("2026-01-01", [20, 20, 20, 20])) {
      await db.insert(orders).values({ id: id("ord"), customerId: c.id, userId: salesman.id, status: "dispatched", totalAmount: 1, orderedAt: new Date(`${d}T10:00:00+05:30`), approvedAt: new Date(), approvedById: admin.id, source: "crm" } as never);
    }
    await recomputeBuyingCycle(c.id);
    assert.equal((await status(c.id)).cyclePredictability, null, "no invoice, no label");
    const d3 = await shop();
    for (const d of datesFromGaps("2026-01-01", [20, 20])) await invoicedOrder(d3.id, d);
    await recomputeBuyingCycle(d3.id);
    assert.equal((await status(d3.id)).cyclePredictability, null, "three orders is not enough");
  });

  test("never for a third-party shop or a lead; the nightly pass writes the same answer", async () => {
    const t = await shop({ thirdParty: true });
    const l = await shop({ kind: "lead", leadStage: "prospect" });
    const d = await shop();
    for (const day of datesFromGaps("2026-01-01", [20, 21, 20, 19])) {
      await invoicedOrder(t.id, day);
      await invoicedOrder(l.id, day);
      await invoicedOrder(d.id, day);
    }
    await recomputeAllBuyingCycles();
    assert.equal((await status(t.id)).cyclePredictability, null);
    assert.equal((await status(l.id)).cyclePredictability, null);
    assert.equal((await status(d.id)).cyclePredictability, "predictable");
    await recomputeBuyingCycle(d.id);
    assert.equal((await status(d.id)).cyclePredictability, "predictable");
  });
});

