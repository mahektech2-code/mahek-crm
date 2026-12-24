/**
 * The journey opened from "Start visit", end to end through the real handler.
 *
 * IT RUNS THE HANDLER RATHER THAN READING IT, and that is why this exists
 * beside the handset's own pure tests. Four bugs in this codebase have had one
 * shape: a query correct in every way a type checker or a text-comparison test
 * can see, which throws at the database. `buildPull` carried two of them for
 * months because nothing had ever executed it. A Date bound into a raw
 * statement took the visit handler down, then the order handler, then the
 * visit handler again — and each time it came back as a RETRY, so the outbox
 * resent for ever and nothing on either end named the cause.
 *
 * What it pins is the half of the travel module that the `/travel` day log
 * cannot: a leg with a real gap between its two ends, and the strictness that
 * gap makes possible.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  attachments,
  customers,
  mbosDevices,
  mbosSyncReceipts,
  mbosTravelLegs,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { ingestSyncBatch, storeMbosMedia } from "@/lib/actions/mbos";
import { canRead } from "@/lib/services/attachment-service";
import { ingestHoldingRefusals, retryServerHeld } from "@/lib/services/mbos-held-service";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/** Nagpur, Sadar. A real place, so a swap or a wrong sign is visible. */
const HERE = { lat: 21.1601, lng: 79.0805 };

/* A file that is a JPEG BY ITS BYTES — `sniffContentType` reads the signature
   and nothing else, so a buffer merely named `.jpg` is refused at the door,
   correctly, and would look like the parenting being broken. */
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

let salesman: typeof users.$inferSelect;
let colleague: typeof users.$inferSelect;
let manager: typeof users.$inferSelect;
let shop: typeof customers.$inferSelect;
let principal: MbosPrincipal;

async function makeUser(name: string, role: "associate" | "manager") {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 6)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  /* The app grant, because a level on its own is not one — see the note in
     `journeys.test.ts`. */
  await db.insert(appAccess).values({
    id: id("aca"),
    userId: row!.id,
    app: "crm",
    role,
  });
  return row!;
}

function item(over: Partial<SyncItem> & Pick<SyncItem, "entityType">): SyncItem {
  const entityId = over.entityId ?? id("leg");
  return {
    queueId: id("q"),
    entityId,
    op: "create",
    idempotencyKey: `${entityId}:${over.op ?? "create"}:${randomUUID()}`,
    clientCreatedAt: Date.now(),
    payload: {},
    ...over,
  };
}

/** A photograph the handset uploaded, parented to the leg, as the app does. */
async function photo(legId: string, name: string): Promise<string> {
  const out = await storeMbosMedia(principal, {
    clientId: `mbos_travel_${randomUUID().slice(0, 12)}`,
    kind: "odometer_photo",
    parentType: "travel_leg",
    parentId: legId,
    filename: name,
    bytes: JPEG,
  });
  assert.ok(out.ok, `the photograph should store: ${JSON.stringify(out)}`);
  return out.ok ? out.attachmentId : "";
}

/** The departure half of a bike leg, which every test below starts from. */
async function depart(legId: string, over: Record<string, unknown> = {}) {
  return ingestSyncBatch(principal, [
    item({
      entityType: "travel_leg",
      entityId: legId,
      payload: {
        day: "2026-09-10",
        modeKey: "own_bike",
        toLabel: shop.name,
        customerId: shop.id,
        purpose: "visit",
        startedAt: Date.now() - 30 * 60_000,
        endedAt: null,
        odometerStartKm: 41208,
        odometerPhotoId: await photo(legId, "start.jpg"),
        origin: "visit",
        ...over,
      },
    }),
  ]);
}

before(async () => {
  assert.match(
    process.env.DATABASE_URL ?? "",
    /mahekone_test/,
    "Integration tests must run against mahekone_test. Run `npm run test:db` first.",
  );
});

beforeEach(async () => {
  /* `mbos_travel_modes` is deliberately NOT truncated: it is reference data
     seeded by migration 0090, and a test that wiped it would be testing a
     deployment nobody has. */
  await db.execute(sql`
    truncate table
      mbos_travel_legs, mbos_expense_days, mbos_expenses, mbos_approvals,
      mbos_devices, mbos_visits, attachments,
      audit_log, notifications, app_access, sessions, customers, users,
      app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  salesman = await makeUser("Mahesh", "associate");
  colleague = await makeUser("Ramesh", "associate");
  manager = await makeUser("Vikram", "manager");

  await db.insert(appAccess).values([
    { id: id("aa"), userId: salesman.id, app: "field" },
    { id: id("aa"), userId: colleague.id, app: "field" },
    /* The Sales Dashboard grant, which is what actually decides who may look
       at somebody else's day — see `canReadTravelLegPhoto`. */
    { id: id("aa"), userId: manager.id, app: "sales", role: "manager" },
  ]);

  const [c] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name: "Sai Paint Depot",
      phone: "9822200011",
      city: "Nagpur",
      kind: "customer",
      ownerId: salesman.id,
      salesAmId: salesman.id,
      gpsLat: HERE.lat,
      gpsLng: HERE.lng,
    })
    .returning();
  shop = c!;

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
  setTestUser(null);
  await db.$client.end();
});

/* ═══════════════════════════════════════════════════════════ the two ends */

describe("A journey opened when he sets off and closed when he arrives", () => {
  test("it lands open, closes with the second reading, and keeps both photographs", async () => {
    const legId = id("leg");
    const [out] = await depart(legId);
    assert.equal(out.status, "accepted", JSON.stringify(out));

    const [open] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));
    /* THE STATE `/travel` HAS NEVER BEEN ABLE TO EXPRESS: a leg being
       travelled. The day log writes `startedAt` and `endedAt` in the same
       breath, so before this every leg in the table was already over. */
    assert.equal(open.endedAt, null, "the leg should still be running");
    assert.equal(open.origin, "visit");
    assert.equal(open.odometerStartKm, 41208);
    assert.ok(open.odometerPhotoId, "the departure photograph");
    assert.equal(open.odometerEndPhotoId, null);

    const endPhoto = await photo(legId, "end.jpg");
    const [closed] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        op: "update",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now() - 30 * 60_000,
          endedAt: Date.now(),
          odometerStartKm: 41208,
          odometerPhotoId: open.odometerPhotoId,
          odometerEndKm: 41231,
          odometerEndPhotoId: endPhoto,
          origin: "visit",
        },
      }),
    ]);
    assert.equal(closed.status, "accepted", JSON.stringify(closed));

    const [done] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));
    assert.ok(done.endedAt, "the leg should be closed");
    assert.equal(done.odometerEndKm, 41231);
    /*
     * TWO PHOTOGRAPHS, WHICH IS THE WHOLE POINT OF THE CHANGE. One
     * `odometer_photo_id` was right for a day log — both readings typed at
     * once, one picture of the meter as it stands — and cannot hold two
     * readings taken half an hour apart. The one that would have been missing
     * is the departure: the reading nobody can go back and check, because by
     * then the meter has moved.
     */
    assert.ok(done.odometerPhotoId, "the meter as he set off");
    assert.equal(done.odometerEndPhotoId, endPhoto, "the meter as he arrived");
    assert.notEqual(done.odometerPhotoId, done.odometerEndPhotoId);
  });

  test("the distance is NOT computed here, and that is deliberate", async () => {
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));
    /* `chosen_metres` is the policy engine's answer and it is worked out when
       the day is priced, from the odometer, the trail or a typed figure —
       never at ingest, because a leg synced the minute it ended has fewer
       trail positions behind it than the same leg has by evening. A handler
       that filled this in would be a second opinion that aged badly. */
    assert.equal(leg.chosenMetres, null);
    assert.equal(leg.odometerMetres, null);
  });
});

/* ══════════════════════════════════════════════ the strictness, and its edge */

/** The leg as stored, for asserting that it was kept and left out of the claim. */
async function stored(legId: string) {
  const [row] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));
  return row;
}

describe("A visit leg is paid only on the evidence the app was present for — and never refused for the lack of it", () => {
  test("a metered visit leg with no reading is KEPT and left out of the claim, however the handset was built", async () => {
    /* It used to be refused, and the visit behind it went with it: a salesman
       on 1.9.0 checked in at a shop and could never check out. A mileage
       claim is money, and the money is still protected — the leg pays
       nothing — but the journey and the visit it led to are work that
       happened, and no build in the field can be made to send otherwise. */
    const legId = id("leg");
    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now(),
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
    const row = await stored(legId);
    assert.equal(row.claimExcluded, true, "a journey with no reading behind it pays nothing");
    assert.match(row.claimExcludedReason ?? "", /meter|reading/i);
  });

  test("a metered visit leg with a reading but no photograph is kept, and not claimed either", async () => {
    const legId = id("leg");
    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now(),
          odometerStartKm: 41208,
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
    assert.equal((await stored(legId)).claimExcluded, true, "a figure with no picture behind it cannot be checked");
  });

  test("A DAY-LOG LEG IS UNTOUCHED BY ALL OF IT", async () => {
    /*
     * The edge that matters most. `/travel` is typed up once the journey is
     * over, from memory, and the photograph has always been optional there —
     * refusing it for want of a picture nobody can now take would mean
     * refusing to record a journey that happened, which is the rule the whole
     * expense module is built on. `origin` is what lets the server hold a
     * visit leg to a higher standard without holding this one to it, and
     * without it the strictness would have silently broken the screen that
     * shipped first.
     */
    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          startedAt: Date.now(),
          endedAt: Date.now(),
          odometerStartKm: 41208,
          odometerEndKm: 41231,
          /* No photograph, no origin — exactly what `/travel` sends. */
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
  });

  test("an unmetered visit leg needs nothing, and walking is accepted as it arrives", async () => {
    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        payload: {
          day: "2026-09-10",
          modeKey: "walking",
          customerId: shop.id,
          startedAt: Date.now(),
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
  });

  test("a leg still on the road is not refused for missing an arrival reading", async () => {
    /* Its ordinary state, not a fault. The arrival check only applies once
       `endedAt` says the journey is over. */
    const legId = id("leg");
    const [out] = await depart(legId);
    assert.equal(out.status, "accepted", JSON.stringify(out));
  });

  test("closing a metered visit leg without the second photograph closes it, unclaimed", async () => {
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));

    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        op: "update",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now() - 60_000,
          endedAt: Date.now(),
          odometerStartKm: 41208,
          odometerPhotoId: leg.odometerPhotoId,
          odometerEndKm: 41231,
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));

    const after = await stored(legId);
    assert.notEqual(after.endedAt, null, "he arrived, and the record has to say so");
    assert.equal(after.claimExcluded, true);
    assert.match(after.claimExcludedReason ?? "", /arrival/i);
  });

  test("an arrival lower than the departure is kept and not claimed, because meters do not run backwards", async () => {
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));

    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        op: "update",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now() - 60_000,
          endedAt: Date.now(),
          odometerStartKm: 41208,
          odometerPhotoId: leg.odometerPhotoId,
          /* A digit dropped from the front, which is what this always is. */
          odometerEndKm: 4120,
          odometerEndPhotoId: await photo(legId, "end.jpg"),
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
    const row = await stored(legId);
    assert.equal(row.claimExcluded, true);
    assert.match(row.claimExcludedReason ?? "", /lower|digit/i);
  });

  test("a journey called off is closed at its own reading, so it measures nothing", async () => {
    /* Abandoned rather than deleted: the meter has already moved, and a leg
       that vanished would leave the next departure's reading following on from
       a gap — which is the pattern an audit stops at. */
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));

    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        op: "update",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now() - 60_000,
          endedAt: Date.now(),
          odometerStartKm: 41208,
          odometerPhotoId: leg.odometerPhotoId,
          odometerEndKm: 41208,
          odometerEndPhotoId: leg.odometerPhotoId,
          note: "Shutter was down.",
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));

    const [done] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));
    assert.equal(done.odometerEndKm, done.odometerStartKm, "it measures nothing");
    assert.match(done.note ?? "", /Shutter/);
  });

  test("closed at its own reading needs no second photograph — it is how the handset closes one", async () => {
    /* `closeAbandoned` on the handset writes the start reading as the end and
       takes no photograph, because nobody is at the meter. Refusing that left
       the leg open on the server for ever; production refused it for three
       salesmen before this. */
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));

    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        op: "update",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now() - 60_000,
          endedAt: Date.now(),
          odometerStartKm: 41208,
          odometerPhotoId: leg.odometerPhotoId,
          odometerEndKm: 41208,
          note: "Closed automatically at the end of the day — no punch-out was recorded.",
          origin: "visit",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
  });

  test("a SESSION closed at its own reading is accepted too, and a real punch-out still needs its photo", async () => {
    const legId = id("leg");
    await depart(legId, { origin: "session", purpose: "session", customerId: null, toLabel: null });
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));
    const close = (over: Record<string, unknown>) =>
      ingestSyncBatch(principal, [
        item({
          entityType: "travel_leg",
          entityId: legId,
          op: "update",
          payload: {
            day: "2026-09-10",
            modeKey: "own_bike",
            startedAt: Date.now() - 60_000,
            endedAt: Date.now(),
            odometerStartKm: 41208,
            odometerPhotoId: leg.odometerPhotoId,
            origin: "session",
            ...over,
          },
        }),
      ]);

    /* A punch-out that claims forty kilometres with no picture of the meter
       still pays nothing — that reading is the whole of the day's claim — but
       the punch-out itself is kept. */
    const [claimed] = await close({ odometerEndKm: 41248 });
    assert.equal(claimed.status, "accepted", JSON.stringify(claimed));
    assert.equal((await stored(legId)).claimExcluded, true);

    const [auto] = await close({ odometerEndKm: 41208 });
    assert.equal(auto.status, "accepted", JSON.stringify(auto));
  });

  test("a visit leg on an own-vehicle day needs no readings — the punch-in and punch-out measure it", async () => {
    /* What the handset sends from "Start visit" once a session is open on a
       bike: the session's mode, no meter, and `claimExcluded`. Every one of
       these was refused, and the visit hanging off it with it. */
    const [out] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        payload: {
          day: "2026-09-10",
          modeKey: "own_bike",
          customerId: shop.id,
          startedAt: Date.now(),
          origin: "visit",
          claimExcluded: true,
          claimExcludedReason: "Counted in the meter readings taken at the punch-in and the punch-out.",
        },
      }),
    ]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
  });
});

describe("A refusal is judged again when the handset retries it", () => {
  test("a rejection stored under an older rule does not replay once the rule has moved", async () => {
    /*
     * The handset's Retry button resends the SAME payload under the SAME key,
     * because an old APK cannot be changed to send anything else. Replaying
     * the stored refusal verbatim made every rejection permanent under the
     * rule in force the day it was given — the Retry could never succeed, and
     * neither could the visit queued behind it. Planted here as production
     * holds it: a leg refused on 26 Sep for want of a meter reading.
     */
    const legId = id("leg");
    const sent = item({
      entityType: "travel_leg",
      entityId: legId,
      payload: { day: "2026-09-10", modeKey: "own_bike", customerId: shop.id, startedAt: Date.now(), origin: "visit" },
    });
    await db.insert(mbosSyncReceipts).values({
      id: id("mbos_receipt"),
      idempotencyKey: sent.idempotencyKey,
      userId: principal.user.id,
      entityType: "travel_leg",
      entityId: legId,
      resultJson: { queueId: "old", status: "rejected", code: "validation", message: "needs the reading at the start" },
    });

    const [out] = await ingestSyncBatch(principal, [sent]);
    assert.equal(out.status, "accepted", JSON.stringify(out));
    assert.ok(await stored(legId), "the retried leg is written");

    const [receipt] = await db
      .select()
      .from(mbosSyncReceipts)
      .where(eq(mbosSyncReceipts.idempotencyKey, sent.idempotencyKey));
    assert.equal((receipt.resultJson as { status: string }).status, "accepted", "the new answer replaces the old refusal");

    /* And from here on it replays like any acceptance: a third send writes
       nothing new and returns the same answer. */
    const [again] = await ingestSyncBatch(principal, [{ ...sent, queueId: id("q") }]);
    assert.equal(again.status, "accepted");
  });
});

/* ═══════════════════════════════════════════ the evidence, and who sees it */

describe("An odometer photograph is evidence about the salesman", () => {
  test("it is parented to the leg, so the nightly orphan sweep cannot take it", async () => {
    const legId = id("leg");
    const shot = await photo(legId, "start.jpg");
    const [row] = await db.select().from(attachments).where(eq(attachments.id, shot));
    assert.equal(row.parentType, "mbos_travel_leg");
    assert.equal(row.parentId, legId);
  });

  test("EVERY ODOMETER PHOTOGRAPH USED TO BE A 404, and is not now", async () => {
    /*
     * `mbos_travel_leg` had a place in the attachment enum, the media route
     * filed files under it correctly, and `canRead` named it nowhere — so
     * `customerBehind` fell through to `calls`, looked a `mbos_travel_legs` id
     * up among the calls, found nothing, and refused the read. To the salesman
     * who took the photograph and to the manager approving the claim it
     * belongs to. It failed SHUT, which is the safe direction and exactly why
     * it survived: a broken image on a claim review reads as a photograph
     * nobody took.
     */
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));

    setTestUser(salesman);
    assert.equal(await canRead(leg.odometerPhotoId!), true, "his own mileage evidence");
  });

  test("a colleague cannot open it, and the manager it exists for can", async () => {
    const legId = id("leg");
    await depart(legId);
    const [leg] = await db.select().from(mbosTravelLegs).where(eq(mbosTravelLegs.id, legId));

    /*
     * This is why the leg is not read through the customer's scope. An
     * odometer photograph is evidence about a person's expense claim, not
     * about the shop — two salesmen sharing a customer must not thereby share
     * each other's reimbursement evidence, and these ids travel in payloads.
     *
     * The `sales` grant is what separates the two people below: `managerScope`
     * on its own answers "national, sees everybody" for anybody with no
     * territory row, which is every plain salesman.
     */
    setTestUser(colleague);
    assert.equal(await canRead(leg.odometerPhotoId!), false, "not a colleague's to open");

    setTestUser(manager);
    assert.equal(await canRead(leg.odometerPhotoId!), true, "his manager's to check");
  });
});

describe("One journey never closed does not refuse every journey after it", () => {
  const HOUR = 3_600_000;

  test("a later departure closes the one left open, at nothing", async () => {
    const first = id("leg");
    const second = id("leg");
    await depart(first, { startedAt: Date.now() - 5 * HOUR });
    const [r] = await depart(second, { startedAt: Date.now() - HOUR });
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const old = await stored(first);
    assert.equal(old.endedAt?.getTime(), old.startedAt?.getTime(), "closed where it began");
    assert.equal(old.odometerEndKm, old.odometerStartKm, "and measuring nothing");
    assert.match(old.note ?? "", /next journey had begun/);
    assert.equal((await stored(second)).endedAt, null, "the new one is running");
  });

  test("an old departure arriving late is kept closed, and the running one is left alone", async () => {
    const running = id("leg");
    const late = id("leg");
    await depart(running, { startedAt: Date.now() - HOUR });
    const [r] = await depart(late, { startedAt: Date.now() - 50 * HOUR });
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.ok((await stored(late)).endedAt);
    assert.equal((await stored(running)).endedAt, null);
  });

  test("the punch-in session is not a journey, and stays open", async () => {
    const session = id("leg");
    await depart(session, { origin: "session", customerId: null, startedAt: Date.now() - 6 * HOUR });
    await depart(id("leg"));
    assert.equal((await stored(session)).endedAt, null);
  });

  test("a departure arriving after its own arrival does not reopen it", async () => {
    const legId = id("leg");
    const endedAt = Date.now();
    await depart(legId, { endedAt, odometerEndKm: 41220 });
    const [r] = await depart(legId);
    assert.equal(r.status, "accepted");
    const row = await stored(legId);
    assert.equal(row.endedAt?.getTime(), endedAt);
    assert.equal(row.odometerEndKm, 41220);
  });
});

describe("The day the phone names is the day the office kept", () => {
  test("a journey and an expense under the phone's own day id land under the office's", async () => {
    const day = "2026-09-10";
    const kept = `mbos_expday_${randomUUID()}`;
    const phones = `mbos_expday_${randomUUID()}`;
    for (const entityId of [kept, phones]) {
      const [r] = await ingestSyncBatch(principal, [item({ entityType: "expense_day", entityId, payload: { day } })]);
      assert.equal(r.status === "accepted" && r.serverId, kept);
    }
    const legId = id("leg");
    const [r] = await ingestSyncBatch(principal, [
      item({
        entityType: "travel_leg",
        entityId: legId,
        dependsOn: [phones],
        payload: { day, expenseDayId: phones, modeKey: "walking", origin: "visit", startedAt: Date.now(), endedAt: null },
      }),
    ]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.equal((await stored(legId)).expenseDayId, kept);
  });
});

describe("What the server failed to save, the server tries again", () => {
  test("a journey held for a photograph still on the phone lands by itself once it has arrived", async () => {
    await db.execute(sql`truncate table mbos_held_items, mbos_sync_failures`);
    const legId = id("leg");
    const photoId = `mbos_travel_${randomUUID().slice(0, 12)}`;
    const leg = item({
      entityType: "travel_leg",
      entityId: legId,
      payload: { day: "2026-09-10", modeKey: "own_bike", origin: "visit", startedAt: Date.now(), odometerStartKm: 5, odometerPhotoId: photoId },
    });
    let last;
    for (let i = 0; i < 4; i++) [last] = await ingestHoldingRefusals(principal, [{ ...leg, queueId: id("q") }]);
    assert.equal(last?.status, "accepted", "held after four tries");
    const [held] = await db.execute<{ message: string }>(sql`select message from mbos_held_items`);
    assert.match(held.message, /photograph has not reached the office/);
    assert.equal((await retryServerHeld()).stillHeld, 1, "still on the phone");

    const out = await storeMbosMedia(principal, {
      clientId: photoId, kind: "odometer_photo", parentType: "travel_leg", parentId: legId, filename: "a.jpg", bytes: JPEG,
    });
    assert.ok(out.ok);
    assert.deepEqual(await retryServerHeld(), { landed: 0, applied: 1, stillHeld: 0 });
    assert.equal((await stored(legId)).odometerPhotoId, photoId);
  });

  test("a held departure whose journey has arrived closed is finished without touching it", async () => {
    await db.execute(sql`truncate table mbos_held_items, mbos_sync_failures`);
    const legId = id("leg");
    await depart(legId, { endedAt: Date.now(), odometerEndKm: 41220 });
    await db.execute(sql`
      insert into mbos_held_items (id, idempotency_key, user_id, entity_type, entity_id, op, item, code, message)
      values (${id("held")}, ${id("key")}, ${salesman.id}, 'travel_leg', ${legId}, 'create',
              '{"payload":{"endedAt":null}}'::jsonb, 'server_error', 'x')`);
    assert.deepEqual(await retryServerHeld(), { landed: 1, applied: 0, stillHeld: 0 });
    assert.equal((await stored(legId)).odometerEndKm, 41220);
  });
});
