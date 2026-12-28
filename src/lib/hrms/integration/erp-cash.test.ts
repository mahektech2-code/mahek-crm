/**
 * Cash the ERP handed a person to spend for the company, read where HRMS
 * looks at what somebody holds (HRMS PRD §10, §11): shown beside their salary
 * advances but never in the cap or recovered from pay, listed on the exit
 * statement as a line that is shown and never deducted, and a leaver is not
 * settled while one is still open. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, erpAdvances, erpMoneyTxns, hrmsExits, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { settleBlockers } from "@/lib/hrms/engines/exit";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { advanceStanding } from "@/lib/hrms/services/advances";
import { cashHeldBy, cashTotal } from "@/lib/hrms/services/erp-cash";
import { exitDesk } from "@/lib/hrms/services/exit-desk";
import { testPhone } from "@/lib/test-phone";
import { today } from "@/lib/hrms/server";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => hrmsScreenModule("exits")!;

let hr: typeof users.$inferSelect;
let leaver: typeof employees.$inferSelect;
let other: typeof employees.$inferSelect;
let advanceId = "";

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};

async function floatFor(emp: typeof employees.$inferSelect, no: number, status: "open" | "settled", paise: number) {
  const aid = id("eadv");
  await db.insert(erpAdvances).values({ id: aid, advanceNo: no, employeeId: emp.id, employeeName: emp.name, purpose: "Site visit expenses", issuedOn: "2026-12-01", status });
  await db.insert(erpMoneyTxns).values({ id: id("etx"), txnNo: no, txnDate: "2026-12-01", kind: "advance", amountPaise: paise, advanceId: aid, status: "active" } as typeof erpMoneyTxns.$inferInsert);
  return aid;
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_exits, hrms_user_powers, erp_advances, erp_money_txns, audit_log restart identity cascade`);
  await db.execute(sql`insert into erp_money_accounts (id, name, kind, sort) values ('macc_cash', 'Cash in Hand', 'cash', 3) on conflict do nothing`);
  const base = { rowNumber: 0, officeName: "Ambernath", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", netSalaryPaise: 2000000, dateOfJoining: "2024-01-01" } as const;
  [leaver] = await db.insert(employees).values({ ...base, id: id("emp"), employeeCode: "CASH-1", name: "Cash Leaver" }).returning();
  [other] = await db.insert(employees).values({ ...base, id: id("emp"), employeeCode: "CASH-2", name: "Cash Other" }).returning();
  const [u] = await db.insert(users).values({ id: id("usr"), name: "Cash HR", email: "cash.hr@cash.test", phone: testPhone(), passwordHash: "x", role: "associate", initials: "CH" }).returning();
  hr = u;
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  await db.insert(hrmsUserPowers).values(["hr"].map((power) => ({ userId: u.id, power })));
  advanceId = await floatFor(leaver, 901, "open", 500000);
  await floatFor(leaver, 902, "settled", 300000);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("who holds company cash", () => {
  test("only an OPEN ERP advance counts, by person, for what no approved bill accounts for", async () => {
    const held = await cashHeldBy([leaver.id, other.id]);
    assert.equal(held.get(other.id), undefined);
    const mine = held.get(leaver.id) ?? [];
    assert.equal(mine.length, 1, "the settled one is not held");
    assert.equal(cashTotal(mine), 500000);
  });

  test("it is not a salary advance: the cap and the owed figure do not see it", async () => {
    const standing = await advanceStanding(leaver.id);
    assert.equal(standing?.owedPaise, 0);
    assert.equal(standing?.pendingPaise, 0);
  });
});

describe("leaving with company cash", () => {
  test("the statement shows it, and the net settlement is untouched", async () => {
    const created = await mod().forms!.new(await as(hr), { emp: "Cash Leaver · CASH-1", kind: "Resigned", noticeOn: today(), lastDay: today(), noticeDays: "30", reason: "Moving" }, []);
    assert.ok(created.ok, !created.ok ? created.error : "");
    const [exit] = await db.select().from(hrmsExits).where(eq(hrmsExits.employeeId, leaver.id));
    const r = await mod().actions!.statement(await as(hr), exit.id, { salary: "20000" });
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [after] = await db.select().from(hrmsExits).where(eq(hrmsExits.id, exit.id));
    const line = after.lines?.find((l) => l.key === "erpCash");
    assert.equal(line?.kind, "shown", "shown, never deducted");
    assert.equal(line?.paise, 500000);
    const net = (after.lines ?? []).filter((l) => l.kind === "pay").reduce((a, l) => a + l.paise, 0) - (after.lines ?? []).filter((l) => l.kind === "recover").reduce((a, l) => a + l.paise, 0);
    assert.equal(net, 2000000, "nothing came off the leaver's pay");
  });

  test("the exit checklist says it, and settling waits until the ERP has it accounted for", async () => {
    const [exit] = await db.select().from(hrmsExits).where(eq(hrmsExits.employeeId, leaver.id));
    const desk = await exitDesk(await as(hr), { open: exit.id });
    const item = desk.open?.checklist.find((c) => c.key === "erpCash");
    assert.equal(item?.state, "warn");
    assert.match(item?.sub ?? "", /not yet accounted for/);
    assert.ok(settleBlockers({ clearance: {}, lines: exit.lines, assetsOut: 0, cashOpen: [{ label: "ADV-901", paise: 500000 }] }).some((b) => /ERP cash advance ADV-901 is still open/.test(b)));
    assert.ok(!settleBlockers({ clearance: {}, lines: exit.lines, assetsOut: 0, cashOpen: [] }).some((b) => /ERP/.test(b)));
    /* Settled in the ERP, the checklist clears. */
    await db.update(erpAdvances).set({ status: "settled" }).where(eq(erpAdvances.id, advanceId));
    const after = await exitDesk(await as(hr), { open: exit.id });
    assert.equal(after.open?.checklist.find((c) => c.key === "erpCash")?.state, "done");
  });
});

describe("cash in their own name", () => {
  test("a leaver still holding cash on Petty Cash is not settled until it is handed over", async () => {
    const [u] = await db.insert(users).values({ id: id("usr"), name: "Cash Leaver", email: "cash.leaver@cash.test", phone: testPhone(), passwordHash: "x", role: "associate", initials: "CL", employeeId: leaver.id }).returning();
    const row = { txnDate: "2026-12-01", amountPaise: 70000, mode: "Cash", cashSource: "collection" } as const;
    await db.insert(erpMoneyTxns).values({ ...row, id: id("etx"), txnNo: 950, kind: "receipt", toAccountId: "macc_cash", toHolderId: u.id });
    const held = (await cashHeldBy([leaver.id])).get(leaver.id) ?? [];
    assert.deepEqual(held.map((h) => [h.kind, h.paise]), [["hand", 70000]]);
    assert.ok(settleBlockers({ clearance: {}, lines: null, assetsOut: 0, cashOpen: held }).some((b) => /₹700\.00 of company cash is still in their name/.test(b)));
    await db.insert(erpMoneyTxns).values({ ...row, id: id("etx"), txnNo: 951, kind: "handover", fromAccountId: "macc_cash", toAccountId: "macc_cash", fromHolderId: u.id, toHolderId: hr.id });
    assert.equal((await cashHeldBy([leaver.id])).get(leaver.id), undefined);
  });
});
