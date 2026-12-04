/**
 * EVERY MONTH OF EXPENSES SETTLES ON ITS OWN — against a real database.
 *
 * The real payment action, the real ledger reads, the constraint that stops a
 * payment being saved without its month, and migration 0387's own statement
 * giving older payments the months they were already shown against.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  mbosApprovals,
  mbosExpensePayoutMonths,
  mbosExpensePayouts,
  mbosExpenses,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { today as businessToday } from "@/lib/format";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { recordExpensePayout, voidExpensePayout } from "@/lib/actions/sales";
import { expenseLedgerFor, expenseLedgerTeam } from "@/lib/services/expense-ledger-service";
import { impactReport } from "@/lib/impact/registry";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = businessToday();

let admin: typeof users.$inferSelect;

async function salesman(name: string): Promise<string> {
  const userId = id("usr");
  await db.insert(users).values({ id: userId, name, passwordHash: "x", initials: "SM" });
  await db.insert(appAccess).values({ id: id("aca"), userId, app: "field" });
  return userId;
}

async function expense(
  userId: string,
  day: string,
  rupees: number,
  state: "approved" | "partially_approved" | "rejected" | "pending" = "approved",
  allowedRupees?: number,
): Promise<string> {
  const expenseId = id("exp");
  await db.insert(mbosExpenses).values({
    id: expenseId,
    userId,
    expenseDate: day,
    category: "travel",
    amountPaise: rupees * 100,
    sourceType: "manual",
  });
  await db.insert(mbosApprovals).values({
    id: id("apr"),
    type: "expense_claim",
    requestedByUserId: userId,
    subjectType: "expense",
    subjectId: expenseId,
    state,
    approvedAmountPaise: allowedRupees === undefined ? null : allowedRupees * 100,
  });
  return expenseId;
}

const pay = (userId: string, month: string, rupees: number) =>
  recordExpensePayout({ userId, month, amountPaise: rupees * 100, paidOn: TODAY, mode: "UPI" });

const monthPeriod = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return { from: `${month}-01`, to: `${month}-${new Date(Date.UTC(y!, m!, 0)).getUTCDate()}` };
};

/** [paid, owed] in rupees for one person's month, off the team ledger. */
async function figures(userId: string, month: string): Promise<[number, number]> {
  const row = (await expenseLedgerTeam(monthPeriod(month))).find((r) => r.userId === userId);
  return row ? [row.period.paidPaise / 100, row.period.duePaise / 100] : [0, 0];
}

/** The months each of a person's payments settles, as `2026-10:600`. */
async function shares(userId: string): Promise<string[]> {
  const rows = await db.execute<{ share: string }>(sql`
    select p.amount_paise / 100 || '>' || to_char(m.month, 'YYYY-MM') || ':' || m.amount_paise / 100 as share
      from mbos_expense_payout_months m
      join mbos_expense_payouts p on p.id = m.payout_id
     where p.user_id = ${userId}
     order by p.paid_on, p.recorded_at, m.month
  `);
  return rows.map((r) => r.share);
}

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against mahekone_test.");
  await db.execute(sql`truncate table audit_log, app_access, sessions, notifications, users, app_settings restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  [admin] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Admin", email: `admin-${randomUUID().slice(0, 4)}@t.local`, passwordHash: "x", role: "admin", initials: "AD" })
    .returning();
  await db.insert(appAccess).values(
    (["crm", "sales"] as const).map((app) => ({ id: id("aca"), userId: admin.id, app, role: "admin" as const })),
  );
  setTestUser(admin);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("a payment reduces only its own month: part, then the rest, then nothing more", async () => {
  const who = await salesman("Month Wise");
  await expense(who, "2031-12-30", 600);
  await expense(who, "2032-01-02", 400);
  await expense(who, "2032-01-03", 90, "rejected");
  await expense(who, "2032-01-04", 50, "pending");

  assert.ok((await pay(who, "2032-01", 150)).ok);
  assert.deepEqual(await figures(who, "2032-01"), [150, 250]);
  assert.deepEqual(await figures(who, "2031-12"), [0, 600]);

  const over = await pay(who, "2032-01", 251);
  assert.equal(over.ok, false);
  assert.match(over.ok ? "" : over.error, /Only ₹250 is owed for January 2032/);

  assert.ok((await pay(who, "2032-01", 250)).ok);
  assert.deepEqual(await figures(who, "2032-01"), [400, 0]);
  const again = await pay(who, "2032-01", 1);
  assert.equal(again.ok, false);
  assert.match(again.ok ? "" : again.error, /Nothing is owed for January 2032/);
  assert.deepEqual(await figures(who, "2031-12"), [0, 600], "the other month never moved");
  assert.equal((await pay(who, "2032-02", 1)).ok, false, "a month with no expenses takes no money");
  assert.deepEqual(await shares(who), ["150>2032-01:150", "250>2032-01:250"]);
});

test("two payments pressed at once cannot both settle the same balance", async () => {
  const who = await salesman("Double Press");
  await expense(who, "2030-05-05", 500);
  const results = await Promise.all([pay(who, "2030-05", 500), pay(who, "2030-05", 500)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.deepEqual(await figures(who, "2030-05"), [500, 0]);
});

test("voiding gives the month back, and says which month", async () => {
  const who = await salesman("Voided");
  await expense(who, "2029-03-09", 300);
  const done = await pay(who, "2029-03", 300);
  assert.ok(done.ok);
  const report = await impactReport("sales-expense-payout-void", done.ok ? done.data.id : "");
  assert.ok(report.ok);
  assert.ok(report.data.items.some((i) => /₹300(\.00)? of March 2029/.test(i.note ?? "")), JSON.stringify(report.data.items));
  const voided = await voidExpensePayout(
    { payoutId: done.ok ? done.data.id : "", reason: "Entered twice" },
    { typed: report.data.confirmWord, fingerprint: report.data.fingerprint },
  );
  assert.ok(voided.ok, voided.ok ? "" : voided.error);
  assert.deepEqual(await figures(who, "2029-03"), [0, 300]);
  const ledger = await expenseLedgerFor(who);
  assert.equal(ledger!.payouts.length, 1, "it stays on the statement");
  assert.deepEqual(ledger!.payouts[0]!.months, [{ month: "2029-03", amountPaise: 300_00 }]);
});

test("no payment can be saved without months that add up to it", async () => {
  const who = await salesman("Unassigned");
  const values = (payoutId: string) => ({ id: payoutId, userId: who, paidOn: TODAY, amountPaise: 100_00 });
  const refused = (e: unknown) => /months add up to/.test(String((e as { cause?: unknown }).cause ?? e));
  await assert.rejects(async () => {
    await db.insert(mbosExpensePayouts).values(values(id("pay")));
  }, refused);
  await assert.rejects(
    db.transaction(async (tx) => {
      const payoutId = id("pay");
      await tx.insert(mbosExpensePayouts).values(values(payoutId));
      await tx.insert(mbosExpensePayoutMonths).values({ payoutId, month: "2030-01-01", amountPaise: 99_00 });
    }),
    refused,
  );
  const left = await db.select().from(mbosExpensePayouts).where(eq(mbosExpensePayouts.userId, who));
  assert.equal(left.length, 0);
});

test("the migration gives older payments their months, exactly and only once", async () => {
  const backfill = readFileSync("drizzle/0387_expense_payout_months.sql", "utf8")
    .split("--> statement-breakpoint")
    .find((s) => s.includes("INSERT INTO mbos_expense_payout_months"))!;

  const split = await salesman("Older Split");
  await expense(split, "2025-08-10", 100);
  await expense(split, "2025-09-10", 300, "partially_approved", 200);
  await expense(split, "2025-09-11", 70, "rejected");
  const over = await salesman("Older Advance");
  await expense(over, "2025-07-01", 100);
  const none = await salesman("Older Nothing Owed");

  /* Payments as they were before months existed: saved with a placeholder to
     satisfy the constraint, which is then removed in the same transaction as
     the backfill that replaces it. */
  const old: [string, string, number, string?][] = [
    [split, "2025-10-01", 150],
    [split, "2025-10-02", 100],
    [split, "2025-10-03", 80, "void"],
    [over, "2025-11-05", 130],
    [none, "2025-12-05", 40],
  ];
  await db.transaction(async (tx) => {
    const ids: string[] = [];
    for (const [userId, paidOn, rupees, voided] of old) {
      const payoutId = id("pay");
      ids.push(payoutId);
      await tx.insert(mbosExpensePayouts).values({
        id: payoutId,
        userId,
        paidOn,
        amountPaise: rupees * 100,
        voidedAt: voided ? new Date() : null,
        voidReason: voided ? "wrong" : null,
      });
      await tx.insert(mbosExpensePayoutMonths).values({ payoutId, month: "2000-01-01", amountPaise: rupees * 100 });
    }
    await tx.execute(sql`delete from mbos_expense_payout_months where payout_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
    await tx.execute(sql.raw(backfill));
  });

  const expected = {
    split: ["150>2025-08:100", "150>2025-09:50", "100>2025-09:100", "80>2025-10:80"],
    over: ["130>2025-07:100", "130>2025-11:30"],
    none: ["40>2025-12:40"],
  };
  assert.deepEqual(await shares(split), expected.split);
  assert.deepEqual(await shares(over), expected.over);
  assert.deepEqual(await shares(none), expected.none);

  await db.execute(sql.raw(backfill));
  assert.deepEqual(await shares(split), expected.split, "a second run adds nothing");
  assert.deepEqual(await shares(over), expected.over);

  const [bad] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from mbos_expense_payouts p
     where p.amount_paise is distinct from
           (select sum(m.amount_paise) from mbos_expense_payout_months m where m.payout_id = p.id)
  `);
  assert.equal(bad!.n, 0);
});
