/**
 * CASH WITH PEOPLE (Petty Cash): who holds the company's cash, which cash it
 * is, and passing it from one person to another — against a real database.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, erpMoneyTxns, erpUserPowers, notifications, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { erpMoneyHandover } from "@/lib/actions/erp-money";
import { cashInHandOf, cashPeople, type CashFilters } from "@/lib/erp/cash-people";
import { FROM_CUSTOMER_CASH, FROM_WITHDRAWAL, potKey } from "@/lib/erp/engines/money";
import * as M from "@/lib/erp/money";
import { recordReceipt, voidReceipt } from "@/lib/erp/drums";
import { impactReport } from "@/lib/impact/registry";
import { testPhone } from "@/lib/test-phone";

type U = typeof users.$inferSelect;
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const msg = (r: { ok: boolean; fieldErrors?: { message: string }[]; error?: string }) => (r.ok ? "ok" : (r.fieldErrors?.[0]?.message ?? r.error ?? "?"));
const today = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() + 5.5 * 3_600_000 - n * 86_400_000).toISOString().slice(0, 10);
const RS = 100;

let admin: U, deepa: U, pritesh: U, ankit: U, outsider: U;

async function makeUser(name: string, level: "associate" | "admin", app = true): Promise<U> {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase()}@cash.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2).toUpperCase() }).returning();
  if (app) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "erp", role: level });
  return u;
}
const actor = (u: U, approver = false): M.Actor => ({ id: u.id, name: u.name, approver, administrator: false });
const boss = () => actor(deepa, true);
const pot = (u: U | null, source: "withdrawal" | "collection" | null, accountId = "macc_cash") => potKey({ accountId, holderId: u?.id ?? null, source });

const receipt = (to: U | null, rupees: number, date = today()) =>
  M.saveReceipt(boss(), { date, into: "Cash in Hand", amountPaise: rupees * RS, customer: null, payer: "Counter sale", mode: "Cash", reference: null, billsText: null, note: null, files: [], toHolder: to?.id ?? null });
const withdraw = (to: U, rupees: number) =>
  M.saveTransfer(boss(), { date: today(), from: "Kotak Bank", to: "Cash in Hand", amountPaise: rupees * RS, mode: "Cash", reference: null, source: null, note: null, files: [], toHolder: to.id });
const spend = (a: M.Actor, p: string | null, rupees: number, over: Partial<M.ExpenseInput> = {}) =>
  M.saveExpense(a, { petty: false, date: today(), category: "Travel", payee: "Auto", invoiceNo: `INV-${randomUUID().slice(0, 6)}`, description: "Trip", amountPaise: rupees * RS, paidFrom: "Cash in Hand", source: null, mode: "Cash", reference: null, note: null, files: [], duplicateOverride: true, pot: p, ...over });
const give = (a: M.Actor, p: string | null, to: U | null, rupees: number) => M.saveHandover(a, { date: today(), pot: p, toHolder: to?.id ?? null, amountPaise: rupees * RS, note: null, files: [] });

const ALL: CashFilters = { period: "all", history: "all" };
const board = (f: CashFilters = ALL) => cashPeople(boss(), f, today());
const row = async (u: U | null) => (await board()).people.find((p) => p.holderId === (u?.id ?? null));
async function wipe() {
  await db.execute(sql`truncate erp_money_txns, erp_advances, notifications cascade`);
}

before(async () => {
  await db.execute(sql`truncate users, erp_user_powers, erp_money_txns, erp_advances, audit_log restart identity cascade`);
  await db.execute(sql`delete from erp_money_accounts where id not in ('macc_kotak', 'macc_icici', 'macc_cash', 'macc_petty')`);
  await db.execute(sql`insert into erp_money_accounts (id, name, kind, sort) values ('macc_kotak', 'Kotak Bank', 'bank', 1), ('macc_icici', 'ICICI Bank', 'bank', 2), ('macc_cash', 'Cash in Hand', 'cash', 3), ('macc_petty', 'Petty Cash', 'petty', 4) on conflict do nothing`);
  await db.execute(sql`update erp_money_accounts set opening_paise = 0, opening_date = null, active = true`);
  invalidateConfig();
  admin = await makeUser("Vikram", "admin");
  deepa = await makeUser("Deepa", "associate");
  pritesh = await makeUser("Pritesh", "associate");
  ankit = await makeUser("Ankit", "associate");
  outsider = await makeUser("Outsider", "associate", false);
  await db.insert(erpUserPowers).values({ userId: deepa.id, power: "approveMoney", grantedById: admin.id });
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("the client's table", () => {
  test("Pritesh 10,000 − 5,000 and Ankit 15,000 − 3,000, then 2,000 from Pritesh to Ankit", async () => {
    await wipe();
    assert.equal(msg(await receipt(pritesh, 10_000)), "ok");
    assert.equal(msg(await withdraw(ankit, 15_000)), "ok");
    assert.equal(msg(await spend(actor(pritesh), pot(pritesh, "collection"), 5_000)), "ok");
    assert.equal(msg(await spend(actor(ankit), pot(ankit, "withdrawal"), 3_000)), "ok");

    let d = await board();
    const line = (n: string) => {
      const p = d.people.find((x) => x.name === n)!;
      return [p.received / RS, p.expense / RS, p.balance / RS];
    };
    assert.deepEqual(line("Pritesh"), [10_000, 5_000, 5_000]);
    assert.deepEqual(line("Ankit"), [15_000, 3_000, 12_000]);
    assert.deepEqual([d.total.received / RS, d.total.expense / RS, d.total.balance / RS], [25_000, 8_000, 17_000]);
    assert.deepEqual([d.total.bySource.withdrawal / RS, d.total.bySource.collection / RS, d.total.bySource.none], [12_000, 5_000, 0]);

    assert.equal(msg(await give(actor(pritesh), pot(pritesh, "collection"), ankit, 2_000)), "ok");
    d = await board();
    assert.deepEqual(line("Pritesh"), [10_000, 5_000, 3_000], "received and expense do not move");
    assert.deepEqual(line("Ankit"), [15_000, 3_000, 14_000]);
    assert.deepEqual([d.total.received / RS, d.total.expense / RS, d.total.balance / RS], [25_000, 8_000, 17_000], "the company's totals do not move");
    const a = d.people.find((p) => p.name === "Ankit")!;
    assert.deepEqual([a.transferIn / RS, a.bySource.collection / RS, a.bySource.withdrawal / RS], [2_000, 2_000, 12_000], "the cash keeps its source");
    assert.equal(d.people.find((p) => p.name === "Pritesh")!.transferOut / RS, 2_000);

    const rows = await M.txnRows(sql`t.kind = 'handover'`);
    assert.equal(rows.length, 1, "one movement, posted once");
    assert.equal((await M.accountBalanceMap()).get("macc_cash"), 17_000 * RS, "the cash account agrees with the people");
    const told = await db.select().from(notifications).where(eq(notifications.userId, ankit.id));
    assert.ok(told.some((n) => n.title.includes("cash given to you")), "the receiver is told");
  });

  test("the transfer history, by person and by which cash", async () => {
    const d = await board({ ...ALL, history: "transfers" });
    assert.equal(d.history.total, 1);
    assert.equal((await board({ ...ALL, person: pritesh.id })).history.total, 3);
    assert.equal((await board({ ...ALL, source: "withdrawal" })).history.total, 2);
    assert.equal((await board({ ...ALL, person: "none" })).history.total, 0);
  });
});

describe("what is refused", () => {
  test("more than the sender holds of that cash, somebody else's cash, no person, the same person, someone who has left", async () => {
    assert.match(msg(await give(actor(pritesh), pot(pritesh, "collection"), ankit, 3_001)), /You have only ₹3,000/);
    assert.match(msg(await give(actor(pritesh), pot(pritesh, "withdrawal"), ankit, 1)), /You have only ₹0/, "one kind of cash does not cover the other");
    assert.equal(msg(await give(actor(pritesh), pot(ankit, "withdrawal"), pritesh, 1)), "You can only use the cash that is with you.");
    assert.equal(msg(await give(actor(pritesh), pot(null, null), pritesh, 1)), "Only the accountant gives out cash that is not with a named person.");
    assert.equal(msg(await give(actor(pritesh), pot(pritesh, "collection"), null, 1)), "Choose who has the cash now.");
    assert.equal(msg(await give(actor(pritesh), pot(pritesh, "collection"), pritesh, 1)), "Choose somebody else: they already hold it.");
    await db.update(users).set({ active: false }).where(eq(users.id, outsider.id));
    assert.equal(msg(await give(actor(pritesh), pot(pritesh, "collection"), outsider, 1)), "Outsider no longer works here.");
    await db.update(users).set({ active: true }).where(eq(users.id, outsider.id));
    assert.equal(msg(await spend(actor(pritesh), pot(ankit, "withdrawal"), 1)), "You can only use the cash that is with you.");
    assert.equal(msg(await spend(actor(pritesh), null, 1)), "Choose whose cash it is.");
    assert.match(msg(await spend(boss(), pot(pritesh, "collection"), 3_001)), /Pritesh has only ₹3,000/);
    assert.equal((await row(pritesh))!.balance, 3_000 * RS);
  });

  test("the action needs the ERP, whatever the browser sends", async () => {
    setTestUser(outsider);
    const x = { date: today(), pot: pot(pritesh, "collection"), toHolder: ankit.id, amountPaise: 100, note: null, files: [] };
    const r = await erpMoneyHandover(x).catch((e: Error) => ({ ok: false as const, error: e.message }));
    assert.ok(!r.ok && !/revalidate|Invariant/.test(r.error), msg(r));
    assert.equal((await row(pritesh))!.balance, 3_000 * RS, "nothing was written");
    setTestUser(null);
  });

  test("two spends at once cannot both use the same cash", async () => {
    await wipe();
    await receipt(pritesh, 1_000);
    const rs = await Promise.all([spend(actor(pritesh), pot(pritesh, "collection"), 700), give(actor(pritesh), pot(pritesh, "collection"), ankit, 700), spend(boss(), pot(pritesh, "collection"), 700)]);
    assert.equal(rs.filter((r) => r.ok).length, 1, rs.map(msg).join(" | "));
    assert.equal((await row(pritesh))!.balance, 300 * RS);
  });

  test("two people passing cash to each other at once do not lock each other out", async () => {
    await wipe();
    await receipt(pritesh, 1_000);
    await receipt(ankit, 1_000);
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? give(actor(pritesh), pot(pritesh, "collection"), ankit, 100) : give(actor(ankit), pot(ankit, "collection"), pritesh, 100))));
    assert.ok(rs.every((r) => r.ok), rs.map(msg).join(" | "));
    assert.deepEqual([(await row(pritesh))!.balance, (await row(ankit))!.balance], [1_000 * RS, 1_000 * RS]);
  });
});

describe("undoing", () => {
  test("a transfer is cancelled with a reason and the cash goes back — unless it is already spent", async () => {
    await wipe();
    await receipt(pritesh, 1_000);
    const g = await give(actor(pritesh), pot(pritesh, "collection"), ankit, 400);
    assert.ok(g.ok);
    assert.equal(msg(await M.cancelTxn(actor(pritesh), g.data.id, "x")) === "ok", false, "a reason is needed");
    assert.equal(msg(await M.cancelTxn(actor(ankit), g.data.id, "Given to the wrong person")) === "ok", false, "somebody else's row, no power");
    assert.equal(msg(await M.cancelTxn(actor(pritesh), g.data.id, "Given to the wrong person")), "ok");
    assert.deepEqual([(await row(pritesh))!.balance, (await row(ankit))?.balance ?? 0], [1_000 * RS, 0]);

    const g2 = await give(actor(pritesh), pot(pritesh, "collection"), ankit, 400);
    assert.ok(g2.ok);
    assert.equal(msg(await spend(actor(ankit), pot(ankit, "collection"), 100)), "ok");
    assert.match(msg(await M.cancelTxn(boss(), g2.data.id, "Given to the wrong person")), /Ankit has already spent or passed on part of this cash/);
    setTestUser(admin);
    const rep = await impactReport("erp-money-txn", g2.data.id);
    assert.ok(rep.ok);
    assert.ok(rep.data.blockers.some((b) => JSON.stringify(b).includes("already spent")), "the impact modal says so first");
    setTestUser(null);
  });

  test("a receipt already passed on cannot be cancelled or cut below what is left", async () => {
    await wipe();
    const r = await receipt(pritesh, 1_000);
    assert.ok(r.ok);
    await give(actor(pritesh), pot(pritesh, "collection"), ankit, 800);
    assert.match(msg(await M.cancelTxn(boss(), r.data.id, "Entered twice by mistake")), /already spent or passed on/);
    const again = { date: today(), into: "Cash in Hand", customer: null, payer: "Counter sale", mode: "Cash", reference: null, billsText: null, note: null, files: [] };
    assert.equal(msg(await M.saveReceipt(boss(), { ...again, id: r.data.id, amountPaise: 700 * RS, toHolder: pritesh.id })) === "ok", false);
    assert.equal(msg(await M.saveReceipt(boss(), { ...again, id: r.data.id, amountPaise: 900 * RS })), "ok", "a form that does not ask keeps the holder");
    assert.equal((await row(pritesh))!.balance, 100 * RS);
  });
});

describe("every way cash moves keeps the person and the source", () => {
  test("cash from before holders were recorded is its own line, and the accountant can put it in somebody's name", async () => {
    await wipe();
    await db.execute(sql`update erp_money_accounts set opening_paise = 500000 where id = 'macc_petty'`);
    const d = await board();
    assert.deepEqual([d.total.bySource.none, d.people.find((p) => !p.holderId)?.balance], [500_000, 500_000]);
    assert.equal(msg(await give(boss(), pot(null, null, "macc_petty"), pritesh, 1_000)), "ok");
    assert.equal((await row(pritesh))!.bySource.none, 1_000 * RS, "never guessed: still ‘source not recorded’");
    assert.equal((await board()).total.balance, 500_000);
    assert.equal(msg(await give(boss(), pot(null, null, "macc_petty"), pritesh, 4_001)), "Only ₹4,000 of that earlier cash, source not recorded is there.");
    await db.execute(sql`update erp_money_accounts set opening_paise = 0 where id = 'macc_petty'`);
  });

  test("banked, moved to petty cash, and paid from a chosen customer receipt or withdrawal", async () => {
    await wipe();
    await receipt(pritesh, 1_000);
    await withdraw(pritesh, 2_000);
    const t = { date: today(), mode: "Cash", reference: null, source: null, note: null, files: [] };
    assert.equal(msg(await M.saveTransfer(actor(pritesh), { ...t, from: "Cash in Hand", to: "Kotak Bank", amountPaise: 300 * RS, pot: pot(pritesh, "collection") })), "ok");
    assert.equal(msg(await M.saveTransfer(actor(pritesh), { ...t, from: "Cash in Hand", to: "Petty Cash", amountPaise: 500 * RS, pot: pot(pritesh, "withdrawal"), toHolder: ankit.id })), "ok");
    const p = (await row(pritesh))!;
    assert.deepEqual([p.bySource.collection / RS, p.bySource.withdrawal / RS, p.transferOut / RS, p.other / RS], [700, 1_500, 500, -300]);
    assert.equal((await row(ankit))!.bySource.withdrawal, 500 * RS);
    assert.equal((await board({ ...ALL, history: "transfers" })).history.total, 1, "a move between accounts that changes hands is a transfer");

    const cash = (await M.cashSources("customer"))[0].label;
    const drawn = (await M.cashSources("withdrawal"))[0].label;
    const petty = { petty: true, paidFrom: FROM_CUSTOMER_CASH, source: cash };
    assert.equal(msg(await spend(actor(pritesh), pot(pritesh, "withdrawal"), 10, petty)), "That cash is customer collection / petty cash — choose the same kind here.");
    assert.equal(msg(await spend(actor(pritesh), pot(pritesh, "collection"), 10, petty)), "ok");
    assert.equal(msg(await spend(actor(pritesh), pot(pritesh, "withdrawal"), 10, { petty: true, paidFrom: FROM_WITHDRAWAL, source: drawn })), "ok");
  });

  test("an advance leaves the giver's cash, is shown apart and in no total; what comes back goes to whoever took it", async () => {
    await wipe();
    await receipt(pritesh, 1_000);
    const a = await M.giveAdvance(boss(), { userId: ankit.id, amountPaise: 600 * RS, date: today(), purpose: "Trip", billsDueOn: null, from: "Cash in Hand", mode: "Cash", reference: null, note: null, pot: pot(pritesh, "collection") });
    assert.equal(msg(a), "ok");
    assert.ok(a.ok);
    let d = await board();
    assert.equal(d.total.balance, 400 * RS);
    assert.deepEqual([d.people.find((p) => p.holderId === ankit.id)?.advance, d.people.find((p) => p.holderId === ankit.id)?.balance], [600 * RS, 0]);
    assert.equal(msg(await M.settleAdvance(boss(), a.data.id, "Cash in Hand", null, { toHolder: null })), "Choose who has the cash now.");
    assert.equal(msg(await M.settleAdvance(boss(), a.data.id, "Cash in Hand", null, { toHolder: deepa.id })), "ok");
    d = await board();
    assert.equal(d.people.find((p) => p.holderId === deepa.id)?.bySource.collection, 600 * RS);
    assert.deepEqual([d.total.balance, d.total.received, d.total.expense], [1_000 * RS, 1_000 * RS, 0], "neither received again nor an expense");
    const [ret] = await db.select().from(erpMoneyTxns).where(eq(erpMoneyTxns.kind, "advance_return"));
    assert.equal(ret.toHolderId, deepa.id);
  });
});

describe("scrap cash", () => {
  test("cash from a scrap buyer goes into the name of whoever took it, and cannot be voided once they spent it", async () => {
    await wipe();
    await db.execute(sql`insert into erp_scrap_buyers (id, name) values ('buyer_cash', 'Mohan Scrap') on conflict do nothing`);
    const x = { date: today(), mode: "Cash", amountPaise: 900 * RS, buyerId: "buyer_cash", payer: null, reference: null, note: null, into: "Cash in Hand" };
    assert.equal(msg(await recordReceipt({ id: deepa.id, name: deepa.name, app: "erp" }, { ...x, heldBy: null })), "Choose who has the cash now.");
    const r = await recordReceipt({ id: deepa.id, name: deepa.name, app: "erp" }, { ...x, heldBy: pritesh.id });
    assert.ok(r.ok, msg(r));
    assert.equal((await row(pritesh))!.bySource.collection, 900 * RS);
    assert.equal(msg(await spend(actor(pritesh), pot(pritesh, "collection"), 100)), "ok");
    assert.match(msg(await voidReceipt({ id: deepa.id, name: deepa.name, app: "erp" }, r.data.id, "Entered twice by mistake")), /already spent or passed on/);
  });
});

describe("who sees what", () => {
  test("a person sees and moves their own cash; everybody's is the accountant's", async () => {
    await wipe();
    await receipt(pritesh, 1_000);
    await withdraw(ankit, 2_000);
    const d = await cashPeople(actor(pritesh), { ...ALL, person: ankit.id }, today());
    assert.deepEqual(d.people.map((p) => p.name), ["Pritesh"]);
    assert.equal(d.total.balance, 1_000 * RS);
    assert.ok(d.history.rows.every((r) => r.toHolderId === pritesh.id || r.fromHolderId === pritesh.id), "asking for somebody else's history gives their own");
    const mine = await M.potChoices(actor(pritesh));
    assert.ok(mine.every((p) => !p.holderId || p.holderId === pritesh.id));
    assert.equal((await M.potChoices(boss())).length, 2);
  });

  test("a period shows what moved in it and what was held before; the balance is always now", async () => {
    await wipe();
    await receipt(pritesh, 1_000, daysAgo(60));
    await spend(actor(pritesh), pot(pritesh, "collection"), 200);
    const p = (await board({ period: "7d", history: "all" })).people.find((x) => x.holderId === pritesh.id)!;
    assert.deepEqual([p.before / RS, p.received, p.expense / RS, p.balance / RS], [1_000, 0, 200, 800]);
    assert.deepEqual([...(await cashInHandOf([pritesh.id, ankit.id]))], [[pritesh.id, 800 * RS]]);
  });
});
