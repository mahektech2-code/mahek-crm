/**
 * PAID FREIGHT FROM THE ORDER SHEET, RUN FROM THE ADMIN CONSOLE. The job
 * (`sheet-extra-expenses`) used to be a command line away, and a deploy with
 * no shell has no command line. `triggerJob` takes it, with a dry run, and —
 * like every job that rewrites figures for the company — it is the platform
 * administrator's.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { triggerJob } from "@/lib/actions/crm";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function person(name: string, level: "manager" | "admin", app: "admin" | "erp") {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@jobs.test`, phone: testPhone(), passwordHash: "x", role: level, initials: name.slice(0, 2).toUpperCase() })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app, role: level });
  return u;
}

const filled = async () => Number(((await db.execute(sql`select count(*)::int as n from erp_order_details where extra_expenses_paise is not null`)) as unknown as { n: number }[])[0].n);

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("Admin Console → Jobs → Paid freight from the order sheet", () => {
  test("an administrator's dry run says what it would do and writes nothing", async () => {
    setTestUser(await person("Console Admin", "admin", "admin"));
    const before = await filled();
    const r = await triggerJob("sheet-extra-expenses", { dryRun: true });
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.data!.ran.join("\n"), /^sheet-extra-expenses: dry run — \d+ lines would get/);
    assert.equal(await filled(), before, "a dry run writes nothing");
  });

  test("the real run is the same call without the flag, and says it wrote", async () => {
    setTestUser(await person("Console Admin Two", "admin", "admin"));
    const r = await triggerJob("sheet-extra-expenses");
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.data!.ran.join("\n"), /^sheet-extra-expenses: \d+ lines given the sheet's extra expense/);
  });

  test("anybody who is not a platform administrator is refused, dry run or not", async () => {
    setTestUser(await person("ERP Manager", "manager", "erp"));
    const dry = await triggerJob("sheet-extra-expenses", { dryRun: true });
    assert.ok(!dry.ok && dry.code === "not_permitted", JSON.stringify(dry));
    const real = await triggerJob("sheet-extra-expenses");
    assert.ok(!real.ok && real.code === "not_permitted", JSON.stringify(real));
  });
});
