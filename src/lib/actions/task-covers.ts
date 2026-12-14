"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { taskCoverPicks, taskCoverRules, taskCovers, users } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { listUserModules } from "@/lib/access";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { err, ok, okVoid, type Result } from "@/lib/result";
import { TASK_APP_LABEL, APP_TASKS_PATH, type FieldProblem, type TaskApp } from "@/lib/tasks/rules";
import { teamOf, type Viewer } from "@/lib/tasks/service";
import {
  COVER_REASON_LABEL,
  coverProblems,
  coverTarget,
  inCoverWindow,
  isOnEnd,
  overlaps,
  type CoverPick,
  type CoverReason,
  type CoverRule,
} from "@/lib/tasks/covers";
import {
  canManageCover,
  coverLog,
  coverNotice,
  coverPeople,
  coverRouting,
  coverWizardData,
  customersOf,
  endCover,
  getCover,
  rerouteCover,
  settleCover,
  spanWords,
  startCover,
  type CoverLeaveOption,
  type CoverPersonOption,
  type CoverWizardRoutine,
  type CoverWizardTask,
} from "@/lib/tasks/cover-service";
import { resolveFor } from "@/lib/tasks/audience-service";
import type { Audience } from "@/lib/tasks/audience";

/* ---------------------------------------------------------------------------
 * EVERY WRITE TO A COVER. Setting one up, changing it, ending it, calling it
 * off, and the decision a cover that ended on "ask me" waits for. Each is
 * checked here, on the server: covers belong to the My team module, and only
 * somebody above the person who is away (or with "Manage anyone's tasks")
 * may set or change theirs — and only toward people they may give tasks to.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const first = (name: string) => name.split(/\s+/)[0];
const fieldsErr = (problems: FieldProblem[]) => err(problems[0].message, "validation", problems.map((p) => ({ field: p.field, message: p.message })));

function refresh(id?: string) {
  try {
    revalidatePath("/tasks", "layout");
    for (const path of Object.values(APP_TASKS_PATH)) revalidatePath(path);
    if (id) revalidatePath(`/tasks/team/covers/${id}`);
  } catch {
    /* no request context (tests, scripts) */
  }
}

/**
 * A loader that throws leaves the popup with nothing to show. Say what failed
 * instead — the database's own words, not the query — and log the whole of it.
 */
async function caught<T>(what: string, run: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await run();
  } catch (e) {
    if (e && typeof e === "object" && "digest" in e && String((e as { digest: unknown }).digest).startsWith("NEXT_")) throw e;
    console.error(`[covers] ${what} failed:`, e);
    const cause = e instanceof Error ? ((e.cause as Error | undefined)?.message ?? e.message.split("\n")[0]) : String(e);
    return err(`Couldn't load ${what}: ${cause.slice(0, 200)}`, "conflict");
  }
}

async function holdsTeam(userId: string): Promise<boolean> {
  return (await listUserModules(userId, "tasks")).some((m) => m.key === "tasks.team");
}

/* -------------------------------------------------------------- loading */

export type CoverWizardOptions = {
  today: string;
  viewerId: string;
  /** Whom this viewer may set a cover for. */
  away: CoverPersonOption[];
  /** Whom work may go to. */
  people: CoverPersonOption[];
};

export async function loadCoverOptions(): Promise<Result<CoverWizardOptions>> {
  return caught("the people", async () => {
    const user = await requireUser();
    if (!(await holdsTeam(user.id))) return err("Covers are part of My team, which you don't hold.", "not_permitted");
    const day = await today();
    const [people, manages] = await Promise.all([coverPeople(user, day), teamOf(user, "manage")]);
    return ok({ today: day, viewerId: user.id, away: people.filter((p) => manages.has(p.id)), people });
  });
}

export type CoverPersonData = { tasks: CoverWizardTask[]; routines: CoverWizardRoutine[]; leaves: CoverLeaveOption[]; customers: { id: string; name: string }[] };

export async function loadCoverPerson(awayId: string): Promise<Result<CoverPersonData>> {
  return caught("their tasks", async () => {
    const user = await requireUser();
    if (!(await holdsTeam(user.id)) || !(await teamOf(user, "manage")).has(awayId)) return err("You can set a cover only for somebody below you.", "not_permitted");
    const d = await coverWizardData(user, awayId, await today());
    return ok({ ...d, customers: customersOf(d.tasks) });
  });
}

/** A cover's own settings, for "Change dates" and "Change who gets what". */
export type CoverDraft = CoverInputWire & { id: string; status: string; awayName: string };

export async function loadCoverDraft(id: string): Promise<Result<CoverDraft>> {
  return caught("the cover", async () => {
    const user = await requireUser();
    const c = await getCover(id);
    if (!c || !(await canManageCover(user, c))) return err("You can't change this cover.", "not_permitted");
    const routing = await coverRouting(id, c.mainCoverId);
    const [a] = await db.select({ name: users.name }).from(users).where(eq(users.id, c.awayId));
    return ok({
      id,
      status: c.status,
      awayName: a?.name ?? "",
      awayId: c.awayId,
      reason: c.reason,
      reasonNote: c.reasonNote,
      note: c.note,
      hrmsLeaveId: c.hrmsLeaveId,
      startsOn: c.startsOn,
      endsOn: c.endsOn,
      mainCoverId: c.mainCoverId,
      moveLate: c.moveLate,
      redirectNew: c.redirectNew,
      followAuto: c.followAuto,
      tellManager: c.tellManager,
      onEnd: c.onEnd,
      rules: routing.rules,
      picks: routing.picks,
    });
  });
}

/* --------------------------------------------------------------- saving */

export type CoverInputWire = {
  awayId: string;
  reason: string;
  reasonNote: string | null;
  note: string | null;
  hrmsLeaveId: string | null;
  startsOn: string;
  endsOn: string | null;
  mainCoverId: string;
  moveLate: boolean;
  redirectNew: boolean;
  followAuto: boolean;
  tellManager: boolean;
  onEnd: string;
  rules: CoverRule[];
  picks: CoverPick[];
};

/** Who this viewer may send work to, with the apps each holds. */
async function receivers(viewer: Viewer): Promise<Map<string, Set<string>>> {
  const team = await teamOf(viewer, "give");
  const ids = [viewer.id, ...team];
  const rows = await db.execute<{ id: string; app: string }>(sql`
    select u.id, a.app::text as app from users u join app_access a on a.user_id = u.id
     where u.active = true and u.id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
  const out = new Map<string, Set<string>>();
  for (const id of ids) out.set(id, new Set());
  for (const r of rows) out.get(r.id)?.add(r.app);
  return out;
}

const canOpen = (apps: Set<string> | undefined, app: string) => Boolean(apps && (apps.has("tasks") || apps.has(app)));

/**
 * Set up a cover, or change one that has not ended. Starting today, it starts
 * now: the tasks move before this returns.
 */
export async function saveCover(input: CoverInputWire & { id?: string | null }): Promise<Result<{ id: string; moved: number }>> {
  const user = await requireUser();
  if (!(await holdsTeam(user.id))) return err("Covers are part of My team, which you don't hold.", "not_permitted");
  const day = await today();
  const existing = input.id ? await getCover(input.id) : null;
  if (input.id && !existing) return err("That cover no longer exists.");
  if (existing && existing.status !== "scheduled" && existing.status !== "active") return err("This cover has ended. Set up a new one.");
  if (existing && existing.awayId !== input.awayId) return err("A cover's person can't be changed. Call this one off and set up a new one.");

  const problems = coverProblems(input, day, { editing: existing?.status === "active" });
  if (problems.length) return fieldsErr(problems);
  if (existing?.status === "active" && input.startsOn !== existing.startsOn) return err("This cover is running, so its first day can't move. Change its last day instead.", "validation", [{ field: "startsOn", message: "Already started." }]);

  const manages = await teamOf(user, "manage");
  if (!manages.has(input.awayId)) return err("You can set a cover only for somebody below you on the org chart, or with the Manage anyone's tasks permission.", "not_permitted", [{ field: "awayId", message: "Not in your team." }]);
  if (existing && !(await canManageCover(user, existing))) return err("You can't change this cover.", "not_permitted");

  const recv = await receivers(user);
  const targets = new Set([input.mainCoverId, ...input.rules.flatMap((r) => (r.toId ? [r.toId] : [])), ...input.picks.flatMap((p) => (p.toId ? [p.toId] : []))]);
  for (const t of targets) if (!recv.has(t)) return err("Work can go only to people you may give tasks to.", "not_permitted", [{ field: "mainCoverId", message: "Not in your team." }]);

  /* Every task that would move must land with somebody who can open its app. */
  const data = await coverWizardData(user, input.awayId, day);
  const routing = { mainCoverId: input.mainCoverId, rules: input.rules, picks: input.picks };
  for (const t of data.tasks) {
    if (!inCoverWindow({ startsOn: input.startsOn, endsOn: input.endsOn, moveLate: input.moveLate }, t.dueDate)) continue;
    if (!input.followAuto && t.kind === "auto") continue;
    const to = coverTarget(routing, t).toId;
    if (to && !canOpen(recv.get(to), t.app)) {
      const [p] = await db.select({ name: users.name }).from(users).where(eq(users.id, to));
      return err(`${p?.name ?? "Somebody"} can't open ${TASK_APP_LABEL[t.app as TaskApp] ?? t.app}, so they would never see “${t.title}”. Send it to somebody else, or give them the app.`, "validation", [{ field: "picks", message: "Can't see it." }]);
    }
  }

  const others = await db
    .select({ id: taskCovers.id, startsOn: taskCovers.startsOn, endsOn: taskCovers.endsOn })
    .from(taskCovers)
    .where(and(eq(taskCovers.awayId, input.awayId), inArray(taskCovers.status, ["scheduled", "active"])));
  if (others.some((o) => o.id !== input.id && overlaps(o, input))) return err("This person already has a cover on some of those days. Change that one instead.", "validation", [{ field: "startsOn", message: "Overlaps another cover." }]);

  if (input.hrmsLeaveId) {
    const [l] = await db.execute<{ status: string; mine: boolean }>(sql`
      select l.status, exists (select 1 from users u where u.id = ${input.awayId} and u.employee_id = l.employee_id) as mine
        from hrms_leave_requests l where l.id = ${input.hrmsLeaveId}`);
    if (!l || !l.mine) return err("That leave isn't this person's.", "validation", [{ field: "hrmsLeaveId", message: "Not theirs." }]);
    if (l.status !== "Approved") return err("That leave isn't approved yet. Link it once HR approves it, or set the dates by hand.", "validation", [{ field: "hrmsLeaveId", message: "Not approved." }]);
  }

  const row = {
    awayId: input.awayId,
    reason: input.reason,
    reasonNote: input.reasonNote?.trim() || null,
    note: input.note?.trim() || null,
    hrmsLeaveId: input.hrmsLeaveId || null,
    startsOn: input.startsOn,
    endsOn: input.endsOn,
    mainCoverId: input.mainCoverId,
    moveLate: input.moveLate,
    redirectNew: input.redirectNew,
    followAuto: input.followAuto,
    tellManager: input.tellManager,
    onEnd: input.onEnd,
    updatedAt: new Date(),
  };
  const id = existing?.id ?? newId("tcv");
  await db.transaction(async (tx) => {
    if (existing) await tx.update(taskCovers).set(row).where(eq(taskCovers.id, id));
    else await tx.insert(taskCovers).values({ ...row, id, createdById: user.id, status: "scheduled" });
    await tx.delete(taskCoverRules).where(eq(taskCoverRules.coverId, id));
    await tx.delete(taskCoverPicks).where(eq(taskCoverPicks.coverId, id));
    if (input.rules.length) await tx.insert(taskCoverRules).values(input.rules.map((r, i) => ({ id: newId("tcr"), coverId: id, position: i, kind: r.kind, value: r.value, toId: r.toId })));
    const picks = [...new Map(input.picks.map((p) => [`${p.refKind}:${p.refId}`, p])).values()];
    if (picks.length) await tx.insert(taskCoverPicks).values(picks.map((p) => ({ coverId: id, refKind: p.refKind, refId: p.refId, toId: p.toId })));
  });

  const [away] = await db.select({ name: users.name }).from(users).where(eq(users.id, input.awayId));
  const awayName = away?.name ?? "them";
  let moved = 0;
  if (!existing) {
    await coverLog(id, user.id, `${first(user.name)} set up the cover${input.hrmsLeaveId ? " from the approved leave" : ""} — ${COVER_REASON_LABEL[input.reason as CoverReason].toLowerCase()}, ${spanWords(input.startsOn, input.endsOn)}.`, "task_cover.created");
    if (input.startsOn <= day) moved = (await startCover(id, user.id)).moved;
    else
      await notifyEvent("tasks.cover.scheduled", {
        message: { title: `${first(awayName)}'s work will be covered`, body: `From ${spanWords(input.startsOn, input.endsOn)}, set up by ${first(user.name)}.`, href: `/tasks/team/covers/${id}` },
        to: { away: { userId: input.awayId, title: "Your work will be covered", body: `From ${spanWords(input.startsOn, input.endsOn)}, set up by ${first(user.name)}.`, href: `/tasks/team/covers/${id}` } },
        actorId: user.id,
      });
  } else {
    await coverLog(id, user.id, `${first(user.name)} changed the cover — now ${spanWords(input.startsOn, input.endsOn)}.`, "task_cover.changed");
    if (existing.status === "active") {
      if (input.endsOn && input.endsOn < day) await endCover(id, user.id, { lastDay: input.endsOn });
      else moved = (await rerouteCover(id, user.id)).moved;
    } else if (input.startsOn <= day) moved = (await startCover(id, user.id)).moved;
  }
  refresh(id);
  return ok({ id, moved }, existing ? "Cover changed" : moved ? `Cover started — ${moved} ${moved === 1 ? "task" : "tasks"} moved for ${first(awayName)}` : "Cover set up");
}

/* -------------------------------------------------------------- ending */

export async function endCoverNow(id: string, input: { lastDay: string; choice: string; note?: string | null }): Promise<Result> {
  const user = await requireUser();
  const c = await getCover(id);
  if (!c || !(await canManageCover(user, c))) return err("You can't end this cover.", "not_permitted");
  if (c.status !== "active" && c.status !== "scheduled") return err("This cover has already ended.");
  if (!isOnEnd(input.choice) || input.choice === "ask") return err("Choose what happens to the unfinished tasks.", "validation", [{ field: "choice", message: "Choose one." }]);
  const day = await today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.lastDay)) return err("Choose the last day.", "validation", [{ field: "lastDay", message: "Choose a day." }]);
  if (c.endsOn && input.lastDay > c.endsOn) return err("That is after the day it already ends. Use Change dates to make it longer.", "validation", [{ field: "lastDay", message: "Later than its end." }]);
  if (input.lastDay > day) {
    await db.update(taskCovers).set({ endsOn: input.lastDay, onEnd: input.choice, updatedAt: new Date() }).where(eq(taskCovers.id, id));
    await coverLog(id, user.id, `${first(user.name)} brought the end forward — the last day is now ${spanWords(input.lastDay, input.lastDay)}.${input.note ? ` “${input.note}”` : ""}`);
    refresh(id);
    return okVoid("The cover will end on that day");
  }
  await endCover(id, user.id, { lastDay: input.lastDay, choice: input.choice, note: input.note ?? null, cancelled: c.status === "scheduled" });
  refresh(id);
  return okVoid(c.status === "scheduled" ? "Cover called off" : "Cover ended");
}

/** Call off a cover that has not started. */
export async function cancelCover(id: string): Promise<Result> {
  const user = await requireUser();
  const c = await getCover(id);
  if (!c || !(await canManageCover(user, c))) return err("You can't change this cover.", "not_permitted");
  if (c.status !== "scheduled") return err("Only a cover that hasn't started can be called off. End this one instead.");
  await endCover(id, user.id, { cancelled: true });
  refresh(id);
  return okVoid("Cover called off");
}

/** For a cover that ended on "ask me": send what is unfinished back, or let it stay. */
export async function decideCover(id: string, choice: "back" | "keep"): Promise<Result> {
  const user = await requireUser();
  const c = await getCover(id);
  if (!c || !(await canManageCover(user, c))) return err("You can't decide this cover.", "not_permitted");
  if (c.status !== "ended" || c.settledAt) return err("Nothing is waiting on this cover.");
  const r = await settleCover(id, user.id, choice);
  await coverLog(id, user.id, `${first(user.name)} decided: ${choice === "back" ? `${r.returned} unfinished tasks went back` : `${r.kept} tasks stay with whoever has them`}.`);
  refresh(id);
  return okVoid(choice === "back" ? "Sent back" : "Kept with the cover");
}

/* ----------------------------------------------------- give a task */

export type CoverNoticeRow = { personId: string; name: string; toId: string; toName: string; endsOn: string | null; reason: string };

/** For "Give a task": of the people it would go to, who is covered on its due day — and by whom. */
export async function loadCoverNotice(input: { app: string; dueDate: string; assigneeIds?: string[]; audience?: Audience | null }): Promise<Result<CoverNoticeRow[]>> {
  const user = await requireUser();
  const day = await today();
  const ids = input.audience ? await resolveFor(user, input.app, input.audience) : (input.assigneeIds ?? []);
  const rows = await coverNotice(ids.filter((i) => i !== user.id), input.dueDate || day, input.app, day);
  return ok(rows.map((r) => ({ personId: r.personId, name: r.name, toId: r.toId, toName: r.toName, endsOn: r.endsOn, reason: COVER_REASON_LABEL[r.reason] })));
}

