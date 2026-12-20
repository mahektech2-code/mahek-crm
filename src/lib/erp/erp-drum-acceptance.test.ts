/**
 * THE 21 ACCEPTANCE TESTS of the Empty Drum & Scrap specification (§13), in
 * its own order and numbers, against a real database. Needs `mahekone_test`.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, erpInward, erpPurchases, erpRawMaterials, erpScrapBuyers, erpSfgLines, erpSuppliers, productFormulations, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { erpContext } from "@/lib/erp/access";
import { screenModule } from "@/lib/erp/screens";
import { confirmScrapSale, recordEmptyDrum, recordScrapCash, returnDrums, saleRows, sellScrap } from "@/lib/erp/drums";
import { DrumShortfall, loadDrumCount, reconcileNakedLine, syncDrumStock } from "@/lib/erp/drum-stock";
import { DRUM_CATEGORY, PLASTIC_DRUM_CATEGORY } from "@/lib/erp/engines/drums";

const G = "erpg_bhiwandi";
const U = "usr_accept";
const actor = { id: U, name: "Acceptance", app: "erp" as const };

const num = async (q: string) => Number((Array.from((await db.execute(sql.raw(q))) as Iterable<{ n: number }>)[0]).n);
const count = (where: string) => num(`select count(*)::int as n from erp_empty_drums where ${where}`);
const free = (type: string) => count(`status = 'available' and drum_type = '${type}'`);
const ctx = async () => {
  setTestUser((await db.select().from(users).where(eq(users.id, U)))[0]);
  return erpContext();
};
const screen = (k: string) => screenModule(k)!;

/** A posted lot: `drums` drums of 200 each; `naked` fills that many of Mahek's instead. */
async function lot(no: string, sup: string, drums: number, own: "mahek" | "returnable" | null, naked = false, type: "plastic" | "ms" = "plastic") {
  const inward = `pin_${no}`;
  const qty = 200 * drums;
  await db.insert(erpInward).values({ id: inward, prNumber: 50, receivedDate: "2026-12-19", supplierId: sup, godownId: G, materialType: "Chemical", rawMaterialId: "rm_ac", drums: naked ? null : drums, nakedDrums: naked ? drums : null, drumType: type, emptyDrumWeight: 9, quantity: qty, unit: "Litre", testingRequired: false, drumOwnership: naked ? "naked" : own });
  await db.insert(erpPurchases).values({ id: `pur_${no}`, prNumber: 50, purchaseDate: "2026-12-19", supplierId: sup, rawMaterialId: "rm_ac", lotNo: no, quantity: qty, unit: "Litre", drums: naked ? null : drums, godownId: G, inwardId: inward, source: "inward" });
  await db.execute(sql`insert into erp_rm_entries (id, source_type, source_id, entry_date, raw_material_id, lot_no, godown_id, quantity) values (${"rme_" + no}, 'purchase', ${"pur_" + no}, '2026-12-19', 'rm_ac', ${no}, ${G}, ${qty})`);
  return inward;
}
async function used(no: string, litres: number) {
  await db.delete(erpSfgLines).where(eq(erpSfgLines.rmLotNo, no));
  if (litres) await db.insert(erpSfgLines).values({ id: `sfl_${no}`, sfgNo: 1, batchDate: "2026-12-20", godownId: G, formulationId: "frm_ac", batches: 1, rawMaterialId: "rm_ac", rmLotNo: no, qtyPerBatch: litres, totalUse: litres, lotCode: `L-${no}` });
  await syncDrumStock();
}

const sale = { date: "2026-12-20", buyerId: "sby_ac", unit: "Pcs" as const, ratePaise: 10_000, refKind: "invoice" as const, externalRef: "TB-1", refDate: "2026-12-20", dueDate: null, remark: null, godownId: G };

before(async () => {
  await db.execute(sql`truncate users, erp_raw_materials, erp_suppliers, erp_inward, erp_purchases, erp_user_powers, erp_empty_drums, erp_drum_events, erp_drum_golive, erp_drum_lot_baselines, erp_drum_returns, erp_scrap_sales, erp_scrap_allocations, erp_cash_receipts, erp_scrap_buyers, erp_rm_entries, erp_sfg_lines, erp_money_txns cascade`);
  /* The cash account the migration seeds, put back: crm-accounts-impact truncates
     erp_money_accounts, and which suites share a database depends on how the list is sharded. */
  await db.execute(sql`insert into erp_money_accounts (id, name, kind, sort) values ('macc_cash', 'Cash in Hand', 'cash', 3) on conflict do nothing`);
  await db.insert(users).values({ id: U, name: "Acceptance", email: "accept@scrap.test", phone: "9000000088", passwordHash: "x", role: "admin", initials: "AC" });
  await db.insert(appAccess).values({ id: "aca_accept", userId: U, app: "erp", role: "admin" });
  await db.insert(erpSuppliers).values([{ id: "sup_own", name: "Own Drums Co" }, { id: "sup_back", name: "Garnet Chemical" }, { id: "sup_unk", name: "Unknown Terms" }]);
  await db.insert(erpRawMaterials).values({ id: "rm_ac", serialNo: 9950, name: "Toluene AC", materialType: "Chemical", unit: "Litre" });
  await db.insert(erpRawMaterials).values({ id: "rm_acd", serialNo: 9951, name: "Empty Drum AC", materialType: "Drum", unit: "Unit" });
  await db.insert(productFormulations).values({ id: "frm_ac", name: "Thinner AC", slug: "thinner-ac" }).onConflictDoNothing();
  await db.insert(erpScrapBuyers).values({ id: "sby_ac", name: "Kabadi AC" });
  const loaded = await loadDrumCount(U, { countedOn: "2026-12-18", godownId: G, lines: [{ supplierId: null, type: "plastic", count: 110 }, { supplierId: null, type: "ms", count: 3 }] });
  assert.ok("loaded" in loaded);
});
after(async () => {
  await db.$client.end();
});

describe("Empty Drum & Scrap acceptance", () => {
  test("2. historical missing Drum Type defaults to Plastic without duplicate stock", async () => {
    await db.insert(erpInward).values({ id: "pin_hist", prNumber: 1, receivedDate: "2026-01-01", supplierId: "sup_own", godownId: G, materialType: "Chemical", rawMaterialId: "rm_ac", drums: 4, quantity: 800, unit: "Litre", testingRequired: false });
    await db.insert(erpInward).values({ id: "pin_ms", prNumber: 2, receivedDate: "2026-01-01", supplierId: "sup_own", godownId: G, materialType: "Chemical", rawMaterialId: "rm_ac", drums: 4, drumType: "ms", quantity: 800, unit: "Litre", testingRequired: false });
    const before = await count("true");
    const update = readFileSync("drizzle/0433_erp_grn_drum_type.sql", "utf8").split("--> statement-breakpoint").at(-1)!;
    await db.execute(sql.raw(update));
    await db.execute(sql.raw(update));
    const types = await db.select().from(erpInward);
    assert.equal(types.find((r) => r.id === "pin_hist")!.drumType, "plastic");
    assert.equal(types.find((r) => r.id === "pin_ms")!.drumType, "ms", "a stated type is never overwritten");
    assert.equal(await count("true"), before);
  });

  test("3. an authorised Plastic-to-MS correction moves the drums, with a reason", async () => {
    await lot("AC-3", "sup_own", 3, "mahek");
    await used("AC-3", 200);
    const edit = (extra: Record<string, string>) => ctx().then((c) => screen("inward").forms!.edit(c, { date: "2026-12-19", godown: "Bhiwandi", drumOwner: "Mahek owned", drumType: "MS / Metal Drum", drums: "3", qty: "600", ...extra }, [], "pin_AC-3"));
    const bare = await edit({});
    assert.ok(!bare.ok && bare.fieldErrors?.[0].field === "drumTypeReason", JSON.stringify(bare));
    const all = await count("status <> 'cancelled'");
    const done = await edit({ drumTypeReason: "Checked the drums at the gate, they are metal" });
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal(await count("lot_no = 'AC-3' and drum_type = 'ms'"), 1);
    assert.equal(await count("status <> 'cancelled'"), all);
  });

  test("4. consuming three full drums makes exactly three Empty Available", async () => {
    await lot("AC-4", "sup_own", 10, "mahek");
    await used("AC-4", 600);
    assert.equal(await count("lot_no = 'AC-4' and status = 'available'"), 3);
    await used("AC-4", 1000);
    assert.equal(await count("lot_no = 'AC-4' and status = 'available'"), 5);
  });

  test("5. weighing the same drums adds no stock", async () => {
    const before = await count("status = 'available'");
    for (let i = 0; i < 3; i++) assert.ok((await recordEmptyDrum(actor, { code: "AC-4", kg: 9, source: "desk", godownId: G, confirmDifferent: true }, { mayApproveWeight: false })).ok);
    assert.equal(await count("status = 'available'"), before);
    assert.equal(await count("lot_no = 'AC-4' and actual_kg is not null"), 3);
  });

  test("6 and 9. a Naked GRN takes exactly the drums it fills, and the same drums come back", async () => {
    const before = await free("plastic");
    const all = await count("true");
    await lot("AC-6", "sup_own", 100, null, true);
    await db.transaction((tx) => reconcileNakedLine(tx, "pin_AC-6", U));
    assert.equal(await free("plastic"), before - 100);
    await used("AC-6", 200 * 100);
    assert.equal(await free("plastic"), before);
    assert.equal(await count("true"), all, "no new physical drums");
    await used("AC-6", 0);
  });

  test("7. a Naked GRN short of empty drums is blocked and nothing moves", async () => {
    const have = await free("plastic");
    const short = db.transaction(async (tx) => {
      await tx.insert(erpInward).values({ id: "pin_AC-7", prNumber: 57, receivedDate: "2026-12-20", supplierId: "sup_own", godownId: G, materialType: "Chemical", rawMaterialId: "rm_ac", nakedDrums: have + 1, drumType: "plastic", quantity: 1, unit: "Litre", testingRequired: false, drumOwnership: "naked" });
      await reconcileNakedLine(tx, "pin_AC-7", U);
    });
    await assert.rejects(short, (e: Error) => e instanceof DrumShortfall && e.message === `Insufficient Empty Plastic Drum Stock. Available: ${have}, Required: ${have + 1}. GRN cannot be saved.`);
    assert.equal(await num("select count(*)::int as n from erp_inward where id = 'pin_AC-7'"), 0);
    assert.equal(await free("plastic"), have);
  });

  test("8. editing and cancelling a Naked GRN reconciles the movement", async () => {
    const before = await free("plastic");
    await used("AC-6", 0);
    await db.transaction(async (tx) => {
      await tx.update(erpInward).set({ nakedDrums: 10 }).where(eq(erpInward.id, "pin_AC-6"));
      await reconcileNakedLine(tx, "pin_AC-6", U);
    });
    assert.equal(await count("fill_inward_id = 'pin_AC-6'"), 10);
    await db.transaction(async (tx) => {
      await tx.delete(erpPurchases).where(eq(erpPurchases.inwardId, "pin_AC-6"));
      await tx.delete(erpInward).where(eq(erpInward.id, "pin_AC-6"));
      await reconcileNakedLine(tx, "pin_AC-6", U);
    });
    assert.equal(await count("status = 'filled'"), 0);
    assert.equal(await free("plastic"), before + 100);
  });

  test("10. a supplier's drums cannot be sold as scrap", async () => {
    await lot("AC-10", "sup_back", 100, "returnable");
    await used("AC-10", 200 * 100);
    const [d] = Array.from((await db.execute(sql`select id from erp_empty_drums where lot_no = 'AC-10' limit 1`)) as Iterable<{ id: string }>);
    const r = await sellScrap(actor, { ...sale, category: PLASTIC_DRUM_CATEGORY, quantity: 1, drumIds: [d.id], externalRef: "TB-10" });
    assert.ok(!r.ok && /goes back to its supplier/.test(r.error), JSON.stringify(r));
  });

  test("11. a balance of −50 then a receipt of 80 becomes +30, all 80 drums counted", async () => {
    const r = await returnDrums(actor, { supplierId: "sup_back", date: "2026-12-21", quantity: 150, challanRef: "CH-11", remark: null, drumType: "plastic", godownId: G });
    assert.ok(r.ok, JSON.stringify(r));
    const ledger = async () => (await screen("drumPending").load(await ctx())).rows.find((x) => x.id === "sup_back")!;
    assert.equal((await ledger()).v.balance, -50);
    await lot("AC-11", "sup_back", 80, "returnable");
    await syncDrumStock();
    assert.equal((await ledger()).v.balance, 30);
    const master = (await screen("drumMaster").load(await ctx())).rows.find((x) => x.id === "pur_AC-11")!;
    assert.equal(master.v.total, 80);
    const statement = (await ledger()).panel!.data as { figures: { l: string; v: string }[] };
    assert.equal(statement.figures.find((f) => f.l === "Closing balance")!.v, "30");
  });

  test("12. classifying a Needs Review GRN does not duplicate stock", async () => {
    await lot("AC-12", "sup_unk", 3, null);
    await used("AC-12", 200);
    const all = await count("status <> 'cancelled'");
    const review = (await screen("drumReview").load(await ctx())).rows.find((x) => x.v.lot === "AC-12" && x.actions?.some((a) => a.id === "classify"))!;
    const done = await screen("drumReview").actions!.classify(await ctx(), review.id, { ownership: "Mahek owned", note: "Purchase terms say the drums are ours" });
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal(await count("status <> 'cancelled'"), all);
    await used("AC-12", 600);
    assert.equal(await count("lot_no = 'AC-12' and status = 'available'"), 3, "later drums of the GRN follow the decision");
  });

  test("13. Plastic and MS sales take only their own stock", async () => {
    const [p, m] = [await free("plastic"), await free("ms")];
    assert.ok((await sellScrap(actor, { ...sale, category: PLASTIC_DRUM_CATEGORY, quantity: 2, externalRef: "TB-13a" })).ok);
    assert.ok((await sellScrap(actor, { ...sale, category: DRUM_CATEGORY, quantity: 1, externalRef: "TB-13b" })).ok);
    assert.deepEqual([await free("plastic"), await free("ms")], [p - 2, m - 1]);
  });

  test("14. 85 kg of cardboard at ₹8 is ₹680 with no stock check", async () => {
    const r = await sellScrap(actor, { ...sale, category: "Cardboard Scrap", unit: "Kg", quantity: 85, ratePaise: 800, externalRef: "TB-14" });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((await saleRows()).find((x) => x.id === r.data.id)!.amountPaise, 68_000);
  });

  test("15. Chemical Scrap cannot be selected in New Scrap Sale", async () => {
    const form = (await screen("scrapSales").load(await ctx())).spec.newForm!;
    assert.ok(!form.header.find((f) => f.k === "category")!.opts!.includes("Chemical Scrap"));
    const r = await screen("scrapSales").forms!.new(await ctx(), { category: "Chemical Scrap", buyer: "Kabadi AC", quantity: "1", rate: "1", godown: "Bhiwandi", date: "2026-12-20", saveAs: "Confirm the sale", refKind: "Tally Bill", externalRef: "X", refDate: "2026-12-20" }, []);
    assert.ok(!r.ok, JSON.stringify(r));
  });

  test("16. a draft touches neither stock nor receivables", async () => {
    const p = await free("plastic");
    const r = await sellScrap(actor, { ...sale, category: PLASTIC_DRUM_CATEGORY, quantity: 1, draft: true, externalRef: null });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await free("plastic"), p);
    assert.equal((await saleRows()).find((x) => x.id === r.data.id)!.outstandingPaise, 0);
  });

  test("17. confirming needs a Tally Bill or Delivery Challan number and date", async () => {
    const draft = (await saleRows()).find((x) => x.status === "draft")!;
    for (const bad of [{ externalRef: null, refDate: "2026-12-20" }, { externalRef: "DC-1", refDate: null }]) assert.ok(!(await confirmScrapSale(actor, draft.id, { refKind: "challan", ...bad })).ok);
    assert.ok((await confirmScrapSale(actor, draft.id, { refKind: "challan", externalRef: "DC-1", refDate: "2026-12-20" })).ok);
  });

  test("18, 19 and 20. part payments add up, cash shows once in Petty Cash, and a repeat posts nothing", async () => {
    const cardboard = (await saleRows()).find((x) => x.category === "Cardboard Scrap")!;
    const owed = async () => (await saleRows()).find((x) => x.id === cardboard.id)!.outstandingPaise;
    const petty = () => num("select count(*)::int as n from erp_money_txns where status = 'active' and scrap_receipt_id is not null");
    const first = { amountPaise: 20_000, date: "2026-12-21", collectedBy: "Ramesh" };
    { const r = await recordScrapCash(actor, cardboard.id, first); assert.ok(r.ok, JSON.stringify(r)); }
    assert.equal(await owed(), 48_000, "19: outstanding falls at once");
    assert.equal(await petty(), 1, "19: once in Petty Cash");
    assert.ok(!(await recordScrapCash(actor, cardboard.id, first)).ok, "20: the same cash again");
    assert.ok((await recordScrapCash(actor, cardboard.id, { ...first, amountPaise: 30_000 })).ok);
    assert.equal(await owed(), 18_000, "18: several receipts");
    assert.ok(!(await recordScrapCash(actor, cardboard.id, { ...first, amountPaise: 18_001 })).ok, "18: never past what is owed");

    const again = { ...sale, category: "Cardboard Scrap", unit: "Kg" as const, quantity: 85, ratePaise: 800, externalRef: "TB-14" };
    assert.ok(!(await sellScrap(actor, again)).ok, "20: the same sale again");
    await lot("AC-20", "sup_back", 2, "returnable");
    await used("AC-20", 400);
    const send = { supplierId: "sup_back", date: "2026-12-22", quantity: 1, challanRef: "CH-20", remark: null, drumType: "plastic" as const, godownId: G };
    assert.ok((await returnDrums(actor, send)).ok);
    const moved = await count("status = 'returned'");
    assert.ok(!(await returnDrums(actor, send)).ok, "20: the same return again");
    assert.equal(await count("status = 'returned'"), moved);
    const empties = await count("status <> 'cancelled'");
    await syncDrumStock();
    await syncDrumStock();
    assert.equal(await count("status <> 'cancelled'"), empties, "20: recounting adds nothing");
  });

  test("21. empty drums bought through a GRN join Mahek's stock once", async () => {
    const m = await free("ms");
    await db.insert(erpInward).values({ id: "pin_AC-21", prNumber: 70, receivedDate: "2026-12-22", supplierId: "sup_own", godownId: G, materialType: "Drum", rawMaterialId: "rm_acd", drumType: "ms", quantity: 5, unit: "Pcs", testingRequired: false });
    await db.insert(erpPurchases).values({ id: "pur_AC-21", prNumber: 70, purchaseDate: "2026-12-22", supplierId: "sup_own", rawMaterialId: "rm_acd", lotNo: "AC-21", quantity: 5, unit: "Pcs", godownId: G, inwardId: "pin_AC-21", source: "inward" });
    await db.execute(sql`insert into erp_rm_entries (id, source_type, source_id, entry_date, raw_material_id, lot_no, godown_id, quantity) values ('rme_AC-21', 'purchase', 'pur_AC-21', '2026-12-22', 'rm_acd', 'AC-21', ${G}, 5)`);
    await syncDrumStock();
    await syncDrumStock();
    assert.equal(await free("ms"), m + 5);
  });

  test("a GRN can be given its owner before any drum of it has emptied", async () => {
    await lot("AC-NR", "sup_unk", 2, null);
    const row = (await screen("drumReview").load(await ctx())).rows.find((x) => x.id.startsWith("inuse:pur_AC-NR"))!;
    const done = await screen("drumReview").actions!.classifyLot(await ctx(), row.id, { ownership: "Supplier returnable", note: "Invoice says the drums come back" });
    assert.ok(done.ok, JSON.stringify(done));
    await used("AC-NR", 400);
    assert.equal(await count("lot_no = 'AC-NR' and status = 'returnable'"), 2);
  });
});
