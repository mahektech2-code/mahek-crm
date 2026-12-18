/**
 * Lot testing on the factory phone (lib/factory/lot-test.ts) — ERP → Purchase
 * → Lot testing, the same work:
 *
 *   - the Lot testing DEPARTMENT (and the Production Head) gets it on the
 *     phone, nobody else — the ERP grant does not matter;
 *   - a lot routed to testing is To test, with the evidence its tests ask for;
 *   - Record test saves through the ERP's handler and the lot moves to To verify;
 *   - a photo somebody else took, or one on another test, is refused;
 *   - recording more evidence keeps the photos already on the test;
 *   - anyone in the department verifies; Verify refuses while evidence is
 *     missing, and Not verified moves it to Failed.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, attachments, employees, erpGodowns, erpRawMaterials, erpSuppliers, erpTests, factoryStaff, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setAccess, type ScreenGrantInput } from "@/lib/actions/access";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { approvedPo } from "@/lib/erp/po-fixture";
import { decideLotTest, lotTestKit, ltFields, mayViewLotPhoto, saveLotTest } from "./lot-test";
import { contextFor, type FactoryCtx } from "./server";
import type { LtKit } from "./types";

type User = typeof users.$inferSelect;
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = "2026-11-20";

let admin: User;
let tester: User;
let outsider: User;
let godown: { id: string; name: string };

async function account(name: string, role: "associate" | "admin" = "associate"): Promise<User> {
  const [e] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: Math.floor(Math.random() * 1e6), employeeCode: `E${randomUUID().slice(0, 6)}`, name, status: "active", raw: {}, rowHash: randomUUID() })
    .returning();
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@lots.test`, phone: `98331${String(Math.floor(Math.random() * 1e5)).padStart(5, "0")}`, passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase(), employeeId: e.id })
    .returning();
  return u;
}

/** Purchase, with only these pages, Access only. */
const purchase = (pages: string[]): ScreenGrantInput => ({
  app: "erp",
  position: "associate",
  modules: ["ERP · Purchase"],
  screens: pages.map((k) => ({ screen: `erp.${k}`, edit: false, delete: false, autoEdit: false })),
});

/** The phone's context: only what lot testing reads of it. Only the tester is in the Lot testing department. */
const fcOf = async (u: User): Promise<FactoryCtx> => {
  const [fresh] = await db.select().from(users).where(eq(users.id, u.id));
  setTestUser(fresh);
  return { user: fresh, godown, lots: u.id === tester.id } as unknown as FactoryCtx;
};

const kitOf = async (u: User) => {
  const k = await lotTestKit(await fcOf(u));
  assert.ok(k.ok, JSON.stringify(k));
  return k as Extract<LtKit, { ok: true }>;
};

/** A photo as the phone's upload leaves it: the person's, bound to nothing yet. */
async function photo(by: User): Promise<string> {
  const [a] = await db
    .insert(attachments)
    .values({ id: id("att"), filename: "test.jpg", storedRef: "test/" + randomUUID(), contentType: "image/jpeg", sizeBytes: 100, status: "available", uploadedById: by.id })
    .returning();
  return a.id;
}

async function receiveToluene() {
  setTestUser(admin);
  const po = await approvedPo("Asian Solvents", [{ item: "Toluene", quantity: 100000 }], { godown: godown.name });
  const r = await screenModule("inward")!.forms!.new(await erpContext(), { date: TODAY, godown: godown.name, po: po.po, transportMode: "No Transport Charges" }, [
    { type: "Chemical", item: "Toluene", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "2", qty: "360", poLine: po.lines["Toluene"] },
  ]);
  assert.ok(r.ok, JSON.stringify(r));
}

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
  await db.execute(sql`
    truncate table app_screen_access, app_module_access, app_access, erp_user_powers, erp_godown_staff, erp_user_settings,
      erp_raw_materials, erp_suppliers, erp_inward, erp_tests, erp_purchases, erp_rm_entries, erp_requisitions,
      erp_purchase_orders, erp_po_lines, factory_staff, attachments, notifications, sessions, audit_log, employees, users
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  const [g] = await db.select({ id: erpGodowns.id, name: erpGodowns.name }).from(erpGodowns).where(eq(erpGodowns.id, "erpg_bhiwandi"));
  godown = g;

  admin = await account("Kavita Admin", "admin");
  await db.insert(appAccess).values([
    { id: id("aca"), userId: admin.id, app: "erp", role: "admin" },
    { id: id("aca"), userId: admin.id, app: "admin", role: "admin" },
  ]);
  tester = await account("Rakesh Tester");
  outsider = await account("Sunil Storeman");
  setTestUser(admin);
  assert.ok((await setAccess({ userId: tester.id, grants: [], screenGrants: [purchase(["testing"])] })).ok);
  assert.ok((await setAccess({ userId: outsider.id, grants: [], screenGrants: [purchase(["requisitions"])] })).ok);

  await db.insert(erpSuppliers).values({ id: "sup_a", name: "Asian Solvents", partyCode: "AS" });
  await db.insert(erpRawMaterials).values({ id: "rm_tol", serialNo: 1, name: "Toluene", code: "TOL", unit: "Litre", materialType: "Chemical", density: 0.87, testingList: ["Smell", "Density"], purchaseMethod: "quotation" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("lot testing on the factory phone", () => {
  test("the evidence a lot's tests ask for is the ERP's list, every piece required but the pH reading", () => {
    assert.deepEqual(
      ltFields(["Smell", "Density"]).map((f) => [f.k, f.t, f.req]),
      [["smell", "select", true], ["density", "num", true], ["densityPhoto", "photo", true]],
    );
    assert.deepEqual(ltFields(["PH"]).map((f) => [f.k, f.req]), [["ph", true], ["phValue", false]]);
    assert.deepEqual(ltFields(["Smell"])[0].opts, ["Good", "Moderate", "Bad"]);
  });

  test("Lot testing is the department's: placed in it, or the Production Head — not Mixing, not the ERP grant", async () => {
    setTestUser(admin);
    const place = async (u: User, areas: string[], level: "associate" | "manager" = "associate") => {
      await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "factory", role: level }).onConflictDoNothing();
      await db.insert(factoryStaff).values({ userId: u.id, area: areas[0], areas }).onConflictDoUpdate({ target: factoryStaff.userId, set: { area: areas[0], areas } });
      return (await contextFor(u))!;
    };
    const lots = await account("Meena Lots");
    const mixer = await account("Anil Mixer");
    const boss = await account("Prakash Head");
    assert.equal((await place(lots, ["lots"])).lots, true, "the Lot testing department, with no ERP access at all");
    assert.equal((await place(mixer, ["mixing", "qc"])).lots, false, "Mixing and Quality are not Lot testing");
    assert.equal((await place(boss, ["head"], "manager")).lots, true, "the whole floor is every department");
    assert.equal((await place(mixer, ["mixing", "lots"])).lots, true, "added to it beside Mixing");

    const k = await lotTestKit(await fcOf(outsider));
    assert.equal(k.ok, false, "somebody outside it, even with Purchase in the ERP");
    const s = await saveLotTest(await fcOf(outsider), { id: "x", bucket: "toTest", values: {}, remark: null });
    assert.equal(s.ok, false, "and cannot save either");
    const mine = await kitOf(tester);
    assert.equal(mine.canRecord, true);
    assert.equal(mine.canVerify, true, "anyone in the department verifies");
  });

  test("a lot routed to testing is To test, with its tests and the evidence they ask for", async () => {
    await receiveToluene();
    const k = await kitOf(tester);
    assert.equal(k.toTest.length, 1);
    const l = k.toTest[0];
    assert.equal(l.item, "Toluene");
    assert.match(l.lot, /^ASTOL\d+$/);
    assert.match(l.line, /^PR-\d+ · PO-\d+ · Asian Solvents$/);
    assert.deepEqual(l.tests, ["Smell", "Density"]);
    assert.deepEqual(l.fields.map((f) => f.k), ["smell", "density", "densityPhoto"]);
    assert.equal(l.late, false);
  });

  test("Record test refuses a photo the phone did not take, then saves through the ERP and moves the lot to To verify", async () => {
    const lot = (await kitOf(tester)).toTest[0];
    const fc = await fcOf(tester);

    const theirs = await photo(admin);
    const refused = await saveLotTest(fc, { id: lot.id, bucket: "toTest", values: { smell: "Good", density: "0.87", densityPhoto: theirs }, remark: null });
    assert.equal(refused.ok, false);
    assert.equal((refused as { field?: string }).field, "densityPhoto");

    const mine = await photo(tester);
    const out = await saveLotTest(fc, { id: lot.id, bucket: "toTest", values: { smell: "Good", density: "0.87", densityPhoto: mine }, remark: "Clear, no sediment" });
    assert.ok(out.ok, JSON.stringify(out));

    const [t] = await db.select().from(erpTests).where(eq(erpTests.inwardId, lot.id));
    assert.equal(t.testerId, tester.id, "tested by the person on the phone");
    assert.equal(t.smell, "Good");
    assert.equal(Number(t.density), 0.87);
    assert.equal(t.densityPhotoId, mine);
    assert.equal(t.remark, "Clear, no sediment");
    const [bound] = await db.select().from(attachments).where(eq(attachments.id, mine));
    assert.equal(bound.parentType, "erp_test", "the photo is the test's now");
    assert.equal(bound.parentId, t.id);

    const k = await kitOf(tester);
    assert.equal(k.toTest.length, 0);
    assert.equal(k.toVerify.length, 1);
    assert.deepEqual(k.toVerify[0].missing, []);
    assert.equal(k.toVerify[0].values.densityPhoto, mine, "the photo comes back with the lot");

    const again = await saveLotTest(fc, { id: lot.id, bucket: "toTest", values: { smell: "Good", density: "0.87", densityPhoto: await photo(tester) }, remark: null });
    assert.equal(again.ok, false, "a lot already tested is not recorded twice");
  });

  test("recording more evidence changes what was sent and keeps the photo already on the test", async () => {
    const lot = (await kitOf(tester)).toVerify[0];
    const out = await saveLotTest(await fcOf(tester), { id: lot.id, bucket: "toVerify", values: { ...lot.values, smell: "Moderate" }, remark: lot.remark });
    assert.ok(out.ok, JSON.stringify(out));
    const [t] = await db.select().from(erpTests).where(eq(erpTests.id, lot.id));
    assert.equal(t.smell, "Moderate");
    assert.equal(t.densityPhotoId, lot.values.densityPhoto, "the photo stays");
  });

  test("the photo route shows a test's evidence to Lot testing, and nobody else's upload to anyone", async () => {
    const lot = (await kitOf(tester)).toVerify[0];
    assert.equal(await mayViewLotPhoto(await fcOf(tester), lot.values.densityPhoto), true);
    const stray = await photo(admin);
    assert.equal(await mayViewLotPhoto(await fcOf(tester), stray), false);
    assert.equal(await mayViewLotPhoto({ ...(await fcOf(outsider)), lots: false }, lot.values.densityPhoto), false);
  });

  test("the department decides; Verify refuses missing evidence; Not verified moves it to Failed", async () => {
    const lot = (await kitOf(tester)).toVerify[0];
    const no = await decideLotTest(await fcOf(outsider), lot.id, "verify");
    assert.equal(no.ok, false, "nobody outside the department");

    await db.update(erpTests).set({ densityPhotoId: null }).where(eq(erpTests.id, lot.id));
    const missing = await decideLotTest(await fcOf(tester), lot.id, "verify");
    assert.equal(missing.ok, false, "evidence missing");
    await db.update(erpTests).set({ densityPhotoId: lot.values.densityPhoto }).where(eq(erpTests.id, lot.id));

    const fail = await decideLotTest(await fcOf(tester), lot.id, "unverify");
    assert.ok(fail.ok, JSON.stringify(fail));
    let k = await kitOf(tester);
    assert.equal(k.decided[0]?.bucket, "failed");

    const ok = await decideLotTest(await fcOf(tester), lot.id, "verify");
    assert.ok(ok.ok, JSON.stringify(ok));
    k = await kitOf(tester);
    assert.equal(k.toVerify.length, 0);
    assert.equal(k.decided[0]?.bucket, "verified");
    assert.equal(k.canVerify, true);
  });
});
