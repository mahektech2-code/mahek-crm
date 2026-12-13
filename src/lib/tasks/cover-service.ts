import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, taskCoverMoves, taskCovers, taskEvents, tasks, users } from "@/db/schema";
import { notifyEvent } from "@/lib/notify-event";
import { APP_TIMEZONE } from "@/lib/business-date";
import { today as todayIst } from "@/lib/recompute";
import {
  COVER_REASON_LABEL,
  coverStep,
  coverTarget,
  dayOfCover,
  endPlan,
  inCoverWindow,
  runsOn,
  type CoverOnEnd,
  type CoverOutcome,
  type CoverPick,
  type CoverReason,
  type CoverRouting,
  type CoverRuleKind,
  type CoverStatus,
  type CoverTaskFacts,
  type CoverTaskKind,
  type CoverWhy,
} from "./covers";
import { idList, teamOf, type Viewer } from "./service";

/* ---------------------------------------------------------------------------
 * COVERS — the reads, the start, the end, and the routing the rest of the
 * Tasks app asks while a cover runs.
 *
 * STARTING a cover moves every open task of the person away that falls in its
 * window to where `coverTarget` says, one `task_cover_moves` row each. While it
 * runs, three more doors route through it: a routine writing that person's
 * task for a day the cover runs, an automatic task raised for them, and a task
 * somebody gives them (`routeForPerson`). ENDING it settles every live move —
 * sent back, kept, done, or handed on — by `endPlan`. The daily sweep
 * (`syncCovers`, hourly and nightly, and on opening Tasks) starts and ends
 * covers by their dates and keeps a leave-linked one in step with its leave.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const first = (name: string) => name.split(/\s+/)[0];
type Raw = Record<string, unknown>;
const str = (v: unknown) => (v == null ? "" : String(v));
const strOrNull = (v: unknown) => (v == null ? null : String(v));
const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

export const KIND_SQL = sql`case when t.auto_rule is not null then 'auto' when t.routine_id is not null then 'routine' when t.created_by_id <> t.assignee_id then 'assigned' else 'self' end`;

/** A line of a cover's Activity: what happened, said once, in the audit log. */
export async function coverLog(coverId: string, actorId: string | null, text: string, action = "task_cover.event") {
  await db.insert(auditLog).values({ id: newId("aud"), actorId, action, entityType: "task_cover", entityId: coverId, afterState: { text } as never });
}

const dayWords = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const spanWords = (s: string, e: string | null) => (e ? (s === e ? dayWords(s) : `${dayWords(s)} – ${dayWords(e)}`) : `from ${dayWords(s)}, no end date`);

/* ------------------------------------------------------------- routing */

export type CoverRow = {
  id: string;
  awayId: string;
  createdById: string;
  reason: CoverReason;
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
  onEnd: CoverOnEnd;
  status: CoverStatus;
  startedAt: string | null;
  endedAt: string | null;
  settledAt: string | null;
  endNote: string | null;
};

function toCover(r: typeof taskCovers.$inferSelect): CoverRow {
  return {
    id: r.id,
    awayId: r.awayId,
    createdById: r.createdById,
    reason: r.reason as CoverReason,
    reasonNote: r.reasonNote,
    note: r.note,
    hrmsLeaveId: r.hrmsLeaveId,
    startsOn: r.startsOn,
    endsOn: r.endsOn,
    mainCoverId: r.mainCoverId,
    moveLate: r.moveLate,
    redirectNew: r.redirectNew,
    followAuto: r.followAuto,
    tellManager: r.tellManager,
    onEnd: r.onEnd as CoverOnEnd,
    status: r.status as CoverStatus,
    startedAt: iso(r.startedAt),
    endedAt: iso(r.endedAt),
    settledAt: iso(r.settledAt),
    endNote: r.endNote,
  };
}

export async function getCover(id: string): Promise<CoverRow | null> {
  const [r] = await db.select().from(taskCovers).where(eq(taskCovers.id, id));
  return r ? toCover(r) : null;
}

export async function coverRouting(coverId: string, mainCoverId: string): Promise<CoverRouting> {
  const [rules, picks] = await Promise.all([
    db.execute<Raw>(sql`select kind, value, to_id from task_cover_rules where cover_id = ${coverId} order by position`),
    db.execute<Raw>(sql`select ref_kind, ref_id, to_id from task_cover_picks where cover_id = ${coverId}`),
  ]);
  return {
    mainCoverId,
    rules: rules.map((r) => ({ kind: str(r.kind) as CoverRuleKind, value: str(r.value), toId: strOrNull(r.to_id) })),
    picks: picks.map((p) => ({ refKind: str(p.ref_kind) as CoverPick["refKind"], refId: str(p.ref_id), toId: strOrNull(p.to_id) })),
  };
}

/**
 * The running cover for each of these people, with its routing — what the
 * routine writer, the automatic tasks and "Give a task" ask before they put
 * work on somebody who is away.
 */
export async function liveRoutingFor(personIds?: string[]): Promise<Map<string, { cover: CoverRow; routing: CoverRouting }>> {
  const rows = await db
    .select()
    .from(taskCovers)
    .where(and(eq(taskCovers.status, "active"), personIds ? (personIds.length ? inArray(taskCovers.awayId, personIds) : sql`false`) : undefined));
  const out = new Map<string, { cover: CoverRow; routing: CoverRouting }>();
  for (const r of rows) {
    const cover = toCover(r);
    out.set(cover.awayId, { cover, routing: await coverRouting(cover.id, cover.mainCoverId) });
  }
  return out;
}

/** Where work for this person, on this day, goes while they are covered — or null to leave it with them. */
export function routeForPerson(
  live: Map<string, { cover: CoverRow; routing: CoverRouting }>,
  personId: string,
  facts: CoverTaskFacts,
  door: "routine" | "auto" | "new",
  day: string,
): { coverId: string; toId: string; why: CoverWhy } | null {
  const hit = live.get(personId);
  if (!hit) return null;
  const { cover, routing } = hit;
  if (door === "auto" && !cover.followAuto) return null;
  if (door === "new" && !cover.redirectNew) return null;
  if (!runsOn(cover, day) || !inCoverWindow(cover, facts.dueDate)) return null;
  const t = coverTarget(routing, facts);
  if (!t.toId || t.toId === personId) return null;
  return { coverId: cover.id, toId: t.toId, why: t.why === "main" ? (door === "new" ? "new" : door) : t.why };
}

/** Record that a task arrived through a cover: its move row and a line on its Activity. */
export async function recordCoverArrival(taskId: string, coverId: string, fromId: string, toId: string, why: CoverWhy, names: { from: string; to: string }) {
  await db.insert(taskCoverMoves).values({ id: newId("tcm"), coverId, taskId, fromId, toId, why }).onConflictDoNothing();
  await db.insert(taskEvents).values({ id: newId("tev"), taskId, actorId: null, kind: "cover", body: `For ${first(names.from)}, who is away — went to ${first(names.to)} under the cover.` });
}

/* --------------------------------------------------------------- start */

type CandidateTask = CoverTaskFacts & { title: string; assigneeId: string };

/** The away person's open tasks a cover could move: in its window, not mid-transfer. */
async function openTasksOf(personId: string): Promise<CandidateTask[]> {
  const rows = await db.execute<Raw>(sql`
    select t.id, t.title, t.app, t.customer_id, t.routine_id, t.due_date::text as due, t.assignee_id, ${KIND_SQL} as kind
      from tasks t
     where t.assignee_id = ${personId} and t.status <> 'done' and t.status <> 'missed'
       and not exists (select 1 from task_transfers tr where tr.task_id = t.id and tr.status = 'pending')
       and not exists (select 1 from task_cover_moves m where m.task_id = t.id and m.settled_at is null)`);
  return rows.map((r) => ({
    id: str(r.id),
    title: str(r.title),
    app: str(r.app),
    customerId: strOrNull(r.customer_id),
    routineId: strOrNull(r.routine_id),
    kind: str(r.kind) as CoverTaskKind,
    dueDate: str(r.due),
    assigneeId: str(r.assignee_id),
  }));
}

async function namesOf(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await db.execute<{ id: string; name: string }>(sql`select id, name from users where id = any(${idList([...new Set(ids)])})`);
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Start a cover: move its tasks, tell everybody. Idempotent — a cover already running is left alone. */
export async function startCover(id: string, actorId: string | null): Promise<{ moved: number }> {
  const cover = await getCover(id);
  if (!cover || cover.status !== "scheduled") return { moved: 0 };
  const claimed = await db
    .update(taskCovers)
    .set({ status: "active", startedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(taskCovers.id, id), eq(taskCovers.status, "scheduled")))
    .returning({ id: taskCovers.id });
  if (!claimed.length) return { moved: 0 };

  const routing = await coverRouting(id, cover.mainCoverId);
  const candidates = (await openTasksOf(cover.awayId)).filter((t) => inCoverWindow(cover, t.dueDate) && (cover.followAuto || t.kind !== "auto"));
  const moves = candidates
    .map((t) => ({ t, target: coverTarget(routing, t) }))
    .filter((m): m is { t: CandidateTask; target: { toId: string; why: "pick" | "rule" | "main" } } => Boolean(m.target.toId) && m.target.toId !== cover.awayId);
  const names = await namesOf([cover.awayId, ...moves.map((m) => m.target.toId)]);
  const away = names.get(cover.awayId) ?? "them";

  await db.transaction(async (tx) => {
    for (const { t, target } of moves) {
      const done = await tx
        .update(tasks)
        .set({ assigneeId: target.toId, updatedAt: new Date() })
        .where(and(eq(tasks.id, t.id), eq(tasks.assigneeId, cover.awayId), sql`${tasks.status} <> 'done' and ${tasks.status} <> 'missed'`))
        .returning({ id: tasks.id });
      if (!done.length) continue;
      await tx.insert(taskCoverMoves).values({ id: newId("tcm"), coverId: id, taskId: t.id, fromId: cover.awayId, toId: target.toId, why: target.why });
      await tx.insert(taskEvents).values({
        id: newId("tev"),
        taskId: t.id,
        actorId: null,
        kind: "cover",
        body: `Moved from ${away} to ${names.get(target.toId) ?? "the cover"} under ${first(away)}'s cover (${COVER_REASON_LABEL[cover.reason].toLowerCase()}, ${spanWords(cover.startsOn, cover.endsOn)}).`,
      });
    }
  });

  const perPerson = new Map<string, number>();
  for (const m of moves) perPerson.set(m.target.toId, (perPerson.get(m.target.toId) ?? 0) + 1);
  const span = spanWords(cover.startsOn, cover.endsOn);
  await notifyEvent("tasks.cover.started", {
    message: { title: `${first(away)}'s cover started`, body: `${moves.length} tasks went to ${perPerson.size} ${perPerson.size === 1 ? "person" : "people"}, ${span}.`, href: `/tasks/team/covers/${id}` },
    to: {
      covering: [...perPerson].map(([userId, n]) => ({
        userId,
        title: `You're covering for ${first(away)}`,
        body: `${n} of ${first(away)}'s tasks are with you, ${span}.${cover.note ? ` “${cover.note}”` : ""}`,
        href: "/tasks",
      })),
      away: { userId: cover.awayId, title: "Your tasks are covered", body: `${moves.length} tasks went to ${perPerson.size} ${perPerson.size === 1 ? "person" : "people"}, ${span}.`, href: `/tasks/team/covers/${id}` },
    },
    actorId,
  });
  await coverLog(
    id,
    actorId,
    moves.length
      ? `Cover started. ${moves.length} ${moves.length === 1 ? "task" : "tasks"} moved to ${[...perPerson.keys()].map((u) => first(names.get(u) ?? "")).join(", ")}. ${perPerson.size === 1 ? "They were" : "All of them were"} told.`
      : `Cover started. Nothing was open to move yet — anything new for ${first(away)} goes to the cover.`,
    "task_cover.started",
  );
  return { moved: moves.length };
}

/* ----------------------------------------------------------------- end */

async function liveMoves(coverId: string) {
  const rows = await db.execute<Raw>(sql`
    select m.id as move_id, m.task_id, m.from_id, m.to_id, t.status, t.assignee_id, f.active as from_active
      from task_cover_moves m join tasks t on t.id = m.task_id join users f on f.id = m.from_id
     where m.cover_id = ${coverId} and m.settled_at is null`);
  return rows.map((r) => ({ moveId: str(r.move_id), taskId: str(r.task_id), fromId: str(r.from_id), toId: str(r.to_id), status: str(r.status), assigneeId: str(r.assignee_id), fromActive: Boolean(r.from_active) }));
}

/** Settle every live move of a cover, `back` or `keep`. */
export async function settleCover(id: string, actorId: string | null, choice: "back" | "keep"): Promise<{ returned: number; kept: number; done: number }> {
  const cover = await getCover(id);
  if (!cover) return { returned: 0, kept: 0, done: 0 };
  const plan = endPlan(await liveMoves(id), choice);
  const names = await namesOf([cover.awayId]);
  const away = names.get(cover.awayId) ?? "them";
  await db.transaction(async (tx) => {
    for (const p of plan) {
      let outcome: CoverOutcome = p.outcome;
      if (p.assignTo) {
        const moved = await tx
          .update(tasks)
          .set({ assigneeId: p.assignTo, updatedAt: new Date() })
          .where(and(eq(tasks.id, p.taskId), sql`${tasks.status} <> 'done' and ${tasks.status} <> 'missed'`))
          .returning({ id: tasks.id });
        if (moved.length) {
          await tx.insert(taskEvents).values({ id: newId("tev"), taskId: p.taskId, actorId, kind: "cover", body: `Back to ${away} — the cover ended.` });
        } else outcome = "done";
      } else if (outcome === "kept") {
        await tx.insert(taskEvents).values({ id: newId("tev"), taskId: p.taskId, actorId, kind: "cover", body: `Stays here — ${first(away)}'s cover ended and its tasks were kept.` });
      }
      await tx.update(taskCoverMoves).set({ settledAt: new Date(), outcome }).where(and(eq(taskCoverMoves.id, p.moveId), isNull(taskCoverMoves.settledAt)));
    }
    await tx.update(taskCovers).set({ settledAt: new Date(), updatedAt: new Date() }).where(eq(taskCovers.id, id));
  });
  const returned = plan.filter((p) => p.outcome === "returned").length;
  const kept = plan.filter((p) => p.outcome === "kept").length;
  const done = plan.filter((p) => p.outcome === "done").length;
  return { returned, kept, done };
}

/**
 * End a cover — on its own when its last day has gone, or by hand. `ask`
 * leaves the moves live until somebody decides (the cover's page says so);
 * the automatic tasks go back to their record's person on the next sync
 * whatever was chosen, because the app that raises them decides who holds them.
 */
export async function endCover(
  id: string,
  actorId: string | null,
  opts: { lastDay?: string; choice?: "back" | "keep"; note?: string | null; cancelled?: boolean } = {},
): Promise<{ returned: number; kept: number; done: number; waiting: boolean }> {
  const cover = await getCover(id);
  if (!cover || (cover.status !== "active" && cover.status !== "scheduled")) return { returned: 0, kept: 0, done: 0, waiting: false };
  const wasScheduled = cover.status === "scheduled";
  const endsOn = opts.lastDay && (!cover.endsOn || opts.lastDay < cover.endsOn) ? (opts.lastDay < cover.startsOn ? cover.startsOn : opts.lastDay) : cover.endsOn;
  const status: CoverStatus = opts.cancelled || wasScheduled ? "cancelled" : "ended";
  const claimed = await db
    .update(taskCovers)
    .set({ status, endedAt: new Date(), endedById: actorId, endNote: opts.note?.trim() || null, endsOn, updatedAt: new Date() })
    .where(and(eq(taskCovers.id, id), inArray(taskCovers.status, ["active", "scheduled"])))
    .returning({ id: taskCovers.id });
  if (!claimed.length) return { returned: 0, kept: 0, done: 0, waiting: false };

  const names = await namesOf([cover.awayId, cover.createdById]);
  const away = names.get(cover.awayId) ?? "them";
  if (wasScheduled) {
    await coverLog(id, actorId, `Cover called off before it started.${opts.note ? ` “${opts.note}”` : ""}`, "task_cover.cancelled");
    return { returned: 0, kept: 0, done: 0, waiting: false };
  }
  const choice = opts.choice ?? (cover.onEnd === "ask" ? null : cover.onEnd);
  const people = [...new Set((await liveMoves(id)).map((m) => m.toId))];
  if (!choice) {
    await coverLog(id, actorId, `Cover ended. What happens to the unfinished tasks is waiting for a decision.`, "task_cover.ended");
    await notifyEvent("tasks.cover.decision_needed", {
      message: { title: `Decide: ${first(away)}'s covered tasks`, body: "The cover ended. Send the unfinished tasks back, or let whoever has them keep them.", href: `/tasks/team/covers/${id}`, kind: "warning" },
      to: { setter: cover.createdById },
      actorId,
    });
    return { returned: 0, kept: 0, done: 0, waiting: true };
  }
  const r = await settleCover(id, actorId, choice);
  await coverLog(
    id,
    actorId,
    `Cover ${opts.cancelled ? "called off" : actorId ? "ended early" : "ended"}. ${r.returned} unfinished ${r.returned === 1 ? "task" : "tasks"} went back to ${first(away)}${r.kept ? `, ${r.kept} kept by the cover` : ""}; ${r.done} done stay with whoever did them.${opts.note ? ` “${opts.note}”` : ""}`,
    "task_cover.ended",
  );
  await notifyEvent("tasks.cover.ended", {
    message: { title: `${first(away)}'s cover ended`, body: `${r.returned} unfinished ${r.returned === 1 ? "task" : "tasks"} went back to ${first(away)}; ${r.done} were done during the cover.`, href: `/tasks/team/covers/${id}` },
    to: {
      away: { userId: cover.awayId, title: "Welcome back — your cover ended", body: `${r.returned} ${r.returned === 1 ? "task came" : "tasks came"} back to you; ${r.done} were done while you were away.`, href: "/tasks" },
      covering: people
        .filter((p) => p !== cover.awayId)
        .map((userId) => ({ userId, title: `${first(away)}'s cover ended`, body: choice === "back" ? `What you hadn't finished went back to ${first(away)}.` : "You keep what you have of theirs.", href: "/tasks" })),
    },
    actorId,
  });
  return { ...r, waiting: false };
}

/* ---------------------------------------------------------------- sweep */

/**
 * The daily sweep: a leave-linked cover kept in step with its leave (called
 * off or ended when the leave is no longer approved, its dates following the
 * leave's), every cover started or ended by its dates, and the manager told
 * once when a covered task goes late. Idempotent; hourly, nightly, and on
 * opening Tasks.
 */
export async function syncCovers(today: string): Promise<{ started: number; ended: number; followed: number; lateTold: number }> {
  let started = 0;
  let ended = 0;
  let followed = 0;

  const linked = await db.execute<Raw>(sql`
    select c.id, c.status, c.starts_on::text as starts_on, c.ends_on::text as ends_on, l.status as leave_status, l.start_date::text as l_start, l.end_date::text as l_end
      from task_covers c left join hrms_leave_requests l on l.id = c.hrms_leave_id
     where c.hrms_leave_id is not null and c.status in ('scheduled', 'active')`);
  for (const r of linked) {
    const id = str(r.id);
    if (r.leave_status !== "Approved") {
      await endCover(id, null, { cancelled: true, choice: "back", note: "The leave it was for is no longer approved." });
      followed++;
      continue;
    }
    const set: Partial<typeof taskCovers.$inferInsert> = {};
    if (str(r.status) === "scheduled" && str(r.l_start) !== str(r.starts_on)) set.startsOn = str(r.l_start);
    if (str(r.l_end) !== str(r.ends_on)) set.endsOn = str(r.l_end) < (set.startsOn ?? str(r.starts_on)) ? (set.startsOn ?? str(r.starts_on)) : str(r.l_end);
    if (Object.keys(set).length) {
      await db.update(taskCovers).set({ ...set, updatedAt: new Date() }).where(eq(taskCovers.id, id));
      await coverLog(id, null, `HR changed the leave to ${spanWords(str(r.l_start), str(r.l_end))}. The cover moved with it.`);
      followed++;
    }
  }

  const live = await db.select().from(taskCovers).where(inArray(taskCovers.status, ["scheduled", "active"]));
  for (const row of live) {
    const step = coverStep({ status: row.status as CoverStatus, startsOn: row.startsOn, endsOn: row.endsOn }, today);
    if (step.start) {
      await startCover(row.id, null);
      started++;
    }
    if (step.end) {
      await endCover(row.id, null);
      ended++;
    }
  }

  const late = await db.execute<Raw>(sql`
    select m.id, m.cover_id, c.created_by_id, a.name as away, u.name as cover_name, t.title
      from task_cover_moves m join task_covers c on c.id = m.cover_id join tasks t on t.id = m.task_id
      join users a on a.id = c.away_id join users u on u.id = m.to_id
     where m.settled_at is null and m.late_told_at is null and c.status = 'active' and c.tell_manager
       and t.status <> 'done' and t.status <> 'missed' and t.due_date < ${today}::date`);
  if (late.length) {
    const byCover = new Map<string, Raw[]>();
    for (const r of late) byCover.set(str(r.cover_id), [...(byCover.get(str(r.cover_id)) ?? []), r]);
    /* One event per cover: each is its own news, and its own link. */
    for (const [coverId, rs] of byCover) {
      await notifyEvent("tasks.cover.task_late", {
        message: {
          title: `${rs.length} covered ${rs.length === 1 ? "task is" : "tasks are"} late`,
          body: `${first(str(rs[0].away))}'s cover: ${rs.map((r) => `“${str(r.title)}” with ${first(str(r.cover_name))}`).slice(0, 3).join(", ")}${rs.length > 3 ? "…" : ""}`,
          href: `/tasks/team/covers/${coverId}`,
          kind: "warning",
        },
        to: { setter: str(rs[0].created_by_id) },
      });
    }
    await db.update(taskCoverMoves).set({ lateToldAt: new Date() }).where(inArray(taskCoverMoves.id, late.map((r) => str(r.id))));
  }
  return { started, ended, followed, lateTold: late.length };
}

/* ---------------------------------------------------------------- reads */

/** Who a viewer may see covers of: themselves, their team, and anybody covering or covered on a cover they can see. */
async function visibleSql(viewer: Viewer) {
  const team = [...(await teamOf(viewer, "see"))];
  return sql`(c.away_id = ${viewer.id} or c.created_by_id = ${viewer.id} or c.main_cover_id = ${viewer.id}
    ${team.length ? sql`or c.away_id = any(${idList(team)})` : sql``}
    or exists (select 1 from task_cover_moves vm where vm.cover_id = c.id and vm.to_id = ${viewer.id}))`;
}

export type CoverListRow = {
  id: string;
  awayId: string;
  awayName: string;
  awayRole: string;
  coveredBy: string[];
  reason: CoverReason;
  reasonNote: string | null;
  leaveNo: string | null;
  startsOn: string;
  endsOn: string | null;
  dayN: number | null;
  dayOf: number | null;
  moved: number;
  done: number;
  open: number;
  late: number;
  routines: number;
  onEnd: CoverOnEnd;
  status: CoverStatus;
  waiting: boolean;
  endedAt: string | null;
};

export type CoverTab = "active" | "upcoming" | "ended" | "all";

const ROLE_SQL = sql`coalesce(nullif(e.position, ''), initcap(a.role::text))`;

export async function coverList(viewer: Viewer, tab: CoverTab, today: string): Promise<{ rows: CoverListRow[]; counts: Record<CoverTab, number> }> {
  const vis = await visibleSql(viewer);
  const rows = await db.execute<Raw>(sql`
    select c.id, c.away_id, a.name as away_name, ${ROLE_SQL} as away_role, c.reason, c.reason_note, l.req_no,
           c.starts_on::text as starts_on, c.ends_on::text as ends_on, c.on_end, c.status, c.ended_at, c.settled_at,
           mc.name as main_name,
           (select array_agg(distinct u.name) from task_cover_moves m join users u on u.id = m.to_id where m.cover_id = c.id) as covered_by,
           (select count(*)::int from task_cover_moves m where m.cover_id = c.id) as moved,
           (select count(*)::int from task_cover_moves m join tasks t on t.id = m.task_id where m.cover_id = c.id and (t.status = 'done' or m.outcome = 'done')) as done,
           (select count(*)::int from task_cover_moves m join tasks t on t.id = m.task_id where m.cover_id = c.id and m.settled_at is null and t.status <> 'done' and t.status <> 'missed') as open,
           (select count(*)::int from task_cover_moves m join tasks t on t.id = m.task_id where m.cover_id = c.id and m.settled_at is null and t.status <> 'done' and t.status <> 'missed' and t.due_date < ${today}::date) as late,
           (select count(distinct t.routine_id)::int from task_cover_moves m join tasks t on t.id = m.task_id where m.cover_id = c.id and t.routine_id is not null) as routines
      from task_covers c
      join users a on a.id = c.away_id
      join users mc on mc.id = c.main_cover_id
      left join employees e on e.id = a.employee_id
      left join hrms_leave_requests l on l.id = c.hrms_leave_id
     where ${vis}
     order by case c.status when 'active' then 0 when 'scheduled' then 1 else 2 end, c.starts_on desc, c.created_at desc
     limit 500`);
  const all = rows.map((r): CoverListRow & { k: CoverTab } => {
    const status = str(r.status) as CoverStatus;
    const day = status === "active" ? dayOfCover({ startsOn: str(r.starts_on), endsOn: strOrNull(r.ends_on) }, today) : null;
    const coveredBy = ((r.covered_by as string[] | null) ?? []).filter(Boolean);
    return {
      k: status === "active" ? "active" : status === "scheduled" ? "upcoming" : "ended",
      id: str(r.id),
      awayId: str(r.away_id),
      awayName: str(r.away_name),
      awayRole: str(r.away_role),
      coveredBy: coveredBy.length ? coveredBy : [str(r.main_name)],
      reason: str(r.reason) as CoverReason,
      reasonNote: strOrNull(r.reason_note),
      leaveNo: strOrNull(r.req_no),
      startsOn: str(r.starts_on),
      endsOn: strOrNull(r.ends_on),
      dayN: day?.n ?? null,
      dayOf: day?.of ?? null,
      moved: Number(r.moved),
      done: Number(r.done),
      open: Number(r.open),
      late: Number(r.late),
      routines: Number(r.routines),
      onEnd: str(r.on_end) as CoverOnEnd,
      status,
      waiting: status === "ended" && r.settled_at == null && Number(r.open) > 0,
      endedAt: iso(r.ended_at),
    };
  });
  const counts: Record<CoverTab, number> = { active: 0, upcoming: 0, ended: 0, all: all.length };
  for (const r of all) counts[r.k]++;
  return { rows: all.filter((r) => tab === "all" || r.k === tab).map((r) => ({ ...r, k: undefined })), counts };
}

export type UncoveredLeave = { leaveId: string; reqNo: string; userId: string; name: string; startsOn: string; endsOn: string; approvedOn: string | null; due: number };

/** Approved leave of somebody this viewer manages, ending today or later, starting within two weeks, with no cover — and work falling due in it. */
export async function uncoveredLeaves(viewer: Viewer, today: string): Promise<UncoveredLeave[]> {
  const team = [...(await teamOf(viewer, "manage"))];
  if (!team.length) return [];
  const rows = await db.execute<Raw>(sql`
    select l.id, l.req_no, u.id as user_id, u.name, l.start_date::text as s, l.end_date::text as e, l.approved_on::text as approved_on,
           (select count(*)::int from tasks t where t.assignee_id = u.id and t.status <> 'done' and t.status <> 'missed' and t.due_date between l.start_date and l.end_date) as due
      from hrms_leave_requests l join users u on u.employee_id = l.employee_id and u.active = true
     where l.status = 'Approved' and l.end_date >= ${today}::date and l.start_date <= ${today}::date + 14
       and u.id = any(${idList(team)})
       and not exists (select 1 from task_covers c where c.hrms_leave_id = l.id and c.status <> 'cancelled')
       and not exists (select 1 from task_covers c where c.away_id = u.id and c.status in ('scheduled','active') and c.starts_on <= l.end_date and (c.ends_on is null or c.ends_on >= l.start_date))
     order by l.start_date`);
  return rows
    .map((r) => ({ leaveId: str(r.id), reqNo: str(r.req_no), userId: str(r.user_id), name: str(r.name), startsOn: str(r.s), endsOn: str(r.e), approvedOn: strOrNull(r.approved_on), due: Number(r.due) }))
    .filter((r) => r.due > 0);
}

export type CoverFigures = { coveredNow: number; coveredNames: string[]; underCover: number; doneSince: number; startingSoon: number; startingUncovered: number; late: number; lateWith: string[] };

export async function coverFigures(viewer: Viewer, today: string, uncovered: number): Promise<CoverFigures> {
  const vis = await visibleSql(viewer);
  const [r] = await db.execute<Raw>(sql`
    select
      (select count(*)::int from task_covers c where ${vis} and c.status = 'active') as covered_now,
      (select array_agg(a.name order by a.name) from task_covers c join users a on a.id = c.away_id where ${vis} and c.status = 'active') as covered_names,
      (select count(*)::int from task_cover_moves m join task_covers c on c.id = m.cover_id join tasks t on t.id = m.task_id where ${vis} and c.status = 'active' and m.settled_at is null and t.status <> 'done' and t.status <> 'missed') as under_cover,
      (select count(*)::int from task_cover_moves m join task_covers c on c.id = m.cover_id join tasks t on t.id = m.task_id where ${vis} and c.status = 'active' and t.status = 'done') as done_since,
      (select count(*)::int from task_covers c where ${vis} and c.status = 'scheduled' and c.starts_on <= ${today}::date + 7) as starting_soon,
      (select count(*)::int from task_cover_moves m join task_covers c on c.id = m.cover_id join tasks t on t.id = m.task_id where ${vis} and c.status = 'active' and m.settled_at is null and t.status <> 'done' and t.status <> 'missed' and t.due_date < ${today}::date) as late,
      (select array_agg(distinct u.name) from task_cover_moves m join task_covers c on c.id = m.cover_id join tasks t on t.id = m.task_id join users u on u.id = m.to_id where ${vis} and c.status = 'active' and m.settled_at is null and t.status <> 'done' and t.status <> 'missed' and t.due_date < ${today}::date) as late_with`);
  return {
    coveredNow: Number(r?.covered_now ?? 0),
    coveredNames: ((r?.covered_names as string[] | null) ?? []).map(first),
    underCover: Number(r?.under_cover ?? 0),
    doneSince: Number(r?.done_since ?? 0),
    startingSoon: Number(r?.starting_soon ?? 0) + uncovered,
    startingUncovered: uncovered,
    late: Number(r?.late ?? 0),
    lateWith: ((r?.late_with as string[] | null) ?? []).map(first),
  };
}

/* --------------------------------------------------------------- detail */

export type CoverTaskView = {
  taskId: string;
  title: string;
  app: string;
  customerName: string | null;
  kind: CoverTaskKind;
  kindWords: string;
  dueDate: string;
  dueTime: string | null;
  status: string;
  why: CoverWhy;
  outcome: CoverOutcome | null;
  live: boolean;
};

export type CoverPersonGroup = { id: string; name: string; how: string; tasks: CoverTaskView[]; done: number };

export type CoverDetailView = {
  cover: CoverRow;
  awayName: string;
  awayRole: string;
  createdByName: string;
  mainCoverName: string;
  leaveNo: string | null;
  createdAt: string;
  people: CoverPersonGroup[];
  stayed: number;
  counts: { moved: number; done: number; open: number; late: number; lateWith: string[] };
  log: { text: string; at: string; actorName: string | null }[];
  can: { manage: boolean };
};

export async function canManageCover(viewer: Viewer, c: Pick<CoverRow, "awayId" | "createdById">): Promise<boolean> {
  if (c.createdById === viewer.id) return true;
  return (await teamOf(viewer, "manage")).has(c.awayId);
}

export async function coverDetail(viewer: Viewer, id: string, today: string): Promise<CoverDetailView | null> {
  const cover = await getCover(id);
  if (!cover) return null;
  const vis = await visibleSql(viewer);
  const seen = await db.execute<Raw>(sql`select 1 from task_covers c where c.id = ${id} and ${vis}`);
  if (!seen.length) return null;
  const [head] = await db.execute<Raw>(sql`
    select a.name as away_name, ${ROLE_SQL} as away_role, cb.name as created_by_name, mc.name as main_name, l.req_no, c.created_at
      from task_covers c join users a on a.id = c.away_id join users cb on cb.id = c.created_by_id join users mc on mc.id = c.main_cover_id
      left join employees e on e.id = a.employee_id left join hrms_leave_requests l on l.id = c.hrms_leave_id
     where c.id = ${id}`);
  const moves = await db.execute<Raw>(sql`
    select m.to_id, u.name as to_name, m.why, m.outcome, m.settled_at, t.id as task_id, t.title, t.app, cu.name as customer_name, ${KIND_SQL} as kind,
           t.due_date::text as due, t.due_time, t.status, cr.name as given_by, t.created_by_id = c.away_id as own
      from task_cover_moves m join task_covers c on c.id = m.cover_id join tasks t on t.id = m.task_id join users u on u.id = m.to_id
      join users cr on cr.id = t.created_by_id left join customers cu on cu.id = t.customer_id
     where m.cover_id = ${id}
     order by u.name, case when t.status in ('done','missed') then 1 else 0 end, t.due_date, t.title`);
  const routing = await coverRouting(id, cover.mainCoverId);
  const groups = new Map<string, CoverPersonGroup>();
  const ruleWords = (toId: string) => {
    if (toId === cover.mainCoverId) return "Main cover";
    const r = routing.rules.find((x) => x.toId === toId);
    if (r) return r.kind === "app" ? "App rule" : r.kind === "customer" ? "Customer rule" : r.kind === "routine" ? "Routine rule" : "Kind rule";
    return "Chosen task by task";
  };
  let done = 0;
  let open = 0;
  let late = 0;
  const lateWith = new Set<string>();
  for (const m of moves) {
    const to = str(m.to_id);
    const g = groups.get(to) ?? { id: to, name: str(m.to_name), how: ruleWords(to), tasks: [], done: 0 };
    const status = str(m.status);
    const isDone = status === "done";
    const live = m.settled_at == null;
    if (isDone) {
      g.done++;
      done++;
    } else if (live && status !== "missed") {
      open++;
      if (str(m.due) < today) {
        late++;
        lateWith.add(first(str(m.to_name)));
      }
    }
    const kind = str(m.kind) as CoverTaskKind;
    g.tasks.push({
      taskId: str(m.task_id),
      title: str(m.title),
      app: str(m.app),
      customerName: strOrNull(m.customer_name),
      kind,
      kindWords: kind === "auto" ? "Automatic" : kind === "routine" ? "Routine" : m.own ? "Their own" : `Given by ${first(str(m.given_by))}`,
      dueDate: str(m.due),
      dueTime: strOrNull(m.due_time),
      status,
      why: str(m.why) as CoverWhy,
      outcome: (strOrNull(m.outcome) as CoverOutcome | null) ?? null,
      live,
    });
    groups.set(to, g);
  }
  const people = [...groups.values()].sort((a, b) => (a.id === cover.mainCoverId ? -1 : b.id === cover.mainCoverId ? 1 : b.tasks.length - a.tasks.length));
  const [stay] = await db.execute<Raw>(sql`
    select count(*)::int as n from tasks t where t.assignee_id = ${cover.awayId} and t.status <> 'done' and t.status <> 'missed'
       and t.due_date between ${cover.startsOn}::date and coalesce(${cover.endsOn}::date, ${cover.startsOn}::date + 3650)`);
  const log = await db.execute<Raw>(sql`
    select l.after_state ->> 'text' as text, l.at, u.name as actor from audit_log l left join users u on u.id = l.actor_id
     where l.entity_type = 'task_cover' and l.entity_id = ${id} order by l.at desc limit 50`);
  return {
    cover,
    awayName: str(head?.away_name),
    awayRole: str(head?.away_role),
    createdByName: str(head?.created_by_name),
    mainCoverName: str(head?.main_name),
    leaveNo: strOrNull(head?.req_no),
    createdAt: iso(head?.created_at)!,
    people,
    stayed: cover.status === "active" ? Number(stay?.n ?? 0) : 0,
    counts: { moved: moves.length, done, open, late, lateWith: [...lateWith] },
    log: log.map((l) => ({ text: str(l.text), at: iso(l.at)!, actorName: strOrNull(l.actor) })),
    can: { manage: await canManageCover(viewer, cover) },
  };
}

/* ------------------------------------------------------- for the wizard */

export type CoverPersonOption = { id: string; name: string; role: string; apps: string[]; open: number; late: number; covering: string | null; awayFrom: string | null };
export type CoverWizardTask = CoverTaskFacts & { title: string; customerName: string | null; dueTime: string | null; givenBy: string; late: boolean };
export type CoverWizardRoutine = { id: string; title: string; app: string; schedule: string };
export type CoverLeaveOption = { id: string; reqNo: string; type: string; startsOn: string; endsOn: string; days: number; status: string; approvedOn: string | null; covered: boolean };

/** People a manager may put work on, with how busy each is — the person cards and every "Goes to" list. */
export async function coverPeople(viewer: Viewer, today: string): Promise<CoverPersonOption[]> {
  const team = [...(await teamOf(viewer, "give"))];
  const ids = [viewer.id, ...team];
  const rows = await db.execute<Raw>(sql`
    select u.id, u.name, ${sql.raw("coalesce(nullif(e.position, ''), initcap(u.role::text))")} as role,
           array_remove(array_agg(distinct ac.app::text), null) as apps,
           (select count(*)::int from tasks t where t.assignee_id = u.id and t.status <> 'done' and t.status <> 'missed') as open,
           (select count(*)::int from tasks t where t.assignee_id = u.id and t.status <> 'done' and t.status <> 'missed' and t.due_date < ${today}::date) as late,
           (select a2.name from task_cover_moves m join task_covers c on c.id = m.cover_id join users a2 on a2.id = c.away_id where m.to_id = u.id and m.settled_at is null and c.status = 'active' limit 1) as covering,
           (select min(c.starts_on)::text from task_covers c where c.away_id = u.id and c.status in ('scheduled','active') and (c.ends_on is null or c.ends_on >= ${today}::date)) as away_from
      from users u left join employees e on e.id = u.employee_id left join app_access ac on ac.user_id = u.id
     where u.active = true and u.id = any(${idList(ids)})
     group by u.id, u.name, e.position, u.role
     order by u.name`);
  return rows.map((r) => ({
    id: str(r.id),
    name: str(r.name),
    role: str(r.role),
    apps: (r.apps as string[] | null) ?? [],
    open: Number(r.open),
    late: Number(r.late),
    covering: strOrNull(r.covering),
    awayFrom: strOrNull(r.away_from),
  }));
}

/** The away person's open tasks (in any window — the wizard filters by the dates typed), their routines and their leave. */
export async function coverWizardData(viewer: Viewer, awayId: string, today: string): Promise<{ tasks: CoverWizardTask[]; routines: CoverWizardRoutine[]; leaves: CoverLeaveOption[]; routineDays: Record<string, string[]> }> {
  const rows = await db.execute<Raw>(sql`
    select t.id, t.title, t.app, t.customer_id, cu.name as customer_name, t.routine_id, ${KIND_SQL} as kind, t.due_date::text as due, t.due_time,
           cr.name as given_by, t.created_by_id = t.assignee_id as own
      from tasks t join users cr on cr.id = t.created_by_id left join customers cu on cu.id = t.customer_id
     where t.assignee_id = ${awayId} and t.status <> 'done' and t.status <> 'missed'
       and not exists (select 1 from task_transfers tr where tr.task_id = t.id and tr.status = 'pending')
       and not exists (select 1 from task_cover_moves m where m.task_id = t.id and m.settled_at is null)
     order by t.due_date, t.due_time nulls last, t.title
     limit 1000`);
  const tasksOut = rows.map((r) => {
    const kind = str(r.kind) as CoverTaskKind;
    return {
      id: str(r.id),
      title: str(r.title),
      app: str(r.app),
      customerId: strOrNull(r.customer_id),
      customerName: strOrNull(r.customer_name),
      routineId: strOrNull(r.routine_id),
      kind,
      dueDate: str(r.due),
      dueTime: strOrNull(r.due_time),
      givenBy: kind === "auto" ? "Automatic" : kind === "routine" ? "Routine" : r.own ? "Their own" : `Given by ${first(str(r.given_by))}`,
      late: str(r.due) < today,
    };
  });
  const { scheduleWords } = await import("./routines");
  const routines = await db.execute<Raw>(sql`
    select id, title, app, frequency, weekdays, day_of_month, complete_by_day from task_routines where assignee_id = ${awayId} and active = true order by title`);
  const leaves = await db.execute<Raw>(sql`
    select l.id, l.req_no, l.type, l.start_date::text as s, l.end_date::text as e, l.days, l.status, l.approved_on::text as approved_on,
           exists (select 1 from task_covers c where c.hrms_leave_id = l.id and c.status <> 'cancelled') as covered
      from hrms_leave_requests l join users u on u.employee_id = l.employee_id
     where u.id = ${awayId} and l.end_date >= ${today}::date and l.status in ('Approved', 'Waiting')
     order by l.start_date limit 6`);
  return {
    tasks: tasksOut,
    routines: routines.map((r) => ({
      id: str(r.id),
      title: str(r.title),
      app: str(r.app),
      schedule: scheduleWords({
        frequency: str(r.frequency) as never,
        weekdays: ((r.weekdays as number[]) ?? []).map(Number),
        dayOfMonth: r.day_of_month == null ? null : Number(r.day_of_month),
        completeByDay: r.complete_by_day == null ? null : Number(r.complete_by_day),
      }),
    })),
    leaves: leaves.map((l) => ({ id: str(l.id), reqNo: str(l.req_no), type: str(l.type), startsOn: str(l.s), endsOn: str(l.e), days: Number(l.days), status: str(l.status), approvedOn: strOrNull(l.approved_on), covered: Boolean(l.covered) })),
    routineDays: {},
  };
}

/** The customers the away person's tasks are about — what a customer rule can name. */
export function customersOf(list: CoverWizardTask[]): { id: string; name: string }[] {
  const seen = new Map<string, string>();
  for (const t of list) if (t.customerId && t.customerName) seen.set(t.customerId, t.customerName);
  return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/* ----------------------------------------------------- for the people */

export type MyCoverBanner = { coverId: string; awayName: string; endsOn: string | null; withMe: number; doneByMe: number; note: string | null; onEnd: CoverOnEnd };

/** The covers this person is covering for right now — My day's banner. */
export async function coveringFor(userId: string): Promise<MyCoverBanner[]> {
  const rows = await db.execute<Raw>(sql`
    select c.id, a.name, c.ends_on::text as ends_on, c.note, c.on_end,
           count(*) filter (where m.settled_at is null and t.status <> 'done' and t.status <> 'missed')::int as with_me,
           count(*) filter (where t.status = 'done')::int as done_by_me
      from task_cover_moves m join task_covers c on c.id = m.cover_id join users a on a.id = c.away_id join tasks t on t.id = m.task_id
     where m.to_id = ${userId} and c.status = 'active'
     group by c.id, a.name, c.ends_on, c.note, c.on_end`);
  return rows.map((r) => ({ coverId: str(r.id), awayName: str(r.name), endsOn: strOrNull(r.ends_on), withMe: Number(r.with_me), doneByMe: Number(r.done_by_me), note: strOrNull(r.note), onEnd: str(r.on_end) as CoverOnEnd }));
}

export type BackFromCover = {
  coverId: string;
  endedOn: string;
  doneByOthers: number;
  doneBy: { name: string; n: number }[];
  cameBack: number;
  kept: number;
  stayed: number;
  rows: { taskId: string; title: string; app: string; dueDate: string; dueTime: string | null; was: string; note: string | null }[];
};

/** For somebody whose cover ended in the last three days: what happened while they were away. */
export async function backFromCover(userId: string, today: string): Promise<BackFromCover | null> {
  const [c] = await db.execute<Raw>(sql`
    select id, ends_on::text as ends_on from task_covers
     where away_id = ${userId} and status = 'ended' and (ended_at at time zone ${APP_TIMEZONE})::date >= ${today}::date - 3 order by ended_at desc limit 1`);
  if (!c) return null;
  const id = str(c.id);
  const moves = await db.execute<Raw>(sql`
    select m.outcome, u.name as to_name, t.id as task_id, t.title, t.app, t.due_date::text as due, t.due_time, t.status, t.assignee_id,
           (select e.body from task_events e where e.task_id = t.id and e.kind = 'note' and e.actor_id = m.to_id order by e.created_at desc limit 1) as last_note
      from task_cover_moves m join tasks t on t.id = m.task_id join users u on u.id = m.to_id
     where m.cover_id = ${id}
     order by t.due_date`);
  const doneBy = new Map<string, number>();
  let cameBack = 0;
  let kept = 0;
  const rows: BackFromCover["rows"] = [];
  for (const m of moves) {
    if (str(m.status) === "done" && str(m.assignee_id) !== userId) doneBy.set(first(str(m.to_name)), (doneBy.get(first(str(m.to_name))) ?? 0) + 1);
    if (m.outcome === "returned") {
      cameBack++;
      if (str(m.status) !== "done" && str(m.status) !== "missed")
        rows.push({ taskId: str(m.task_id), title: str(m.title), app: str(m.app), dueDate: str(m.due), dueTime: strOrNull(m.due_time), was: first(str(m.to_name)), note: strOrNull(m.last_note) });
    }
    if (m.outcome === "kept") kept++;
  }
  return {
    coverId: id,
    endedOn: str(c.ends_on) || today,
    doneByOthers: [...doneBy.values()].reduce((a, b) => a + b, 0),
    doneBy: [...doneBy].map(([name, n]) => ({ name, n })),
    cameBack,
    kept,
    stayed: 0,
    rows,
  };
}

/** For "Give a task": who among these people is covered on that day, and by whom. */
export async function coverNotice(personIds: string[], dueDate: string, app: string, today: string): Promise<{ personId: string; name: string; coverId: string; endsOn: string | null; reason: CoverReason; toId: string; toName: string }[]> {
  if (!personIds.length) return [];
  const live = await liveRoutingFor(personIds);
  const out: Awaited<ReturnType<typeof coverNotice>> = [];
  for (const [personId, { cover }] of live) {
    const route = routeForPerson(live, personId, { id: "new", app, customerId: null, routineId: null, kind: "assigned", dueDate }, "new", today);
    if (!route) continue;
    out.push({ personId, name: "", coverId: cover.id, endsOn: cover.endsOn, reason: cover.reason, toId: route.toId, toName: "" });
  }
  const names = await namesOf(out.flatMap((o) => [o.personId, o.toId]));
  return out.map((o) => ({ ...o, name: names.get(o.personId) ?? "", toName: names.get(o.toId) ?? "" }));
}

/**
 * A running cover changed — who gets what, its dates, its main cover. Every
 * live move is routed again: a task whose destination changed goes there (or
 * back to the person away, where it is now kept with them), and any of their
 * tasks inside the window that nothing had moved and now has somewhere to go
 * moves. A task somebody has handed on since is left where it is.
 */
export async function rerouteCover(id: string, actorId: string | null): Promise<{ moved: number; returned: number }> {
  const cover = await getCover(id);
  if (!cover || cover.status !== "active") return { moved: 0, returned: 0 };
  const routing = await coverRouting(id, cover.mainCoverId);
  const live = await db.execute<Raw>(sql`
    select m.id as move_id, m.to_id, t.id, t.title, t.app, t.customer_id, t.routine_id, t.due_date::text as due, t.assignee_id, ${KIND_SQL} as kind
      from task_cover_moves m join tasks t on t.id = m.task_id
     where m.cover_id = ${id} and m.settled_at is null and t.status <> 'done' and t.status <> 'missed' and t.assignee_id = m.to_id`);
  const fresh = (await openTasksOf(cover.awayId)).filter((t) => inCoverWindow(cover, t.dueDate) && (cover.followAuto || t.kind !== "auto"));
  const names = await namesOf([cover.awayId, ...live.map((l) => str(l.to_id)), ...routing.rules.flatMap((r) => (r.toId ? [r.toId] : [])), ...routing.picks.flatMap((p) => (p.toId ? [p.toId] : [])), cover.mainCoverId]);
  const away = names.get(cover.awayId) ?? "them";
  let moved = 0;
  let returned = 0;
  await db.transaction(async (tx) => {
    for (const l of live) {
      const facts: CoverTaskFacts = { id: str(l.id), app: str(l.app), customerId: strOrNull(l.customer_id), routineId: strOrNull(l.routine_id), kind: str(l.kind) as CoverTaskKind, dueDate: str(l.due) };
      const target = inCoverWindow(cover, facts.dueDate) ? coverTarget(routing, facts) : { toId: null, why: "main" as const };
      const to = target.toId && target.toId !== cover.awayId ? target.toId : null;
      if (to === str(l.to_id)) continue;
      if (!to) {
        await tx.update(tasks).set({ assigneeId: cover.awayId, updatedAt: new Date() }).where(eq(tasks.id, facts.id));
        await tx.update(taskCoverMoves).set({ settledAt: new Date(), outcome: "returned" }).where(eq(taskCoverMoves.id, str(l.move_id)));
        await tx.insert(taskEvents).values({ id: newId("tev"), taskId: facts.id, actorId, kind: "cover", body: `Back to ${away} — the cover was changed to keep it with them.` });
        returned++;
      } else {
        await tx.update(tasks).set({ assigneeId: to, updatedAt: new Date() }).where(eq(tasks.id, facts.id));
        await tx.update(taskCoverMoves).set({ toId: to, why: target.why }).where(eq(taskCoverMoves.id, str(l.move_id)));
        await tx.insert(taskEvents).values({ id: newId("tev"), taskId: facts.id, actorId, kind: "cover", body: `Now with ${names.get(to) ?? "the cover"} — ${first(away)}'s cover was changed.` });
        moved++;
      }
    }
    for (const t of fresh) {
      const target = coverTarget(routing, t);
      if (!target.toId || target.toId === cover.awayId) continue;
      const done = await tx
        .update(tasks)
        .set({ assigneeId: target.toId, updatedAt: new Date() })
        .where(and(eq(tasks.id, t.id), eq(tasks.assigneeId, cover.awayId)))
        .returning({ id: tasks.id });
      if (!done.length) continue;
      await tx.insert(taskCoverMoves).values({ id: newId("tcm"), coverId: id, taskId: t.id, fromId: cover.awayId, toId: target.toId, why: target.why });
      await tx.insert(taskEvents).values({ id: newId("tev"), taskId: t.id, actorId, kind: "cover", body: `Moved from ${away} to ${names.get(target.toId) ?? "the cover"} under ${first(away)}'s cover.` });
      moved++;
    }
  });
  return { moved, returned };
}

/**
 * For the HRMS approve prompt (lib/hrms/screens/leave.ts): a cover for a leave
 * just approved, one person for all, following the leave. Not an action — the
 * approver's authority is the leave power, checked by HRMS before this runs.
 */
export async function coverForApprovedLeave(approverId: string, leaveId: string, coverUserId: string): Promise<{ id: string } | { error: string }> {
  const [l] = await db.execute<{ user_id: string | null; s: string; e: string; status: string }>(sql`
    select (select u.id from users u where u.employee_id = l.employee_id and u.active = true limit 1) as user_id, l.start_date::text as s, l.end_date::text as e, l.status
      from hrms_leave_requests l where l.id = ${leaveId}`);
  if (!l?.user_id) return { error: "This person has no MahekOne account, so they have no tasks to cover." };
  if (l.user_id === coverUserId) return { error: "Somebody can't cover for themselves." };
  const already = await db.select({ id: taskCovers.id }).from(taskCovers).where(and(eq(taskCovers.hrmsLeaveId, leaveId), inArray(taskCovers.status, ["scheduled", "active"])));
  if (already.length) return { id: already[0].id };
  const day = await todayIst();
  const id = newId("tcv");
  await db.insert(taskCovers).values({ id, awayId: l.user_id, createdById: approverId, reason: "leave", hrmsLeaveId: leaveId, startsOn: l.s < day ? day : l.s, endsOn: l.e < day ? day : l.e, mainCoverId: coverUserId, status: "scheduled" });
  const [a] = await db.select({ name: users.name }).from(users).where(eq(users.id, approverId));
  await coverLog(id, approverId, `${first(a?.name ?? "HR")} set up the cover while approving the leave — ${spanWords(l.s, l.e)}.`, "task_cover.created");
  if ((l.s < day ? day : l.s) <= day) await startCover(id, approverId);
  return { id };
}


/** The sidebar's Covers count: covers running that this viewer can see, and leave still needing one (red). */
export async function coverNavCount(viewer: Viewer, today: string): Promise<{ n: number; late: boolean }> {
  const vis = await visibleSql(viewer);
  const [r] = await db.execute<{ n: number }>(sql`select count(*)::int as n from task_covers c where ${vis} and c.status = 'active'`);
  const needs = (await uncoveredLeaves(viewer, today)).length;
  return needs ? { n: needs, late: true } : { n: Number(r?.n ?? 0), late: false };
}
