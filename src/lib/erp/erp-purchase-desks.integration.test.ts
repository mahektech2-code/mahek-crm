/**
 * LOT TESTING, BILLS AND DRUM LABELS as desks, against the database through
 * the real loaders and handlers:
 *
 *   - Lot testing's four sub-tabs, a line routed to testing listed as To test
 *     before any test row exists, To test / To verify read whole whatever the
 *     period, and the Waiting figure turning red past
 *     `erp.purchase.testWaitingHours`;
 *   - Bills grouped by party, its group action Record bill for n lots running
 *     the bulk Record the bill over that party's lots in the open sub-tab;
 *   - Drum labels' print log (`erp_label_prints`, 0373): every print recorded,
 *     reprints flagged, and To print / Printed read from it.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, appSettings, erpGodownStaff, erpInward, erpLabelPrints, erpPurchaseBillNames, erpPurchases, erpRawMaterials, erpSuppliers, erpTests, users } from "@/db/schema";
import { planPages } from "@/app/erp/_ui/form-pages";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { applyTicks } from "@/lib/erp/action-ticks";
import { pageOf, parseListQuery, subtabCounts } from "@/lib/erp/list-query";
import { testsAwaitingIds } from "@/lib/erp/counts";
import { invalidateConfig } from "@/lib/config/store";
import { approvedPo } from "@/lib/erp/po-fixture";
import { recordLabelPrints } from "@/lib/erp/screens/purchase";
import { erpRecordLabelPrints } from "@/lib/actions/erp-trace";
import type { ListRow, ListSpec } from "@/lib/erp/ui";
import type { LoadScope } from "@/lib/erp/window";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = "2026-11-20";
const NONE = "No Transport Charges";

async function makeUser(name: string, level: "associate" | "manager" | "admin") {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@desks.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2).toUpperCase() })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "erp", role: level });
  return u;
}

async function as(u: typeof users.$inferSelect) {
  setTestUser(u);
  return erpContext();
}

const mod = (k: string) => {
  const m = screenModule(k);
  if (!m) throw new Error(`no module ${k}`);
  return m;
};

/** Goods received against a fresh approved PO from this supplier. */
async function receive(supplier: string, lines: (Record<string, string> & { item: string })[], rates: Record<string, number> = {}, godown = "Bhiwandi") {
  const items = [...new Set(lines.map((l) => l.item))];
  const po = await approvedPo(supplier, items.map((item) => ({ item, quantity: 100000, ratePaise: rates[item] })), { godown });
  const r = await mod("inward").forms!.new(await as(admin), { date: TODAY, godown, po: po.po, transportMode: NONE }, lines.map((l) => ({ ...l, poLine: po.lines[l.item] })));
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}

/** A window far in the past: nothing decided falls in it. */
const PAST: LoadScope = { pd: "custom", window: { from: "2020-01-01", to: "2020-01-02" }, ids: null, open: null };

async function setting(key: string, value: number) {
  await db
    .insert(appSettings)
    .values({ key, value, valueType: "integer", category: "erp", label: key })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } });
  invalidateConfig();
}

let admin: typeof users.$inferSelect;
let clerk: typeof users.$inferSelect;

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
  await db.execute(
    sql`truncate users, erp_raw_materials, erp_suppliers, erp_inward, erp_tests, erp_purchases, erp_label_prints, erp_rm_entries, erp_requisitions, erp_purchase_orders, erp_po_lines, erp_user_powers, erp_godown_staff, erp_user_settings, audit_log restart identity cascade`,
  );
  await db.execute(sql`delete from app_settings where key in ('erp.purchase.testWaitingHours', 'erp.stockCheck.onRequirement')`);
  invalidateConfig();
  admin = await makeUser("Kavita Admin", "admin");
  clerk = await makeUser("Deepa Clerk", "associate");
  await db.insert(erpGodownStaff).values({ godownId: "erpg_bhiwandi", userId: clerk.id });
  await db.insert(erpSuppliers).values([
    { id: "sup_a", name: "Asian Solvents", partyCode: "AS", gstin: "27ABCDE1234F1Z5" },
    { id: "sup_k", name: "Kaveri Packaging", partyCode: "KP" },
  ]);
  await db.insert(erpRawMaterials).values([
    { id: "rm_tol", serialNo: 1, name: "Toluene", code: "TOL", unit: "Litre", materialType: "Chemical", density: 0.87, testingList: ["Smell", "Density"], purchaseMethod: "quotation" },
    { id: "rm_xyl", serialNo: 2, name: "Xylene", code: "XYL", unit: "Litre", materialType: "Chemical", density: 0.86, testingList: ["Smell"], purchaseMethod: "quotation" },
    { id: "rm_mek", serialNo: 3, name: "MEK", code: "MEK", unit: "Litre", materialType: "Chemical", density: 0.8, testingList: [], purchaseMethod: "quotation" },
    { id: "rm_box", serialNo: 4, name: "Carton 12", code: "BOX12", unit: "Unit", materialType: "Box", testingList: [], purchaseMethod: "direct" },
  ]);
});

after(async () => {
  await db.execute(sql`delete from app_settings where key = 'erp.purchase.testWaitingHours'`);
  invalidateConfig();
  setTestUser(null);
  await db.$client.end();
});

const byBucket = (rows: ListRow[], b: string) => rows.filter((r) => r.v.bucket === b);
const tab = (spec: ListSpec, st: string, rows: ListRow[]) => pageOf(spec, rows, parseListQuery({ st, size: "100" }), {}).rows;

describe("lot testing", () => {
  let tolLine: string;
  let xylLine: string;

  test("a line routed to testing is To test before any test row exists, and Record test opens the form on it", async () => {
    await receive("Asian Solvents", [
      { type: "Chemical", item: "Toluene", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "2", qty: "360" },
      { type: "Chemical", item: "Xylene", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "180" },
    ]);
    const lines = await db.select().from(erpInward);
    tolLine = lines.find((l) => l.rawMaterialId === "rm_tol")!.id;
    xylLine = lines.find((l) => l.rawMaterialId === "rm_xyl")!.id;
    assert.equal((await db.select().from(erpTests)).length, 0, "nothing recorded yet");

    const ctx = await as(admin);
    const { spec, rows } = await mod("testing").load(ctx);
    assert.deepEqual(spec.subtabs?.map((t) => t.l), ["To test", "To verify", "Verified", "Failed"]);
    assert.equal(spec.subtabs?.[0].allTime, true, "To test is read whole");
    const toTest = byBucket(rows, "toTest");
    assert.deepEqual(toTest.map((r) => r.id).sort(), [tolLine, xylLine].sort(), "the inward lines are the rows");
    const tol = toTest.find((r) => r.id === tolLine)!;
    assert.equal(tol.v.lot, "ASTOL" + lines.find((l) => l.id === tolLine)!.prNumber, "the lot it will be");
    assert.match(String(tol.v.line), /^PR-\d+ · PO-\d+ · Asian Solvents$/);
    assert.equal(tol.v.tests, "Smell, Density");
    assert.equal(tol.v.stock, "Held until tested");
    assert.equal(tol.actions?.find((a) => a.primary)?.id, "record");
    assert.deepEqual(subtabCounts(spec, rows).find((c) => c.id === "toTest"), { id: "toTest", n: 2 });

    const form = await mod("testing").formLoaders!.record(ctx, tolLine);
    assert.equal(form?.id, "new", "the ordinary new-test form");
    assert.match(String(form?.init?.line), /Toluene$/, "already on that line");
    assert.equal(form?.init?.godown, "Bhiwandi");
    assert.ok((await testsAwaitingIds()).includes(tolLine), "the badge counts a lot nobody has tested yet");
  });

  test("recording moves it to To verify; verifying to Verified; not verified to Failed", async () => {
    const ctx = await as(admin);
    const f = await mod("testing").formLoaders!.record(ctx, tolLine);
    const saved = await mod("testing").forms!.new(ctx, { ...f!.init, smell: "Good", density: "0.87", tester: admin.id, date: TODAY }, []);
    assert.ok(saved.ok, JSON.stringify(saved));
    const f2 = await mod("testing").formLoaders!.record(ctx, xylLine);
    assert.ok((await mod("testing").forms!.new(ctx, { ...f2!.init, smell: "Off", tester: admin.id, date: TODAY }, [])).ok);

    let { spec, rows } = await mod("testing").load(ctx);
    assert.equal(byBucket(rows, "toTest").length, 0, "a recorded line leaves To test");
    const waiting = byBucket(rows, "toVerify");
    assert.equal(waiting.length, 2);
    const tolTest = waiting.find((r) => r.v.item === "Toluene")!;
    assert.equal(tolTest.actions?.find((a) => a.primary)?.id, "edit", "evidence still missing: Record evidence is the next step");
    await db.update(erpTests).set({ densityPhotoId: "att_fake" }).where(eq(erpTests.id, tolTest.id));
    ({ spec, rows } = await mod("testing").load(ctx));
    assert.equal(rows.find((r) => r.id === tolTest.id)!.actions?.find((a) => a.primary)?.id, "verify", "then Verify");

    assert.ok((await mod("testing").actions!.verify(ctx, tolTest.id, {})).ok);
    const xylTest = waiting.find((r) => r.v.item === "Xylene")!;
    assert.ok((await mod("testing").actions!.unverify(ctx, xylTest.id, {})).ok);
    ({ spec, rows } = await mod("testing").load(ctx));
    const counts = Object.fromEntries(subtabCounts(spec, rows).map((c) => [c.id, c.n]));
    assert.deepEqual(counts, { toTest: 0, toVerify: 0, verified: 1, failed: 1 });
    assert.equal(rows.find((r) => r.id === tolTest.id)!.v.waiting, null, "a decided lot is a record, not a wait");
    assert.deepEqual(tab(spec, "failed", rows).map((r) => r.id), [xylTest.id]);
  });

  test("To test and To verify ignore the period; Verified and Failed follow it", async () => {
    await receive("Asian Solvents", [{ type: "Chemical", item: "Toluene", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "180" }]);
    const ctx = await as(admin);
    const { rows } = await mod("testing").load(ctx, PAST);
    assert.equal(byBucket(rows, "toTest").length, 1, "the new lot is waiting, whatever the period");
    assert.equal(byBucket(rows, "verified").length + byBucket(rows, "failed").length, 0, "decided tests are cut by the period");
  });

  test("Waiting turns red past the configured hours, and the threshold is configuration", async () => {
    const ctx = await as(admin);
    const [line] = await db.select().from(erpInward).where(sql`not exists (select 1 from erp_tests t where t.inward_id = ${erpInward.id}) and ${erpInward.routed} = 'Testing'`);
    await db.update(erpInward).set({ createdAt: new Date(Date.now() - 50 * 3_600_000) }).where(eq(erpInward.id, line.id));
    let row = (await mod("testing").load(ctx)).rows.find((r) => r.id === line.id)!;
    assert.equal(row.v.waiting, "2 days");
    assert.equal(row.v.late, "late", "50 hours is past the default 24");
    const col = (await mod("testing").load(ctx)).spec.cols.find((c) => c.k === "waiting");
    assert.equal(col?.alert, "late", "the column draws it red");
    await setting("erp.purchase.testWaitingHours", 72);
    row = (await mod("testing").load(ctx)).rows.find((r) => r.id === line.id)!;
    assert.equal(row.v.late, null, "under 72 hours it is not late");
    await setting("erp.purchase.testWaitingHours", 24);
  });
});

describe("bills", () => {
  test("grouped by party, Record bill for n lots records one party's lots in the open sub-tab", async () => {
    await receive("Asian Solvents", [{ type: "Box", item: "Carton 12", qty: "100" }], { "Carton 12": 1000 });
    await receive("Asian Solvents", [{ type: "Box", item: "Carton 12", qty: "50" }], { "Carton 12": 1000 });
    await receive("Kaveri Packaging", [{ type: "Box", item: "Carton 12", qty: "20" }], { "Carton 12": 900 });
    const ctx = await as(admin);
    const { spec, rows } = await mod("register").load(ctx);
    assert.deepEqual(spec.subtabs?.map((t) => t.l), ["Bill to come", "Rate missing", "Rate differs", "Matched", "Every lot"]);
    assert.deepEqual(spec.groups, ["party"]);
    assert.deepEqual(spec.groupHead, ["gstin"]);
    assert.equal(spec.groupBulk?.id, "billReceived");
    const asian = rows.filter((r) => r.v.party === "Asian Solvents");
    assert.equal(asian[0].v.gstin, "27ABCDE1234F1Z5", "the party's GSTIN, for its heading");
    assert.match(String(asian[0].v.prPo), /^PR-\d+ · PO-\d+$/);
    assert.equal(asian[0].v.poRate, 1000);

    const page = pageOf(spec, rows, parseListQuery({ st: "billToCome", size: "100" }), {});
    const g = page.groups["Asian Solvents"];
    assert.ok(g, JSON.stringify(Object.keys(page.groups)));
    /* Two cartons and the Toluene the verifier passed above: every Asian Solvents lot with no bill, and none of Kaveri's. */
    const owed = rows.filter((r) => r.v.party === "Asian Solvents" && (r.v.stage === "Arrived" || r.v.stage === "Tested")).map((r) => r.id);
    assert.equal(owed.length, 3);
    assert.deepEqual([...g.bulkIds!].sort(), owed.sort());
    assert.equal(spec.groupBulk?.l, "Record bill for {n} {noun}");
    assert.deepEqual(spec.groupNoun, ["lot", "lots"]);

    /* The button runs the bulk act — the same handler the selection bar's Record the bill runs. */
    const done = await mod("register").bulk!.billReceived(ctx, g.bulkIds!, { billNo: "AS/26/118", billDate: "2026-09-10" });
    assert.ok(done.ok, JSON.stringify(done));
    const after = await db.select().from(erpPurchases).where(eq(erpPurchases.billNumber, "AS/26/118"));
    assert.equal(after.length, 3);
    assert.ok(after.every((p) => p.supplierId === "sup_a" && p.status === "Invoice Received"));
    const reread = await mod("register").load(ctx);
    const counts = Object.fromEntries(subtabCounts(reread.spec, reread.rows).map((c) => [c.id, c.n]));
    assert.equal(counts.matched, 3, "bill in hand and the rate agrees with the PO: Matched");
    const again = pageOf(reread.spec, reread.rows, parseListQuery({ st: "billToCome", size: "100" }), {});
    assert.equal(again.groups["Asian Solvents"], undefined, "nothing of theirs is waiting for a bill");
    assert.equal(again.groups["Kaveri Packaging"]?.bulkIds?.length, 1);
  });

  test("without purchase money there is no Bill to come, no Matched and no group action; without Edit no group action", async () => {
    const c = await as(clerk);
    const { spec } = await mod("register").load(c);
    assert.deepEqual(spec.subtabs?.map((t) => t.id), ["rateMissing", "rateOff", "all"]);
    assert.equal(spec.groupBulk, undefined);

    const ctx = await as(admin);
    const read = await mod("register").load(ctx);
    const noEdit = applyTicks({ administrator: false, ticks: new Map([["register", { edit: false, delete: false }]]) }, "register", read);
    const page = pageOf(noEdit.spec, noEdit.rows, parseListQuery({ st: "all", size: "100" }), {});
    assert.ok(Object.values(page.groups).every((g) => !g.bulkIds), "the bulk act is gone, so is its group button");
  });
});

describe("drum labels", () => {
  let lot: string;

  test("a chemical lot never printed is To print, at every godown the person works", async () => {
    await receive("Asian Solvents", [{ type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "3", qty: "540" }]);
    await receive("Asian Solvents", [{ type: "Chemical", item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "2", qty: "360" }], {}, "Ambernath");
    const [p] = await db.select().from(erpPurchases).where(sql`${erpPurchases.drums} = 3`);
    lot = p.id;
    const ctx = await as(admin);
    const { spec, rows } = await mod("barcode").load(ctx);
    assert.deepEqual(spec.subtabs?.map((t) => t.l), ["To print", "Printed"]);
    assert.equal(spec.bulk?.[0].href, "/erp/print-labels?purchases=", "Print n labels opens the label page over the ticked lots");
    assert.ok(rows.every((r) => r.v.printed === "no"));
    assert.deepEqual([...new Set(rows.map((r) => r.v.godown))].sort(), ["Ambernath", "Bhiwandi"], "an administrator works every godown");
    const row = rows.find((r) => r.id === lot)!;
    assert.equal(row.v.labels, 3, "one a drum");
    assert.equal(row.actions?.find((a) => a.primary)?.short, "Print 3");
    assert.ok(row.actions?.every((a) => a.id === "label" || a.id === "trace"), "print-only: no Edit or Delete acts");

    const c = await as(clerk);
    const mine = await mod("barcode").load(c);
    assert.deepEqual([...new Set(mine.rows.map((r) => r.v.godown))], ["Bhiwandi"], "a person sees the godowns they are assigned to");
  });

  test("every print is recorded, reprints flagged, and the lot moves to Printed", async () => {
    const ctx = await as(admin);
    const first = await recordLabelPrints(ctx, [{ id: lot, copies: 3 }, { id: "prb_nosuchlot", copies: 1 }]);
    assert.deepEqual(first, { ok: true, data: { recorded: 1, reprints: 0 } }, "a lot that is not a purchase is skipped");
    /* The label page's own server action, as the person signed in. */
    setTestUser(admin);
    const second = await erpRecordLabelPrints([{ id: lot, copies: 2 }]);
    assert.deepEqual(second, { ok: true, data: { recorded: 1, reprints: 1 } });
    const log = await db.select().from(erpLabelPrints).where(eq(erpLabelPrints.purchaseId, lot));
    assert.deepEqual(log.map((l) => [l.copies, l.reprint]).sort(), [[2, true], [3, false]]);
    assert.ok(log.every((l) => l.printedById === admin.id));

    const { spec, rows } = await mod("barcode").load(ctx);
    const row = rows.find((r) => r.id === lot)!;
    assert.equal(row.v.printed, "yes");
    assert.equal(row.v.prints, 2);
    assert.equal(row.v.printedBy, "Kavita Admin");
    assert.equal(row.v.printedLine, "Kavita Admin · 2 prints", "said under Last printed");
    assert.ok(row.v.lastPrinted);
    const counts = Object.fromEntries(subtabCounts(spec, rows).map((c) => [c.id, c.n]));
    assert.deepEqual(counts, { toPrint: rows.length - 1, printed: 1 });
  });

  test("a person who holds none of the label screens cannot record a print", async () => {
    const outsider = await makeUser("No Labels", "associate");
    /* A converted grant that holds only Requirements. */
    await db.update(appAccess).set({ position: "associate" }).where(eq(appAccess.userId, outsider.id));
    await db.execute(sql`insert into app_module_access (id, user_id, app, module) select ${id("mod")}, ${outsider.id}, app, 'erp.requisitions' from app_access where user_id = ${outsider.id}`);
    setTestUser(outsider);
    const r = await erpRecordLabelPrints([{ id: lot, copies: 1 }]);
    assert.equal(r.ok, false);
    assert.equal((await db.select().from(erpLabelPrints).where(eq(erpLabelPrints.purchaseId, lot))).length, 2);
  });
});

describe("Bills · Party → PR → lots, and the supplier's invoice date", () => {
  const reg = () => mod("register");
  const lot = async (lotId: string) => (await db.select().from(erpPurchases).where(eq(erpPurchases.id, lotId)))[0];
  const DAY = "2026-11-18";
  let ids: string[] = [];

  before(async () => {
    await db.execute(sql`truncate erp_inward, erp_tests, erp_purchases, erp_rm_entries restart identity cascade`);
    await receive("Asian Solvents", [{ item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "100" }], { MEK: 9000 });
    await receive("Kaveri Packaging", [{ item: "Carton 12", qty: "10" }], { "Carton 12": 500 });
    await receive("Asian Solvents", [{ item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "200" }], { MEK: 9000 });
    ids = (await db.select().from(erpPurchases)).sort((a, b) => a.prNumber - b.prNumber).map((p) => p.id);
  });

  test("every PR is headed, even with one lot, and received goods have no invoice date", async () => {
    const { spec, rows } = await reg().load(await as(admin));
    const page = pageOf(spec, rows, parseListQuery({ st: "all" }), {});
    assert.equal(spec.subGroup?.k, "prKey");
    assert.equal(Object.keys(page.subs!).length, 3);
    for (const s of Object.values(page.subs!)) {
      assert.match(s.title, /^PR \d+ · FY 26-27$/);
      assert.equal(s.facts.find((f) => f.k === "billDate")!.text, "Not Available");
      assert.equal(s.facts.find((f) => f.k === "billNo")!.text, "Missing");
      assert.equal(s.facts.find((f) => f.k === "date")!.state, "same");
    }
    assert.ok(rows.every((r) => r.v.billDate === null), "the received date is never copied into it");
  });

  test("recording a bill needs its date, and saves it on the lot", async () => {
    const ctx = await as(admin);
    for (const bad of ["", "2026-02-30", "18/11/2026"]) {
      const r = await reg().actions!.billReceived(ctx, ids[0], { billNo: "AS/1", billDate: bad });
      assert.ok(!r.ok, `refused: ${bad}`);
    }
    assert.equal((await lot(ids[0])).billNumber, null, "nothing was written");
    assert.ok(!(await reg().bulk!.billReceived(ctx, [ids[0]], { billNo: "AS/1" })).ok);
    assert.ok((await reg().actions!.billReceived(ctx, ids[0], { billNo: "AS/1", billDate: DAY })).ok);
    const p = await lot(ids[0]);
    assert.deepEqual([p.billNumber, p.billDate], ["AS/1", DAY]);
    assert.notEqual(p.billDate, p.purchaseDate);
  });

  test("a lot billed before the date was kept takes the date alone", async () => {
    const ctx = await as(admin);
    await db.update(erpPurchases).set({ billReceived: "Received", billNumber: "OLD/9", status: "Purchase Matched" }).where(eq(erpPurchases.id, ids[1]));
    const { rows } = await reg().load(ctx);
    assert.ok(rows.find((r) => r.id === ids[1])!.actions!.some((a) => a.id === "billDate"));
    assert.ok(!rows.find((r) => r.id === ids[0])!.actions!.some((a) => a.id === "billDate"), "not offered once dated");
    assert.ok((await reg().actions!.status(ctx, ids[1], { status: "Purchase Verified" })).ok, "an old billed lot is not held back");
    assert.ok((await reg().actions!.billDate(ctx, ids[1], { billDate: DAY })).ok);
    const p = await lot(ids[1]);
    assert.deepEqual([p.billDate, p.billNumber, p.status], [DAY, "OLD/9", "Purchase Verified"]);
    assert.ok(!(await reg().actions!.billDate(ctx, ids[1], { billDate: "2026-11-19" })).ok, "a stored date is changed by Edit, not here");
    assert.ok(!(await reg().actions!.billDate(ctx, ids[2], { billDate: DAY })).ok, "a lot with no bill records the bill instead");
  });

  test("one date for a selection only where it is one supplier's one bill", async () => {
    const ctx = await as(admin);
    await db.update(erpPurchases).set({ billReceived: "Received", billNumber: "A/1", billDate: null, status: "Invoice Received" }).where(eq(erpPurchases.id, ids[0]));
    await db.update(erpPurchases).set({ billReceived: "Received", billNumber: "A/2", billDate: null, status: "Invoice Received" }).where(eq(erpPurchases.id, ids[2]));
    const mixed = await reg().bulk!.billDate(ctx, [ids[0], ids[2]], { billDate: DAY });
    assert.ok(!mixed.ok && mixed.code === "rule_violation");
    assert.equal((await lot(ids[0])).billDate, null);
    assert.ok((await reg().bulk!.billDate(ctx, [ids[0], ids[1]], { billDate: DAY })).ok, "the dated one is left out");
    assert.equal((await lot(ids[0])).billDate, DAY);
  });

  test("Edit lot: an old lot saves without a date; a new bill number needs one", async () => {
    const ctx = await as(admin);
    await db.update(erpPurchases).set({ billNumber: "OLD/9", billDate: null }).where(eq(erpPurchases.id, ids[1]));
    const form = async () => (await reg().formLoaders!.edit(ctx, ids[1]))!;
    const f = await form();
    assert.equal(f.header.find((x) => x.k === "billDate")!.reqWhen, undefined);
    const init = f.init as Record<string, string>;
    assert.equal(init.billDate, "");
    assert.ok((await reg().forms!.edit(ctx, { ...init, notes: "checked" }, [], ids[1])).ok);
    const changed = await reg().forms!.edit(ctx, { ...init, billNumber: "NEW/1" }, [], ids[1]);
    assert.ok(!changed.ok && /invoice/.test(changed.error));
    assert.ok((await reg().forms!.edit(ctx, { ...init, billNumber: "NEW/1", billDate: DAY }, [], ids[1])).ok);
    assert.equal((await lot(ids[1])).billDate, DAY);
    const blanked = await reg().forms!.edit(ctx, { ...(await form()).init, billDate: "" } as Record<string, string>, [], ids[1]);
    assert.ok(!blanked.ok, "a kept date is not blanked while the bill number stays");
    const older = { ...((await form()).init as Record<string, string>) };
    delete older.billDate;
    assert.ok((await reg().forms!.edit(ctx, older, [], ids[1])).ok, "a page without the field");
    assert.equal((await lot(ids[1])).billDate, DAY, "does not wipe it");
  });

  test("New purchase: a bill number needs its invoice date, and no bill needs none", async () => {
    const ctx = await as(admin);
    const po = await approvedPo("Asian Solvents", [{ item: "MEK", quantity: 100000, ratePaise: 9000 }], { godown: "Bhiwandi" });
    const h = { date: TODAY, godown: "Bhiwandi", po: po.po, poLine: po.lines.MEK, qty: "5", unit: "Litre", rate: "90", gst: "18" };
    const refused = await reg().forms!.new(ctx, { ...h, billNumber: "N/1" }, []);
    assert.ok(!refused.ok && /invoice/.test(refused.error), JSON.stringify(refused));
    const dated = await reg().forms!.new(ctx, { ...h, billNumber: "N/1", billDate: DAY }, []);
    assert.ok(dated.ok, JSON.stringify(dated));
    assert.ok((await db.select().from(erpPurchases)).some((p) => p.billNumber === "N/1" && p.billDate === DAY));
    const bare = await reg().forms!.new(ctx, h, []);
    assert.ok(bare.ok, JSON.stringify(bare));
  });
});

describe("Bills · Name on bill (0407), kept once per bill", () => {
  const reg = () => mod("register");
  const DAY = "2026-11-18";
  const NAME = "Shree Aaiji Traders";
  let ids: string[] = [];
  const shown = async () => new Map((await reg().load(await as(admin))).rows.map((r) => [r.id, r.titleLine?.v ?? null]));
  const editInit = async (lotId: string) => ({ ...((await reg().formLoaders!.edit(await as(admin), lotId))!.init as Record<string, string>) });

  before(async () => {
    await db.execute(sql`truncate erp_inward, erp_tests, erp_purchases, erp_rm_entries, erp_purchase_bill_names restart identity cascade`);
    await receive("Asian Solvents", [{ item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "100" }], { MEK: 9000 });
    await receive("Kaveri Packaging", [{ item: "Carton 12", qty: "10" }], { "Carton 12": 500 });
    await receive("Asian Solvents", [{ item: "MEK", drumOwner: "Mahek owned", drumType: "Plastic Drum", drums: "1", qty: "200" }], { MEK: 9000 });
    ids = (await db.select().from(erpPurchases)).sort((a, b) => a.prNumber - b.prNumber).map((p) => p.id);
    /* Two Asian Solvents lots on one bill, and Kaveri's lot on a bill with the SAME number — a different bill. */
    await db.update(erpPurchases).set({ billReceived: "Received", billNumber: "AS/77", billDate: DAY, status: "Invoice Received" });
  });

  test("an optional dropdown that takes a new name, on page 1 beside the party", async () => {
    const f = (await reg().formLoaders!.edit(await as(admin), ids[0]))!;
    const keys = f.header.map((x) => x.k);
    assert.equal(keys.indexOf("billName"), keys.indexOf("supplier") + 1);
    const field = f.header.find((x) => x.k === "billName")!;
    assert.equal(field.t, "select");
    assert.equal(field.addNew, "name");
    assert.deepEqual(field.opts, ["Asian Solvents", "Kaveri Packaging"], "every Purchase party, before any name is used");
    assert.ok(!field.req, "optional");
    assert.equal(f.header.find((x) => x.k === "supplier")!.t, "derived", "the party is untouched");
    assert.equal((f.init as Record<string, string>).billName, "");
    const first = planPages(f.header)[0];
    assert.ok(first.kind === "fields" && first.keys.includes("billName"), "on the first page");
  });

  test("saved from one lot, shown on every lot of that bill and on no other", async () => {
    const ctx = await as(admin);
    assert.deepEqual([...(await shown()).values()], [null, null, null], "nothing extra until somebody names it");
    const r = await reg().forms!.edit(ctx, { ...(await editInit(ids[0])), billName: `  ${NAME} ` }, [], ids[0]);
    assert.ok(r.ok, JSON.stringify(r));
    const s = await shown();
    assert.equal(s.get(ids[0]), NAME);
    assert.equal(s.get(ids[2]), NAME, "the other lot on the same bill");
    assert.equal(s.get(ids[1]), null, "another party's bill with the same number is another bill");
    assert.ok((await db.select().from(erpPurchases)).every((p) => p.supplierId === (p.id === ids[1] ? "sup_k" : "sup_a")), "no party moved");
    assert.equal((await editInit(ids[2])).billName, NAME, "the other lot's form opens on it");
    const f = (await reg().formLoaders!.edit(ctx, ids[1]))!;
    assert.deepEqual(f.header.find((x) => x.k === "billName")!.opts, [NAME, "Asian Solvents", "Kaveri Packaging"], "a name used before first, then every Purchase party");
  });

  test("a page without the field keeps it; a name needs a bill number", async () => {
    const ctx = await as(admin);
    const older = await editInit(ids[2]);
    delete older.billName;
    assert.ok((await reg().forms!.edit(ctx, { ...older, notes: "checked" }, [], ids[2])).ok);
    assert.equal((await shown()).get(ids[0]), NAME);
    const noBill = await reg().forms!.edit(ctx, { ...(await editInit(ids[1])), billNumber: "", billDate: "", billName: "Somebody" }, [], ids[1]);
    assert.ok(!noBill.ok && noBill.code === "validation" && /bill number/.test(noBill.error), JSON.stringify(noBill));
  });

  test("taking the bill number off one lot leaves the name with the bill's other lots", async () => {
    const ctx = await as(admin);
    const init = await editInit(ids[2]);
    assert.equal(init.billName, NAME, "the form opens on the bill's name");
    const r = await reg().forms!.edit(ctx, { ...init, billNumber: "", billDate: "" }, [], ids[2]);
    assert.ok(r.ok, JSON.stringify(r));
    let s = await shown();
    assert.equal(s.get(ids[2]), null, "off the bill, no name");
    assert.equal(s.get(ids[0]), NAME, "the bill's other lot keeps it");
    await db.update(erpPurchases).set({ billNumber: "AS/77", billDate: DAY }).where(eq(erpPurchases.id, ids[2]));
    s = await shown();
    assert.equal(s.get(ids[2]), NAME, "back on the bill, the name is back");
  });

  test("cleared on one lot, it is gone from the whole bill and the pop-up reads as before", async () => {
    const ctx = await as(admin);
    assert.ok((await reg().forms!.edit(ctx, { ...(await editInit(ids[2])), billName: "" }, [], ids[2])).ok);
    assert.deepEqual([...(await shown()).values()], [null, null, null]);
    assert.equal((await db.select().from(erpPurchaseBillNames)).length, 0);
  });

  test("the party's own name is not drawn as a name on bill", async () => {
    const ctx = await as(admin);
    assert.ok((await reg().forms!.edit(ctx, { ...(await editInit(ids[1])), billName: "kaveri packaging" }, [], ids[1])).ok);
    assert.equal((await shown()).get(ids[1]), null);
  });
});
