/**
 * Hiring through the AI connector, against a real database through the real
 * tools: who may call them, which candidates each Hire role gets, that an
 * interviewer gets their own interviews only, that nothing sensitive leaves,
 * and that nothing is written.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test`. It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  appSettings,
  hireAnswers,
  hireApplications,
  hireCandidates,
  hireDecisions,
  hireFiles,
  hireMessages,
  hireProfiles,
  hireStageExecutions,
  hireUserRoles,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { today } from "@/lib/recompute";
import { seedHireBlueprints } from "@/lib/hire/seed/seed";
import { HIRE_ROLES, type HireRole } from "@/lib/hire/roles";
import { accessSnapshot, mcpSettings } from "./access-snapshot";
import { toolAccess } from "./policy";
import type { ToolContext } from "./tool";
import { TOOLS } from "./tools";
import { HIRE_TOOLS } from "./tools/hire";

type User = typeof users.$inferSelect;
type Level = "associate" | "manager" | "admin";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const BLUEPRINT = "hbp_sales-executive_v3";
const HIRE_NAMES = ["hiring_openings", "hiring_candidates", "hiring_candidate", "hiring_interviews"];

/* Every one of these is stored on a candidate below, and none may ever appear in an answer. */
const SECRETS = [
  /* Every candidate's phone and alternate phone start with one of these. */
  "9198765000",
  "9198765999",
  "secret.candidate@example.com",
  "SECRET-HOLD-REASON",
  "SECRET-PLACE",
  "SECRET-ANSWER",
  "SECRET-AI-REASONING",
  "SECRET-MESSAGE",
  "SECRET-DECISION-REASONING",
  "SECRET-CV",
  "SECRET-PROFILE",
  "SECRET-GENDER",
  "SECRET-AGE",
  "SECRET-DNC",
  "SECRET-GRACE",
];

const people: Record<string, User> = {};

async function person(key: string, opts: { hire?: Level; role?: HireRole; userRole?: Level; other?: [string, Level] }) {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name: `Person ${key}`, email: `${key.toLowerCase()}.${randomUUID().slice(0, 6)}@test.in`, passwordHash: "x", role: opts.userRole ?? opts.hire ?? "associate", initials: "XX" })
    .returning();
  if (opts.hire) await db.insert(appAccess).values({ id: id("acc"), userId: u.id, app: "hire", role: opts.hire });
  if (opts.other) await db.insert(appAccess).values({ id: id("acc"), userId: u.id, app: opts.other[0] as "crm", role: opts.other[1] });
  if (opts.role) await db.insert(hireUserRoles).values({ userId: u.id, role: opts.role });
  people[key] = u;
  return u;
}

/** Run one tool as a person, the way the server does after `toolAccess` let it through. */
async function call(key: string, name: string, args: Record<string, unknown> = {}) {
  const user = people[key];
  setTestUser(user);
  const tool = HIRE_TOOLS.find((t) => t.name === name)!;
  const ctx = { user, userId: user.id, userName: user.name, app: "hire", held: ["hire"], level: "associate", open: {}, grantId: "test", maxRows: 200, today: await today() } as unknown as ToolContext;
  return tool.run(tool.input.parse(args), ctx);
}

type Row = Record<string, unknown>;
const rowsOf = async (key: string, args: Record<string, unknown> = {}) => ((await call(key, "hiring_candidates", args)).data as { rows: Row[] }).rows;
const names = async (key: string, args: Record<string, unknown> = {}) => (await rowsOf(key, args)).map((r) => String(r.name)).sort();
const interviews = async (key: string) => (await call(key, "hiring_interviews")).data as { booked: { rows: Row[] }; to_book: { rows: Row[] } };

let seeded = 0;

async function candidate(name: string, app: Partial<typeof hireApplications.$inferInsert>) {
  const candidateId = id("hcd");
  const n = String(++seeded).padStart(2, "0");
  await db.insert(hireCandidates).values({
    id: candidateId,
    code: `C-${name}`,
    fullName: name,
    primaryPhone: `+9198765000${n}`,
    alternatePhone: `+9198765999${n}`,
    email: "secret.candidate@example.com",
    gender: "SECRET-GENDER",
    ageBand: "SECRET-AGE",
    dncReason: "SECRET-DNC",
  });
  const appId = id("hap");
  await db.insert(hireApplications).values({ id: appId, candidateId, blueprintId: BLUEPRINT, stageKey: "app", location: "Pune", holdReason: "SECRET-HOLD-REASON", ...app });
  return { appId, candidateId };
}

async function booked(applicationId: string, stageKey: string, by: User, status = "scheduled") {
  const execId = id("hex");
  await db.insert(hireStageExecutions).values({ id: execId, applicationId, stageKey, status, scheduledAt: new Date(), scheduledMinutes: 45, place: "SECRET-PLACE", conductedById: by.id, finalScore: 77, graceReason: "SECRET-GRACE", aiReasoning: "SECRET-AI-REASONING" });
  return execId;
}

const apps: Record<string, string> = {};

describe("Hiring through the AI connector", () => {
  before(async () => {
    assert.match(process.env.DATABASE_URL ?? "", /\/mahekone_test[^/]*$/, "only ever against a test database: this truncates");
    await db.execute(sql`truncate hire_audit, hire_ai_outputs, hire_ai_tasks, hire_messages, hire_onboarding_items, hire_offers, hire_profiles, hire_documents, hire_vault, hire_files, hire_sessions, hire_rejection_proposals, hire_decisions, hire_briefing_responses, hire_answers, hire_stage_executions, hire_outcomes, hire_applications, hire_candidates, hire_user_roles, hire_blueprints cascade`);
    await db.execute(sql`truncate table mcp_people, app_module_access, app_access, sessions, users restart identity cascade`);

    for (const role of HIRE_ROLES) await person(role, { hire: "associate", role });
    await person("otherRecruiter", { hire: "associate", role: "recruiter" });
    await person("otherManager", { hire: "manager", role: "hiring_manager" });
    await person("otherInterviewer", { hire: "associate", role: "interviewer" });
    await person("noRoleAssociate", { hire: "associate" });
    await person("noRoleManager", { hire: "manager" });
    await person("noRoleHireAdmin", { hire: "admin" });
    await person("crmAdmin", { hire: "associate", userRole: "admin", other: ["crm", "admin"] });
    await person("notInHire", { role: "admin", other: ["crm", "admin"] });
    await person("crmOnly", { other: ["crm", "manager"] });
    await seedHireBlueprints(people.hr_head.id);

    const p = people;
    const theirs = { recruiterId: p.otherRecruiter.id, hiringManagerId: p.otherManager.id };
    const mine = await candidate("Mine", { recruiterId: p.recruiter.id, hiringManagerId: p.hiring_manager.id, interviewerId: p.interviewer.id });
    const other = await candidate("Other", { ...theirs, status: "on_hold" });
    const unassigned = await candidate("Unassigned", { stageKey: "l1" });
    const hired = await candidate("Hired", { ...theirs, status: "hired", hiredAt: new Date() });
    /* The interviewer is on this application, but somebody else holds the booking. */
    const shared = await candidate("Shared", { ...theirs, interviewerId: p.interviewer.id });
    Object.assign(apps, { mine: mine.appId, other: other.appId, unassigned: unassigned.appId, hired: hired.appId, shared: shared.appId });

    const execId = await booked(mine.appId, "app", p.interviewer);
    await booked(mine.appId, "earlier_round", p.otherInterviewer, "completed");
    await booked(shared.appId, "app", p.otherInterviewer);

    await db.insert(hireAnswers).values({ id: id("han"), executionId: execId, questionKey: "q1", responseText: "SECRET-ANSWER", aiReasoning: "SECRET-AI-REASONING", maxPoints: 10, aiScore: 5 });
    await db.insert(hireMessages).values({ id: id("hms"), candidateId: mine.candidateId, applicationId: mine.appId, direction: "out", channel: "email", subject: "SECRET-MESSAGE", body: "SECRET-MESSAGE" });
    await db.insert(hireDecisions).values({ id: id("hde"), applicationId: other.appId, decisionPoint: "decision_gate", decidedById: p.hr_head.id, decidedByRole: "HR Head", decision: "advance", reasoning: "SECRET-DECISION-REASONING, written out at length" });
    await db.insert(hireProfiles).values({ applicationId: mine.appId, data: { summary: "SECRET-PROFILE" } as never });
    await db.insert(hireFiles).values({ id: id("hfl"), candidateId: mine.candidateId, applicationId: mine.appId, purpose: "cv", filename: "SECRET-CV.pdf", contentType: "application/pdf", sizeBytes: 1, storedRef: "SECRET-CV" });
  });

  after(async () => {
    setTestUser(null);
    await db.execute(sql`delete from app_settings where key like 'mcp.%'`);
    await db.$client.end();
  });

  test("which candidates each Hire role gets", async () => {
    const open = ["Mine", "Other", "Shared", "Unassigned"];
    assert.deepEqual(await names("hr_head"), open);
    assert.deepEqual(await names("admin"), open);
    assert.deepEqual(await names("hr_head", { include_closed: true }), ["Hired", ...open]);
    assert.deepEqual(await names("recruiter"), ["Mine", "Unassigned"]);
    assert.deepEqual(await names("hiring_manager"), ["Mine", "Unassigned"]);
    assert.deepEqual(await names("interviewer"), ["Mine", "Shared"]);
    assert.deepEqual(await names("onboarding", { include_closed: true }), ["Hired", "Other"]);
  });

  test("a trainer and a sales head are refused all four", async () => {
    for (const role of ["trainer", "sales_head"]) {
      for (const name of HIRE_NAMES) {
        await assert.rejects(call(role, name, name === "hiring_candidate" ? { application_id: apps.mine } : {}), /does not include this screen/, `${role} ${name}`);
      }
    }
  });

  test("without a role set, no level and no other app's admin opens anything", async () => {
    for (const key of ["noRoleAssociate", "noRoleManager", "noRoleHireAdmin", "crmAdmin"]) {
      for (const name of HIRE_NAMES) {
        await assert.rejects(call(key, name, name === "hiring_candidate" ? { application_id: apps.mine } : {}), /No Hire role is set/, `${key} ${name}`);
      }
    }
    for (const name of HIRE_NAMES) {
      await assert.rejects(call("notInHire", name, name === "hiring_candidate" ? { application_id: apps.mine } : {}), /not on your account/, name);
    }
  });

  test("an application outside somebody's scope answers like one that does not exist", async () => {
    for (const [role, appId] of [["recruiter", apps.other], ["hiring_manager", apps.other], ["interviewer", apps.unassigned], ["onboarding", apps.mine]]) {
      await assert.rejects(call(role, "hiring_candidate", { application_id: appId }), /No candidate with that id/, role);
    }
    await assert.rejects(call("hr_head", "hiring_candidate", { application_id: "hap_none" }), /No candidate with that id/);
  });

  test("an interviewer gets their own interviews only, and no score, time or name of another's", async () => {
    const mine = await interviews("interviewer");
    assert.deepEqual(mine.booked.rows.map((r) => [r.name, r.mine]), [["Mine", true]]);
    assert.deepEqual(mine.to_book.rows, []);
    /* The control: somebody who may see the whole week does. */
    assert.equal((await interviews("hr_head")).booked.rows.length, 3);

    for (const r of await rowsOf("interviewer")) {
      assert.equal(r.interview_at, null);
      assert.equal(r.scores_to_review, null);
      assert.equal(r.overall_score, null);
    }
    for (const appId of [apps.mine, apps.shared]) {
      const d = (await call("interviewer", "hiring_candidate", { application_id: appId })).data as { overall_score: unknown; decisions: unknown[]; journey: Row[] };
      assert.equal(d.overall_score, null);
      assert.deepEqual(d.decisions, []);
      for (const s of d.journey) assert.deepEqual([s.score, s.by, s.on], [null, null, null]);
    }
  });

  test("no answer carries anything sensitive, for any role", async () => {
    let answers = 0;
    for (const role of ["recruiter", "interviewer", "hiring_manager", "onboarding", "hr_head", "admin"]) {
      const out = [await call(role, "hiring_openings"), await call(role, "hiring_candidates", { include_closed: true }), await call(role, "hiring_interviews")];
      for (const r of await rowsOf(role, { include_closed: true })) out.push(await call(role, "hiring_candidate", { application_id: r.application_id }));
      const text = JSON.stringify(out);
      for (const s of SECRETS) assert.ok(!text.includes(s), `${role} was sent ${s}`);
      answers += out.length;
    }
    assert.ok(answers > 30, `only ${answers} answers checked`);
  });

  test("each answer has exactly these fields: a new one is a decision, not an accident", async () => {
    const keys = (o: unknown) => Object.keys(o as Row).sort();
    const list = (o: unknown) => (o as { rows: unknown[] }).rows[0];

    assert.deepEqual(keys(list((await call("hr_head", "hiring_openings")).data)), ["family", "locations", "title", "version"]);
    assert.deepEqual(keys((await rowsOf("hr_head"))[0]), ["application_id", "applied_on", "code", "hours_in_stage", "interview_at", "interviewer", "job", "location", "name", "overall_score", "past_time_limit", "recruiter", "scores_to_review", "stage", "status"]);
    const one = (await call("hr_head", "hiring_candidate", { application_id: apps.other })).data as { journey: unknown[]; decisions: unknown[]; people: unknown };
    assert.deepEqual(keys(one), ["application_id", "code", "decisions", "do_not_contact", "job", "journey", "location", "name", "overall_score", "people", "stage", "status"]);
    assert.deepEqual(keys(one.journey[0]), ["by", "on", "outcome", "score", "stage", "state", "type"]);
    assert.deepEqual(keys(one.decisions[0]), ["by", "decision", "on", "point"]);
    assert.deepEqual(keys(one.people), ["hiringManager", "interviewer", "recruiter"]);
    const week = await interviews("hr_head");
    assert.deepEqual(keys(week.booked.rows[0]), ["application_id", "at", "interviewer", "job", "mine", "minutes", "name", "stage", "status"]);
    assert.deepEqual(keys(week.to_book.rows[0]), ["application_id", "job", "location", "name", "stage", "waiting_hours"]);
  });

  test("strictly read-only", async () => {
    assert.ok(HIRE_TOOLS.every((t) => !t.write && !t.preview && !t.destructive));
    const state = async () =>
      (await db.execute(sql`select
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from hire_applications) as a,
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from hire_candidates) as c,
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from hire_stage_executions) as x,
        (select count(*)::text from hire_audit) as t,
        (select count(*)::text from notifications) as n`)) as unknown;
    const before = await state();
    await call("hr_head", "hiring_openings");
    await call("hr_head", "hiring_candidates", { include_closed: true });
    await call("hr_head", "hiring_candidate", { application_id: apps.mine });
    await call("hr_head", "hiring_interviews");
    assert.deepEqual(await state(), before);
  });

  test("the connector offers them to Hire alone, and changes nothing for the other apps", async () => {
    await db.insert(appSettings).values({ key: "mcp.enabled", value: true, valueType: "boolean", category: "ai", label: "mcp.enabled" }).onConflictDoUpdate({ target: appSettings.key, set: { value: true } });
    const { settings } = await mcpSettings();
    const offered = async (key: string, tools = TOOLS) => toolAccess(tools, (await accessSnapshot(people[key].id))!, "read write", settings).visible.map((v) => v.tool.name);

    const hireOnly = await offered("hr_head");
    for (const name of HIRE_NAMES) assert.ok(hireOnly.includes(name), name);

    const without = TOOLS.filter((t) => !HIRE_TOOLS.includes(t));
    assert.equal(TOOLS.length - without.length, 4);
    assert.deepEqual((await offered("crmOnly")).filter((n) => HIRE_NAMES.includes(n)), []);
    assert.deepEqual(await offered("crmOnly"), await offered("crmOnly", without));
  });
});
