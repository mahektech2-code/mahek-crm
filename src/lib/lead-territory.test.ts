/**
 * A LEAD IS RAISED INSIDE THE SALESMAN'S OWN AREA, and lands there.
 *
 * Two halves, and the second is the one that was broken in production. Mahek's
 * rule refuses a lead outside the area; and a lead inside it has to be filed
 * under a state, because every allocated city carries its state as a parent
 * and the territory clause ANDs the two. Handset leads arrived with no state at
 * all, so none of them — in the area or not — ever reached a Customers book,
 * their author's included. These go through `ingestSyncBatch`, the door the
 * phone actually uses, and then ask `customerIdsInScope` whether the lead is
 * where the salesman will look for it.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, customers, mbosUserTerritories, places, timelineEvents, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { customerIdsInScope, type MbosPrincipal } from "@/lib/services/mbos-service";
import { setWorkingTerritories } from "@/lib/services/territory-service";
import { ensureTerritoryPlaces } from "@/lib/services/place-tree-service";
import type { SyncItem } from "@/lib/mbos/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function person(role: "associate" | "admin", territories: { kind: string; region: string; parent?: string }[]) {
  const [user] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name: `Field ${role}`,
      email: `${id("f")}@test.local`,
      passwordHash: "x",
      role,
      initials: "FT",
    })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: user.id, app: "field", role });
  for (const t of territories) {
    await db.insert(mbosUserTerritories).values({
      id: id("ut"),
      userId: user.id,
      kind: t.kind as "state",
      region: t.region,
      parent: t.parent ?? "",
    });
  }
  return {
    user,
    deviceId: "probe-device",
    role,
    scope: role === "admin" ? { kind: "all" } : { kind: "own", userIds: [user.id] },
  } as MbosPrincipal;
}

function lead(payload: Record<string, unknown>): SyncItem {
  const entityId = `mbos_lead_${randomUUID()}`;
  return {
    queueId: id("q"),
    entityType: "lead",
    entityId,
    op: "create",
    idempotencyKey: `${entityId}:create`,
    clientCreatedAt: Date.now(),
    payload: {
      name: "Test Shop",
      mobile: testPhone(),
      salesType: "direct",
      stage: "suspect",
      ...payload,
    },
  };
}

const stored = async (leadId: string) =>
  (await db.select().from(customers).where(eq(customers.id, leadId)))[0];

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table mbos_sync_receipts, mbos_user_territories, timeline_events,
      audit_log, notifications, app_access, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  /* The book's own reading of where Nagpur is — what an old build that sends
     no state is filed by. */
  await db.insert(customers).values({
    id: id("cus"),
    name: "Sai Paint Depot",
    phone: "9822200011",
    city: "Nagpur",
    territoryRegion: "Maharashtra",
    kind: "customer",
  });
});

after(async () => {
  await db.$client.end();
});

describe("A lead may only be raised inside the salesman's own area", () => {
  test("inside a state he holds, it is accepted, filed under it, and on his book", async () => {
    const rahul = await person("associate", [{ kind: "state", region: "Madhya Pradesh" }]);
    const item = lead({ city: "Rewa" });
    const [result] = await ingestSyncBatch(rahul, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    assert.equal((await stored(item.entityId)).territoryRegion, "Madhya Pradesh");
    assert.ok((await customerIdsInScope(rahul)).includes(item.entityId));
  });

  test("outside it, it is refused, the refusal names his area, and nothing is written", async () => {
    const rahul = await person("associate", [{ kind: "state", region: "Madhya Pradesh" }]);
    const item = lead({ city: "Nagpur" });
    const [result] = await ingestSyncBatch(rahul, [item]);
    assert.equal(result.status, "rejected", JSON.stringify(result));
    assert.match(JSON.stringify(result), /Nagpur is outside your area \(Madhya Pradesh\)/);
    assert.equal(await stored(item.entityId), undefined);
  });

  test("with no area at all, a salesman cannot raise one", async () => {
    const bharat = await person("associate", []);
    const [result] = await ingestSyncBatch(bharat, [lead({ city: "Pune" })]);
    assert.equal(result.status, "rejected", JSON.stringify(result));
    assert.match(JSON.stringify(result), /no area has been allocated/);
  });

  test("THE PRODUCTION CASE: Nagpur, no state on the wire, a region row for Maharashtra", async () => {
    /* Pritesh's handset, 1 October: the lead was accepted with no state and
       matched none of his territories, so it was on no screen he could open. */
    const pritesh = await person("admin", [
      { kind: "city", region: "Thane", parent: "Maharashtra" },
      { kind: "region", region: "Maharashtra" },
    ]);
    const item = lead({ city: "Nagpur" });
    const [result] = await ingestSyncBatch(pritesh, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    assert.equal((await stored(item.entityId)).territoryRegion, "Maharashtra");
    assert.ok((await customerIdsInScope(pritesh)).includes(item.entityId));
  });

  test("a city picked on the phone carries its state, and lands", async () => {
    const pritesh = await person("admin", [{ kind: "city", region: "Thane", parent: "Maharashtra" }]);
    const item = lead({ city: "Thane", state: "Maharashtra" });
    const [result] = await ingestSyncBatch(pritesh, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    assert.ok((await customerIdsInScope(pritesh)).includes(item.entityId));
  });

  test("a manager or admin whom nothing narrows is not refused", async () => {
    const boss = await person("admin", []);
    const [result] = await ingestSyncBatch(boss, [lead({ city: "Kolkata" })]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
  });
});

describe("A district or a town is matched on the reviewed tree", () => {
  /* A slice of the tree: Thane district with two towns, and Pune district.
     Truncated with CASCADE because `customers.resolved_*_id` points here. */
  async function tree() {
    await db.execute(sql`truncate table places restart identity cascade`);
    await db.insert(places).values([
      { id: "pl_mh", kind: "state", name: "Maharashtra", key: "maharashtra", parentId: null },
      { id: "pl_thane", kind: "district", name: "Thane", key: "thane", parentId: "pl_mh" },
      { id: "pl_kalyan", kind: "city", name: "Kalyan", key: "kalyan", parentId: "pl_thane" },
      { id: "pl_bhiwandi", kind: "city", name: "Bhiwandi", key: "bhiwandi", parentId: "pl_thane" },
      { id: "pl_pune_d", kind: "district", name: "Pune", key: "pune", parentId: "pl_mh" },
      { id: "pl_pune", kind: "city", name: "Pune", key: "pune", parentId: "pl_pune_d" },
    ]);
  }

  /** A shop already on his book, placed where the tree puts it. */
  async function shop(owner: string, town: "pl_kalyan" | "pl_bhiwandi" | "pl_pune") {
    const district = town === "pl_pune" ? "pl_pune_d" : "pl_thane";
    const [row] = await db
      .insert(customers)
      .values({
        id: id("cus"),
        name: `Shop in ${town}`,
        phone: testPhone(),
        city: "typed anything",
        region: "Maharashtra",
        kind: "customer",
        ownerId: owner,
        salesAmId: owner,
        resolvedStateId: "pl_mh",
        resolvedDistrictId: district,
        resolvedCityId: town,
      })
      .returning({ id: customers.id });
    return row.id;
  }

  test("a lead in a town of his district is let in, placed at once, and on his book", async () => {
    await tree();
    const rahul = await person("associate", [{ kind: "district", region: "Thane", parent: "Maharashtra" }]);
    const item = lead({ city: "Kalyan" });
    const [result] = await ingestSyncBatch(rahul, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    const row = await stored(item.entityId);
    assert.equal(row.territoryRegion, "Maharashtra");
    /* Placed now, not by the nightly pass — the district reaches it only
       through this column. */
    assert.equal(row.resolvedCityId, "pl_kalyan");
    assert.equal(row.resolvedDistrictId, "pl_thane");
    assert.ok((await customerIdsInScope(rahul)).includes(item.entityId));
  });

  test("A TOWN THE TREE DOES NOT KNOW, under a district of his, is let in and filed under that district", async () => {
    await tree();
    const rahul = await person("associate", [{ kind: "district", region: "Thane", parent: "Maharashtra" }]);
    /* The district chip on the form, and the village typed beside it. */
    const item = lead({ city: "Shahapur", state: "Maharashtra", district: "Thane" });
    const [result] = await ingestSyncBatch(rahul, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    const row = await stored(item.entityId);
    assert.equal(row.city, "Shahapur", "the typed town stays as text");
    assert.equal(row.resolvedStateId, "pl_mh");
    assert.equal(row.resolvedDistrictId, "pl_thane");
    assert.equal(row.resolvedCityId, null);
    assert.equal(row.placeSource, "field", "kept off the nightly typed pass");
    assert.ok((await customerIdsInScope(rahul)).includes(item.entityId), "and it is on his book");
  });

  test("a lead in another district is refused, and the refusal names his district", async () => {
    await tree();
    const rahul = await person("associate", [{ kind: "district", region: "Thane", parent: "Maharashtra" }]);
    const item = lead({ city: "Pune" });
    const [result] = await ingestSyncBatch(rahul, [item]);
    assert.equal(result.status, "rejected", JSON.stringify(result));
    assert.match(JSON.stringify(result), /outside your area \(Thane district \(Maharashtra\)\)/);
    assert.equal(await stored(item.entityId), undefined);
  });

  test("his book is narrowed by district and by town, on the tree's own place", async () => {
    await tree();
    const dist = await person("associate", [{ kind: "district", region: "Thane", parent: "Maharashtra" }]);
    const kalyanForDist = await shop(dist.user.id, "pl_kalyan");
    const puneForDist = await shop(dist.user.id, "pl_pune");
    const distBook = await customerIdsInScope(dist);
    assert.ok(distBook.includes(kalyanForDist));
    assert.ok(!distBook.includes(puneForDist));

    const town = await person("associate", [{ kind: "town", region: "Kalyan", parent: "Thane, Maharashtra" }]);
    const kalyan = await shop(town.user.id, "pl_kalyan");
    const bhiwandi = await shop(town.user.id, "pl_bhiwandi");
    const townBook = await customerIdsInScope(town);
    assert.ok(townBook.includes(kalyan));
    assert.ok(!townBook.includes(bhiwandi), "a neighbouring town in the same district is not his");
  });
});

describe("A town picked from the national list, with no shop in the tree yet", () => {
  /* The production case, 7 Dec 2026: Kudal, Kankavli and Malvan (Sindhudurg)
     were allocated from the national list of towns. The tree had no Sindhudurg
     at all, so every lead there was refused as "outside your area" with Kudal
     printed in the list of his areas — and the phone, holding the refused copy,
     then told him the shop was "already a lead on this number". */
  async function maharashtraOnly() {
    await db.execute(sql`truncate table places restart identity cascade`);
    await db.insert(places).values([
      { id: "pl_mh", kind: "state", name: "Maharashtra", key: "maharashtra", parentId: null },
      { id: "pl_kop", kind: "district", name: "Kolhapur", key: "kolhapur", parentId: "pl_mh" },
    ]);
  }

  test("saving the area makes the town's place, and a lead there is accepted and on his book", async () => {
    await maharashtraOnly();
    const salesman = await person("associate", []);
    await setWorkingTerritories(
      salesman.user.id,
      [{ kind: "town", value: "Kudal", parent: "Sindhudurg, Maharashtra" }],
      salesman.user.id,
    );

    const made = await db.select().from(places).where(eq(places.key, "kudal"));
    assert.equal(made.length, 1, "Kudal is a node of the tree");
    const [district] = await db.select().from(places).where(eq(places.id, made[0].parentId!));
    assert.equal(district.name, "Sindhudurg");
    assert.equal(district.parentId, "pl_mh", "under the Maharashtra already there, not a second one");

    const item = lead({ city: "Kudal", state: "Maharashtra", district: "Sindhudurg" });
    const [result] = await ingestSyncBatch(salesman, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    assert.equal((await stored(item.entityId)).resolvedCityId, made[0].id);
    assert.ok((await customerIdsInScope(salesman)).includes(item.entityId), "and on his book");
  });

  test("it is idempotent, and a neighbouring town he was not given is still refused", async () => {
    await maharashtraOnly();
    const salesman = await person("associate", []);
    const kudal = [{ kind: "town" as const, value: "Kudal", parent: "Sindhudurg, Maharashtra" }];
    await setWorkingTerritories(salesman.user.id, kudal, salesman.user.id);
    const again = await ensureTerritoryPlaces(kudal);
    assert.equal(again.placesCreated, 0);

    const [result] = await ingestSyncBatch(salesman, [lead({ city: "Sawantwadi", state: "Maharashtra" })]);
    assert.equal(result.status, "rejected", JSON.stringify(result));
    assert.match(JSON.stringify(result), /outside your area \(Kudal \(Sindhudurg, Maharashtra\)\)/);
  });
});

describe("After the office has moved on", () => {
  function update(entityType: "lead" | "customer", entityId: string, payload: Record<string, unknown>): SyncItem {
    return {
      queueId: id("q"),
      entityType,
      entityId,
      op: "update",
      idempotencyKey: `${entityId}:update:${randomUUID().slice(0, 8)}`,
      clientCreatedAt: Date.now(),
      payload,
    };
  }

  async function shopOf(owner: string, extra: Partial<typeof customers.$inferInsert> = {}) {
    const [row] = await db
      .insert(customers)
      .values({
        id: id("cus"),
        name: "Converted Paints",
        phone: testPhone(),
        city: "Nagpur",
        territoryRegion: "Maharashtra",
        kind: "customer",
        ownerId: owner,
        salesAmId: owner,
        leadNotes: "2026-11-01 — first visit",
        ...extra,
      })
      .returning({ id: customers.id });
    return row.id;
  }

  test("A NOTE QUEUED ON A LEAD THAT HAS SINCE CONVERTED lands on the customer's timeline", async () => {
    const rahul = await person("associate", [{ kind: "state", region: "Maharashtra" }]);
    const shop = await shopOf(rahul.user.id);
    const item = update("lead", shop, {
      id: shop,
      notes: "2026-11-01 — first visit\n2026-11-20 — wants the thinner price",
      lastActivityDate: "2026-11-20",
    });
    const [result] = await ingestSyncBatch(rahul, [item]);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    const lines = await db.select().from(timelineEvents).where(eq(timelineEvents.customerId, shop));
    assert.deepEqual(lines.map((l) => l.summary), ["Note: 2026-11-20 — wants the thinner price"]);
    /* A rung is still refused on a customer. */
    const [stage] = await ingestSyncBatch(rahul, [update("lead", shop, { id: shop, stage: "prospect" })]);
    assert.equal(stage.status, "rejected");
  });

  test("A PIN IS SET FROM THE FIELD, NEVER MOVED — on the server too", async () => {
    const rahul = await person("associate", [{ kind: "state", region: "Maharashtra" }]);
    const pinned = await shopOf(rahul.user.id, { gpsLat: 21.1, gpsLng: 79.1 });
    const [moved] = await ingestSyncBatch(rahul, [update("customer", pinned, { customerId: pinned, gpsLat: 19.0, gpsLng: 72.8 })]);
    assert.equal(moved.status, "rejected", JSON.stringify(moved));
    assert.equal((await stored(pinned)).gpsLat, 21.1);

    const bare = await shopOf(rahul.user.id);
    const [set] = await ingestSyncBatch(rahul, [update("customer", bare, { customerId: bare, gpsLat: 19.0, gpsLng: 72.8 })]);
    assert.equal(set.status, "accepted", JSON.stringify(set));
    assert.equal((await stored(bare)).gpsLat, 19.0);
  });
});
