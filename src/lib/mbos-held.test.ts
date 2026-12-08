/**
 * NOTHING A SALESMAN SENDS STAYS STUCK ON HIS PHONE — `mbos-held-service.ts`.
 *
 * A record the rules refuse is answered "accepted" to the phone and held for
 * the office; what waits on it is held behind it; the office applies it once
 * the cause is corrected, or discards it with a reason. The rules themselves
 * are unchanged: `ingestSyncBatch` still refuses, and that is asserted too.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, appSettings, customers, mbosHeldItems, mbosUserTerritories, notifications, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { storedSettingValue } from "@/lib/config/storage";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { applyHeld, discardHeld, heldFromHandsets, ingestHoldingRefusals } from "@/lib/services/mbos-held-service";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function salesman(state: string | null) {
  const [user] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Field Held", email: `${id("f")}@test.local`, passwordHash: "x", role: "associate", initials: "FH" })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: user.id, app: "field", role: "associate" });
  if (state) await allow(user.id, state);
  return { user, deviceId: "held-device", role: "associate", scope: { kind: "own", userIds: [user.id] } } as MbosPrincipal;
}

const allow = (userId: string, state: string) =>
  db.insert(mbosUserTerritories).values({ id: id("ut"), userId, kind: "state", region: state, parent: "" });

function lead(city: string): SyncItem {
  const entityId = `mbos_lead_${randomUUID()}`;
  return {
    queueId: id("q"),
    entityType: "lead",
    entityId,
    op: "create",
    idempotencyKey: `${entityId}:create`,
    clientCreatedAt: Date.now(),
    payload: { name: "Held Shop", mobile: testPhone(), salesType: "direct", stage: "suspect", city },
  };
}

/** An edit queued on the phone against the lead above — it waits on its create. */
function edit(of: SyncItem): SyncItem {
  return {
    queueId: id("q"),
    entityType: "lead",
    entityId: of.entityId,
    op: "update",
    idempotencyKey: `${of.entityId}:update:${randomUUID()}`,
    clientCreatedAt: Date.now(),
    dependsOn: [of.entityId],
    payload: { notes: "Owner asked for a call on Monday" },
  };
}

const inBook = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];
const heldRows = () => db.select().from(mbosHeldItems);

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/));
beforeEach(async () => {
  await db.execute(sql`
    truncate table mbos_held_items, mbos_sync_failures, mbos_sync_receipts, mbos_user_territories, timeline_events,
      audit_log, notifications, app_access, customers, users, app_settings
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  /* The book's own reading of where Nagpur and Pune are, as lead-territory.test.ts does. */
  for (const [name, city] of [["Sai Paint Depot", "Nagpur"], ["Pune Paints", "Pune"]]) {
    await db.insert(customers).values({ id: id("cus"), name, phone: testPhone(), city, territoryRegion: "Maharashtra", kind: "customer" });
  }
});
after(async () => {
  await db.$client.end();
});

describe("a retry that never comes good is held, not resent for ever", () => {
  test("a record whose parent never arrives is held once it has waited the hours AND the tries", async () => {
    const rahul = await salesman("Maharashtra");
    /* An edit to a lead whose create this phone never managed to send. */
    const orphan = edit(lead("Nagpur"));
    const send = () => ingestHoldingRefusals(rahul, [{ ...orphan, queueId: id("q") }]);

    for (let i = 0; i < 4; i++) {
      const [r] = await send();
      assert.equal(r.status, "retry", `try ${i + 1} is still "try again": ${JSON.stringify(r)}`);
    }
    const [counted] = await db.execute<{ failures: number; kind: string }>(
      sql`select failures, kind from mbos_sync_failures where idempotency_key = ${orphan.idempotencyKey}`,
    );
    assert.equal(counted.kind, "dependency_missing");
    assert.equal(Number(counted.failures), 4);
    assert.equal((await heldRows()).length, 0, "four quick tries are a batch behind, not lost");

    /* A day later it is still asking. */
    await db.execute(sql`update mbos_sync_failures set first_failed_at = now() - interval '25 hours'`);
    const [held] = await send();
    assert.equal(held.status, "accepted", "taken off the phone");
    const [row] = await heldRows();
    assert.equal(row.code, "dependency_missing");
    assert.match(row.message, /never reached the office/);
    assert.equal(
      (await db.execute(sql`select 1 from mbos_sync_failures`)).length,
      0,
      "the count goes once it is held",
    );

    /* The phone that never heard that answer sends it again: a replay, not a sixth try. */
    const [again] = await send();
    assert.equal(again.status, "accepted");
    assert.equal((await heldRows()).length, 1);
    assert.equal((await db.execute(sql`select 1 from mbos_sync_failures`)).length, 0);
  });
});

describe("a refused record is held for the office, not left on the phone", () => {
  test("the rules still refuse it; the phone's door takes it and holds it, writing nothing to the book", async () => {
    const rahul = await salesman("Madhya Pradesh");
    const refused = lead("Nagpur");
    const [ruled] = await ingestSyncBatch(rahul, [refused]);
    assert.equal(ruled.status, "rejected", "the rule itself is unchanged");

    const item = lead("Nagpur");
    const [answer] = await ingestHoldingRefusals(rahul, [item]);
    assert.equal(answer.status, "accepted", JSON.stringify(answer));
    assert.equal(answer.status === "accepted" && answer.serverId, item.entityId);
    assert.equal(await inBook(item.entityId), undefined, "held, not written");
    const [row] = (await heldRows()).filter((r) => r.entityId === item.entityId);
    assert.equal(row.status, "held");
    assert.match(row.message, /outside your area/);
    const told = await db.select().from(notifications).where(eq(notifications.userId, rahul.user.id));
    assert.ok(told.some((n) => /office to check/.test(n.title)), "the salesman is told it went to the office");

    /* The same write again — a phone that never heard the answer — is one held row. */
    const [again] = await ingestHoldingRefusals(rahul, [{ ...item, queueId: id("q") }]);
    assert.equal(again.status, "accepted");
    assert.equal((await heldRows()).filter((r) => r.entityId === item.entityId && r.op === "create").length, 1);
  });

  test("what waits on a held record is held behind it, and goes in after it once the office applies it", async () => {
    const rahul = await salesman("Madhya Pradesh");
    const create = lead("Nagpur");
    const later = edit(create);
    const answers = await ingestHoldingRefusals(rahul, [create]);
    assert.equal(answers[0].status, "accepted");
    const [behind] = await ingestHoldingRefusals(rahul, [later]);
    assert.equal(behind.status, "accepted", "held behind, not retried for ever");
    const rows = await heldFromHandsets(null);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.op === "update")?.heldBehind, create.entityId);

    const parent = (await heldRows()).find((r) => r.op === "create")!;
    /* Not corrected yet: still held, with the rule's reason. */
    const early = await applyHeld(parent.id, rahul.user.id);
    assert.equal(early.applied, 0);
    assert.match(early.stillHeld ?? "", /outside your area/);

    /* The office corrects the cause — Maharashtra is his now — and applies. */
    await allow(rahul.user.id, "Maharashtra");
    const done = await applyHeld(parent.id, rahul.user.id);
    assert.equal(done.stillHeld, null);
    assert.equal(done.applied, 2, "the edit behind it went in too");
    const shop = await inBook(create.entityId);
    assert.ok(shop, "the lead is in the book under the phone's own id");
    assert.deepEqual(
      (await heldRows()).map((r) => r.status).sort(),
      ["applied", "applied"],
    );
  });

  test("discarding takes what waits on it too, and tells the salesman why", async () => {
    const rahul = await salesman(null);
    const create = lead("Pune");
    await ingestHoldingRefusals(rahul, [create]);
    await ingestHoldingRefusals(rahul, [edit(create)]);
    const parent = (await heldRows()).find((r) => r.op === "create")!;
    assert.equal(await discardHeld(parent.id, rahul.user.id, "Duplicate of a shop already in the book"), 2);
    assert.deepEqual((await heldRows()).map((r) => r.status), ["discarded", "discarded"]);
    const told = await db.select().from(notifications).where(eq(notifications.userId, rahul.user.id));
    assert.ok(told.some((n) => n.body === "Duplicate of a shop already in the book"));
  });

  test("with the setting off, the phone is refused as before", async () => {
    const rahul = await salesman("Madhya Pradesh");
    await db
      .insert(appSettings)
      .values({ key: "mbos.sync.holdRefusals", value: storedSettingValue(false), valueType: "boolean", category: "mbos-sync", label: "x" })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue(false) } });
    invalidateConfig();
    const [answer] = await ingestHoldingRefusals(rahul, [lead("Nagpur")]);
    assert.equal(answer.status, "rejected");
    assert.equal((await heldRows()).length, 0);
  });
});
