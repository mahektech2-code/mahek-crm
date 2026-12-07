import "server-only";
import { cache } from "react";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE } from "@/lib/business-date";
import { listAttachments, type AttachmentView } from "@/lib/services/attachment-service";
import { isClosed, managesBoth, routineMissed, teamBelow, ROUTINE_GRACE_DEFAULT, ROUTINE_GRACE_MAX, MISSED_FROM, type TaskApp, type TaskPriority, type TaskStatus } from "./rules";
import { getConfig } from "@/lib/config/store";
import { appClock } from "./clock";
import { AUTOMATION_BY_ID } from "./automations";
import { scheduleWords, windowWords, type RoutineFrequency } from "./routines";
import { reachesEverybody, type TaskReach } from "./permissions";
import { taskPowersOf } from "./powers-service";

/* ---------------------------------------------------------------------------
 * THE TASKS APP'S READS, and who may see what.
 *
 * WHO SEES A TASK is its assignee, its creator, the person a pending transfer
 * is offered to, and anybody above the assignee on the org chart — a manager
 * reads their team's tasks in every app. The Tasks permissions widen that to
 * the whole company, one question at a time (lib/tasks/permissions.ts): seeing,
 * giving and managing are three reaches, and a Tasks or platform administrator
 * holds all three.
 *
 * THE ORG CHART is `users.reports_to_id` first, then the HRMS reporting line
 * through `users.employee_id`, then the HRMS line matched by name — the same
 * three readings the field team's manager is found by, in that order.
 * ------------------------------------------------------------------------- */

export type TaskTransferView = {
  id: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  requestedById: string;
  reason: string | null;
  createdAt: string;
};

export type TaskRow = {
  id: string;
  title: string;
  note: string | null;
  app: TaskApp;
  customerId: string | null;
  customerName: string | null;
  assigneeId: string;
  assigneeName: string;
  createdById: string;
  createdByName: string;
  batchId: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string;
  dueTime: string | null;
  proofRequired: boolean;
  remarkRequired: boolean;
  checklist: { text: string; done: boolean }[];
  closedAt: string | null;
  /** The day it closed, in India — what "Done today" compares against. */
  closedOn: string | null;
  closedByName: string | null;
  closeRemark: string | null;
  createdAt: string;
  transfer: TaskTransferView | null;
  /** Where it came from: an app raised it, a routine, somebody gave it, or the person added it. */
  kind: TaskKind;
  routineId: string | null;
  /** The automatic rule that raised it, by id (lib/tasks/automations.ts). */
  autoRule: string | null;
  /** While a routine's task is in its grace time: the moment it will be missed. Null otherwise. */
  graceUntil: string | null;
  /** Held under somebody's cover: whose work it is, and when it goes back. Null otherwise. */
  cover: TaskCoverMark | null;
};

export type TaskCoverMark = { coverId: string; forId: string; forName: string; endsOn: string | null; onEnd: string; running: boolean };

export type TaskKind = "auto" | "routine" | "assigned" | "self";

export type Viewer = { id: string; role: string };

/* ------------------------------------------------------------- the team */

/** Everybody's manager, as user ids. Request-memoised: one page asks several times. */
export const orgManagerMap = cache(async (): Promise<Map<string, string>> => {
  const people = await db.execute<{ id: string; name: string; reports_to_id: string | null; employee_id: string | null }>(sql`
    select id, name, reports_to_id, employee_id from users where active = true
  `);
  const links = await db.execute<{ employee_id: string; manager_id: string; employee_name: string; manager_name: string }>(sql`
    select r.employee_id, r.manager_id, e.name as employee_name, m.name as manager_name
      from employee_reporting r
      join employees e on e.id = r.employee_id
      join employees m on m.id = r.manager_id
  `);
  const userByEmployee = new Map<string, string>();
  for (const p of people) {
    if (p.employee_id) userByEmployee.set(p.employee_id, p.id);
  }
  const managerEmployee = new Map(links.map((l) => [l.employee_id, l.manager_id]));
  const { personDirectory } = await import("@/lib/services/person-identity-service");
  const dir = await personDirectory();

  const out = new Map<string, string>();
  for (const p of people) {
    let manager: string | undefined = p.reports_to_id ?? undefined;
    if (!manager && p.employee_id) {
      const me = managerEmployee.get(p.employee_id);
      if (me) manager = userByEmployee.get(me);
    }
    if (!manager) {
      /* An account nobody has linked to HRMS: the directory's unique strong
         match, by id — never a comparison of names. */
      manager = dir.managerOfAccount(p.id)?.userId ?? undefined;
    }
    if (manager && manager !== p.id) out.set(p.id, manager);
  }
  return out;
});

/** Every active person but this one. Request-memoised. */
const everybodyBut = cache(async (id: string): Promise<Set<string>> => {
  const all = await db.execute<{ id: string }>(sql`select id from users where active = true and id <> ${id}`);
  return new Set(all.map((r) => r.id));
});

/**
 * The people this person reaches, for one of three questions: whose tasks they
 * may SEE, who they may GIVE a task or routine to, and whose tasks they may
 * MANAGE as if above them (and move tasks between). Everybody below them on the
 * org chart; everybody, where a Tasks permission widens that reach — which a
 * Tasks administrator and a platform administrator hold for all three.
 *
 * `manage` is the default because it is the narrowest of the three: a caller
 * that forgot to say which question it is asking gets the answer that grants
 * the least.
 */
export const teamOf = cache(async (viewer: Viewer, reach: TaskReach = "manage"): Promise<Set<string>> => {
  if (reachesEverybody(await taskPowersOf(viewer), reach)) return everybodyBut(viewer.id);
  return teamBelow(await orgManagerMap(), viewer.id);
});

/** A list of ids as ONE bind parameter. An `in (…)` of a thousand people is a thousand parameters, and Postgres stops at 65,535. */
export function idList(ids: readonly string[]): SQL {
  return sql`string_to_array(${ids.join(",")}, ',')`;
}

/**
 * "Is this column one of the people this viewer reaches", as SQL. Somebody
 * whose permission reaches everybody is asked against `users` directly rather
 * than through a list of every id in the company; everybody else through one
 * array parameter.
 */
export async function teamInSql(viewer: Viewer, reach: TaskReach, column: SQL): Promise<SQL> {
  if (reachesEverybody(await taskPowersOf(viewer), reach)) {
    return sql`${column} in (select u2.id from users u2 where u2.active = true and u2.id <> ${viewer.id})`;
  }
  const ids = [...teamBelow(await orgManagerMap(), viewer.id)];
  return ids.length ? sql`${column} = any(${idList(ids)})` : sql`false`;
}

export async function viewerManagesBoth(viewer: Viewer, fromId: string, toId: string): Promise<boolean> {
  return managesBoth(await teamOf(viewer), viewer.id, fromId, toId);
}

/* ----------------------------------------------------------- grace time */

/** The routine tasks' grace time in minutes, from settings, held to 0–15. */
export async function routineGraceMinutes(): Promise<number> {
  const v = (await getConfig())["tasks.routineGraceMinutes"];
  return Math.min(ROUTINE_GRACE_MAX, Math.max(0, Number.isFinite(v) ? v : ROUTINE_GRACE_DEFAULT));
}

/** A task's due moment: its day and time in India, the end of its day where no time is set. */
export const routineDeadlineSql = sql`((t.due_date + coalesce(t.due_time, '24:00')::time) at time zone ${APP_TIMEZONE})`;

/** The same grace time in SQL, read off the stored setting, for a column every task read carries. */
const GRACE_SQL = sql`least(${ROUTINE_GRACE_MAX}, greatest(0, coalesce((select (s.value #>> '{}')::int from app_settings s where s.key = 'tasks.routineGraceMinutes'), ${ROUTINE_GRACE_DEFAULT})))`;

/** A routine's task in its grace time NOW: past its due moment, not yet missed. The card, the Grace time tab and its ordering all ask this. */
export const inGraceSql = sql`(t.routine_id is not null and t.status <> 'done' and t.status <> 'missed' and t.due_date >= ${MISSED_FROM}::date
       and ${routineDeadlineSql} <= now() and ${routineDeadlineSql} + make_interval(mins => ${GRACE_SQL}) > now())`;

/* ---------------------------------------------------------------- reads */

/** The columns of a `TaskRow`. Paired with TASK_FROM so a count can share the joins a page reads through. */
export const TASK_COLUMNS = sql`
  select t.id, t.title, t.note, t.app, t.customer_id, c.name as customer_name,
         t.assignee_id, a.name as assignee_name, t.created_by_id, cb.name as created_by_name,
         t.batch_id, t.status, t.priority, t.due_date::text as due_date, t.due_time,
         t.proof_required, t.remark_required, t.checklist, t.closed_at, (t.closed_at at time zone ${APP_TIMEZONE})::date::text as closed_on, cl.name as closed_by_name, t.close_remark, t.created_at, t.routine_id, t.auto_rule,
         case when ${inGraceSql} then ${routineDeadlineSql} + make_interval(mins => ${GRACE_SQL}) end as grace_until,
         tr.id as tr_id, tr.from_id as tr_from, fu.name as tr_from_name, tr.to_id as tr_to, tu.name as tr_to_name,
         tr.requested_by_id as tr_by, tr.reason as tr_reason, tr.created_at as tr_at,
         cm.cover_id as cv_id, cm.from_id as cv_from, cvu.name as cv_from_name, cv.ends_on::text as cv_ends, cv.on_end as cv_on_end, cv.status as cv_status`;

/** The joins a task is read through: who it is for, who gave it, who closed it, the customer, a pending transfer. */
export const TASK_FROM = sql`
    from tasks t
    join users a on a.id = t.assignee_id
    join users cb on cb.id = t.created_by_id
    left join users cl on cl.id = t.closed_by_id
    left join customers c on c.id = t.customer_id
    left join task_transfers tr on tr.task_id = t.id and tr.status = 'pending'
    left join users fu on fu.id = tr.from_id
    left join users tu on tu.id = tr.to_id
    left join task_cover_moves cm on cm.task_id = t.id and cm.settled_at is null
    left join task_covers cv on cv.id = cm.cover_id
    left join users cvu on cvu.id = cm.from_id`;

const SELECT = sql`${TASK_COLUMNS} ${TASK_FROM}`;

export type Raw = Record<string, unknown>;
const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

export function toRow(r: Raw): TaskRow {
  return {
    id: String(r.id),
    title: String(r.title),
    note: (r.note as string) ?? null,
    app: r.app as TaskApp,
    customerId: (r.customer_id as string) ?? null,
    customerName: (r.customer_name as string) ?? null,
    assigneeId: String(r.assignee_id),
    assigneeName: String(r.assignee_name),
    createdById: String(r.created_by_id),
    createdByName: String(r.created_by_name),
    batchId: (r.batch_id as string) ?? null,
    status: r.status as TaskStatus,
    priority: r.priority as TaskPriority,
    dueDate: String(r.due_date),
    dueTime: (r.due_time as string) ?? null,
    proofRequired: Boolean(r.proof_required),
    remarkRequired: r.remark_required == null ? true : Boolean(r.remark_required),
    checklist: (r.checklist as { text: string; done: boolean }[]) ?? [],
    closedAt: iso(r.closed_at),
    closedOn: (r.closed_on as string) ?? null,
    closedByName: (r.closed_by_name as string) ?? null,
    closeRemark: (r.close_remark as string) ?? null,
    createdAt: iso(r.created_at)!,
    routineId: (r.routine_id as string) ?? null,
    autoRule: (r.auto_rule as string) ?? null,
    graceUntil: iso(r.grace_until),
    kind: r.auto_rule ? "auto" : r.routine_id ? "routine" : r.created_by_id !== r.assignee_id ? "assigned" : "self",
    cover: r.cv_id
      ? { coverId: String(r.cv_id), forId: String(r.cv_from), forName: String(r.cv_from_name), endsOn: (r.cv_ends as string) ?? null, onEnd: String(r.cv_on_end), running: r.cv_status === "active" }
      : null,
    transfer: r.tr_id
      ? {
          id: String(r.tr_id),
          fromId: String(r.tr_from),
          fromName: String(r.tr_from_name),
          toId: String(r.tr_to),
          toName: String(r.tr_to_name),
          requestedById: String(r.tr_by),
          reason: (r.tr_reason as string) ?? null,
          createdAt: iso(r.tr_at)!,
        }
      : null,
  };
}

export async function getTaskRow(id: string): Promise<TaskRow | null> {
  const rows = await db.execute<Raw>(sql`${SELECT} where t.id = ${id}`);
  return rows[0] ? toRow(rows[0]) : null;
}

export type TeamPerson = {
  id: string;
  name: string;
  apps: string[];
  /** Whether the viewer manages this person's tasks — false for somebody they only SEE through a permission. */
  manage?: boolean;
};

/**
 * The people this person reaches, with the apps each holds: whose work they
 * SEE for the workload table, whom they may GIVE to for the pickers.
 */
export async function teamPeople(viewer: Viewer, reach: TaskReach = "see"): Promise<TeamPerson[]> {
  const [reached, manages] = await Promise.all([teamInSql(viewer, reach, sql`u.id`), teamOf(viewer, "manage")]);
  const rows = await db.execute<{ id: string; name: string; apps: string[] | null }>(sql`
    select u.id, u.name, array_remove(array_agg(distinct a.app::text), null) as apps
      from users u left join app_access a on a.user_id = u.id
     where ${reached} and u.active = true
     group by u.id, u.name order by u.name`);
  return rows.map((r) => ({ id: r.id, name: r.name, apps: r.apps ?? [], manage: manages.has(r.id) }));
}

/** Everybody who could be handed a task in this app: they hold Tasks, or the app itself. */
export async function peopleForApp(app: string): Promise<TeamPerson[]> {
  const rows = await db.execute<{ id: string; name: string; apps: string[] | null }>(sql`
    select u.id, u.name, array_remove(array_agg(distinct a.app::text), null) as apps
      from users u join app_access a on a.user_id = u.id
     where u.active = true and a.app::text in ('tasks', ${app})
     group by u.id, u.name order by u.name`);
  return rows.map((r) => ({ id: r.id, name: r.name, apps: r.apps ?? [] }));
}

/** Whether somebody would find a task of this app anywhere: Tasks, or the app it belongs to. */
export async function canReceive(userId: string, app: string): Promise<boolean> {
  const rows = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from app_access a join users u on u.id = a.user_id
     where a.user_id = ${userId} and u.active = true and a.app::text in ('tasks', ${app === "tasks" ? "tasks" : app})`);
  return Number(rows[0]?.n ?? 0) > 0;
}

/* ------------------------------------------------------------ visibility */

export async function canSeeTask(viewer: Viewer, t: Pick<TaskRow, "assigneeId" | "createdById" | "transfer">): Promise<boolean> {
  if (t.assigneeId === viewer.id || t.createdById === viewer.id) return true;
  if (t.transfer && (t.transfer.toId === viewer.id || t.transfer.requestedById === viewer.id)) return true;
  return (await teamOf(viewer, "see")).has(t.assigneeId);
}

/** For the attachment endpoint: may this person open a screenshot filed under this task. */
export async function canSeeTaskById(viewer: Viewer, taskId: string): Promise<boolean> {
  const t = await getTaskRow(taskId);
  return t ? canSeeTask(viewer, t) : false;
}

/* ---------------------------------------------------------------- detail */

export type TaskEventView = { id: string; kind: string; body: string | null; actorName: string | null; at: string };

export type TaskDetail = {
  task: TaskRow;
  events: TaskEventView[];
  proofs: AttachmentView[];
  /** Where it came from, in words: a routine's schedule, the group it was given to, the rule that raised it. */
  origin: {
    repeats: string | null;
    partOf: { audience: string; done: number; total: number } | null;
    auto: { when: string; closes: string } | null;
  };
  /** What this viewer may do — the screen draws exactly these, the actions ask again. */
  can: {
    edit: boolean;
    setProof: boolean;
    close: boolean;
    reopen: boolean;
    transfer: boolean;
    decideTransfer: boolean;
    withdrawTransfer: boolean;
    delete: boolean;
    note: boolean;
  };
};

export async function taskDetail(viewer: Viewer, id: string): Promise<TaskDetail | null> {
  const task = await getTaskRow(id);
  if (!task || !(await canSeeTask(viewer, task))) return null;
  const [events, proofs, team, routine, batch, powers] = await Promise.all([
    db.execute<Raw>(sql`
      select e.id, e.kind, e.body, u.name as actor_name, e.created_at
        from task_events e left join users u on u.id = e.actor_id
       where e.task_id = ${id} order by e.created_at, e.id`),
    listAttachments("task", id),
    teamOf(viewer),
    task.routineId
      ? db.execute<Raw>(sql`select frequency, weekdays, day_of_month, complete_by_day, start_time, due_time from task_routines where id = ${task.routineId}`)
      : Promise.resolve([] as Raw[]),
    task.batchId
      ? db.execute<Raw>(sql`
          select b.audience, count(t.id)::int as total, count(t.id) filter (where t.status = 'done')::int as done
            from task_batches b join tasks t on t.batch_id = b.id where b.id = ${task.batchId} group by b.audience`)
      : Promise.resolve([] as Raw[]),
    taskPowersOf(viewer),
  ]);
  const r0 = routine[0];
  const rule = task.autoRule ? AUTOMATION_BY_ID.get(task.autoRule) : undefined;
  const mine = task.assigneeId === viewer.id;
  const above = team.has(task.assigneeId);
  const creator = task.createdById === viewer.id;
  /* A routine's task past its due time is missed whether or not the sweep has reached it yet. */
  const clock = appClock();
  const grace = await routineGraceMinutes();
  const missed = routineMissed(task, clock.day, clock.hm, grace);
  const open = !isClosed(task.status) && !missed;
  return {
    task,
    events: events.map((e) => ({ id: String(e.id), kind: String(e.kind), body: (e.body as string) ?? null, actorName: (e.actor_name as string) ?? null, at: iso(e.created_at)! })),
    proofs,
    origin: {
      repeats: r0
        ? [
            scheduleWords({ frequency: r0.frequency as RoutineFrequency, weekdays: ((r0.weekdays as number[]) ?? []).map(Number), dayOfMonth: r0.day_of_month == null ? null : Number(r0.day_of_month), completeByDay: r0.complete_by_day == null ? null : Number(r0.complete_by_day) }),
            windowWords((r0.start_time as string) ?? null, (r0.due_time as string) ?? null),
          ]
            .filter(Boolean)
            .join(", ")
        : null,
      partOf: batch[0] ? { audience: String(batch[0].audience), done: Number(batch[0].done), total: Number(batch[0].total) } : null,
      auto: rule ? { when: rule.when, closes: rule.closes } : null,
    },
    can: {
      edit: open && (mine || above || creator),
      setProof: open && (creator || above),
      close: open && (mine || above),
      // Done can be reopened while its day is still running; a routine's task past its time, and a missed one, never.
      reopen: task.status === "done" && !(task.routineId && routineMissed({ ...task, status: "todo" }, clock.day, clock.hm, grace)) && (mine || above || creator),
      // An automatic task follows its record: the app that raised it decides who holds it.
      transfer: open && !task.transfer && !task.autoRule && (mine || above),
      decideTransfer: Boolean(task.transfer && task.transfer.toId === viewer.id),
      withdrawTransfer: Boolean(task.transfer && (task.transfer.requestedById === viewer.id || task.transfer.fromId === viewer.id)),
      // Whoever gave it, while it is open or it is their own; and whoever manages anybody's tasks.
      delete: !task.autoRule && ((creator && (task.assigneeId === viewer.id || open)) || powers.has("manageAnyone")),
      note: mine || above || creator || Boolean(task.transfer && task.transfer.toId === viewer.id),
    },
  };
}

/* --------------------------------------------------------------- counts */

/** The launcher's and the sidebar's numbers: due now and late, everything open, offers, the team's late work, what they gave out still open. */
export async function taskCounts(
  userId: string,
  today: string,
): Promise<{ dueNow: number; late: number; offered: number; open: number; teamLate: number; givenOpen: number }> {
  const teamIn = await teamInSql({ id: userId, role: (await roleOf(userId)) ?? "associate" }, "see", sql`assignee_id`);
  const rows = await db.execute<Record<string, number>>(sql`
    select
      (select count(*)::int from tasks where assignee_id = ${userId} and status <> 'done' and status <> 'missed' and due_date <= ${today}::date) as due_now,
      (select count(*)::int from tasks where assignee_id = ${userId} and status <> 'done' and status <> 'missed' and due_date < ${today}::date) as late,
      (select count(*)::int from tasks where assignee_id = ${userId} and status <> 'done' and status <> 'missed') as open,
      (select count(*)::int from task_transfers where to_id = ${userId} and status = 'pending') as offered,
      (select count(*)::int from tasks where ${teamIn} and status <> 'done' and status <> 'missed' and due_date < ${today}::date) as team_late,
      (select count(*)::int from tasks where created_by_id = ${userId} and assignee_id <> ${userId} and status <> 'done' and status <> 'missed' and auto_rule is null) as given_open`);
  const r = rows[0] ?? {};
  return {
    dueNow: Number(r.due_now ?? 0),
    late: Number(r.late ?? 0),
    offered: Number(r.offered ?? 0),
    open: Number(r.open ?? 0),
    teamLate: Number(r.team_late ?? 0),
    givenOpen: Number(r.given_open ?? 0),
  };
}

async function roleOf(userId: string): Promise<string | null> {
  const rows = await db.execute<{ role: string }>(sql`select role from users where id = ${userId}`);
  return rows[0]?.role ?? null;
}

/** This person's open tasks per app, for the sidebar's By app list. */
export async function openByApp(userId: string, today: string): Promise<{ app: string; open: number; late: number }[]> {
  const rows = await db.execute<{ app: string; open: number; late: number }>(sql`
    select app, count(*)::int as open, count(*) filter (where due_date < ${today}::date)::int as late
      from tasks where assignee_id = ${userId} and status <> 'done' and status <> 'missed' group by app order by count(*) desc, app`);
  return rows.map((r) => ({ app: r.app, open: Number(r.open), late: Number(r.late) }));
}
