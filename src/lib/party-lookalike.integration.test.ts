/**
 * "Similar Party Names Found", read from mahekone_test through the real
 * `lookalikesOf` — the one thing about it a type check cannot show is whether
 * its SQL runs, so this runs it.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, customers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { lookalikesOf } from "@/lib/services/party-lookalike-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let caller: typeof users.$inferSelect;
let other: typeof users.$inferSelect;

async function makeUser(name: string) {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: "crm", role: "associate" });
  return row;
}

async function shop(name: string, city: string, extra: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
    .insert(customers)
    .values({ id: id("cus"), name, city, phone: testPhone(), kind: "customer", ownerId: caller.id, ...extra })
    .returning();
  return row;
}

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against mahekone_test (`npm run test:db`).");
});

beforeEach(async () => {
  await db.execute(sql`truncate table app_access, customers, users, app_settings restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  caller = await makeUser("Caller");
  other = await makeUser("Other");
  setTestUser(caller);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("lookalikesOf", () => {
  test("two shops with one name: both listed, the one picked first and marked", async () => {
    const kudal = await shop("Anand Traders", "Kudal");
    const chinchwad = await shop("Anand Traders", "Chinchwad");
    await shop("Anand Paints", "Pune");
    const out = await lookalikesOf(kudal.id);
    assert.equal(out.total, 2);
    assert.equal(out.parties[0].id, kudal.id);
    assert.equal(out.parties[0].isFirstPick, true);
    assert.deepEqual(out.parties.slice(1).map((p) => p.id)[0], chinchwad.id);
    assert.ok(out.parties.slice(1).every((p) => !p.isFirstPick));
  });

  test("a unique name finds nothing, and generic words alone never match", async () => {
    const a = await shop("Krishna Colour Mart", "Kankavli");
    await shop("Shree Traders", "Pune");
    const b = await shop("Vikas Traders", "Pune");
    assert.deepEqual(await lookalikesOf(a.id), { parties: [], total: 0 });
    assert.deepEqual(await lookalikesOf(b.id), { parties: [], total: 0 });
  });

  test("a lead is compared with leads and a customer with customers, never across", async () => {
    const customer = await shop("Anand Traders", "Kudal");
    const lead = await shop("Anand Traders", "Pune", { kind: "lead" });
    const lead2 = await shop("Anand Paints", "Wai", { kind: "lead" });
    const forCustomer = await lookalikesOf(customer.id);
    assert.deepEqual(forCustomer, { parties: [], total: 0 });
    const forLead = await lookalikesOf(lead.id);
    assert.deepEqual(forLead.parties.map((p) => p.id), [lead.id, lead2.id]);
  });

  test("only shops this person may see are offered", async () => {
    const mine = await shop("Anand Traders", "Kudal");
    await shop("Anand Traders", "Chinchwad", { ownerId: other.id });
    assert.deepEqual(await lookalikesOf(mine.id), { parties: [], total: 0 });
  });

  test("a deactivated shop is not offered, and a distributor search leaves out third-party shops", async () => {
    const a = await shop("Anand Traders", "Kudal");
    await shop("Anand Traders", "Wai", { status: "deactivated" });
    const tp = await shop("Anand Traders", "Satara", { thirdParty: true });
    const all = await lookalikesOf(a.id);
    assert.deepEqual(all.parties.map((p) => p.id), [a.id, tp.id]);
    const direct = await lookalikesOf(a.id, { billedDirectly: true });
    assert.deepEqual(direct, { parties: [], total: 0 });
  });
});
