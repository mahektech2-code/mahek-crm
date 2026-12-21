/**
 * THE COMMON EXPENSE — entered, warned about, sent back, corrected, cancelled,
 * and seen by the right people. docs/agents/expenses.md.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, attachments, auditLog, expenseAllocations, expenseApprovals, expenseAssignments, expenseEntries, expenseSubcategories, notifications, users } from "@/db/schema";
import { cancelExpense, returnExpense, saveExpense, setExpenseRule } from "@/lib/actions/expense-entries";
import { setTestUser } from "@/lib/auth";
import type { ExpenseInput } from "@/lib/engines/expense-entries";
import { canSeeExpense, expenseDetail, expenseList } from "@/lib/services/expense-entry-service";

type Person = typeof users.$inferSelect;
let clerk: Person, boss: Person, other: Person, desk: Person;
const TRAIN = "EXP-12-04";

async function person(name: string, app: "crm" | "accounts", role: "associate" | "manager", reportsToId?: string) {
  const id = `usr_${randomUUID().slice(0, 12)}`;
  const [u] = await db.insert(users).values({ id, name, email: `${id}@test.local`, phone: `95${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, passwordHash: "x", role, initials: "XX", reportsToId }).returning();
  await db.insert(appAccess).values({ id: `aca_${id}`, userId: id, app, role });
  return u;
}
const input = (over: Partial<ExpenseInput> = {}): ExpenseInput => ({
  requestKey: randomUUID(), date: "2026-11-30", company: "melody", department: "Sales", subcategory: TRAIN, amountPaise: 123450, description: "", payee: "Railway",
  forEmployeeId: null, billNo: "", paidBy: "unpaid", reference: "", files: [], separate: false, ...over,
});
const file = async (by: Person) => {
  const id = `att_${randomUUID().slice(0, 12)}`;
  await db.insert(attachments).values({ id, filename: "ticket.jpg", storedRef: `test/${id}`, contentType: "image/jpeg", sizeBytes: 10, status: "available", uploadedById: by.id });
  return id;
};
const NOV = { from: "2026-11-01", to: "2026-11-30" };

before(async () => {
  boss = await person("Head", "crm", "manager");
  clerk = await person("Clerk", "crm", "associate", boss.id);
  other = await person("Colleague", "crm", "associate");
  desk = await person("Desk", "accounts", "manager");
});
beforeEach(async () => {
  /* The matching suite links payments to expenses: those go first. */
  await db.delete(expenseApprovals);
  await db.delete(expenseAllocations);
  await db.delete(expenseAssignments);
  await db.delete(expenseEntries);
  await db.update(expenseSubcategories).set({ billRequired: false }).where(eq(expenseSubcategories.code, TRAIN));
  setTestUser(clerk);
});
after(async () => {
  setTestUser(null);
  await db.update(expenseSubcategories).set({ departments: ["sales", "hr", "accounts", "admin"], billRequired: false, active: true }).where(eq(expenseSubcategories.code, TRAIN));
  /* The matching suite links payments to expenses: those go first. */
  await db.delete(expenseApprovals);
  await db.delete(expenseAllocations);
  await db.delete(expenseAssignments);
  await db.delete(expenseEntries);
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
});

async function made(over: Partial<ExpenseInput> = {}) {
  const r = await saveExpense(null, input(over));
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data.id;
}

test("an unpaid expense is saved once however often Save is pressed, in the month it was spent", async () => {
  const x = input();
  const twice = await Promise.all([saveExpense(null, x), saveExpense(null, x)]);
  assert.ok(twice.every((r) => r.ok), JSON.stringify(twice));
  assert.equal((await db.select().from(expenseEntries)).length, 1);
  assert.equal((await expenseList(clerk, "mine", NOV)).length, 1);
  assert.equal((await expenseList(clerk, "mine", { from: "2026-12-01", to: "2026-12-31" })).length, 0);
});

test("the same money on the same day asks first", async () => {
  await made({ billNo: "A/1" });
  const again = await saveExpense(null, input({ billNo: "a-1" }));
  assert.ok(!again.ok && again.code === "duplicate" && /EX-\d+/.test(again.error));
  await made({ billNo: "A/2" });
  await made({ billNo: "a-1", separate: true });
});

test("a category that must have a bill is refused without one, and only the uploader's own file counts", async () => {
  setTestUser(desk);
  assert.ok((await setExpenseRule(TRAIN, { departments: ["sales"], billRequired: true, descriptionRequired: false, active: true })).ok);
  setTestUser(clerk);
  assert.equal((await saveExpense(null, input())).ok, false);
  assert.equal((await saveExpense(null, input({ files: [await file(other)] }))).ok, false);
  const id = await made({ files: [await file(clerk)] });
  assert.equal((await expenseDetail(clerk, id))?.fileList.length, 1);
  /* Corrected with no new file: the bill it has is enough. */
  assert.ok((await saveExpense(id, input({ amountPaise: 99900 }))).ok);
  assert.equal((await saveExpense(null, input({ department: "Production", files: [await file(clerk)] }))).ok, false, "Production does not use it");
});

test("seen by its enterer, whoever is above them and the desk; by nobody else", async () => {
  const id = await made();
  assert.deepEqual(await Promise.all([clerk, boss, desk, other].map((u) => canSeeExpense(u, id))), [true, true, true, false]);
  assert.equal((await expenseList(boss, "team", NOV)).length, 1);
  assert.equal((await expenseList(other, "team", NOV)).length, 0);
  assert.equal(await expenseDetail(other, id), null);
});

test("sent back with a reason, corrected under the same number, and cancelled for good", async () => {
  const id = await made();
  assert.equal((await returnExpense(id, "Wrong amount")).ok, false, "the enterer cannot send it back");
  setTestUser(desk);
  assert.equal((await returnExpense(id, " ")).ok, false);
  assert.ok((await returnExpense(id, "Bill says 1,500")).ok);
  assert.equal((await saveExpense(id, input())).ok, false, "the desk cannot edit it");
  const [told] = await db.select().from(notifications).where(eq(notifications.userId, clerk.id));
  assert.match(told.body ?? "", /Bill says 1,500/);
  assert.equal(told.href, `/crm/my-expenses?open=${id}`);

  setTestUser(clerk);
  const [before_] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, id));
  assert.ok((await saveExpense(id, input({ amountPaise: 150000 }))).ok);
  const [now] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, id));
  assert.deepEqual([now.entryNo, now.status, now.statusReason, now.amountPaise], [before_.entryNo, "submitted", null, 150000]);

  assert.ok((await cancelExpense(id, "Entered by mistake")).ok);
  assert.equal((await saveExpense(id, input())).ok, false, "a cancelled one stays cancelled");
  const log = await db.select().from(auditLog).where(inArray(auditLog.entityId, [id]));
  assert.deepEqual(log.map((l) => l.action).sort(), ["expense.cancel", "expense.correct", "expense.enter", "expense.return"]);
});

test("only Accounts change what a category asks for", async () => {
  assert.equal((await setExpenseRule(TRAIN, { departments: ["sales"], billRequired: true, descriptionRequired: false, active: true })).ok, false);
});
