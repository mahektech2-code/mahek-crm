/**
 * The performance scorecard (HRMS PRD §7), against a real database through the
 * real services: the PRD's weights per role, attendance from payroll's counts,
 * tasks from the Tasks app (on time 100, late 50, not done 0, a delay that was
 * not theirs left out), the Salesman App's imported figures for a salesman, a
 * part nothing can score dropped, results entered with evidence, publishing,
 * and an appeal HR answers in writing. Synthetic people only.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsAttendance, hrmsSalesImports, hrmsScorecardAppeals, hrmsScorecards, hrmsUserPowers, tasks, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { buildMonth, cardById, componentsOf, decideAppeal, enterResult, excludeTask, myCards, publishCard, raiseAppeal } from "@/lib/hrms/services/scorecard";
import { datesOfMonth } from "@/lib/hrms/time";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const MONTH = "2026-11";
let hr: typeof users.$inferSelect;
let olivia: { e: typeof employees.$inferSelect; u: typeof users.$inferSelect };
let sam: { e: typeof employees.$inferSelect; u: typeof users.$inferSelect };
let hari: { e: typeof employees.$inferSelect; u: typeof users.$inferSelect };
let missedTask = "";

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
async function person(name: string, code: string, department: string, position: string, powers: string[] = []) {
  const [e] = await db.insert(employees).values({ id: id("emp"), rowNumber: 0, employeeCode: code, name, officeName: "Bhandup", department, position, status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", netSalaryPaise: 2000000, dateOfJoining: "2025-01-01" }).returning();
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${code.toLowerCase()}@card.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX", employeeId: e.id }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return { e, u };
}
async function attend(employeeId: string, days: number) {
  await db.insert(hrmsAttendance).values(datesOfMonth(MONTH).slice(0, days).map((date) => ({ id: id("hatt"), employeeId, date, officeName: "Bhandup", method: "admin", checkIn: "09:00", checkOut: "19:00", officialIn: "09:00", officialOut: "18:00" })));
}
async function task(assigneeId: string, createdById: string, title: string, due: string, closedAt: string | null) {
  const tid = id("tsk");
  /* Done on a day, or still open past its due — an ordinary task is never "missed"; only a routine one is. */
  await db.insert(tasks).values(
    closedAt
      ? ({ id: tid, title, assigneeId, createdById, status: "done", dueDate: due, closedAt: new Date(closedAt), closeRemark: "ok", closedById: assigneeId } as typeof tasks.$inferInsert)
      : ({ id: tid, title, assigneeId, createdById, status: "todo", dueDate: due } as typeof tasks.$inferInsert),
  );
  return tid;
}

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_attendance, hrms_holidays, hrms_leave_requests, hrms_attendance_decisions, hrms_scorecards, hrms_scorecard_inputs, hrms_scorecard_appeals, hrms_sales_imports, tasks, hrms_user_powers, audit_log restart identity cascade`);
  hr = (await person("Card HR", "SC-HR", "Office Staff", "HR Manager", ["hr"])).u;
  olivia = await person("Olivia Office", "SC-1", "Office Staff", "Accountant");
  sam = await person("Sam Sales", "SC-2", "Sales", "Sales Executive");
  hari = await person("Hari Helper", "SC-3", "Other", "Packing Helper");
  await person("Tina Telecaller", "SC-4", "Office Staff", "Telecaller");
  await attend(olivia.e.id, 27);
  await attend(sam.e.id, 30);
  await attend(hari.e.id, 30);
  await task(olivia.u.id, hr.id, "File GST", "2026-11-05", "2026-11-04T10:00:00Z");
  await task(olivia.u.id, hr.id, "Reconcile bank", "2026-11-10", "2026-11-12T10:00:00Z");
  missedTask = await task(olivia.u.id, hr.id, "Vendor call", "2026-11-15", null);
  await db.insert(hrmsSalesImports).values({ id: id("hsim"), employeeId: sam.e.id, kind: "score", month: MONTH, sourceId: id("sp"), value: 70, detail: { activityBp: 8000 } });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("building a month", () => {
  test("only HR, and not a month that has not started", async () => {
    assert.equal((await buildMonth(await as(olivia.u), MONTH)).ok, false);
    assert.equal((await buildMonth(await as(hr), "2099-01")).ok, false);
    assert.equal((await buildMonth(await as(hr), "Nov")).ok, false);
  });

  test("each role is scored on the PRD's weights, and a telecaller has no card", async () => {
    const r = await buildMonth(await as(hr), MONTH);
    assert.ok(r.ok, !r.ok ? r.error : "");
    assert.equal(r.data.noCard, 1, "the telecaller");
    const cards = await db.select().from(hrmsScorecards);
    const of = (empId: string) => cards.find((c) => c.employeeId === empId)!;
    assert.equal(of(olivia.e.id).roleKey, "office");
    assert.equal(of(sam.e.id).roleKey, "sales");
    assert.equal(of(hari.e.id).roleKey, "attendance_only");
    assert.deepEqual(componentsOf(of(olivia.e.id)).map((k) => [k.key, k.weight]), [["attendance", 34], ["tasks", 33], ["accuracy", 33]]);
    assert.deepEqual(componentsOf(of(sam.e.id)).map((k) => [k.key, k.weight]), [["salesTarget", 60], ["attendance", 25], ["tasks", 15]]);
  });

  test("attendance, tasks, and the field app's figures come from their own sources", async () => {
    const cards = await db.select().from(hrmsScorecards);
    const o = componentsOf(cards.find((c) => c.employeeId === olivia.e.id)!);
    assert.equal(o.find((k) => k.key === "attendance")!.score, 90, "27 of 30 days");
    assert.equal(o.find((k) => k.key === "tasks")!.score, 50, "on time 100, late 50, not done 0");
    assert.equal(o.find((k) => k.key === "accuracy")!.score, null, "nobody has entered it: dropped, not zero");
    const s = componentsOf(cards.find((c) => c.employeeId === sam.e.id)!);
    assert.equal(s.find((k) => k.key === "salesTarget")!.score, 70, "the Salesman App's own final score");
    assert.equal(s.find((k) => k.key === "tasks")!.score, 80, "its tasks achievement");
    assert.equal(cards.find((c) => c.employeeId === sam.e.id)!.total, 79, "(70×60 + 100×25 + 80×15) ÷ 100");
    assert.equal(cards.find((c) => c.employeeId === hari.e.id)!.total, 100);
    assert.equal(cards.find((c) => c.employeeId === olivia.e.id)!.total, Math.round(((90 * 34 + 50 * 33) / 67) * 10) / 10, "34 and 33 restated out of 100");
  });
});

describe("what HR adds", () => {
  const oliviaCard = async () => (await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.employeeId, olivia.e.id)))[0];

  test("a result needs a figure and its evidence, and not for your own card", async () => {
    const c = await oliviaCard();
    assert.equal((await enterResult(await as(sam.u), c.id, { score: "80", evidence: "Verified" })).ok, false, "not HR");
    assert.equal((await enterResult(await as(hr), c.id, { score: "180", evidence: "Verified errors" })).ok, false);
    const bare = await enterResult(await as(hr), c.id, { score: "80", evidence: "ok" });
    assert.equal(bare.ok ? "" : bare.fieldErrors?.[0]?.field, "evidence");
    assert.ok((await enterResult(await as(hr), c.id, { score: "80", evidence: "Two verified posting errors in November, both corrected" })).ok);
    const after = componentsOf(await cardById(c.id));
    assert.equal(after.find((k) => k.key === "accuracy")!.score, 80);
    assert.match(after.find((k) => k.key === "accuracy")!.evidence, /posting errors/);
    const hariCard = (await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.employeeId, hari.e.id)))[0];
    assert.equal((await enterResult(await as(hr), hariCard.id, { score: "80", evidence: "Nothing to enter here" })).ok, false, "an attendance-only card has no such part");
  });

  test("a delay that was not theirs is left out, with its reason", async () => {
    const c = await oliviaCard();
    assert.equal((await excludeTask(await as(hr), c.id, missedTask, " ")).ok, false);
    assert.ok((await excludeTask(await as(hr), c.id, missedTask, "The vendor was unreachable; the call was reassigned")).ok);
    const after = await cardById(c.id);
    assert.equal(componentsOf(after).find((k) => k.key === "tasks")!.score, 75, "(100 + 50) ÷ 2");
    assert.equal(after.total, 81.8, "(90×34 + 75×33 + 80×33) ÷ 100");
    assert.equal((await excludeTask(await as(hr), c.id, missedTask, "again")).ok, false);
  });

  test("a rebuild keeps what HR entered and left out", async () => {
    await buildMonth(await as(hr), MONTH);
    const c = await oliviaCard();
    assert.equal(c.total, 81.8);
    assert.equal(c.excluded.length, 1);
  });
});

describe("publishing", () => {
  test("HR publishes; the person sees only their own", async () => {
    const o = (await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.employeeId, olivia.e.id)))[0];
    assert.equal((await publishCard(await as(olivia.u), o.id)).ok, false, "not HR");
    assert.ok((await publishCard(await as(hr), o.id)).ok);
    assert.equal((await publishCard(await as(hr), o.id)).ok, false, "once");
    const mine = await myCards(await as(olivia.u));
    assert.equal(mine?.cards.length, 1);
    assert.equal((await myCards(await as(sam.u)))?.cards.length, 0, "Sam's own is a draft, and Olivia's is not his to see");
  });

  test("a published card is never rebuilt, and a draft cannot change it", async () => {
    const r = await buildMonth(await as(hr), MONTH);
    assert.ok(r.ok);
    assert.equal(r.data.kept, 1);
    const o = (await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.employeeId, olivia.e.id)))[0];
    assert.equal((await enterResult(await as(hr), o.id, { score: "10", evidence: "Trying to change a published card" })).ok, false);
  });
});

describe("an appeal", () => {
  let appealId = "";
  const o = async () => (await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.employeeId, olivia.e.id)))[0];

  test("only on your own published card, a real part, in words, one open at a time", async () => {
    const card = await o();
    assert.equal((await raiseAppeal(await as(sam.u), card.id, { component: "attendance", body: "That is not my card" })).ok, false, "not theirs");
    const bare = await raiseAppeal(await as(olivia.u), card.id, { component: "attendance", body: "no" });
    assert.equal(bare.ok ? "" : bare.fieldErrors?.[0]?.field, "body");
    assert.equal((await raiseAppeal(await as(olivia.u), card.id, { component: "salesTarget", body: "That part is not on my card" })).ok, false);
    assert.ok((await raiseAppeal(await as(olivia.u), card.id, { component: "attendance", body: "Three of those days were authorised leave" })).ok);
    assert.equal((await raiseAppeal(await as(olivia.u), card.id, { component: "tasks", body: "And another thing" })).ok, false, "one open");
    [{ id: appealId }] = await db.select().from(hrmsScorecardAppeals);
  });

  test("HR answers in writing; upholding corrects the part, keeps the original and counts the version up", async () => {
    assert.equal((await decideAppeal(await as(olivia.u), appealId, { uphold: true, score: "100", note: "Self" })).ok, false, "not HR");
    assert.equal((await decideAppeal(await as(hr), appealId, { uphold: true, score: "100", note: " " })).ok, false);
    assert.equal((await decideAppeal(await as(hr), appealId, { uphold: true, score: "", note: "Right" })).ok, false, "name the figure");
    assert.ok((await decideAppeal(await as(hr), appealId, { uphold: true, score: "100", note: "The leave was authorised and had not been recorded" })).ok);
    const card = await o();
    const att = componentsOf(card).find((k) => k.key === "attendance")!;
    assert.equal(att.score, 90, "the original stays");
    assert.equal(att.corrected?.score, 100);
    assert.equal(card.version, 2);
    assert.equal(card.total, 85.2, "(100×34 + 75×33 + 80×33) ÷ 100 = 85.15, rounded half up");
    assert.equal((await db.select().from(hrmsScorecardAppeals).where(eq(hrmsScorecardAppeals.id, appealId)))[0].status, "upheld");
    assert.equal((await decideAppeal(await as(hr), appealId, { uphold: false, score: "", note: "again" })).ok, false, "answered once");
  });

  test("a later appeal that does not hold leaves the figure alone and tells them why", async () => {
    const card = await o();
    assert.ok((await raiseAppeal(await as(olivia.u), card.id, { component: "accuracy", body: "I do not think those two errors were mine" })).ok);
    const open = (await db.select().from(hrmsScorecardAppeals).where(eq(hrmsScorecardAppeals.status, "open")))[0];
    assert.ok((await decideAppeal(await as(hr), open.id, { uphold: false, score: "", note: "Both postings carry your user id in the audit log" })).ok);
    const after = await o();
    assert.equal(componentsOf(after).find((k) => k.key === "accuracy")!.score, 80);
    assert.equal(after.version, 2, "nothing changed, so no new version");
    const mine = await myCards(await as(olivia.u));
    assert.equal(mine?.appeals.length, 2);
    assert.ok(mine?.appeals.some((a) => a.response && /audit log/.test(a.response)));
  });
});
