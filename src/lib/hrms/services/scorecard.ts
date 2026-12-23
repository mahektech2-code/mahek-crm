import "server-only";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsSalesImports, hrmsScorecardAppeals, hrmsScorecardInputs, hrmsScorecards, tasks, users, type HrmsScorecard } from "@/db/schema";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import { has, type HrmsContext } from "../access";
import {
  MANUAL,
  appealRefusal,
  attendanceScore,
  componentsFor,
  decisionRefusal,
  roleOf,
  taskOutcome,
  tasksScore,
  totalOf,
  WEIGHTS,
  type Component,
  type ComponentKey,
  type RoleKey,
  type TaskLine,
} from "../engines/scorecard";
import { hrmsAudit, hrmsId, today } from "../server";
import { countsFor } from "../screens/pay";
import { daysIn } from "../time";

/* ---------------------------------------------------------------------------
 * THE PERFORMANCE SCORECARD (HRMS PRD §7), wired to what each part is made of:
 *  - attendance — paid days over the days there were, as payroll counts them;
 *  - tasks — the Tasks app: on time 100, late 50, not done 0, less a delay
 *    that was not the person's, excluded with its reason;
 *  - sales target and a salesman's tasks — the Salesman App's own final figures,
 *    imported (`sales-import.ts`) and never worked out again;
 *  - accuracy and production — entered with the evidence for them, never guessed.
 * The rules are `engines/scorecard.ts`. A telecaller has no card: the PRD
 * leaves its weights open.
 * ------------------------------------------------------------------------- */

const NEEDS = "Scorecards are HR’s: it needs the HR power";
const stamp = () => new Date();
type Part = { score: number | null; source: string; evidence: string };
type Gathered = { parts: Partial<Record<ComponentKey, Part>>; lines: TaskLine[] };
type Person = { id: string; name: string; office: string | null; department: string | null; position: string | null; joined: string | null; left: string | null; status: string };

const hist = (c: HrmsScorecard, ctx: HrmsContext, act: string, note = "") => [...c.history, { at: stamp().toISOString(), by: ctx.user.name, act, note }];

function dueEnd(due: string, time: string | null): number {
  return new Date(`${due}T${time ?? "23:59"}:59+05:30`).getTime();
}

/** Everything each person's parts are made of, for one month. */
async function gather(month: string, people: Person[], excluded: Map<string, Set<string>>): Promise<Map<string, Gathered>> {
  const out = new Map<string, Gathered>();
  if (!people.length) return out;
  const from = `${month}-01`;
  const to = `${month}-${String(daysIn(month)).padStart(2, "0")}`;
  const ids = people.map((p) => p.id);
  const accounts = await db.select({ id: users.id, employeeId: users.employeeId }).from(users).where(inArray(users.employeeId, ids));
  const userOf = new Map(accounts.map((a) => [a.employeeId as string, a.id]));
  const counts = await countsFor(people.map((p) => ({ employeeId: p.id, office: p.office, month })));
  const userIds = [...userOf.values()];
  const [taskRows, scores, inputs] = await Promise.all([
    userIds.length ? db.select().from(tasks).where(and(inArray(tasks.assigneeId, userIds), gte(tasks.dueDate, from), lte(tasks.dueDate, to))) : Promise.resolve([]),
    db.select().from(hrmsSalesImports).where(and(inArray(hrmsSalesImports.employeeId, ids), eq(hrmsSalesImports.month, month), eq(hrmsSalesImports.kind, "score"))),
    db.select().from(hrmsScorecardInputs).where(and(inArray(hrmsScorecardInputs.employeeId, ids), eq(hrmsScorecardInputs.month, month))),
  ]);
  const now = Date.now();
  for (const p of people) {
    const parts: Partial<Record<ComponentKey, Part>> = {};
    const c = counts.get(`${p.id}|${month}`);
    const firstDay = p.joined && p.joined.slice(0, 7) === month ? Number(p.joined.slice(8, 10)) : 1;
    const days = daysIn(month) - firstDay + 1;
    if (c) {
      const paid = c.fullDays + c.halfDays / 2 + c.officialHolidays + c.paidLeave - c.holidaysInsideLeave;
      parts.attendance = { score: attendanceScore({ paidDays: paid, days }), source: "Attendance register, counted as payroll counts it", evidence: `${Math.round(paid * 10) / 10} paid days of ${days}` };
    }
    const uid = userOf.get(p.id);
    const lines: TaskLine[] = taskRows
      .filter((t) => t.assigneeId === uid)
      .map((t) => ({ id: t.id, title: t.title, due: t.dueDate, outcome: taskOutcome({ status: t.status, dueEnd: dueEnd(t.dueDate, t.dueTime), closedAt: t.closedAt ? t.closedAt.getTime() : null, now }) }));
    const role = roleOf(p);
    if (role === "office" || role === "production_head") {
      const t = tasksScore(lines, excluded.get(p.id) ?? new Set());
      const on = lines.filter((l) => l.outcome?.label === "On time").length;
      const late = lines.filter((l) => l.outcome?.label === "Late").length;
      const not = lines.filter((l) => l.outcome?.label === "Not done").length;
      parts.tasks = { score: t.score, source: "The Tasks app: on time 100, late 50, not done 0", evidence: t.counted ? `${t.counted} counted: ${on} on time, ${late} late, ${not} not done${t.excluded ? `; ${t.excluded} left out (not their doing)` : ""}` : "No task fell due this month" };
    }
    if (role === "sales") {
      const s = scores.find((x) => x.employeeId === p.id);
      if (s) {
        const d = s.detail as Record<string, number | null>;
        parts.salesTarget = { score: s.value, source: "The Salesman App’s own final score, imported", evidence: `${s.value} / 100 as the field app worked it out` };
        parts.tasks = { score: d.activityBp == null ? null : Math.min(100, Math.round(d.activityBp / 10) / 10), source: "The Salesman App’s tasks achieved against those asked, imported", evidence: d.activityBp == null ? "The field app has no task figure" : `${Math.round(d.activityBp / 100)}% of the tasks asked` };
      }
    }
    for (const key of MANUAL) {
      const i = inputs.find((x) => x.employeeId === p.id && x.key === key);
      if (i) parts[key] = { score: i.score, source: `Entered by ${i.enteredByName}, with the evidence`, evidence: i.evidence };
    }
    out.set(p.id, { parts, lines });
  }
  return out;
}

export type BuildReport = { month: string; built: number; refreshed: number; kept: number; noCard: number };

/** Builds the month's draft cards for everyone who has one; a published card is never touched. */
export async function buildMonth(ctx: HrmsContext, month: string): Promise<Result<BuildReport>> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  if (!/^\d{4}-\d{2}$/.test(month)) return fieldErr("month", "Enter a month like 2026-11");
  if (month > today().slice(0, 7)) return fieldErr("month", "That month has not started yet");
  const last = `${month}-${String(daysIn(month)).padStart(2, "0")}`;
  const all = await db.select({ id: employees.id, name: employees.name, office: employees.officeName, department: employees.department, position: employees.position, joined: employees.dateOfJoining, left: employees.dateOfLeaving, status: employees.status }).from(employees);
  const here = all.filter((p) => (!p.joined || p.joined <= last) && (p.status === "active" || (p.left && p.left >= `${month}-01`)) && (!p.left || p.left >= `${month}-01`));
  const withCard = here.filter((p) => roleOf(p) !== "telecaller");
  const existing = await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.month, month));
  const byEmp = new Map(existing.map((c) => [c.employeeId, c]));
  const excluded = new Map(existing.map((c) => [c.employeeId, new Set(c.excluded.map((x) => x.taskId))]));
  const g = await gather(month, withCard, excluded);
  const report: BuildReport = { month, built: 0, refreshed: 0, kept: 0, noCard: here.length - withCard.length };
  for (const p of withCard) {
    const old = byEmp.get(p.id);
    if (old?.status === "published") {
      report.kept += 1;
      continue;
    }
    const role = roleOf(p) as Exclude<RoleKey, "telecaller">;
    const comps = componentsFor(role, g.get(p.id)!.parts);
    const t = totalOf(comps);
    if (!old) {
      await db.insert(hrmsScorecards).values({ id: hrmsId("hsc"), employeeId: p.id, month, roleKey: role, components: comps as unknown as Record<string, unknown>[], total: t.total, history: [{ at: stamp().toISOString(), by: ctx.user.name, act: "Built", note: "" }] });
      report.built += 1;
    } else {
      await db.update(hrmsScorecards).set({ roleKey: role, components: comps as unknown as Record<string, unknown>[], total: t.total, builtAt: stamp(), history: hist(old, ctx, "Rebuilt") }).where(eq(hrmsScorecards.id, old.id));
      report.refreshed += 1;
    }
  }
  await hrmsAudit(ctx, "hrms.scorecard.build", "hrms_scorecards", null, null, { ...report });
  return ok(report);
}

export const cardById = async (id: string) => (await db.select().from(hrmsScorecards).where(eq(hrmsScorecards.id, id)))[0];
export const componentsOf = (c: HrmsScorecard) => c.components as unknown as Component[];

async function rebuildOne(ctx: HrmsContext, c: HrmsScorecard, act: string, note: string): Promise<void> {
  const [p] = await db.select({ id: employees.id, name: employees.name, office: employees.officeName, department: employees.department, position: employees.position, joined: employees.dateOfJoining, left: employees.dateOfLeaving, status: employees.status }).from(employees).where(eq(employees.id, c.employeeId));
  const g = await gather(c.month, [p], new Map([[c.employeeId, new Set(c.excluded.map((x) => x.taskId))]]));
  const comps = componentsFor(c.roleKey as Exclude<RoleKey, "telecaller">, g.get(c.employeeId)!.parts);
  await db.update(hrmsScorecards).set({ components: comps as unknown as Record<string, unknown>[], total: totalOf(comps).total, builtAt: stamp(), history: hist(c, ctx, act, note) }).where(eq(hrmsScorecards.id, c.id));
}

/** Accuracy or production, entered with the evidence — only for a card that scores it, and only while it is a draft. */
export async function enterResult(ctx: HrmsContext, cardId: string, x: { score: string; evidence: string }): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  const c = await cardById(cardId);
  if (!c) return err("That scorecard no longer exists.", "not_found");
  if (c.status !== "draft") return err("A published scorecard changes only through an appeal.", "rule_violation");
  const key = (WEIGHTS[c.roleKey as Exclude<RoleKey, "telecaller">] as Record<string, number | undefined>).accuracy != null ? "accuracy" : (WEIGHTS[c.roleKey as Exclude<RoleKey, "telecaller">] as Record<string, number | undefined>).production != null ? "production" : null;
  if (!key) return err("This card has no part that is entered by hand.", "rule_violation");
  const n = Number(x.score);
  if (!x.score.trim() || !Number.isFinite(n) || n < 0 || n > 100) return fieldErr("score", "A figure from 0 to 100");
  if (x.evidence.trim().length < 5) return fieldErr("evidence", "Say what the figure rests on: the verified errors, the output checked");
  if (c.employeeId === ctx.employee?.id) return err("Your own result is entered by someone else.", "not_permitted");
  await db
    .insert(hrmsScorecardInputs)
    .values({ id: hrmsId("hsci"), employeeId: c.employeeId, month: c.month, key, score: n, evidence: x.evidence.trim(), enteredById: ctx.user.id, enteredByName: ctx.user.name })
    .onConflictDoUpdate({ target: [hrmsScorecardInputs.employeeId, hrmsScorecardInputs.month, hrmsScorecardInputs.key], set: { score: n, evidence: x.evidence.trim(), enteredById: ctx.user.id, enteredByName: ctx.user.name, enteredAt: stamp() } });
  await rebuildOne(ctx, c, "Result entered", `${key} ${n}`);
  await hrmsAudit(ctx, "hrms.scorecard.enter", "hrms_scorecards", c.id, null, { key, score: n });
  return okVoid(`${key === "accuracy" ? "Accuracy" : "Production"} result saved`);
}

/** A delay that was not the person's doing: the task is left out of the month's tasks score, with the reason. */
export async function excludeTask(ctx: HrmsContext, cardId: string, taskId: string, reason: string): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  const c = await cardById(cardId);
  if (!c) return err("That scorecard no longer exists.", "not_found");
  if (c.status !== "draft") return err("A published scorecard changes only through an appeal.", "rule_violation");
  if (!reason.trim()) return fieldErr("reason", "Say why the delay was not theirs");
  if (c.excluded.some((e) => e.taskId === taskId)) return err("That task is already left out.", "rule_violation");
  const [t] = await db.select({ id: tasks.id, title: tasks.title }).from(tasks).where(eq(tasks.id, taskId));
  if (!t) return err("That task no longer exists.", "not_found");
  const next = { ...c, excluded: [...c.excluded, { taskId, title: t.title, reason: reason.trim(), by: ctx.user.name }] };
  await db.update(hrmsScorecards).set({ excluded: next.excluded }).where(eq(hrmsScorecards.id, c.id));
  await rebuildOne(ctx, next as HrmsScorecard, "Task left out", `${t.title}: ${reason.trim()}`);
  await hrmsAudit(ctx, "hrms.scorecard.exclude", "hrms_scorecards", c.id, null, { taskId, reason: reason.trim() });
  return okVoid("Left out of their tasks score");
}

/** The month's late or not-done tasks for one card, for the "leave out" choice. */
export async function dueProblems(c: HrmsScorecard): Promise<TaskLine[]> {
  const [p] = await db.select({ id: employees.id, name: employees.name, office: employees.officeName, department: employees.department, position: employees.position, joined: employees.dateOfJoining, left: employees.dateOfLeaving, status: employees.status }).from(employees).where(eq(employees.id, c.employeeId));
  if (!p) return [];
  const g = await gather(c.month, [p], new Map());
  return (g.get(c.employeeId)?.lines ?? []).filter((l) => l.outcome && l.outcome.score < 100 && !c.excluded.some((e) => e.taskId === l.id));
}

export async function publishCard(ctx: HrmsContext, id: string): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  const c = await cardById(id);
  if (!c) return err("That scorecard no longer exists.", "not_found");
  if (c.status !== "draft") return err("This scorecard is already published.", "rule_violation");
  if (c.total == null) return err("Nothing could be scored for this month yet, so there is no total to publish.", "rule_violation");
  if (c.employeeId === ctx.employee?.id) return err("Your own scorecard is published by someone else.", "not_permitted");
  const done = await db
    .update(hrmsScorecards)
    .set({ status: "published", publishedById: ctx.user.id, publishedByName: ctx.user.name, publishedAt: stamp(), history: hist(c, ctx, "Published") })
    .where(and(eq(hrmsScorecards.id, id), eq(hrmsScorecards.status, "draft")))
    .returning({ id: hrmsScorecards.id });
  if (!done.length) return err("Someone else changed this at the same time. Reload and try again.");
  await hrmsAudit(ctx, "hrms.scorecard.publish", "hrms_scorecards", id, { status: "draft" }, { status: "published", total: c.total });
  return okVoid("Published · they can read it and appeal it");
}

/* --------------------------------------------------------- the employee's side */

export async function myCards(ctx: HrmsContext) {
  const eid = ctx.employee?.id;
  if (!eid) return null;
  const cards = await db.select().from(hrmsScorecards).where(and(eq(hrmsScorecards.employeeId, eid), eq(hrmsScorecards.status, "published"))).orderBy(desc(hrmsScorecards.month));
  const appeals = cards.length ? await db.select().from(hrmsScorecardAppeals).where(inArray(hrmsScorecardAppeals.scorecardId, cards.map((c) => c.id))).orderBy(desc(hrmsScorecardAppeals.raisedAt)) : [];
  return { cards, appeals };
}

export async function raiseAppeal(ctx: HrmsContext, cardId: string, x: { component: string; body: string }): Promise<Result> {
  const eid = ctx.employee?.id;
  if (!eid) return err("Your account is not linked to an employee record. Ask HR to link it.", "not_found");
  const c = await cardById(cardId);
  if (!c || c.employeeId !== eid) return err("That scorecard is not yours.", "not_found");
  const open = await db.select({ id: hrmsScorecardAppeals.id }).from(hrmsScorecardAppeals).where(and(eq(hrmsScorecardAppeals.scorecardId, cardId), eq(hrmsScorecardAppeals.status, "open")));
  const known = componentsOf(c).some((k) => k.key === x.component);
  const why = appealRefusal({ published: c.status === "published", hasOpen: open.length > 0, body: x.body, component: known ? x.component : "" });
  if (why) return why.field === "state" ? err(why.message, "rule_violation") : fieldErr(why.field, why.message);
  const id = hrmsId("hsap");
  await db.insert(hrmsScorecardAppeals).values({ id, scorecardId: cardId, employeeId: eid, component: x.component, body: x.body.trim() });
  await hrmsAudit(ctx, "hrms.scorecard.appeal", "hrms_scorecard_appeals", id, null, { month: c.month, component: x.component });
  return okVoid("Your appeal is with HR. They will answer here.");
}

/** HR's answer. Upholding replaces that part's figure, keeps the original beside it, and counts the card's version up. */
export async function decideAppeal(ctx: HrmsContext, appealId: string, x: { uphold: boolean; score: string; note: string }): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS, "not_permitted");
  const [a] = await db.select().from(hrmsScorecardAppeals).where(eq(hrmsScorecardAppeals.id, appealId));
  if (!a) return err("That appeal no longer exists.", "not_found");
  if (a.status !== "open") return err(`This appeal is already ${a.status}.`, "rule_violation");
  if (a.employeeId === ctx.employee?.id) return err("Your own appeal is answered by someone else.", "not_permitted");
  const why = decisionRefusal(x);
  if (why) return fieldErr(why.field, why.message);
  const c = await cardById(a.scorecardId);
  if (!c) return err("That scorecard no longer exists.", "not_found");
  let components = componentsOf(c);
  if (x.uphold) {
    components = components.map((k) => (k.key === a.component ? { ...k, corrected: { score: Number(x.score), reason: x.note.trim(), by: ctx.user.name, at: stamp().toISOString() } } : k));
    await db.update(hrmsScorecards).set({ components: components as unknown as Record<string, unknown>[], total: totalOf(components).total, version: c.version + 1, history: hist(c, ctx, "Corrected after appeal", `${a.component} → ${x.score}: ${x.note.trim()}`) }).where(eq(hrmsScorecards.id, c.id));
  }
  await db.update(hrmsScorecardAppeals).set({ status: x.uphold ? "upheld" : "rejected", response: x.note.trim(), correctedScore: x.uphold ? Number(x.score) : null, decidedById: ctx.user.id, decidedByName: ctx.user.name, decidedAt: stamp() }).where(eq(hrmsScorecardAppeals.id, appealId));
  await hrmsAudit(ctx, x.uphold ? "hrms.scorecard.upheld" : "hrms.scorecard.rejected", "hrms_scorecard_appeals", appealId, null, { component: a.component, score: x.uphold ? Number(x.score) : null });
  return okVoid(x.uphold ? "Upheld · the scorecard is corrected and the original stays beside it" : "Answered · they read your reason");
}
