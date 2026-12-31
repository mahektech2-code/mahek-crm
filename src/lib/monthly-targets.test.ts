/**
 * A customer's monthly target: what carries forward and what does not.
 *
 *   npm run test:integration
 *
 * §E5 of the brief plus the incident that prompted this file: a manager set
 * a customer's target by hand in August, and September silently replaced it
 * with a trailing-average default nobody asked for — the two are different
 * numbers by design (one is a decision, the other is a guess at what they
 * will buy), and nothing before this carried the decision forward. These
 * pin the carry-forward `seedMonthlyTargets` now does, and the cases where
 * it must NOT carry.
 *
 * Needs mahekone_test, which `npm run test:db` creates from the committed
 * migrations. The harness truncates between tests.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess, bills, customers, monthlyTargets, orders, productBrands, finishedGoods, productFormulations, users } from "@/db/schema";
import { brandLinesFor, fillBrandTargets, replaceBrandTargets } from "@/lib/services/brand-target-service";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { seedMonthlyTargets } from "@/lib/recompute";
import {
  customerTargetsCreditedTo,
  listTargets,
  setTarget,
} from "@/lib/services/worklist-services";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let manager: typeof users.$inferSelect;

async function makeCustomer() {
  const [row] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name: `Shop ${randomUUID().slice(0, 6)}`,
      contactPerson: "Contact",
      phone: testPhone(),
      city: "Mumbai",
      region: "Maharashtra",
      status: "active",
      ownerId: manager.id,
      salesAmId: manager.id,
    })
    .returning();
  return row;
}

async function targetFor(customerId: string, year: number, month: number) {
  const [row] = await db
    .select()
    .from(monthlyTargets)
    .where(
      and(
        eq(monthlyTargets.customerId, customerId),
        eq(monthlyTargets.year, year),
        eq(monthlyTargets.month, month),
      ),
    );
  return row ?? null;
}

before(async () => {
  assert.match(
    process.env.DATABASE_URL ?? "",
    /mahekone_test/,
    "Integration tests must run against mahekone_test. Run `npm run test:db` first.",
  );
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      customer_brand_targets, products, finished_goods, product_brands, product_formulations,
      monthly_targets, sales_target_revisions, sales_target_categories,
      sales_targets, bills, orders, calls, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name: "Manager",
      email: `manager-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role: "manager",
      initials: "MG",
    })
    .returning();
  /* The app grant, because a level on its own is not one: a capability hangs
     on (app, level) now, and `role: "manager"` with no `app_access` row is a
     manager of nothing. */
  await db.insert(appAccess).values({
    id: id("aca"),
    userId: row.id,
    app: "crm",
    role: "manager",
  });
  manager = row;
  setTestUser(manager);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("a target set BY HAND carries forward to a month nobody has touched", async () => {
  const c = await makeCustomer();
  await setTarget(c.id, 100_000, "2026-08");

  const created = await seedMonthlyTargets("2026-09");
  assert.equal(created, 1);

  const sep = await targetFor(c.id, 2026, 9);
  assert.equal(sep?.targetAmount, 100_000);
  assert.equal(sep?.isDefault, false, "a carried target is somebody's decision, not a guess");
  assert.equal(sep?.carriedForward, true);
});

test("a customer with no manual history gets a fresh default, not a carry", async () => {
  const c = await makeCustomer();

  await seedMonthlyTargets("2026-09");

  const sep = await targetFor(c.id, 2026, 9);
  assert.ok(sep, "every active customer ends up with a target");
  assert.equal(sep?.isDefault, true);
  assert.equal(sep?.carriedForward, false);
});

test("last month's AUTO-APPLIED default is never carried — only a real decision is", async () => {
  const c = await makeCustomer();
  await seedMonthlyTargets("2026-08"); // seeds a default for August

  const aug = await targetFor(c.id, 2026, 8);
  assert.equal(aug?.isDefault, true);

  await seedMonthlyTargets("2026-09");

  const sep = await targetFor(c.id, 2026, 9);
  assert.equal(sep?.carriedForward, false, "a guess does not get carried as though it were a decision");
});

test("a target already set for this month is left alone", async () => {
  const c = await makeCustomer();
  await setTarget(c.id, 100_000, "2026-08");
  await setTarget(c.id, 250_000, "2026-09"); // a manager already set September directly

  const created = await seedMonthlyTargets("2026-09");
  assert.equal(created, 0, "nothing to seed — September was already set");

  const sep = await targetFor(c.id, 2026, 9);
  assert.equal(sep?.targetAmount, 250_000);
  assert.equal(sep?.carriedForward, false);
});

test("saving a real target clears a carried-forward mark", async () => {
  const c = await makeCustomer();
  await setTarget(c.id, 100_000, "2026-08");
  await seedMonthlyTargets("2026-09");

  const before = await targetFor(c.id, 2026, 9);
  assert.equal(before?.carriedForward, true);

  await setTarget(c.id, 130_000, "2026-09");

  const after_ = await targetFor(c.id, 2026, 9);
  assert.equal(after_?.targetAmount, 130_000);
  assert.equal(after_?.carriedForward, false, "a manager has now looked at this month and decided");
});

/* ============================ what the month has ACHIEVED against that target */

/**
 * The other half of the screen. A customer's month is what was BILLED to it in
 * the month, by `bill_date` — never the orders by `ordered_at`. The order sheet
 * dates an order the day it was agreed and the bill is the day it was invoiced,
 * so an order agreed on the 30th and billed on the 2nd counted toward the wrong
 * month: Geeta Paints' October read ₹1.7 lakh against ₹5.8 lakh billed. The
 * value is still the sale net of GST, read off the bill's order.
 */

const PERIOD = "2026-08";

/** An order and, unless `billDate` is null, the bill raised on it. */
async function makeOrderFor(
  customerId: string,
  over: Partial<typeof orders.$inferInsert> = {},
  billDate: string | null = `${PERIOD}-15`,
) {
  const [row] = await db
    .insert(orders)
    .values({
      id: id("ord"),
      customerId,
      source: "external",
      status: "dispatched",
      orderedAt: new Date(`${PERIOD}-15T09:00:00+05:30`),
      totalAmount: 118_000_00,
      netAmountPaise: 100_000_00,
      ...over,
    })
    .returning();
  if (billDate) {
    await db.insert(bills).values({
      id: id("bil"),
      customerId,
      orderId: row.id,
      billNo: `MMI/T/${randomUUID().slice(0, 8)}`,
      billDate,
      amount: row.totalAmount,
    });
  }
  return row;
}

async function achievedFor(customerId: string, period = PERIOD) {
  const rows = await listTargets(period);
  const row = rows.find((r) => r.customerId === customerId);
  assert.ok(row, "the customer did not reach the targets list at all");
  return row.achieved;
}

test("achievement is the sale net of GST, not the figure the customer was billed", async () => {
  const c = await makeCustomer();
  await makeOrderFor(c.id);
  assert.equal(await achievedFor(c.id), 100_000_00);
});

test("AN ORDER DATED LAST MONTH AND BILLED THIS MONTH COUNTS TO THIS MONTH", async () => {
  // Geeta Paints exactly: agreed on the 31st, invoiced on the 2nd.
  const c = await makeCustomer();
  await makeOrderFor(c.id, { orderedAt: new Date("2026-07-31T10:00:00+05:30") }, `${PERIOD}-02`);
  assert.equal(await achievedFor(c.id), 100_000_00);
  assert.equal(await achievedFor(c.id, "2026-07"), 0, "it was counted to the month it was agreed in");
});

test("an order nobody has billed yet is not achievement", async () => {
  const c = await makeCustomer();
  await makeOrderFor(c.id, {}, null);
  assert.equal(await achievedFor(c.id), 0);
});

test("a bill on the last day of the month stays in it", async () => {
  const c = await makeCustomer();
  await makeOrderFor(c.id, {}, `${PERIOD}-31`);
  assert.equal(await achievedFor(c.id), 100_000_00);
  assert.equal(await achievedFor(c.id, "2026-09"), 0);
});

test("AN ORDER THAT REACHED THE CUSTOMER STILL COUNTS", async () => {
  for (const status of ["in_transit", "delivered"] as const) {
    const c = await makeCustomer();
    await makeOrderFor(c.id, { status });
    assert.equal(await achievedFor(c.id), 100_000_00, `${status} stopped counting`);
  }
});

test("and a bill on a declined order still counts for nothing", async () => {
  const c = await makeCustomer();
  await makeOrderFor(c.id, { status: "declined" });
  assert.equal(await achievedFor(c.id), 0);
});

test("an order with no net stated counts at what was typed, never at zero", async () => {
  const c = await makeCustomer();
  await makeOrderFor(c.id, { source: "crm", netAmountPaise: null, totalAmount: 50_000_00 });
  assert.equal(await achievedFor(c.id), 50_000_00);
});

test("a bill with no order behind it counts at the bill's amount", async () => {
  const c = await makeCustomer();
  await db.insert(bills).values({
    id: id("bil"),
    customerId: c.id,
    billNo: `MMI/T/${randomUUID().slice(0, 8)}`,
    billDate: `${PERIOD}-10`,
    amount: 30_000_00,
  });
  assert.equal(await achievedFor(c.id), 30_000_00);
});

/* ================================== the same month, read for the handset */

/**
 * A salesman's phone shows his customers' targets, read by
 * `customerTargetsCreditedTo` with no session behind it. The only thing worth
 * pinning is that it is the SAME reading the Targets screen makes — the same
 * target, the same achieved, over the same population — narrowed to the
 * customers credited to him, and that money still waiting for accounts is
 * reported beside achievement and never inside it.
 */

test("the handset reads the Targets screen's own figure for a shop", async () => {
  const c = await makeCustomer();
  await setTarget(c.id, 150_000_00, PERIOD);
  await makeOrderFor(c.id, { status: "confirmed", netAmountPaise: 40_000_00 });
  // Not billed: accounts have not accepted it, so nothing has been invoiced.
  await makeOrderFor(c.id, { status: "pending_approval", netAmountPaise: 20_000_00 }, null);

  const office = (await listTargets(PERIOD)).find((r) => r.customerId === c.id);
  const phone = (await customerTargetsCreditedTo(manager.id, PERIOD)).find(
    (r) => r.customerId === c.id,
  );
  assert.ok(office && phone);
  assert.equal(phone.target, office.target);
  assert.equal(phone.achieved, office.achieved);
  assert.equal(phone.achieved, 40_000_00, "a pending order is not achievement");
  assert.equal(phone.pending, 20_000_00);
  assert.equal(phone.isDefault, false);
});

test("only shops credited to him, and only accounts we invoice", async () => {
  const [other] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name: "Someone else",
      email: `other-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: "SE",
    })
    .returning();

  const mine = await makeCustomer();
  const theirs = await makeCustomer();
  await db.update(customers).set({ salesAmId: other.id }).where(eq(customers.id, theirs.id));
  /* No salesman: the back office seat is who it counts towards. */
  const backOffice = await makeCustomer();
  await db
    .update(customers)
    .set({ salesAmId: null, backOfficeAmId: manager.id })
    .where(eq(customers.id, backOffice.id));
  const lead = await makeCustomer();
  await db.update(customers).set({ kind: "lead" }).where(eq(customers.id, lead.id));
  /* An older third-party shop we never invoiced: its distributor's month. */
  const thirdParty = await makeCustomer();
  await db.update(customers).set({ kind: "lead", thirdParty: true }).where(eq(customers.id, thirdParty.id));
  /* A third-party CUSTOMER behaves like a direct one, target and all. */
  const tpCustomer = await makeCustomer();
  await db.update(customers).set({ thirdParty: true }).where(eq(customers.id, tpCustomer.id));
  /* His, but nothing asked, nothing bought, nothing waiting. */
  const quiet = await makeCustomer();

  /* Written directly: `setTarget` checks the caller's scope, and would quietly
     refuse the other salesman's shop — passing this test for the wrong reason. */
  for (const c of [mine, theirs, backOffice, lead, thirdParty, tpCustomer]) {
    await db.insert(monthlyTargets).values({
      id: id("mt"),
      customerId: c.id,
      year: 2026,
      month: 8,
      targetAmount: 10_000_00,
      isDefault: false,
    });
  }

  const ids = new Set(
    (await customerTargetsCreditedTo(manager.id, PERIOD)).map((r) => r.customerId),
  );
  assert.ok(ids.has(mine.id));
  assert.ok(ids.has(backOffice.id), "a shop with no salesman counts to its back office");
  assert.ok(!ids.has(theirs.id), "another salesman's shop leaked onto his phone");
  assert.ok(!ids.has(lead.id), "a lead carries no target");
  assert.ok(!ids.has(thirdParty.id), "a shop we never billed is billed to its distributor");
  assert.ok(ids.has(tpCustomer.id), "a third-party customer carries its own target");
  assert.ok(!ids.has(quiet.id), "a shop with nothing to say is not sent");
});

/* =========================================== litres asked, by brand line */

test("litres are read off the month's bills, by the brand line of each order line", async () => {
  const c = await makeCustomer();
  const formulation = id("frm");
  const brand = id("brd");
  const good = id("fg");
  await db.insert(productFormulations).values({ id: formulation, name: "PU", slug: formulation });
  await db.insert(productBrands).values({ id: brand, name: "PU Thinner M16", slug: brand, formulationId: formulation });
  await db
    .insert(finishedGoods)
    .values({ id: good, name: good, slug: good, brandId: brand, formulationId: formulation, millilitres: 20_000 });
  const product = id("prd");
  await db.execute(sql`
    insert into products (id, name, brand_id, millilitres_per_can) values (${product}, 'PU Thinner M16 - 20 Liter', ${brand}, 20000)
  `);
  for (const [day, cans] of [["2026-09-05", 5], ["2026-08-05", 6], ["2026-07-05", 3]] as const) {
    const [order] = await db
      .insert(orders)
      .values({
        id: id("ord"),
        customerId: c.id,
        userId: manager.id,
        orderedAt: new Date(`${day}T09:00:00+05:30`),
        totalAmount: 1000,
        status: "dispatched",
        lineItems: [{ product: "PU Thinner M16 - 20 Liter", quantity: cans, unitPrice: 0, amount: 1000 }],
      })
      .returning();
    await db.insert(bills).values({ id: id("bil"), billNo: id("B"), customerId: c.id, orderId: order.id, billDate: day, amount: 1000 });
  }

  const [line] = (await brandLinesFor([c.id], "2026-09"))[c.id];
  assert.equal(line.brand, "PU Thinner M16");
  assert.equal(line.achieved, 100_000);
  assert.deepEqual(line.trailing, [120_000, 60_000, 0]);
  assert.equal(line.pack, 20_000);
  assert.equal(line.target, 0);

  // A bulk fill starts from the average, lifted, in whole cans.
  await fillBrandTargets([c.id], "2026-09", 10, manager.id);
  assert.equal((await brandLinesFor([c.id], "2026-09"))[c.id][0].target, 60_000);

  // A figure somebody typed is left alone by the next fill.
  await replaceBrandTargets(c.id, "2026-09", [{ brandId: brand, millilitres: 200_000 }], manager.id);
  await fillBrandTargets([c.id], "2026-09", 50, manager.id);
  assert.equal((await brandLinesFor([c.id], "2026-09"))[c.id][0].target, 200_000);

  // Another month is its own.
  assert.equal((await brandLinesFor([c.id], "2026-10"))[c.id][0].target, 0);
});
