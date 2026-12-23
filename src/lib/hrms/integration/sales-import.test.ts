/**
 * The field app's final scores and kilometres, imported (HRMS PRD §7, §8.3,
 * acceptance 4), against a real database: each row keeps the id of the row it
 * came from, importing again adds nothing, a leg the field app marks as
 * movement is not counted a second time, and a verified figure lapses when the
 * field app changes it. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsSalesImports, hrmsUserPowers, mbosExpenseDays, mbosTravelLegs, salesPerformance, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { importFromFieldApp, verifyKm } from "@/lib/hrms/services/sales-import";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const MONTH = "2026-11";
let hr: typeof users.$inferSelect;
let plain: typeof users.$inferSelect;
let ravi: typeof users.$inferSelect; /* the salesman */
let raviEmp: typeof employees.$inferSelect;
let day2Leg = "";

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function account(name: string, powers: string[], employeeId: string | null = null) {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@field.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX", employeeId }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}
async function leg(userId: string, dayId: string, metres: number, excluded = false) {
  const lid = id("leg");
  await db.insert(mbosTravelLegs).values({ id: lid, userId, expenseDayId: dayId, modeKey: "own_bike", chosenMetres: metres, claimExcluded: excluded, startedAt: new Date("2026-11-03T05:00:00Z"), endedAt: new Date("2026-11-03T06:00:00Z") } as typeof mbosTravelLegs.$inferInsert);
  return lid;
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_sales_imports, hrms_user_powers, mbos_travel_legs, mbos_expense_days, sales_performance, audit_log restart identity cascade`);
  [raviEmp] = await db.insert(employees).values({ id: id("emp"), rowNumber: 0, employeeCode: "FD-1", name: "Ravi Field", officeName: "Bhandup", department: "Sales", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms" }).returning();
  hr = await account("Field HR", ["hr"]);
  plain = await account("Field Plain", []);
  ravi = await account("Ravi Field", [], raviEmp.id);
  const ghost = await account("No Link Salesman", []);
  await db.insert(salesPerformance).values({ id: id("sp"), userId: ravi.id, period: MONTH, totalScoreBp: 8250 } as typeof salesPerformance.$inferInsert);
  await db.insert(salesPerformance).values({ id: id("sp"), userId: ghost.id, period: MONTH, totalScoreBp: 5000 } as typeof salesPerformance.$inferInsert);
  const d1 = id("exd");
  const d2 = id("exd");
  await db.insert(mbosExpenseDays).values([
    { id: d1, userId: ravi.id, day: `${MONTH}-03` },
    { id: d2, userId: ravi.id, day: `${MONTH}-04` },
  ] as (typeof mbosExpenseDays.$inferInsert)[]);
  await leg(ravi.id, d1, 3000);
  await leg(ravi.id, d1, 2000);
  day2Leg = await leg(ravi.id, d2, 4000);
  await leg(ravi.id, d2, 9000, true); /* movement inside a meter day: never a second claim */
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("importing", () => {
  test("only HR imports, and the month must be a month", async () => {
    assert.equal((await importFromFieldApp(await as(plain), MONTH)).ok, false);
    const bad = await importFromFieldApp(await as(hr), "November");
    assert.equal(bad.ok ? "" : bad.fieldErrors?.[0]?.field, "month");
  });

  test("a score and each day's kilometres come in, with their source ids; an unlinked account is named, not guessed", async () => {
    const r = await importFromFieldApp(await as(hr), MONTH);
    assert.ok(r.ok, !r.ok ? r.error : "");
    assert.deepEqual({ created: r.data.created, updated: r.data.updated, unchanged: r.data.unchanged }, { created: 3, updated: 0, unchanged: 0 });
    assert.deepEqual(r.data.unmatched, ["No Link Salesman"]);
    const rows = await db.select().from(hrmsSalesImports).where(eq(hrmsSalesImports.employeeId, raviEmp.id));
    const score = rows.find((x) => x.kind === "score")!;
    assert.equal(score.value, 82.5, "8,250 basis points is 82.5 out of 100");
    assert.equal(score.source, "mbos");
    const km = rows.filter((x) => x.kind === "km").sort((a, b) => a.value - b.value);
    assert.deepEqual(km.map((k) => k.value), [4, 5], "the 9 km leg marked as movement is not counted");
    assert.ok(km.every((k) => k.sourceId.startsWith("exd_")), "each keeps the id of the day it came from");
  });

  test("importing again adds nothing", async () => {
    const r = await importFromFieldApp(await as(hr), MONTH);
    assert.ok(r.ok);
    assert.deepEqual({ created: r.data.created, updated: r.data.updated, unchanged: r.data.unchanged }, { created: 0, updated: 0, unchanged: 3 });
    assert.equal((await db.select().from(hrmsSalesImports)).length, 3);
  });
});

describe("verifying the kilometres", () => {
  test("HR verifies; nobody verifies their own", async () => {
    assert.equal((await verifyKm(await as(plain), raviEmp.id, MONTH)).ok, false);
    assert.equal((await verifyKm(await as(hr), raviEmp.id, "2026-10")).ok, false, "nothing imported for that month");
    assert.ok((await verifyKm(await as(hr), raviEmp.id, MONTH)).ok);
    const km = await db.select().from(hrmsSalesImports).where(and(eq(hrmsSalesImports.employeeId, raviEmp.id), eq(hrmsSalesImports.kind, "km")));
    assert.ok(km.every((k) => k.verifiedAt && k.verifiedValue === k.value));
    await db.insert(hrmsUserPowers).values({ userId: ravi.id, power: "hr" });
    assert.equal((await verifyKm(await as(ravi), raviEmp.id, MONTH)).ok, false, "your own are verified by someone else");
    await db.delete(hrmsUserPowers).where(eq(hrmsUserPowers.userId, ravi.id));
  });

  test("a figure the field app later changes is no longer the one HR verified", async () => {
    await db.update(mbosTravelLegs).set({ chosenMetres: 6000 }).where(eq(mbosTravelLegs.id, day2Leg));
    const r = await importFromFieldApp(await as(hr), MONTH);
    assert.ok(r.ok);
    assert.deepEqual({ created: r.data.created, updated: r.data.updated, unchanged: r.data.unchanged }, { created: 0, updated: 1, unchanged: 2 });
    const km = await db.select().from(hrmsSalesImports).where(and(eq(hrmsSalesImports.employeeId, raviEmp.id), eq(hrmsSalesImports.kind, "km")));
    const changed = km.find((k) => k.value === 6)!;
    assert.equal(changed.verifiedAt, null, "the verification went with the old figure");
    assert.equal(km.filter((k) => k.verifiedAt).length, 1, "the other day stays verified");
    assert.equal((await db.select().from(hrmsSalesImports)).length, 3, "still no duplicates");
  });
});

describe("the screen", () => {
  test("it shows the score, the kilometres and where each stands", async () => {
    const m = hrmsScreenModule("salesImports")!;
    const load = await m.load(await as(hr), {});
    const row = load.rows.find((r) => r.v.name === "Ravi Field")!;
    assert.equal(row.v.score, 82.5);
    assert.equal(row.v.km, 11);
    assert.equal(row.v.state, "Changed since verified");
    assert.ok((row.actions ?? []).some((a) => a.id === "verify"));
    assert.equal((load.spec.tools ?? []).length, 1, "HR is offered the import");
    assert.equal(((await m.load(await as(plain), {})).spec.tools ?? []).length, 0, "nobody else is");
  });
});
