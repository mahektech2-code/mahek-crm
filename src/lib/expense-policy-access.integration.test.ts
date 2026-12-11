/**
 * THE HR TEAM KEEPS THE EXPENSE POLICY IN HRMS — against the database.
 *
 * Who reaches HRMS → Expense policy may write it through the same actions the
 * Admin Console uses; an HRMS manager may not, because the person chasing a
 * target must not write what the chase may cost. See
 * `lib/expense-policy-access.ts`.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, expensePolicySets, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { createPolicySet } from "@/lib/actions/expense-policy-sets";
import { mayWriteExpensePolicy } from "@/lib/expense-policy-access";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function person(name: string, hrms: "associate" | "manager" | "admin" | null, powers: string[] = []) {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${randomUUID().slice(0, 8)}@test.local`,
      phone: `98331${String(Math.floor(Math.random() * 1e5)).padStart(5, "0")}`,
      passwordHash: "x",
      role: hrms === "admin" ? "manager" : (hrms ?? "associate"),
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  if (hrms) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: hrms });
  for (const power of powers) await db.insert(hrmsUserPowers).values({ userId: u.id, power });
  return u;
}

async function as(u: typeof users.$inferSelect) {
  const [fresh] = await db.select().from(users).where(eq(users.id, u.id));
  setTestUser(fresh);
  return fresh;
}

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table expense_policy_assignments, expense_policy_set_revisions, expense_policy_sets,
      app_screen_access, app_module_access, app_access, hrms_user_powers,
      notifications, sessions, audit_log, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("the HR team writes the expense policy from HRMS", async () => {
  const hr = await as(await person("HR Head", "admin"));
  assert.equal(await mayWriteExpensePolicy(hr), true);
  const r = await createPolicySet({ name: "Senior staff" });
  assert.ok(r.ok, r.ok ? "" : r.error);
  const [row] = await db.select().from(expensePolicySets).where(eq(expensePolicySets.id, r.data.id));
  assert.equal(row?.name, "Senior staff");
});

test("an HRMS associate granted the HR or payroll power keeps it too", async () => {
  for (const power of ["hr", "payroll"]) {
    const u = await as(await person(`Clerk ${power}`, "associate", [power]));
    assert.equal(await mayWriteExpensePolicy(u), true, `the ${power} power opens it`);
  }
});

test("an HRMS manager, an ordinary associate and somebody without HRMS may not", async () => {
  for (const [name, level] of [["Team Lead", "manager"], ["Associate", "associate"], ["No HRMS", null]] as const) {
    const u = await as(await person(name, level));
    assert.equal(await mayWriteExpensePolicy(u), false, `${name} must not write the policy`);
    await assert.rejects(createPolicySet({ name: `By ${name}` }), `${name}'s save is refused`);
  }
  assert.equal((await db.select().from(expensePolicySets).where(sql`name like 'By %'`)).length, 0);
});
