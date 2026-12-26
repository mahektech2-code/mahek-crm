/**
 * A salesman's own reminders: saved, private, and back on a new phone.
 * Run through the real dispatcher and the real pull.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, customers, mbosDevices, mbosUserTerritories, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { buildBootstrap, buildPull, type MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let salesman: typeof users.$inferSelect;
let shop: typeof customers.$inferSelect;
let principal: MbosPrincipal;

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
      mbos_todos,
      mbos_activity_locations, mbos_devices, mbos_visits, mbos_tasks,
      mbos_positions, mbos_attendance_days, mbos_user_territories,
      audit_log, notifications, app_access, sessions, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name: "Mahesh",
      email: "mahesh@test.local",
      phone: "9820011007",
      passwordHash: "x",
      role: "associate",
      initials: "MP",
    })
    .returning();
  salesman = row;
  await db.insert(appAccess).values({ id: id("acc"), userId: salesman.id, app: "field" });
  /* ALLOCATED. Nowhere allocated now means no book at all, so without this
     every pull in this file would come back empty and each assertion would
     pass or fail for a reason that has nothing to do with what it tests. The
     rule has its own tests in `field-book.test.ts`. */
  await db.insert(mbosUserTerritories).values({
    id: id("ut"),
    userId: salesman.id,
    kind: "state",
    region: "Maharashtra",
  });

  const [c] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name: "Sai Paint Depot",
      phone: "9822200011",
      contactPerson: "Anil",
      city: "Nagpur",
      region: "Maharashtra",
      kind: "customer",
      ownerId: salesman.id,
      salesAmId: salesman.id,
    })
    .returning();
  shop = c;

  await db
    .insert(mbosDevices)
    .values({ id: id("dev"), userId: salesman.id, deviceId: "probe-device", active: true });

  principal = {
    user: salesman,
    deviceId: "probe-device",
    role: "associate",
    scope: { kind: "own", userIds: [salesman.id] },
  } as MbosPrincipal;
});

after(async () => {
  await db.$client.end();
});

function item(entityType: SyncItem["entityType"], entityId: string, payload: object, op: "create" | "update" = "create"): SyncItem {
  return {
    queueId: id("q"),
    entityType,
    entityId,
    op,
    idempotencyKey: `${entityId}:${op}:${randomUUID()}`,
    clientCreatedAt: Date.now(),
    payload,
    location: { lat: 21.1, lng: 79.0, accuracyM: 10, capturedAt: Date.now(), ageSeconds: 1, source: "trail" },
  } as SyncItem;
}

const send = async (it: SyncItem) => (await ingestSyncBatch(principal, [it]))[0];

const count = async (table: string) =>
  Number((await db.execute<{ n: string }>(sql.raw(`select count(*) as n from ${table}`)))[0].n);

type Row = { id: string; title: string; status: string; dueDate: string | null };

describe("To-dos", () => {
  test("a reminder is kept, records no location and makes no task or notification", async () => {
    const todo = id("mbos_todo");
    const result = await send(item("todo", todo, { title: "Carry the shade card", dueDate: "2026-12-26", status: "open" }));
    assert.equal(result.status, "accepted", JSON.stringify(result));
    assert.equal(await count("mbos_todos"), 1);
    assert.equal(await count("mbos_activity_locations"), 0);
    assert.equal(await count("mbos_tasks"), 0);
    assert.equal(await count("notifications"), 0);
  });

  test("it comes back to a new phone, and a deletion reaches the next pull", async () => {
    const todo = id("mbos_todo");
    await send(item("todo", todo, { title: "Call the transporter", dueDate: null, status: "open" }));
    const boot = await buildBootstrap(principal);
    assert.deepEqual((boot.todos as Row[]).map((t) => [t.id, t.title, t.status]), [[todo, "Call the transporter", "open"]]);

    await send(item("todo", todo, { title: "Call the transporter", dueDate: null, status: "deleted" }, "update"));
    const delta = await buildPull(principal, boot.cursor);
    assert.deepEqual((delta.todos as Row[]).map((t) => [t.id, t.status]), [[todo, "deleted"]]);
    assert.equal(((await buildBootstrap(principal)).todos as Row[]).length, 0);
  });

  test("somebody else cannot write over it", async () => {
    const todo = id("mbos_todo");
    await send(item("todo", todo, { title: "Mine", status: "open" }));
    const [other] = await db
      .insert(users)
      .values({ id: id("usr"), name: "Other", email: "other@test.local", phone: "9820011099", passwordHash: "x", role: "associate", initials: "OT" })
      .returning();
    await db.insert(appAccess).values({ id: id("acc"), userId: other.id, app: "field" });
    await ingestSyncBatch({ ...principal, user: other, scope: { kind: "own", userIds: [other.id] } } as MbosPrincipal, [
      item("todo", todo, { title: "Theirs", status: "open" }, "update"),
    ]);
    const [row] = await db.execute<{ title: string }>(sql`select title from mbos_todos where id = ${todo}`);
    assert.equal(row.title, "Mine");
  });

  test("a follow-up the phone raised keeps its kind; anything else claimed is ignored", async () => {
    const mine = id("mbos_task");
    const faked = id("mbos_task");
    await send(item("task", mine, { title: "Call them", customerId: shop.id, sourceType: "cheque_bounced" }));
    await send(item("task", faked, { title: "Fake", customerId: shop.id, sourceType: "lead_validation" }));
    const rows = await db.execute<{ id: string; source: string | null }>(sql`select id, source_type as source from mbos_tasks`);
    const by = new Map(rows.map((r) => [r.id, r.source]));
    assert.equal(by.get(mine), "cheque_bounced");
    assert.equal(by.get(faked), null);
  });

  test("an older build's task, with no kind, is saved as before", async () => {
    const task = id("mbos_task");
    const result = await send(item("task", task, { title: "Old style", customerId: shop.id }));
    assert.equal(result.status, "accepted", JSON.stringify(result));
  });

  test("a moved task keeps the day it was first due, through a second move and a tick", async () => {
    const task = id("mbos_task");
    await send(item("task", task, { title: "Collect the samples", customerId: shop.id, dueDate: "2026-12-23" }));
    const read = async () =>
      (
        await db.execute<{ due: string; first: string | null; moved: string | null; why: string | null }>(
          sql`select due_date::text as due, original_due_date::text as first, snoozed_to::text as moved, snooze_reason as why from mbos_tasks where id = ${task}`,
        )
      )[0];
    assert.equal((await read()).first, null);

    const first = [{ at: Date.now(), to: "2026-12-27", reason: "Shop shut" }];
    await send(item("task", task, { id: task, dueDate: "2026-12-27", snoozeHistory: first }, "update"));
    assert.deepEqual({ ...(await read()) }, { due: "2026-12-27", first: "2026-12-23", moved: "2026-12-27", why: "Shop shut" });

    const second = [...first, { at: Date.now(), to: "2026-12-30", reason: "Owner away" }];
    await send(item("task", task, { id: task, dueDate: "2026-12-30", snoozeHistory: second }, "update"));
    await send(item("task", task, { id: task, status: "done", completionNote: "Collected" }, "update"));
    assert.deepEqual({ ...(await read()) }, { due: "2026-12-30", first: "2026-12-23", moved: "2026-12-30", why: "Owner away" });
  });
});
