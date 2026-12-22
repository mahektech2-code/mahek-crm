/**
 * A FIELD NOBODY TOUCHED KEEPS ITS VALUE, against mahekone_test with the REAL
 * actions.
 *
 *   E  the edit form's action writes only what it was sent: no schema default
 *      may stand in for a missing field, and nobody types the buying cycle;
 *   I  a CSV re-import keeps the stored value wherever a cell is blank or a
 *      column is missing, and skips a row whose filled cell cannot be read.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, customers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { setTestCustomerEditApp } from "@/lib/customer-edit-gate";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { createCustomer, updateCustomer } from "@/lib/actions/crm";
import { importCustomers } from "@/lib/actions/import";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const LONG_AGO = new Date("2026-01-01T00:00:00Z");
const PHONE = "9811100001";

let admin: typeof users.$inferSelect;

async function makeCustomer(over: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name: "Sharma Paints",
      contactPerson: "Ramesh",
      phone: PHONE,
      city: "Nagpur",
      kind: "customer",
      ownerId: admin.id,
      gstin: "27AAAAA0000A1Z5",
      route: "North",
      cycleDays: 20,
      cycleIsDefault: false,
      updatedAt: LONG_AGO,
      ...over,
    })
    .returning();
  return row;
}

const record = async (customerId: string) =>
  (await db.select().from(customers).where(eq(customers.id, customerId)))[0];

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table customer_contacts, audit_log, notifications, app_module_access, app_access,
      customers, users, app_settings, erp_customer_profiles
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  [admin] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name: "Ada Admin",
      email: `ada-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role: "admin",
      initials: "AD",
    })
    .returning();
  for (const app of ["crm", "accounts"] as const) {
    await db.insert(appAccess).values({ id: id("aca"), userId: admin.id, app, role: "admin" });
  }
  setTestUser(admin);
  setTestCustomerEditApp("accounts");
});

after(async () => {
  setTestUser(null);
  setTestCustomerEditApp(null);
  await db.$client.end();
});

describe("E — editing a customer", () => {
  test("changing the city leaves the buying cycle and the credit term alone", async () => {
    const c = await makeCustomer({ creditTermDays: 45, creditDays: null });
    const r = await updateCustomer(c.id, { city: "Wardha" });
    assert.ok(r.ok, JSON.stringify(r));
    const after = await record(c.id);
    assert.equal(after.city, "Wardha");
    assert.equal(after.cycleDays, 20);
    assert.equal(after.creditTermDays, 45);
    assert.equal(after.creditDays, null, "nobody stated a term, so none is stamped as stated");
    assert.equal(after.gstin, "27AAAAA0000A1Z5");
    assert.equal(after.route, "North");
  });

  test("a buying cycle sent by a caller is not written", async () => {
    const c = await makeCustomer();
    const r = await updateCustomer(c.id, { city: "Wardha", cycleDays: "7" });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await record(c.id)).cycleDays, 20);
  });

  test("a credit term somebody did type is written to both columns", async () => {
    const c = await makeCustomer();
    const r = await updateCustomer(c.id, { creditTermDays: "60" });
    assert.ok(r.ok, JSON.stringify(r));
    const after = await record(c.id);
    assert.equal(after.creditTermDays, 60);
    assert.equal(after.creditDays, 60);
  });

  test("an empty credit term box keeps the term rather than writing 0 days", async () => {
    const c = await makeCustomer({ creditTermDays: 45 });
    const r = await updateCustomer(c.id, { creditTermDays: "" });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await record(c.id)).creditTermDays, 45);
  });

  test("a box somebody cleared on purpose is erased", async () => {
    const c = await makeCustomer();
    const r = await updateCustomer(c.id, { gstin: "" });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await record(c.id)).gstin, null);
  });

  test("a new customer's cycle is the default, whatever the caller sends", async () => {
    const r = await createCustomer({
      name: "New Shop",
      contactPerson: "Suresh",
      phone: "9811100055",
      city: "Nagpur",
      cycleDays: "7",
    });
    assert.ok(r.ok, JSON.stringify(r));
    const after = await record(r.data.id);
    assert.equal(after.cycleDays, 30);
    assert.equal(after.cycleIsDefault, true);
  });
});

describe("I — re-importing a CSV", () => {
  const existing = () => makeCustomer({ creditTermDays: 45, creditDays: null });

  function unchanged(after: typeof customers.$inferSelect) {
    assert.equal(after.name, "Sharma Paints");
    assert.equal(after.contactPerson, "Ramesh");
    assert.equal(after.city, "Nagpur");
    assert.equal(after.gstin, "27AAAAA0000A1Z5");
    assert.equal(after.route, "North");
    assert.equal(after.creditTermDays, 45);
    assert.equal(after.creditDays, null);
    assert.equal(after.cycleDays, 20);
  }

  test("blank cells keep what is stored, and nothing is marked as changed", async () => {
    const c = await existing();
    const r = await importCustomers(
      [{ name: "", contactPerson: "", phone: PHONE, city: "", gstin: "", creditTermDays: "", route: "" }],
      admin.id,
    );
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.data.skipped.length, 0, JSON.stringify(r.data.skipped));
    assert.equal(r.data.updated, 0);
    const after = await record(c.id);
    unchanged(after);
    assert.equal(after.updatedAt.getTime(), LONG_AGO.getTime());
  });

  test("missing columns keep what is stored", async () => {
    const c = await existing();
    const r = await importCustomers([{ phone: PHONE }], admin.id);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.data.skipped.length, 0, JSON.stringify(r.data.skipped));
    unchanged(await record(c.id));
  });

  test("a filled cell is applied, and the row is marked as changed so a phone receives it", async () => {
    const c = await existing();
    const r = await importCustomers([{ phone: PHONE, city: "Wardha", creditTermDays: "60" }], admin.id);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.data.updated, 1);
    const after = await record(c.id);
    assert.equal(after.city, "Wardha");
    assert.equal(after.creditTermDays, 60);
    assert.equal(after.creditDays, 60);
    assert.equal(after.gstin, "27AAAAA0000A1Z5");
    assert.equal(after.cycleDays, 20);
    assert.ok(after.updatedAt.getTime() > LONG_AGO.getTime());
  });

  test("a filled cell that cannot be read skips the whole row and says why", async () => {
    const c = await existing();
    const r = await importCustomers([{ phone: PHONE, city: "Wardha", creditTermDays: "45 days" }], admin.id);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.data.updated, 0);
    assert.equal(r.data.skipped.length, 1);
    assert.match(r.data.skipped[0].problem, /credit/i);
    unchanged(await record(c.id));
  });

  test("a buying cycle column is ignored and said to be", async () => {
    const c = await existing();
    const r = await importCustomers([{ phone: PHONE, cycleDays: "7" }], admin.id);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await record(c.id)).cycleDays, 20);
    assert.ok(r.data.notes.some((n) => /buying cycle/i.test(n)), JSON.stringify(r.data.notes));
  });

  test("a new customer still needs a name, a contact and a city, and takes the default terms", async () => {
    const bad = await importCustomers([{ phone: "9811100077" }], admin.id);
    assert.ok(bad.ok, JSON.stringify(bad));
    assert.equal(bad.data.created, 0);
    assert.equal(bad.data.skipped.length, 1);

    const good = await importCustomers(
      [{ name: "Fresh Shop", contactPerson: "Mohan", phone: "9811100077", city: "Nagpur", creditTermDays: "", cycleDays: "7" }],
      admin.id,
    );
    assert.ok(good.ok, JSON.stringify(good));
    assert.equal(good.data.created, 1);
    const [row] = await db.select().from(customers).where(eq(customers.phone, "9811100077"));
    assert.equal(row.creditTermDays, 30);
    assert.equal(row.cycleDays, 30);
    assert.equal(row.cycleIsDefault, true);
  });
});
