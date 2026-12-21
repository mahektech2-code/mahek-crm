/**
 * WHO MAY SAY CASH WAS BANKED OR A CHEQUE BOUNCED — through `ingestSyncBatch`,
 * the door a handset posts to.
 *
 * Whoever collected the money, or whoever handles that customer. Nobody else:
 * a receipt id is not permission.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, customers, mbosUserTerritories, notifications, paymentReceipts, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let collector: MbosPrincipal;
let handler: MbosPrincipal;
let stranger: MbosPrincipal;
let shopId: string;
let receiptId: string;

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

async function salesman(name: string): Promise<MbosPrincipal> {
  const [user] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${id("m")}@test.local`, passwordHash: "x", role: "associate", initials: name.slice(0, 2).toUpperCase() })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: user.id, app: "field" });
  await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: user.id, kind: "state", region: "Maharashtra" });
  return { user, deviceId: `dev-${name}`, role: "associate", scope: { kind: "own", userIds: [user.id] } } as MbosPrincipal;
}

beforeEach(async () => {
  await db.execute(sql`
    truncate table payments, payment_receipts, bills, orders, mbos_sync_receipts, mbos_user_territories,
      timeline_events, audit_log, notifications, app_access, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  collector = await salesman("Mahesh");
  handler = await salesman("Harish");
  stranger = await salesman("Sunil");

  /* The shop is Harish's now; Mahesh collected the money from it. */
  shopId = id("cus");
  await db.insert(customers).values({
    id: shopId,
    name: "Sai Paint Depot",
    phone: "9822200011",
    city: "Nagpur",
    territoryRegion: "Maharashtra",
    kind: "customer",
    ownerId: handler.user.id,
    salesAmId: handler.user.id,
  });
  receiptId = id("rcp");
  await db.insert(paymentReceipts).values({
    id: receiptId,
    customerId: shopId,
    amount: 250000,
    mode: "Cash",
    receivedAt: "2026-12-01",
    status: "reported",
    reportedById: collector.user.id,
    idempotencyKey: receiptId,
  } as never);
});

after(async () => {
  await db.$client.end();
});

const update = (payload: Record<string, unknown>): SyncItem => {
  const key = id("k");
  return {
    queueId: id("q"),
    entityId: receiptId,
    entityType: "payment",
    op: "update",
    idempotencyKey: key,
    clientCreatedAt: Date.now(),
    payload,
  };
};

const receipt = async () => (await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, receiptId)))[0];

test("the collector may mark it deposited, though the shop has moved to somebody else", async () => {
  const [r] = await ingestSyncBatch(collector, [update({ deposited: true, depositedAt: Date.now() })]);
  assert.equal(r.status, "accepted", JSON.stringify(r));
  assert.equal((await receipt()).depositedById, collector.user.id);
});

test("whoever handles the customer may mark it deposited", async () => {
  const [r] = await ingestSyncBatch(handler, [update({ deposited: true })]);
  assert.equal(r.status, "accepted", JSON.stringify(r));
  assert.equal((await receipt()).depositedById, handler.user.id);
});

test("anybody else may not mark it deposited", async () => {
  const [r] = await ingestSyncBatch(stranger, [update({ deposited: true })]);
  assert.equal(r.status, "rejected", JSON.stringify(r));
  const row = await receipt();
  assert.equal(row.depositedAt, null);
  assert.equal(row.depositedById, null);
});

test("anybody else may not mark it bounced, and nobody is told it bounced", async () => {
  const [r] = await ingestSyncBatch(stranger, [update({ bounced: true })]);
  assert.equal(r.status, "rejected", JSON.stringify(r));
  assert.equal((await receipt()).note, null);
  assert.equal((await db.select().from(notifications)).filter((n) => /bounced/i.test(n.title)).length, 0);
});
