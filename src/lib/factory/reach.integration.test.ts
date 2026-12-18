/**
 * Reached transporter from the factory phone (lib/factory/reach-transporter.ts),
 * end to end against the real services:
 *
 *   - it is the Reached transporter DEPARTMENT's (and the Production Head's),
 *     ticked in Admin → Manage access → Factory — not Dispatch, not anyone;
 *   - the list is the desk's own To transporter, by transporter, with pins;
 *   - within the radius of the pin the bills are marked, the stage moves, and
 *     where the phone was is recorded; outside it nothing moves;
 *   - a godown with no pin takes the loader's position as its pin, only with a
 *     sharp GPS fix, and marks the bills in the same press;
 *   - pressed twice (a retry), the second is "already marked", one event;
 *   - the transporter form saved afterwards keeps who set the pin;
 *   - "send to supervisor" waits on the desk, which moves the pin and marks.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, customers, employees, erpTransportEvents, erpTransporterGodowns, erpTransporters, erpTransports, factoryReachRequests, factoryStaff, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { erpContext } from "@/lib/erp/access";
import { reachRequests, resolveReachRequest, saveTransporter, transporters } from "@/lib/erp/logistics";
import { askSupervisor, markReached, reachKit } from "./reach-transporter";
import { contextFor, type FactoryCtx } from "./server";
import type { RtKit } from "./types";

type User = typeof users.$inferSelect;
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/* HRL Cargo's godown in Bhiwandi; 1/111195 of a degree of latitude is a metre. */
const PIN = { lat: 19.2813, lng: 73.0483 };
const at = (metresNorth: number, accuracyM = 12) => ({ lat: PIN.lat + metresNorth / 111_195, lng: PIN.lng, accuracyM });

let admin: User;
let loader: User;
let packer: User;

async function account(name: string, role: "associate" | "manager" | "admin" = "associate"): Promise<User> {
  const [e] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: Math.floor(Math.random() * 1e6), employeeCode: `E${randomUUID().slice(0, 6)}`, name, status: "active", raw: {}, rowHash: randomUUID() })
    .returning();
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@reach.test`, phone: `98332${String(Math.floor(Math.random() * 1e5)).padStart(5, "0")}`, passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase(), employeeId: e.id })
    .returning();
  return u;
}

/** Placed on the floor as Admin → Manage access → Factory would place them. */
async function place(u: User, areas: string[], level: "associate" | "manager" = "associate"): Promise<FactoryCtx> {
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "factory", role: level }).onConflictDoNothing();
  await db.insert(factoryStaff).values({ userId: u.id, area: areas[0], areas }).onConflictDoUpdate({ target: factoryStaff.userId, set: { area: areas[0], areas } });
  const [fresh] = await db.select().from(users).where(eq(users.id, u.id));
  setTestUser(fresh);
  return (await contextFor(fresh))!;
}

async function bill(transporter: string, orderNo: number): Promise<string> {
  const tid = id("tr");
  await db.insert(erpTransports).values({ id: tid, orderNo, billDate: "2026-12-10", billingCustomerId: "cus_camp", billNo: `MMI/26-27/${orderNo}`, transporter, packages: 3, litres: 120, materialStage: "Dispatched" });
  return tid;
}

const okKit = (k: RtKit) => {
  assert.ok(k.ok, JSON.stringify(k));
  return k as Extract<RtKit, { ok: true }>;
};

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
  await db.execute(sql`
    truncate table factory_reach_requests, erp_transport_events, erp_transports, erp_transporter_contacts, erp_transporter_godowns, erp_transporters,
      app_screen_access, app_module_access, app_access, factory_staff, customers, notifications, sessions, audit_log, employees, users
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  admin = await account("Kavita Admin", "admin");
  await db.insert(appAccess).values([
    { id: id("aca"), userId: admin.id, app: "erp", role: "admin" },
    { id: id("aca"), userId: admin.id, app: "admin", role: "admin" },
  ]);
  loader = await account("Ramesh Loader");
  packer = await account("Sunil Packer");
  await db.insert(customers).values({ id: "cus_camp", name: "Colour Camp", city: "Bhopal", phone: "9876500011", kind: "customer", area: "Bhopal" });
  await db.insert(erpTransporters).values([
    { id: "etr_hrl", name: "HRL Cargo" },
    { id: "etr_jai", name: "Shree Jai Malhar Transport" },
  ]);
  await db.insert(erpTransporterGodowns).values({ id: "etg_hrl_main", transporterId: "etr_hrl", label: "Main godown", lat: PIN.lat, lng: PIN.lng, pinFrom: "office" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("reached transporter on the factory phone", () => {
  test("it is the Reached transporter department's, or the Production Head's — not Dispatch, not Packing", async () => {
    assert.equal((await place(packer, ["packing"])).reach, false);
    assert.equal((await place(packer, ["dispatch"])).reach, false, "Dispatch alone does not give it");
    const k = await reachKit(await place(packer, ["dispatch"]));
    assert.equal(k.ok, false);
    assert.equal((await place(packer, ["packing", "reach"])).reach, true, "ticked beside Packing");
    const head = await account("Vikram Head", "manager");
    assert.equal((await place(head, ["head"], "manager")).reach, true, "the whole floor is every department");
    await place(packer, ["packing"]);
  });

  test("the list is the desk's To transporter, by transporter, with each godown's pin", async () => {
    await bill("HRL Cargo", 10509);
    await bill(" hrl  CARGO", 10502);
    await bill("Shree Jai Malhar Transport", 10503);
    const k = okKit(await reachKit(await place(loader, ["reach"])));
    const hrl = k.groups.find((g) => g.key === "hrl cargo")!;
    assert.equal(hrl.bills.length, 2, "however the name was typed, one transporter");
    assert.equal(hrl.transporterId, "etr_hrl");
    assert.deepEqual(hrl.godowns.map((g) => [g.label, g.lat]), [["Main godown", PIN.lat]]);
    assert.equal(k.radiusM, 500);
    const jai = k.groups.find((g) => g.key === "shree jai malhar transport")!;
    assert.deepEqual(jai.godowns, [], "no godown saved yet");
  });

  test("outside the radius nothing moves, and the answer says how far", async () => {
    const fc = await place(loader, ["reach"]);
    const hrl = okKit(await reachKit(fc)).groups.find((g) => g.key === "hrl cargo")!;
    const r = await markReached(fc, { transporter: hrl.key, ids: hrl.bills.map((b) => b.id), fix: at(2400) });
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.kind === "outside" && r.distanceM === 2400, JSON.stringify(r));
    const [t] = await db.select().from(erpTransports).where(eq(erpTransports.id, hrl.bills[0].id));
    assert.equal(t.materialStage, "Dispatched");
  });

  test("a GPS reading too vague to compare is refused, not judged", async () => {
    const fc = await place(loader, ["reach"]);
    const hrl = okKit(await reachKit(fc)).groups.find((g) => g.key === "hrl cargo")!;
    const r = await markReached(fc, { transporter: hrl.key, ids: hrl.bills.map((b) => b.id), fix: at(50, 400) });
    assert.ok(!r.ok && r.kind === "weak", JSON.stringify(r));
  });

  test("inside the radius the bills reach the transporter, with where the phone was — and a retry marks nothing twice", async () => {
    const fc = await place(loader, ["reach"]);
    const hrl = okKit(await reachKit(fc)).groups.find((g) => g.key === "hrl cargo")!;
    const ids = hrl.bills.map((b) => b.id);
    const r = await markReached(fc, { transporter: hrl.key, ids, fix: at(120) });
    assert.ok(r.ok && r.marked === 2 && r.distanceM === 120 && r.godown === "Main godown", JSON.stringify(r));
    const rows = await db.select().from(erpTransports).where(eq(erpTransports.id, ids[0]));
    assert.equal(rows[0].materialStage, "At transport");
    assert.equal(rows[0].atTransportFrom, "factory");
    assert.equal(rows[0].atTransportById, loader.id);
    assert.equal(rows[0].atTransportGodownId, "etg_hrl_main");
    assert.equal(rows[0].atTransportDistanceM, 120);

    const again = await markReached(fc, { transporter: hrl.key, ids, fix: at(120) });
    assert.ok(again.ok && again.marked === 0 && again.already === 2 && again.by === "Ramesh Loader", JSON.stringify(again));
    const events = await db.select().from(erpTransportEvents).where(eq(erpTransportEvents.transportId, ids[0]));
    assert.equal(events.filter((e) => e.kind === "at_transport").length, 1);
    assert.match(events.find((e) => e.kind === "at_transport")!.note ?? "", /factory app — Main godown · 120 m/);
    assert.ok(!okKit(await reachKit(fc)).groups.some((g) => g.key === "hrl cargo"), "gone from the list");
  });

  test("bills of another transporter sent under this one are not touched", async () => {
    const fc = await place(loader, ["reach"]);
    const jaiBill = okKit(await reachKit(fc)).groups.find((g) => g.key === "shree jai malhar transport")!.bills[0];
    const other = await bill("HRL Cargo", 10600);
    const r = await markReached(fc, { transporter: "hrl cargo", ids: [other, jaiBill.id], fix: at(10) });
    assert.ok(r.ok && r.marked === 1, JSON.stringify(r));
    const [j] = await db.select().from(erpTransports).where(eq(erpTransports.id, jaiBill.id));
    assert.equal(j.materialStage, "Dispatched");
  });

  test("a godown with no pin takes the loader's position — only with a sharp fix — and the bills are marked", async () => {
    const fc = await place(loader, ["reach"]);
    const jai = okKit(await reachKit(fc)).groups.find((g) => g.key === "shree jai malhar transport")!;
    const where = { lat: 19.3001, lng: 73.0701 };
    const vague = await markReached(fc, { transporter: jai.key, ids: jai.bills.map((b) => b.id), fix: { ...where, accuracyM: 80 }, pin: { godownId: null } });
    assert.ok(!vague.ok && vague.kind === "weak", "±80 m is not good enough for a pin");
    assert.equal((await db.select().from(erpTransporterGodowns).where(eq(erpTransporterGodowns.transporterId, "etr_jai"))).length, 0);

    const r = await markReached(fc, { transporter: jai.key, ids: jai.bills.map((b) => b.id), fix: { ...where, accuracyM: 9 }, pin: { godownId: null } });
    assert.ok(r.ok && r.pinned && r.marked === 1 && r.distanceM === 0, JSON.stringify(r));
    const [g] = await db.select().from(erpTransporterGodowns).where(eq(erpTransporterGodowns.transporterId, "etr_jai"));
    assert.equal(g.label, "Main godown");
    assert.equal(g.pinFrom, "factory");
    assert.equal(g.pinById, loader.id);
    assert.equal(g.lat, where.lat);
  });

  test("a godown ALREADY on the list but with no pin takes the loader's position — the one the field picks by name", async () => {
    /* Picking "Naraya (nagpur)" rather than "Another godown" sends its id. That path updated the row with a Date
       parameter, which the driver throws on, and the phone showed the 500 as "No network". */
    await db.insert(erpTransporters).values({ id: "etr_nar", name: "Narayan Transport" });
    await db.insert(erpTransporterGodowns).values({ id: "etg_nar_ngp", transporterId: "etr_nar", label: "Nagpur", sortOrder: 0 });
    const b = await bill("Narayan Transport", 10700);
    const fc = await place(loader, ["reach"]);
    const nar = okKit(await reachKit(fc)).groups.find((g) => g.key === "narayan transport")!;
    assert.ok(nar, "listed");
    const where = { lat: 21.1458, lng: 79.0882, accuracyM: 8 };
    const r = await markReached(fc, { transporter: nar.key, ids: [b], fix: where, pin: { godownId: "etg_nar_ngp", label: null } });
    assert.ok(r.ok && r.pinned && r.marked === 1 && r.godown === "Nagpur", JSON.stringify(r));
    const [g] = await db.select().from(erpTransporterGodowns).where(eq(erpTransporterGodowns.id, "etg_nar_ngp"));
    assert.equal(g.lat, where.lat);
    assert.equal(g.pinFrom, "factory");
    assert.equal(g.pinById, loader.id);
    assert.ok(g.pinAt instanceof Date && Math.abs(g.pinAt.getTime() - Date.now()) < 60_000, "pin time saved");
    const [t] = await db.select().from(erpTransports).where(eq(erpTransports.id, b));
    assert.notEqual(t.materialStage, "Dispatched", "the bill moved on");
  });

  test("saving the transporter form afterwards keeps who set the pin; moving it makes it the office's", async () => {
    setTestUser(admin);
    const ctx = await erpContext();
    const t = (await transporters()).find((x) => x.id === "etr_jai")!;
    const AREA = { state: { id: null, name: "Maharashtra" }, district: { id: null, name: "Thane" }, city: { id: null, name: "Bhiwandi" }, area: { id: null, name: "Saravali" } };
    const form = (lat: number) => ({
      id: t.id,
      name: t.name,
      /* A godown first made from the phone has no area yet: the form asks for one, as it does for any godown saved without it. */
      godowns: t.godowns.map((g) => ({ id: g.id, label: g.label, place: AREA, gstin: null, address: g.address, lat, lng: g.lng, contacts: [] })),
    });
    const r1 = await saveTransporter(ctx, form(t.godowns[0].lat!));
    assert.ok(r1.ok, JSON.stringify(r1));
    let [g] = await db.select().from(erpTransporterGodowns).where(eq(erpTransporterGodowns.transporterId, "etr_jai"));
    assert.equal(g.pinFrom, "factory");
    assert.equal(g.pinById, loader.id);
    const r2 = await saveTransporter(ctx, form(19.31));
    assert.ok(r2.ok, JSON.stringify(r2));
    [g] = await db.select().from(erpTransporterGodowns).where(eq(erpTransporterGodowns.transporterId, "etr_jai"));
    assert.equal(g.pinFrom, "office");
    assert.equal(g.pinById, null);
  });

  test("send to supervisor: one open ask, which the desk answers by moving the pin and marking", async () => {
    const fc = await place(loader, ["reach"]);
    const tid = await bill("HRL Cargo", 10700);
    const far = at(1800, 15);
    assert.ok((await askSupervisor(fc, { transporter: "hrl cargo", ids: [tid], fix: far, note: "New gate on the back road" })).ok);
    assert.ok((await askSupervisor(fc, { transporter: "hrl cargo", ids: [tid], fix: far })).ok, "asking again replaces it");
    assert.equal((await db.select().from(factoryReachRequests).where(eq(factoryReachRequests.status, "open"))).length, 1);
    assert.ok(okKit(await reachKit(fc)).groups.find((g) => g.key === "hrl cargo")!.asked, "the phone shows it as sent");

    setTestUser(admin);
    const asks = await reachRequests();
    assert.equal(asks.length, 1);
    assert.equal(asks[0].distanceM, 1800);
    assert.equal(asks[0].by, "Ramesh Loader");
    const r = await resolveReachRequest(await erpContext(), asks[0].id, "pin_and_mark");
    assert.ok(r.ok, JSON.stringify(r));
    const [t] = await db.select().from(erpTransports).where(eq(erpTransports.id, tid));
    assert.equal(t.materialStage, "At transport");
    assert.equal(t.atTransportFrom, "request");
    const [g] = await db.select().from(erpTransporterGodowns).where(eq(erpTransporterGodowns.id, "etg_hrl_main"));
    assert.ok(Math.abs(g.lat! - far.lat) < 1e-9, "the pin moved to where the loader stood");
    assert.equal(g.pinById, loader.id);
    assert.equal((await reachRequests()).length, 0);
    assert.equal((await resolveReachRequest(await erpContext(), asks[0].id, "mark")).ok, false, "answered once");
  });
});
