/**
 * Drum stock from consumption, Naked filling and the go-live count, against a
 * real database. Needs `mahekone_test`; it truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, erpInward, erpScrapBuyers, erpPurchases, erpRawMaterials, erpSfgLines, erpSuppliers, productFormulations, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { cancelDrumReturn, confirmScrapSale, recordEmptyDrum, recordScrapCash, returnDrums, saleRows, sellScrap } from "@/lib/erp/drums";
import { DRUM_CATEGORY, PLASTIC_DRUM_CATEGORY } from "@/lib/erp/engines/drums";
import { DrumShortfall, loadDrumCount, reconcileNakedLine, syncDrumStock } from "@/lib/erp/drum-stock";

const GODOWN = "erpg_bhiwandi";
const USER = "usr_drumstock";

const count = async (where: string) => Number((Array.from((await db.execute(sql.raw(`select count(*)::int as n from erp_empty_drums where ${where}`))) as Iterable<{ n: number }>)[0]).n);

/** A lot of `drums` drums holding 200 each, posted to raw stock. */
async function lot(no: string, drums: number, own: "mahek" | "returnable" | null, naked?: number) {
  const inward = `pin_${no}`;
  const qty = 200 * (naked ?? drums);
  await db.insert(erpInward).values({ id: inward, prNumber: 7, receivedDate: "2026-09-01", supplierId: "sup_ds", godownId: GODOWN, materialType: "Chemical", rawMaterialId: "rm_ds", drums: naked ? null : drums, nakedDrums: naked ?? null, drumType: "plastic", quantity: qty, unit: "Litre", testingRequired: false, drumOwnership: naked ? "naked" : own });
  await db.insert(erpPurchases).values({ id: `pur_${no}`, prNumber: 7, purchaseDate: "2026-09-01", supplierId: "sup_ds", rawMaterialId: "rm_ds", lotNo: no, quantity: qty, unit: "Litre", drums: naked ? null : drums, godownId: GODOWN, inwardId: inward, source: "inward" });
  await db.execute(sql`insert into erp_rm_entries (id, source_type, source_id, entry_date, raw_material_id, lot_no, godown_id, quantity) values (${"rme_" + no}, 'purchase', ${"pur_" + no}, '2026-09-01', 'rm_ds', ${no}, ${GODOWN}, ${qty})`);
  return inward;
}

/** What SFG batches have drawn from a lot, in all. */
async function used(no: string, litres: number) {
  await db.delete(erpSfgLines).where(eq(erpSfgLines.rmLotNo, no));
  if (litres) await db.insert(erpSfgLines).values({ id: `sfl_${no}`, sfgNo: 1, batchDate: "2026-09-02", godownId: GODOWN, formulationId: "frm_ds", batches: 1, rawMaterialId: "rm_ds", rmLotNo: no, qtyPerBatch: litres, totalUse: litres, lotCode: `L-${no}` });
}

before(async () => {
  await db.execute(sql`truncate erp_drum_golive, erp_drum_lot_baselines, erp_drum_events, erp_empty_drums, erp_rm_entries, erp_sfg_lines, erp_purchases, erp_inward cascade`);
  /* The cash account the migration seeds, put back: crm-accounts-impact truncates
     erp_money_accounts, and which suites share a database depends on how the list is sharded. */
  await db.execute(sql`insert into erp_money_accounts (id, name, kind, sort) values ('macc_cash', 'Cash in Hand', 'cash', 3) on conflict do nothing`);
  await db.insert(users).values({ id: USER, name: "Drum Counter", email: "drum.counter@scrap.test", phone: "9000000077", passwordHash: "x", role: "admin", initials: "DC" }).onConflictDoNothing();
  await db.insert(erpSuppliers).values({ id: "sup_ds", name: "Garnet Chemical Test" }).onConflictDoNothing();
  await db.insert(erpRawMaterials).values({ id: "rm_ds", serialNo: 9901, name: "Toluene DS", materialType: "Chemical", unit: "Litre" }).onConflictDoNothing();
  await db.insert(productFormulations).values({ id: "frm_ds", name: "Thinner DS", slug: "thinner-ds" }).onConflictDoNothing();
});
after(async () => {
  await db.$client.end();
});

/* One story, in order: the count, then use, then Naked. */
describe("drum stock", () => {
  test("nothing moves before the go-live count", async () => {
    await lot("DS-OLD", 10, "mahek");
    await used("DS-OLD", 600);
    await syncDrumStock();
    assert.equal(await count("true"), 0);
  });

  test("the count is loaded once, and already-emptied drums are not counted again", async () => {
    const r = await loadDrumCount(USER, { countedOn: "2026-12-18", godownId: GODOWN, lines: [{ supplierId: null, type: "plastic", count: 5 }, { supplierId: "sup_ds", type: "plastic", count: 2 }, { supplierId: null, type: "ms", count: 1 }] });
    assert.deepEqual(r, { loaded: 8, replaced: 0 });
    assert.ok("error" in (await loadDrumCount(USER, { countedOn: "2026-12-18", godownId: GODOWN, lines: [{ supplierId: null, type: "ms", count: 1 }] })));
    await syncDrumStock();
    assert.equal(await count("true"), 8, "the 3 emptied before the count are inside it");
    assert.equal(await count("status = 'returnable'"), 2);
  });

  test("using material empties drums, once, and a corrected entry takes them back", async () => {
    await used("DS-OLD", 1000);
    await syncDrumStock();
    await syncDrumStock();
    assert.equal(await count("source = 'consumption' and status = 'available'"), 2);
    await used("DS-OLD", 800);
    await syncDrumStock();
    assert.equal(await count("source = 'consumption' and status = 'available'"), 1);
    await used("DS-OLD", 1000);
    await syncDrumStock();
    assert.equal(await count("source = 'consumption' and status = 'available'"), 2);
  });

  test("a returnable lot's emptied drums wait for the supplier; an unknown owner waits for review", async () => {
    await lot("DS-RET", 4, "returnable");
    await lot("DS-UNK", 2, null);
    await used("DS-RET", 600);
    await used("DS-UNK", 200);
    await syncDrumStock();
    assert.equal(await count("lot_no = 'DS-RET' and status = 'returnable'"), 3);
    assert.equal(await count("lot_no = 'DS-UNK' and status = 'review'"), 1);
  });

  test("weighing a drum adds no stock", async () => {
    const before = await count("status <> 'cancelled'");
    const r = await recordEmptyDrum({ id: USER, name: "Drum Counter", app: "erp" }, { code: "DS-RET", kg: 9, source: "desk", godownId: GODOWN }, { mayApproveWeight: false });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await count("status <> 'cancelled'"), before);
    assert.equal(await count("lot_no = 'DS-RET' and actual_kg = 9"), 1);
  });

  test("a Naked line fills Mahek's drums, is refused when short, and gives the same drums back as it is used", async () => {
    const free = await count("status = 'available' and drum_type = 'plastic'");
    await assert.rejects(
      db.transaction(async (tx) => {
        const inward = `pin_DS-BIG`;
        await tx.insert(erpInward).values({ id: inward, prNumber: 8, receivedDate: "2026-12-19", supplierId: "sup_ds", godownId: GODOWN, materialType: "Chemical", rawMaterialId: "rm_ds", nakedDrums: free + 1, drumType: "plastic", quantity: 1, unit: "Litre", testingRequired: false, drumOwnership: "naked" });
        await reconcileNakedLine(tx, inward, USER);
      }),
      (e: Error) => e instanceof DrumShortfall && /Insufficient Empty Plastic Drum Stock/.test(e.message),
    );

    const inward = await lot("DS-NKD", 0, null, 4);
    await db.transaction((tx) => reconcileNakedLine(tx, inward, USER));
    assert.equal(await count("status = 'filled'"), 4);
    assert.equal(await count("status = 'available' and drum_type = 'plastic'"), free - 4);
    const all = await count("true");

    await used("DS-NKD", 600);
    await syncDrumStock();
    assert.equal(await count("status = 'filled'"), 1);
    assert.equal(await count("status = 'available' and drum_type = 'plastic'"), free - 1);
    assert.equal(await count("true"), all, "no new physical drums are created for Naked");

    /* The count was wrong: 2 drums, three quarters used, so one is empty and one still filled. */
    await db.transaction(async (tx) => {
      await tx.update(erpInward).set({ nakedDrums: 2 }).where(eq(erpInward.id, inward));
      await reconcileNakedLine(tx, inward, USER);
    });
    assert.equal(await count("status = 'filled'"), 1);
    assert.equal(await count("true"), all);

    await used("DS-NKD", 0);
    await syncDrumStock();
    await db.transaction(async (tx) => {
      await tx.delete(erpPurchases).where(eq(erpPurchases.inwardId, inward));
      await tx.delete(erpInward).where(eq(erpInward.id, inward));
      await reconcileNakedLine(tx, inward, USER);
    });
    assert.equal(await count("status = 'filled'"), 0);
    assert.equal(await count("status = 'available' and drum_type = 'plastic'"), free);
  });

  test("a drum weighed before its consumption is recorded is not stock until it is", async () => {
    await lot("DS-EARLY", 2, "mahek");
    const before = await count("status = 'available'");
    const r = await recordEmptyDrum({ id: USER, name: "Drum Counter", app: "erp" }, { code: "DS-EARLY", kg: 9, source: "desk", godownId: GODOWN }, { mayApproveWeight: false });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await count("status = 'available'"), before);
    await used("DS-EARLY", 200);
    await syncDrumStock();
    assert.equal(await count("lot_no = 'DS-EARLY' and status = 'available' and actual_kg = 9"), 1, "the weighed drum is the one that empties");
    assert.equal(await count("lot_no = 'DS-EARLY' and status <> 'cancelled'"), 1);
    await used("DS-EARLY", 0);
    await syncDrumStock();
    assert.equal(await count("lot_no = 'DS-EARLY' and status = 'weighed'"), 1, "the weighing is kept");
  });

  test("empty drums bought on a GRN join Mahek's stock once, and leave if it is voided", async () => {
    await db.insert(erpRawMaterials).values({ id: "rm_dsd", serialNo: 9902, name: "Empty Drum DS", materialType: "Drum", unit: "Unit" }).onConflictDoNothing();
    await db.insert(erpInward).values({ id: "pin_DS-BUY", prNumber: 9, receivedDate: "2026-12-19", supplierId: "sup_ds", godownId: GODOWN, materialType: "Drum", rawMaterialId: "rm_dsd", drumType: "ms", quantity: 4, unit: "Pcs", testingRequired: false });
    await db.insert(erpPurchases).values({ id: "pur_DS-BUY", prNumber: 9, purchaseDate: "2026-12-19", supplierId: "sup_ds", rawMaterialId: "rm_dsd", lotNo: "DS-BUY", quantity: 4, unit: "Pcs", godownId: GODOWN, inwardId: "pin_DS-BUY", source: "inward" });
    await db.execute(sql`insert into erp_rm_entries (id, source_type, source_id, entry_date, raw_material_id, lot_no, godown_id, quantity) values ('rme_DS-BUY', 'purchase', 'pur_DS-BUY', '2026-12-19', 'rm_dsd', 'DS-BUY', ${GODOWN}, 4)`);
    await syncDrumStock();
    await syncDrumStock();
    assert.equal(await count("bought_purchase_id = 'pur_DS-BUY' and status = 'available' and drum_type = 'ms' and ownership = 'mahek'"), 4);
    await db.execute(sql`delete from erp_rm_entries where source_id = 'pur_DS-BUY'`);
    await db.delete(erpPurchases).where(eq(erpPurchases.id, "pur_DS-BUY"));
    await db.delete(erpInward).where(eq(erpInward.id, "pin_DS-BUY"));
    await syncDrumStock();
    assert.equal(await count("bought_purchase_id = 'pur_DS-BUY' and status <> 'cancelled'"), 0);
  });

  test("every one of the ten tabs loads", async () => {
    await db.insert(appAccess).values({ id: "aca_drumstock", userId: USER, app: "erp", role: "admin" }).onConflictDoNothing();
    setTestUser((await db.select().from(users).where(eq(users.id, USER)))[0]);
    const ctx = await erpContext();
    for (const key of ["drumWeighEntry", "drumVariance", "drumWeights", "drumMahek", "drumPending", "drumReview", "drumMaster", "scrapSales", "scrapReceivables", "scrapHistory"]) {
      assert.ok(ctx.screens.has(key), `${key} is opened by holding its screen`);
      const l = await screenModule(key)!.load(ctx);
      assert.equal(l.spec.screen, key);
    }
    const mahek = await screenModule("drumMahek")!.load(ctx);
    const old = mahek.rows.find((r) => r.id === "pur_DS-OLD")!;
    assert.equal(old.v.total, 10);
    assert.equal(old.v.filled, 5, "three were empty at the count and two since");
  });

  test("an excess return sends Mahek's own, and the supplier's later drums repay them", async () => {
    const actor = { id: USER, name: "Drum Counter", app: "erp" as const };
    const theirs = await count("status = 'returnable' and supplier_id = 'sup_ds' and drum_type = 'plastic' and godown_id = 'erpg_bhiwandi'");
    const mine = await count("status = 'available' and drum_type = 'plastic' and godown_id = 'erpg_bhiwandi'");
    const all = await count("status <> 'cancelled'");
    const base = { supplierId: "sup_ds", date: "2026-12-20", challanRef: null, remark: null };
    const unsaid = await returnDrums(actor, { ...base, quantity: theirs + 2 });
    assert.ok(!unsaid.ok && unsaid.fieldErrors?.[0].field === "drumType", JSON.stringify(unsaid));
    const tooMany = await returnDrums(actor, { ...base, quantity: theirs + mine + 1, drumType: "plastic", godownId: GODOWN });
    assert.ok(!tooMany.ok, "short of both, nothing goes");
    assert.equal(await count("status = 'returned'"), 0);

    const r = await returnDrums(actor, { ...base, quantity: theirs + 2, drumType: "plastic", godownId: GODOWN });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await count("status = 'returned' and lent_to_supplier_id = 'sup_ds'"), 2);
    assert.equal(await count("status = 'available' and drum_type = 'plastic'"), mine - 2);

    /* Three more of theirs empty: two become Mahek's, one still waits to go back. */
    await lot("DS-NEW", 3, "returnable");
    await used("DS-NEW", 600);
    await syncDrumStock();
    await syncDrumStock();
    assert.equal(await count("reclaimed_from_supplier_id = 'sup_ds' and status = 'available'"), 2);
    assert.equal(await count("lot_no = 'DS-NEW' and status = 'returnable'"), 1);
    assert.equal(await count("status = 'available' and drum_type = 'plastic'"), mine);

    assert.ok((await cancelDrumReturn(actor, r.data.id, "Entered against the wrong supplier")).ok);
    assert.equal(await count("lent_to_supplier_id is not null"), 0);
    assert.equal(await count("reclaimed_from_supplier_id is not null"), 0, "what was repaid goes back to the supplier's");
    assert.equal(await count("lot_no = 'DS-NEW' and status = 'returnable'"), 3);
    assert.equal(await count("status = 'available' and drum_type = 'plastic'"), mine);
    assert.equal(await count("status <> 'cancelled'"), all + 3, "no drum is created or lost by lending");
  });

  test("on the screen: the count is loaded once by one person, and their correction needs nobody else", async () => {
    await db.execute(sql`truncate erp_drum_golive, erp_drum_lot_baselines, erp_drum_events, erp_empty_drums cascade`);
    await db.insert(appAccess).values({ id: "aca_drumstock", userId: USER, app: "erp", role: "admin" }).onConflictDoNothing();
    const [me] = await db.select().from(users).where(eq(users.id, USER));
    setTestUser(me);
    const ctx = await erpContext();
    const screen = screenModule("drumAdjustments")!;
    const r = await screen.forms!.new(ctx, { kind: "Go-live drum count (once)", countedOn: "2026-09-10", godown: "Bhiwandi", plastic: "3", ms: "2", countSupplier: "Garnet Chemical Test", supPlastic: "1" }, []);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await count("status = 'available'"), 5);
    assert.equal(await count("status = 'returnable' and supplier_id = 'sup_ds'"), 1);
    const w = await screen.forms!.new(ctx, { kind: "Write off (drums gone or damaged)", ownership: "Mahek owned", godown: "Bhiwandi", quantity: "2", reason: "Two drums found crushed in the yard" }, []);
    assert.ok(w.ok, JSON.stringify(w));
    assert.equal(await count("status = 'adjusted'"), 2);
    const short = await screen.forms!.new(ctx, { kind: "Write off (drums gone or damaged)", ownership: "Mahek owned", godown: "Bhiwandi", quantity: "50", reason: "More than there are, to be refused" }, []);
    assert.ok(!short.ok, JSON.stringify(short));
    const loaded = await screen.load(ctx);
    assert.ok(!loaded.rows.some((x) => x.v.status === "Pending approval"), "nothing is left waiting for a second person");
    assert.ok(!loaded.spec.newForm!.header.find((f) => f.k === "kind")!.opts!.includes("Go-live drum count (once)"), "offered once only");
  });

  test("after the count: plastic and MS sell apart, a draft moves nothing, and cardboard needs no stock", async () => {
    const actor = { id: USER, name: "Drum Counter", app: "erp" as const };
    await db.insert(erpScrapBuyers).values({ id: "sby_ds", name: "Kabadi Test" }).onConflictDoNothing();
    const plastic = () => count("status = 'available' and drum_type = 'plastic'");
    const ms = () => count("status = 'available' and drum_type = 'ms'");
    const [p0, m0] = [await plastic(), await ms()];
    const base = { date: "2026-12-20", buyerId: "sby_ds", unit: "Pcs" as const, ratePaise: 10_000, externalRef: "TB-1", refDate: "2026-12-20", refKind: "invoice" as const, dueDate: null, remark: null, godownId: null };

    const bare = await sellScrap(actor, { ...base, category: PLASTIC_DRUM_CATEGORY, quantity: 1, refKind: "none", externalRef: null });
    assert.ok(!bare.ok && bare.fieldErrors?.[0].field === "refKind", JSON.stringify(bare));
    const over = await sellScrap(actor, { ...base, category: DRUM_CATEGORY, quantity: m0 + 1 });
    assert.ok(!over.ok, "plastic drums are never sold as MS");

    const draft = await sellScrap(actor, { ...base, category: PLASTIC_DRUM_CATEGORY, quantity: 1, draft: true });
    assert.ok(draft.ok, JSON.stringify(draft));
    assert.equal(await plastic(), p0, "a draft moves nothing");
    assert.equal((await saleRows()).find((x) => x.id === draft.data.id)!.outstandingPaise, 0);
    assert.ok(!(await recordScrapCash(actor, draft.data.id, { amountPaise: 100, date: "2026-12-20", collectedBy: "Ramesh" })).ok);
    const confirm = () => confirmScrapSale(actor, draft.data.id, { refKind: "challan", externalRef: "DC-9", refDate: "2026-12-21" });
    const said = await confirm();
    assert.ok(said.ok, JSON.stringify(said));
    assert.ok(!(await confirm()).ok, "confirmed once");
    assert.equal(await plastic(), p0 - 1);
    assert.equal(await ms(), m0);

    const card = { ...base, category: "Cardboard Scrap", unit: "Kg" as const, quantity: 85, ratePaise: 800, externalRef: "TB-2" };
    const sold = await sellScrap(actor, card);
    assert.ok(sold.ok, JSON.stringify(sold));
    assert.equal((await saleRows()).find((x) => x.id === sold.data.id)!.amountPaise, 68_000);
    assert.ok(!(await sellScrap(actor, card)).ok, "the same form sent twice is one sale");
  });

  test("cash counts at once, once, and never beyond what is owed", async () => {
    const actor = { id: USER, name: "Drum Counter", app: "erp" as const };
    const cash = async () => Number((Array.from((await db.execute(sql`select coalesce(sum(amount_paise), 0)::float8 as n from erp_money_txns where status = 'active' and scrap_receipt_id is not null`)) as Iterable<{ n: number }>)[0]).n);
    const sale = (await saleRows()).find((x) => x.category === "Cardboard Scrap")!;
    const c0 = await cash();
    const part = { amountPaise: 30_000, date: "2026-12-20", collectedBy: "Ramesh" };
    const r = await recordScrapCash(actor, sale.id, part);
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(!(await recordScrapCash(actor, sale.id, part)).ok, "a second press is refused");
    assert.equal((await saleRows()).find((x) => x.id === sale.id)!.outstandingPaise, 38_000);
    assert.equal(await cash(), c0 + 30_000, "one Petty Cash entry");
    assert.ok(!(await recordScrapCash(actor, sale.id, { ...part, amountPaise: 40_000 })).ok, "not beyond what is owed");
  });
});
