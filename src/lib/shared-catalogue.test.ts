/**
 * One catalogue on every order form. Held products (awaiting a legacy ID) stay
 * orderable in the ERP and survive Accounts; retired ones are not offered.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess, appSettings, customers, erpOrderIntakeLines, erpOrders, finishedGoods, productBrands,
  productFormulations, products, users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { erpContext } from "@/lib/erp/access";
import { createIntake } from "@/lib/erp/order-hub";
import { orderForm } from "@/lib/erp/screens/sales";
import { approvableProducts, approveTo, saveToLines } from "@/lib/services/to-approval-service";
import { testPhone } from "@/lib/test-phone";

const tag = randomUUID().slice(0, 6);
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const DAY = "2026-11-10";
const NAME = { live: `SC Thinner 1 L ${tag}`, held: `SC Held 1 L ${tag}`, retired: `SC Retired 1 L ${tag}` };
const SKU = { live: id("sku"), held: id("sku"), retired: id("sku") };

let admin: typeof users.$inferSelect;
let ledger: typeof users.$inferSelect;

async function makeUser(name: string, level: "manager" | "admin", apps: ("erp" | "accounts")[]) {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${name.replace(/\s/g, ".")}.${tag}@sc.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2) }).returning();
  for (const app of apps) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app, role: level });
  return u;
}

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
  await db.execute(sql`truncate users, customers, products, orders, price_lists, erp_customer_profiles, erp_orders, erp_order_intakes, notifications, audit_log, app_settings restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  await db.insert(appSettings).values({ key: "erp.orders.live", value: true, valueType: "boolean", category: "erp", label: "The ERP takes the orders" }).onConflictDoUpdate({ target: appSettings.key, set: { value: true } });
  invalidateConfig();
  admin = await makeUser("Kavita Admin", "admin", ["erp"]);
  ledger = await makeUser("Deepa Ledger", "manager", ["accounts"]);
  const f = id("form"), b = id("brand"), fg = id("fg");
  await db.insert(productFormulations).values({ id: f, name: `SC ${tag}`, slug: `sc-${tag}` });
  await db.insert(productBrands).values({ id: b, name: `SC ${tag}`, slug: `sc-b-${tag}`, formulationId: f });
  await db.insert(finishedGoods).values({ id: fg, name: `SC 1 L ${tag}`, slug: `sc-fg-${tag}`, brandId: b, formulationId: f, millilitres: 1000 });
  const base = { finishedGoodId: fg, brandId: b, formulationId: f, millilitresPerCan: 1000, cansPerBox: 1 };
  await db.insert(products).values([
    { ...base, id: SKU.live, name: NAME.live },
    { ...base, id: SKU.held, name: NAME.held, active: false, status: "needs_canonical_id" },
    { ...base, id: SKU.retired, name: NAME.retired, active: false, status: "ok" },
  ]);
  await db.insert(customers).values({ id: "cus_sc", name: `SC Paints ${tag}`, city: "Pune", phone: "9876512001", kind: "customer", creditDays: 30 });
});

after(async () => {
  await db.execute(sql`delete from app_settings where key = 'erp.orders.live'`);
  invalidateConfig();
  setTestUser(null);
  await db.$client.end();
});

describe("held and retired products", () => {
  test("the ERP order form offers a held product and not a retired one", async () => {
    setTestUser(admin);
    const form = await orderForm(await erpContext());
    /* The product dropdown's own options. Lookup maps elsewhere on the form keep every SKU, for existing lines. */
    let options: string[] = [];
    (function walk(o: unknown) {
      if (!o || typeof o !== "object") return;
      const f = o as { k?: unknown; opts?: unknown };
      if (f.k === "sku" && Array.isArray(f.opts)) options = f.opts as string[];
      Object.values(o).forEach(walk);
    })(form);
    assert.ok(options.includes(NAME.held), "held stays orderable in the ERP");
    assert.ok(options.includes(NAME.live));
    assert.ok(!options.includes(NAME.retired), "retired is not offered");
  });

  test("a TO holding a held product survives Accounts, who cannot add another inactive one", async () => {
    const made = await createIntake(admin.id, { origin: "erp", orderSource: "Phone", orderDate: DAY, godownId: "erpg_bhiwandi", billingId: "cus_sc", takenById: admin.id, lines: [{ skuId: SKU.held, qtyCans: 6, ratePaise: 30000, discountBp: null }] });
    setTestUser(ledger);
    const offered = await approvableProducts(made.id);
    assert.equal(offered.find((p) => p.id === SKU.held)?.keptOnly, true, "shown on its own line, never offered to others");
    assert.ok(!offered.some((p) => p.id === SKU.retired));

    const line = (skuId: string, qtyCans: number) => ({ skuId, qtyCans, ratePaise: 30000, discountBp: null });
    const refused = await saveToLines(made.id, [line(SKU.held, 6), line(SKU.retired, 1)]);
    assert.equal(refused.ok, false, "a retired product cannot be added");

    const saved = await saveToLines(made.id, [line(SKU.held, 8), line(SKU.live, 2)]);
    assert.equal(saved.ok, true, saved.ok ? "" : saved.error);
    const lines = await db.select().from(erpOrderIntakeLines).where(eq(erpOrderIntakeLines.intakeId, made.id));
    assert.equal(lines.find((l) => l.skuId === SKU.held)?.qtyCans, 8);

    const approved = await approveTo(made.id, null);
    assert.equal(approved.ok, true, approved.ok ? "" : approved.error);
    const numbered = await db.select().from(erpOrders).where(eq(erpOrders.orderNo, approved.ok ? approved.data.orderNo : 0));
    assert.ok(numbered.some((o) => o.skuId === SKU.held), "the held line is on the order");
  });
});

