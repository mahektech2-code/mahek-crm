/**
 * Statutory rates by version, against a real database through the real
 * handlers (HRMS PRD §8, §15): an Admin drafts, HR reviews, the Owner
 * approves — three different people — from the first of a month that no
 * approved payroll has reached; a month is worked on the version in force on
 * its first day; and the old way in, saving the setting, is closed.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsSalaries, hrmsStatutoryVersions, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { updateSetting } from "@/lib/config/store";
import { hrmsContext } from "@/lib/hrms/access";
import { payrollCfg } from "@/lib/hrms/screens/pay";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { ratesFor } from "@/lib/hrms/services/statutory";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const mod = () => hrmsScreenModule("statutory")!;

let admin: typeof users.$inferSelect; /* drafts */
let hr: typeof users.$inferSelect; /* reviews */
let owner: typeof users.$inferSelect; /* approves */
let versionId = "";

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function account(name: string, powers: string[]) {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@stat.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX" })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}

/** The form's boxes, with the PF rate and the February PT changed. */
const form = (over: Record<string, string> = {}): Record<string, string> => ({
  effective: "2027-01-01",
  reason: "Notification of 15 Dec 2026 raises the employee PF rate",
  pfRate: "13",
  pfCap: "1800",
  pfEmployerExtra: "1",
  esicEmployee: "0.75",
  esicEmployer: "3.25",
  esicCeiling: "21000",
  ptMale: "7500=0, 10000=175",
  ptFemale: "25000=0",
  ptRest: "200",
  ptFebruary: "300",
  februaryDays: "28",
  ...over,
});

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_salaries, hrms_payroll_runs, hrms_statutory_versions, hrms_user_powers, audit_log restart identity cascade`);
  admin = await account("Stat Admin", ["admin"]);
  hr = await account("Stat HR", ["hr"]);
  owner = await account("Stat Owner", ["payApprove"]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("drafting", () => {
  test("only an Admin drafts; the date must be the first of a month; a change must change something", async () => {
    assert.equal((await mod().forms!.new(await as(hr), form(), [])).ok, false, "HR does not draft");
    const midMonth = await mod().forms!.new(await as(admin), form({ effective: "2027-01-15" }), []);
    assert.equal(midMonth.ok, false);
    const same = await mod().forms!.new(await as(admin), form({ pfRate: "12" }), []);
    assert.equal(same.ok, false);
    assert.match(same.ok ? "" : same.error, /Nothing changes/);
    const bad = await mod().forms!.new(await as(admin), form({ pfRate: "x" }), []);
    assert.equal(bad.ok ? "" : bad.fieldErrors?.[0]?.field, "pfRate");
    const noReason = await mod().forms!.new(await as(admin), form({ reason: "" }), []);
    assert.equal(noReason.ok ? "" : noReason.fieldErrors?.[0]?.field, "reason");
  });

  test("a good draft is numbered and waits as a draft", async () => {
    const r = await mod().forms!.new(await as(admin), form(), []);
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [v] = await db.select().from(hrmsStatutoryVersions);
    versionId = v.id;
    assert.match(v.versionNo, /^STAT-\d{4}$/);
    assert.equal(v.status, "draft");
    assert.equal((v.values as { pfRatePercent: number }).pfRatePercent, 13);
    assert.equal((await ratesFor("2027-01")).version, null, "a draft changes nothing");
  });
});

describe("Admin drafts, HR reviews, the Owner approves", () => {
  test("it cannot be approved or reviewed out of order, or by the wrong person", async () => {
    const a = mod().actions!;
    assert.equal((await a.approve(await as(owner), versionId, {})).ok, false, "not before HR has reviewed it");
    assert.equal((await a.review(await as(hr), versionId, { note: "x" })).ok, false, "not before it is sent for review");
    assert.equal((await a.submit(await as(hr), versionId, {})).ok, false, "only its drafter sends it");
    assert.ok((await a.submit(await as(admin), versionId, {})).ok);
    assert.equal((await a.review(await as(admin), versionId, { note: "ok" })).ok, false, "the drafter never reviews");
    assert.equal((await a.review(await as(hr), versionId, { note: "" })).ok, false, "a review says what was checked");
    assert.ok((await a.review(await as(hr), versionId, { note: "Checked against the notification" })).ok);
    assert.equal((await a.approve(await as(hr), versionId, {})).ok, false, "HR does not hold the Owner’s power");
    assert.equal((await a.approve(await as(admin), versionId, {})).ok, false, "nor does the drafter approve");
  });

  test("the Owner approves, and the version is final", async () => {
    const a = mod().actions!;
    assert.ok((await a.approve(await as(owner), versionId, {})).ok);
    const [v] = await db.select().from(hrmsStatutoryVersions).where(eq(hrmsStatutoryVersions.id, versionId));
    assert.equal(v.status, "approved");
    assert.equal(v.reviewedById, hr.id);
    assert.equal(v.decidedById, owner.id);
    assert.deepEqual(v.history.map((h) => h.act), ["Drafted", "Sent for HR review", "Reviewed by HR", "Approved"]);
    assert.equal((await a.reject(await as(owner), versionId, { note: "no" })).ok, false);
    assert.equal((await a.withdraw(await as(admin), versionId, { note: "no" })).ok, false);
  });
});

describe("a month is worked on the rates in force on its first day", () => {
  test("November keeps the old rate, January takes the new one", async () => {
    assert.equal((await payrollCfg("2026-12")).pfRatePercent, 12, "before the date: the baseline");
    assert.equal((await payrollCfg("2027-01")).pfRatePercent, 13);
    assert.equal((await payrollCfg("2027-06")).pfRatePercent, 13);
    assert.equal((await ratesFor("2027-01")).version?.effectiveFrom, "2027-01-01");
    assert.equal((await payrollCfg("2027-01")).lateBands.length > 0, true, "the non-statutory part still comes from settings");
  });
});

describe("a change never reaches back into approved payroll", () => {
  test("a version cannot start on or before a month already approved", async () => {
    const [e] = await db
      .insert(employees)
      .values({ id: id("emp"), rowNumber: 0, employeeCode: "STAT-E", name: "Stat Employee", officeName: "Bhandup", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms" })
      .returning();
    await db.insert(hrmsSalaries).values({ id: id("hsal"), salaryNo: "SAL-ST", employeeId: e.id, month: "2027-03", salaryDate: "2027-03-31", daysInMonth: 31, figures: {}, inHandPaise: 0, status: "Approved" } as typeof hrmsSalaries.$inferInsert);
    const back = await mod().forms!.new(await as(admin), form({ effective: "2027-03-01", pfRate: "14" }), []);
    assert.equal(back.ok, false);
    assert.match(back.ok ? "" : (back.fieldErrors?.[0]?.message ?? back.error), /already been approved for 2027-03/);
    const forward = await mod().forms!.new(await as(admin), form({ effective: "2027-04-01", pfRate: "14" }), []);
    assert.ok(forward.ok, !forward.ok ? forward.error : "");
  });
});

describe("a rejected or sent-back change goes nowhere", () => {
  test("send back returns it to the drafter; reject ends it; neither changes a rate", async () => {
    const a = mod().actions!;
    const [pending] = await db.select().from(hrmsStatutoryVersions).where(eq(hrmsStatutoryVersions.status, "draft"));
    assert.ok((await a.submit(await as(admin), pending.id, {})).ok);
    assert.equal((await a.sendBack(await as(hr), pending.id, { note: "" })).ok, false, "say what to fix");
    assert.ok((await a.sendBack(await as(hr), pending.id, { note: "PF cap is wrong" })).ok);
    assert.equal((await db.select().from(hrmsStatutoryVersions).where(eq(hrmsStatutoryVersions.id, pending.id)))[0].status, "draft");
    assert.ok((await a.submit(await as(admin), pending.id, {})).ok);
    assert.ok((await a.review(await as(hr), pending.id, { note: "Looks right" })).ok);
    assert.ok((await a.reject(await as(owner), pending.id, { note: "Not yet notified" })).ok);
    assert.equal((await db.select().from(hrmsStatutoryVersions).where(eq(hrmsStatutoryVersions.id, pending.id)))[0].status, "rejected");
    assert.equal((await payrollCfg("2027-06")).pfRatePercent, 13, "the rejected 14 never applied");
  });
});

describe("the old way in is closed", () => {
  test("saving a statutory setting directly is refused, naming the workflow, and moves nothing", async () => {
    const r = await updateSetting("hrms.payroll.pfRatePercent", 15, admin.id);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /Statutory rates/);
    const t = await updateSetting("hrms.payroll.ptSlabs", { female: [], male: [], rest: 1, february: 1 }, admin.id);
    assert.equal(t.ok, false);
    assert.equal((await payrollCfg("2026-12")).pfRatePercent, 12, "nothing moved");
  });
});
