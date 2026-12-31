/**
 * Bonus, against a real database through the real screen: HR adds, the Owner
 * approves, accounts pays — three different people. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsBonuses, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => hrmsScreenModule("bonus")!;
let hr: typeof users.$inferSelect;
let owner: typeof users.$inferSelect;
let accts: typeof users.$inferSelect;
let emp: string;

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function account(name: string, powers: string[]) {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@bonus.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX" }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_bonuses, hrms_user_powers, audit_log restart identity cascade`);
  hr = await account("Bonus HR", ["hr"]);
  owner = await account("Bonus Owner", ["payApprove"]);
  accts = await account("Bonus Accounts", ["pay"]);
  emp = id("emp");
  await db.insert(employees).values({ id: emp, rowNumber: 0, employeeCode: "BN-1", name: "Steady Staff", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("HR adds, the Owner approves, accounts pays", async () => {
  const form = { employee: emp, amount: "5,000", bonusOn: "2026-11-01", reason: "Good quarter" };
  assert.equal((await mod().forms!.new(await as(accts), form, [])).ok, false, "only HR adds");
  assert.equal((await mod().forms!.new(await as(hr), { ...form, amount: "0" }, [])).ok, false);
  assert.ok((await mod().forms!.new(await as(hr), form, [])).ok);
  const [b] = await db.select().from(hrmsBonuses);
  assert.equal(b.amountPaise, 500000);

  const pay = { utr: "HDFC1", paidOn: "2026-11-02" };
  assert.equal((await mod().actions!.pay(await as(accts), b.id, pay)).ok, false, "not before approval");
  assert.equal((await mod().actions!.approve(await as(hr), b.id, {})).ok, false, "HR has no Owner power");
  assert.ok((await mod().actions!.approve(await as(owner), b.id, {})).ok);
  assert.ok((await mod().actions!.pay(await as(accts), b.id, pay)).ok);
  const [paid] = await db.select().from(hrmsBonuses);
  assert.equal(paid.status, "paid");
  assert.equal((await mod().actions!.cancel(await as(hr), b.id, {})).ok, false, "a paid bonus is final");
});
