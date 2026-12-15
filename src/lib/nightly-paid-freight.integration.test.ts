/**
 * PAID FREIGHT FROM THE ORDER SHEET RIDES THE NIGHTLY. `sheet-extra-expenses`
 * copies the sheet's Extra Expenses onto the ERP order lines (which takes them
 * off Bill to enter), and a deploy with no shell never ran it by hand. The
 * nightly runs it, guarded, so a failure there cannot cost the steps after it.
 * The job's own rules — fills a blank, never corrects one, skips a line already
 * on a transport bill — are tested in `erp/erp-logistics.test.ts`.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { runNightly } from "@/lib/jobs";

const filled = async () => Number(((await db.execute(sql`select count(*)::int as n from erp_order_details where extra_expenses_paise is not null`)) as unknown as { n: number }[])[0].n);

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
});

after(async () => {
  await db.$client.end();
});

describe("the nightly's paid-freight step", () => {
  test("runs, reports its count, and writes nothing where there is nothing to fill", async () => {
    const before = await filled();
    const results = await runNightly();
    const step = results.find((r) => r.job === "sheet-extra-expenses");
    assert.ok(step, `the nightly ran: ${results.map((r) => r.job).join(", ")}`);
    assert.match(step.detail, /^\d+ lines given the sheet's extra expense/);
    assert.equal(step.recordsAffected, (await filled()) - before, "what it reports is what it wrote");
  });

  test("a second night writes nothing more", async () => {
    await runNightly();
    const settled = await filled();
    const again = (await runNightly()).find((r) => r.job === "sheet-extra-expenses");
    assert.equal(again?.recordsAffected, 0);
    assert.equal(await filled(), settled);
  });
});
