import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess, bills, customers, inactiveWatchItems, mbosDevices, mbosUserTerritories, orders, users,
} from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import { recomputeInactivity } from "@/lib/recompute";
import { customerStatusLabel } from "@/lib/format";
import { STATUS_LABEL_SQL } from "@/lib/queries";
import { reorderFor } from "@/lib/engines/customer-status";
import { buildBootstrap, buildPull, encodeCursor, type MbosPrincipal } from "@/lib/services/mbos-service";
import { testPhone } from "@/lib/test-phone";
import { today } from "@/lib/recompute";

/* One resolver: the stored status, the cached word, the web label (TS and SQL)
 * and the handset payload say the same thing, and a pending / uninvoiced order
 * never restores Active. */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
let acct: typeof users.$inferSelect;
let rep: typeof users.$inferSelect;
let principal: MbosPrincipal;

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against a mahekone_test database.");
});
beforeEach(async () => {
  await db.execute(sql`
    truncate table inactive_watch_items, mbos_devices, mbos_user_territories, bills, orders, app_module_access, app_access, customers, users, app_settings
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  [acct] = await db.insert(users).values({ id: id("usr"), name: "Deepa", email: `${randomUUID().slice(0, 8)}@t.local`, phone: testPhone(), passwordHash: "x", role: "manager", initials: "DE" }).returning();
  [rep] = await db.insert(users).values({ id: id("usr"), name: "Tara", email: `${randomUUID().slice(0, 8)}@t.local`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "TA" }).returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: rep.id, app: "field" });
  await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: rep.id, kind: "state", region: "Maharashtra" });
  await db.insert(mbosDevices).values({ id: id("dev"), userId: rep.id, deviceId: "dev-1", active: true });
  principal = { user: rep, deviceId: "dev-1", role: "associate", scope: { kind: "own", userIds: [rep.id] } } as MbosPrincipal;
});
after(async () => {
  await db.$client.end();
});

async function shop(lastInvoicedDaysAgo: number | null, over: Partial<typeof customers.$inferInsert> = {}) {
  const [c] = await db
    .insert(customers)
    .values({
      id: id("cus"), name: `Shop ${randomUUID().slice(0, 5)}`, phone: testPhone(), city: "Nagpur", region: "Maharashtra",
      kind: "customer", ownerId: rep.id, salesAmId: rep.id,
      cycleDays: 20, cycleIsDefault: false, cyclePredictability: "predictable",
      lastOrderDate: lastInvoicedDaysAgo === null ? null : calendarDate(daysAgo(lastInvoicedDaysAgo)),
      ...over,
    })
    .returning();
  if (lastInvoicedDaysAgo !== null) await invoiced(c.id, lastInvoicedDaysAgo);
  return c;
}
async function placeOrder(customerId: string, ago: number, over: Partial<typeof orders.$inferInsert> = {}) {
  const oid = id("ord");
  await db.insert(orders).values({
    id: oid, customerId, userId: rep.id, status: "dispatched", totalAmount: 100000, orderedAt: daysAgo(ago),
    approvedAt: daysAgo(ago), approvedById: acct.id, source: "crm", ...over,
  } as never);
  return oid;
}
async function invoiced(customerId: string, ago: number) {
  const oid = await placeOrder(customerId, ago);
  await db.insert(bills).values({ id: id("bil"), customerId, billNo: `B-${randomUUID().slice(0, 8)}`, orderId: oid, billDate: calendarDate(daysAgo(ago)), amount: 100000 });
  return oid;
}
const row = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

describe("the resolver writes the stored status and the display word", () => {
  test("Predictable 20-day cycle: Active at 25 days, At Risk at 32, Inactive at 45 - and At Risk is never stored in the enum", async () => {
    const a = await shop(25), b = await shop(32), c = await shop(45);
    await recomputeInactivity();
    assert.deepEqual([(await row(a.id)).statusWord, (await row(a.id)).status], ["Active", "active"]);
    assert.deepEqual([(await row(b.id)).statusWord, (await row(b.id)).status], ["At Risk", "active"]);
    assert.deepEqual([(await row(c.id)).statusWord, (await row(c.id)).status], ["Inactive", "inactive"]);
    const watch = await db.select().from(inactiveWatchItems);
    assert.deepEqual(watch.map((w) => w.customerId), [c.id], "only Inactive is on the watch; At Risk changes no queue behaviour");
  });

  test("not enough history stays plain Active however old the last order is", async () => {
    const c = await shop(400, { cycleIsDefault: true, cyclePredictability: null });
    await recomputeInactivity();
    assert.deepEqual([(await row(c.id)).statusWord, (await row(c.id)).status], ["Active", "active"]);
  });

  test("a pending, uninvoiced or cancelled order does NOT restore Active; a new invoiced one does", async () => {
    const c = await shop(45);
    await recomputeInactivity();
    assert.equal((await row(c.id)).statusWord, "Inactive");

    // Placed today and approved, but never invoiced: the customer has "ordered" (the Call Log is quiet) but is not restored.
    await placeOrder(c.id, 0, { status: "pending_approval", approvedAt: null, approvedById: null });
    await placeOrder(c.id, 0);
    const cancelled = await placeOrder(c.id, 0, { status: "cancelled" });
    await db.insert(bills).values({ id: id("bil"), customerId: c.id, billNo: `B-${randomUUID().slice(0, 8)}`, orderId: cancelled, billDate: calendarDate(new Date()), amount: 1 });
    await db.update(customers).set({ lastOrderDate: calendarDate(new Date()) }).where(eq(customers.id, c.id));
    await recomputeInactivity(c.id);
    assert.equal((await row(c.id)).statusWord, "Inactive", "uninvoiced / pending / cancelled orders restore nothing");
    assert.equal((await row(c.id)).status, "inactive");

    await invoiced(c.id, 0);
    await recomputeInactivity(c.id);
    const after = await row(c.id);
    assert.deepEqual([after.statusWord, after.status], ["Active", "active"]);
    assert.equal((await db.select().from(inactiveWatchItems)).length, 0, "the watch row clears");
  });

  test("Lost, Deactivated and Dead are never overwritten by the automatic part", async () => {
    const lost = await shop(2, { status: "lost" }), dead = await shop(2, { status: "dead" }), off = await shop(300, { status: "deactivated" });
    await recomputeInactivity();
    assert.deepEqual([(await row(lost.id)).status, (await row(lost.id)).statusWord], ["lost", "Lost"]);
    assert.deepEqual([(await row(dead.id)).status, (await row(dead.id)).statusWord], ["dead", "Dead"]);
    assert.deepEqual([(await row(off.id)).status, (await row(off.id)).statusWord], ["deactivated", "Deactivated"]);
  });

  test("a third-party shop gets no automatic status", async () => {
    const t = await shop(300, { thirdParty: true });
    await recomputeInactivity();
    assert.equal((await row(t.id)).statusWord, null);
    assert.equal((await row(t.id)).status, "active");
  });
});

describe("web and handset say the same word and the same reorder date", () => {
  test("TS label, SQL label and handset payload agree for every status and the At Risk word", async () => {
    const shops = [
      await shop(25), await shop(32), await shop(45), await shop(2, { status: "lost" }), await shop(2, { status: "dead" }),
      await shop(2, { status: "deactivated" }), await shop(300, { thirdParty: true }), await shop(null),
    ];
    await recomputeInactivity();
    const sqlWords = await db.execute<{ id: string; w: string }>(sql`select customers.id, ${STATUS_LABEL_SQL} as w from customers`);
    const bySql = new Map(sqlWords.map((r) => [r.id, r.w]));
    const sent = new Map(((await buildBootstrap(principal)).customers as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
    const seen = new Set<string>();
    for (const s of shops) {
      const r = await row(s.id);
      const web = customerStatusLabel(r);
      assert.equal(bySql.get(s.id), web, `SQL label vs customerStatusLabel for ${r.status}/${r.statusWord}`);
      const payload = sent.get(s.id);
      assert.ok(payload, "the shop reached the handset");
      if (payload.statusWord !== null) assert.equal(payload.statusWord, web, `handset word for ${r.status}`);
      seen.add(web);
    }
    assert.deepEqual([...seen].sort(), ["Active", "At Risk", "Deactivated", "Dead", "Inactive", "Lost"]);
  });

  test("the handset's reorder date and state are the web rule's (reorderFor), and null where the web has none", async () => {
    const due = await shop(null, { cycleDays: 30 });
    await db.update(customers).set({ lastOrderDate: calendarDate(daysAgo(35)) }).where(eq(customers.id, due.id));
    const late = await shop(null, { cycleDays: 30 });
    await db.update(customers).set({ lastOrderDate: calendarDate(daysAgo(70)) }).where(eq(customers.id, late.id));
    const third = await shop(null, { cycleDays: 30, thirdParty: true });
    await db.update(customers).set({ lastOrderDate: calendarDate(daysAgo(70)) }).where(eq(customers.id, third.id));
    await recomputeInactivity();
    const day = await today();
    const sent = new Map(((await buildBootstrap(principal)).customers as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
    for (const c of [due, late, third]) {
      const r = await row(c.id);
      const web = reorderFor(
        { status: r.status, kind: r.kind, thirdParty: r.thirdParty, lastOrderDate: r.lastOrderDate as never, cycleDays: r.cycleDays, cycleIsDefault: r.cycleIsDefault },
        day,
      );
      const p = sent.get(c.id)!;
      assert.equal(p.reorderDueOn ?? null, web.dueOn, "same due date");
      assert.equal(p.reorderState ?? null, web.state, "same state");
    }
    assert.equal(sent.get(due.id)!.reorderState, "due");
    assert.equal(sent.get(late.id)!.reorderState, "overdue");
    assert.equal(sent.get(third.id)!.reorderDueOn, null);
  });

  test("a row whose word moved reaches the handset on the next pull, and an unchanged row is not touched", async () => {
    const c = await shop(32);
    const before = new Date(Date.now() - 1000);
    await db.update(customers).set({ updatedAt: new Date(Date.now() - 3600_000) }).where(eq(customers.id, c.id));
    await recomputeInactivity();
    const moved = await row(c.id);
    assert.equal(moved.statusWord, "At Risk");
    assert.ok(moved.updatedAt.getTime() >= before.getTime(), "the word changing bumps updated_at");

    const pull = await buildPull(principal, encodeCursor(before));
    const got = (pull.customers as Array<Record<string, unknown>>).find((r) => r.id === c.id);
    assert.equal(got?.statusWord, "At Risk", "the delta carries the new word");

    const stamp = (await row(c.id)).updatedAt.getTime();
    await recomputeInactivity();
    assert.equal((await row(c.id)).updatedAt.getTime(), stamp, "an unchanged word is not rewritten");
  });
});
