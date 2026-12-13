/**
 * Who an event reaches, against the database.
 *
 * The catalogue says whom each kind of notification tells until the Admin
 * Console changes it; these pin that the console's changes are what the
 * sender does — a slot switched off, people added, the two conditions added
 * people are held to (active, and holding the app the link opens), the actor
 * kept out, a locked slot that cannot be silenced, and rows written inside a
 * caller's transaction that roll back with it.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, notificationRules, notifications, users } from "@/db/schema";
import { invalidateNotificationRules, notifyEvent } from "@/lib/notify-event";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let n = 0;

async function person(name: string, grants: [string, "associate" | "manager" | "admin"][] = [], active = true) {
  n++;
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}${n}@test.local`,
      phone: `98200${String(10000 + n)}`,
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
      active,
    })
    .returning();
  for (const [app, role] of grants) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: app as never, role });
  return u;
}

async function rule(eventKey: string, slots: Record<string, boolean>, extras: unknown[] = []) {
  await db.insert(notificationRules).values({ eventKey, slots, extras });
  invalidateNotificationRules();
}

const toldIds = async () => (await db.select({ userId: notifications.userId }).from(notifications)).map((r) => r.userId).sort();
const sorted = (...ids: string[]) => [...ids].sort();

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
});

beforeEach(async () => {
  await db.execute(sql`truncate table notifications, notification_rules, app_access, sessions, users restart identity cascade`);
  invalidateNotificationRules();
});

after(async () => {
  await db.$client.end();
});

test("with no rule stored, every slot the record fills is told, each with its own wording", async () => {
  const taker = await person("Priya", [["crm", "associate"]]);
  const sm = await person("Suresh", [["crm", "manager"]]);
  await notifyEvent("orders.order.on_hold", {
    message: { title: "Order 7 is on hold with Accounts", body: "Waiting for the cheque", kind: "warn", general: true },
    to: { taker: taker.id, salesManager: { userId: sm.id, title: "Your customer's order is held", body: "x", general: true } },
  });
  const rows = await db.select().from(notifications);
  assert.deepEqual(rows.map((r) => r.userId).sort(), sorted(taker.id, sm.id));
  assert.equal(rows.find((r) => r.userId === sm.id)?.title, "Your customer's order is held");
  assert.equal(rows.find((r) => r.userId === taker.id)?.title, "Order 7 is on hold with Accounts");
});

test("a slot switched off on the console is not told", async () => {
  const taker = await person("Priya");
  const sm = await person("Suresh");
  await rule("orders.order.on_hold", { salesManager: false });
  await notifyEvent("orders.order.on_hold", {
    message: { title: "held", body: "", general: true },
    to: { taker: taker.id, salesManager: sm.id },
  });
  assert.deepEqual(await toldIds(), [taker.id]);
});

test("a locked slot is told even when a stored rule says otherwise", async () => {
  const taker = await person("Priya");
  await rule("orders.order.declined", { taker: false });
  await notifyEvent("orders.order.declined", { message: { title: "declined", body: "", href: "/crm" }, to: { taker: taker.id } });
  assert.deepEqual(await toldIds(), [taker.id]);
});

test("added people: an app's holders at a level, only if they can open the link, active, and never the actor", async () => {
  const decider = await person("Deepa", [["accounts", "manager"]]);
  const clerk = await person("Ravi", [["accounts", "associate"]]);
  const actor = await person("Anil", [["accounts", "admin"]]);
  const gone = await person("Old", [["accounts", "admin"]], false);
  const erpOnly = await person("Store", [["erp", "admin"]]);
  const both = await person("Both", [["erp", "admin"], ["accounts", "associate"]]);
  const named = await person("Named", [["accounts", "associate"]]);
  await rule("orders.change.requested", { deciders: false }, [
    { kind: "app", app: "accounts", minLevel: "manager" },
    { kind: "app", app: "erp", minLevel: "admin" },
    { kind: "user", userId: named.id },
  ]);
  await notifyEvent("orders.change.requested", {
    message: { title: "Change requested", body: "x", href: "/accounts/order-changes" },
    to: { deciders: [clerk.id] },
    actorId: actor.id,
  });
  /* clerk: slot off. actor: did it. gone: inactive. erpOnly: cannot open Accounts. */
  assert.deepEqual(await toldIds(), sorted(decider.id, both.id, named.id));
  void gone;
  void erpOnly;
});

test("platform admins are whoever holds the Admin Console as admin", async () => {
  const admin = await person("Vikram", [["admin", "admin"], ["accounts", "associate"]]);
  await person("Console viewer", [["admin", "manager"], ["accounts", "associate"]]);
  await rule("orders.sla.escalated", {}, [{ kind: "admins" }]);
  await notifyEvent("orders.sla.escalated", { message: { title: "late", body: "", href: "/hq/accounts-deadlines" }, to: { admins: [] } });
  /* /hq is the founder app; the admin holds no HQ grant, so the link would refuse them. */
  assert.deepEqual(await toldIds(), []);
  await db.insert(appAccess).values({ id: id("aca"), userId: admin.id, app: "founder", role: "admin" });
  await notifyEvent("orders.sla.escalated", { message: { title: "late", body: "", href: "/hq/accounts-deadlines" }, to: { admins: [] } });
  assert.deepEqual(await toldIds(), [admin.id]);
});

test("somebody named twice is told once, by their slot's wording", async () => {
  const p = await person("Priya", [["crm", "manager"]]);
  await rule("orders.order.on_hold", {}, [{ kind: "app", app: "crm", minLevel: "associate" }]);
  await notifyEvent("orders.order.on_hold", {
    message: { title: "onlooker", body: "", general: true },
    to: { taker: { userId: p.id, title: "yours", body: "", general: true }, salesManager: p.id },
  });
  const rows = await db.select().from(notifications);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "yours");
});

test("inside a transaction the rows roll back with the write", async () => {
  const taker = await person("Priya");
  await db
    .transaction(async (tx) => {
      await notifyEvent("orders.order.on_hold", { message: { title: "held", body: "", general: true }, to: { taker: taker.id } }, { tx });
      throw new Error("rollback");
    })
    .catch(() => undefined);
  assert.deepEqual(await toldIds(), []);
  await db.transaction(async (tx) => {
    await notifyEvent("orders.order.on_hold", { message: { title: "held", body: "", general: true }, to: { taker: taker.id } }, { tx });
  });
  assert.deepEqual(await toldIds(), [taker.id]);
  const [row] = await db.select().from(notifications).where(eq(notifications.userId, taker.id));
  assert.equal(row.title, "held");
});
