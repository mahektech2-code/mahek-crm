import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  bills,
  customers,
  leadStageTransitions,
  mbosApprovals,
  mbosSamples,
  mbosTasks,
  mbosVisits,
  orders,
  users,
} from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { addDays, APP_TIMEZONE } from "@/lib/business-date";
import {
  NURTURE_SOURCE_TYPE,
  expectedReorderEvent,
  sampleChaseDue,
  tasksDueFor,
  type NurtureConfig,
  type NurtureEvent,
} from "@/lib/engines/lead-nurture";
import type { RoutineCallConfig } from "@/lib/engines/queue";
import { today } from "@/lib/recompute";
import { recomputeAttendanceVerdicts } from "@/lib/services/attendance-verdict-service";
import { recomputeHomeTime } from "@/lib/services/home-time-service";
import { recomputeSalesPerformance } from "@/lib/services/performance-service";
import { isLeadDead } from "@/lib/services/lead-dead-service";
import { notifyEvent } from "./notify-event";
import { managerOf, NO_MANAGER, type ManagerOf } from "./services/notification-recipients";
import { tombstoneLeadFor } from "./services/lead-tombstone";
import { collectPushReceipts, prunePushFailures } from "./mbos/push";

/**
 * The scheduled work MBOS needs, per brief §8.
 *
 * Every one of these is idempotent and re-runnable, which is what makes running
 * them on an unreliable schedule safe — closing an already-closed visit changes
 * nothing, and escalating an already-escalated task changes nothing and
 * notifies nobody twice. A job that is only correct the first time is a job
 * nobody dares re-run when it half-fails.
 *
 * Every date comparison names Asia/Kolkata. Neon runs in GMT, so a bare cast
 * would put a 1am IST visit on the previous day — the mistake `AGENTS.md`
 * already has a test guarding `lib/` against.
 */

export type Counted = { recordsAffected: number; detail: string };

/** Today, in the business timezone rather than the server's. */
const TODAY = sql`((now() AT TIME ZONE ${APP_TIMEZONE})::date)`;

/* -------------------------------------------------------------- nightly */

/**
 * A visit whose salesman never checked out.
 *
 * It is marked unverified and left for a manager to confirm. The duration is
 * deliberately NOT invented — guessing an end time puts hours on a record
 * nobody measured, and those hours reach a report looking exactly like measured
 * ones.
 */
export async function closeOpenVisits(): Promise<Counted> {
  const rows = await db
    .update(mbosVisits)
    .set({
      verified: false,
      unverifiedReason: sql`COALESCE(${mbosVisits.unverifiedReason}, 'Closed automatically at the end of the day — no check-out was recorded')`,
      updatedAt: new Date(),
    })
    .where(
      and(
        isNotNull(mbosVisits.checkInAt),
        isNull(mbosVisits.checkOutAt),
        lt(sql`(${mbosVisits.checkInAt} AT TIME ZONE ${APP_TIMEZONE})::date`, TODAY),
        /* Already-closed ones are skipped, so a re-run is free. */
        ne(mbosVisits.verified, false),
      ),
    )
    .returning({ id: mbosVisits.id });

  return { recordsAffected: rows.length, detail: `${rows.length} visits closed without a check-out` };
}

/*
 * NOTHING PUNCHES A SALESMAN OUT BUT THE SALESMAN.
 *
 * `markMissedCheckouts` used to close every day still open after midnight at
 * the last thing the app saw him do. Field salesmen who start at ten at night
 * to travel between cities were punched out in the small hours while still on
 * the road, so it is gone (October 2026). A day with no punch-out stays open;
 * it carries no verdict (`worked_seconds` stays null and the screens say "not
 * measured"), and the trail behind it stops at `mbos.location.serviceMaxDayHours`
 * after the stretch began, on the phone and in the positions route alike.
 * A forgotten punch-out is corrected through regularisation, by a person.
 *
 * ONE EXCEPTION, and it is not this job coming back: a day the TRAIL shows
 * ended at the salesman's approved home pin, an hour after he got back, is
 * read as closed at the minute he got home (`home_closed_at`). It never fires
 * on the road, so the night traveller above is untouched. See
 * docs/agents/home-time-and-field-integrity.md.
 */

/**
 * WHAT EACH DAY WAS, and how long it was worked.
 *
 * `mbos_attendance_days.status` and `worked_seconds` are derived caches whose
 * job was never written — so every row in the table read `absent` with no hours
 * against it, including days with a check-in, a check-out and two selfies, and
 * three screens drew a red pill saying so. The rule is
 * `lib/engines/attendance.ts` and the wiring is
 * `services/attendance-verdict-service.ts`.
 *
 * **In the nightly it takes no window, and that is the point of it being
 * here.** Leave approved this morning for last week, a holiday added to the
 * calendar afterwards and a changed threshold all reach BACKWARDS into days
 * already judged, and only a pass over everything carries the correction to
 * them. It costs a read and almost no writes: both columns are compared
 * against what is stored, so a converged table is rewritten nowhere.
 *
 * A day nobody punched out of keeps an open session and is not judged; it is
 * judged the night after a regularisation closes it.
 */
export async function rebuildAttendanceVerdicts(): Promise<Counted> {
  const { written, read, unjudged } = await recomputeAttendanceVerdicts();
  return {
    /* What was WRITTEN, never what was considered. A pass that reports its
       whole read as "affected" is how a job that changes nothing goes on
       looking busy. */
    recordsAffected: written,
    detail:
      `${written} of ${read} days re-judged` +
      (unjudged ? ` — ${unjudged} left alone, still open with no check-out` : ""),
  };
}

/**
 * Leads go stale, then archived.
 *
 * Archived is a FILTER, never a delete — a lead that went quiet for three
 * months is still the record of who was approached and what was said.
 */
export async function ageLeads(): Promise<Counted> {
  const config = await getConfig();
  const staleDays = config["mbos.leads.staleDays"];
  const archiveDays = config["mbos.leads.archiveDays"];

  /* ONE LEAD, so this sweeps `customers`. "Not converted" is `kind = 'lead'`
     now rather than a null pointer to a second row: a won lead has become the
     customer, and archiving one for going quiet would file away an account
     that is actively buying. */
  /* In one transaction with the tombstone: `openLeads` stops sending an
     archived lead, so without one it stayed on every handset that held it.
     See `lead-tombstone.ts`. */
  const archived = await db.transaction(async (tx) => {
  const rows = await tx
    .update(customers)
    .set({ leadArchived: true, leadArchivedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(customers.kind, "lead"),
        isNull(customers.deletedAt),
        /* A permanently Dead lead is read-only and is never swept. */
        isNull(customers.leadDeadAt),
        isNotNull(customers.leadStage),
        /* A third-party shop is a customer, not a quiet lead: archiving it
           filed away a shop a distributor is selling to. */
        eq(customers.thirdParty, false),
        eq(customers.leadArchived, false),
        lt(customers.leadLastActivityDate, sql`${TODAY} - ${archiveDays}::int`),
      ),
    )
    .returning({ id: customers.id });
  await tombstoneLeadFor(tx, rows.map((r) => r.id), null, "lead_archived");
  return rows;
  });

  /* Counted rather than written: `stage` is the salesperson's own reading of
     the lead, and overwriting "Negotiation" with a staleness flag would lose
     what they knew. The threshold surfaces them; it does not relabel them. */
  const [stale] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(customers)
    .where(
      and(
        eq(customers.kind, "lead"),
        isNull(customers.deletedAt),
        isNotNull(customers.leadStage),
        eq(customers.thirdParty, false),
        eq(customers.leadArchived, false),
        lt(customers.leadLastActivityDate, sql`${TODAY} - ${staleDays}::int`),
      ),
    );

  return {
    recordsAffected: archived.length,
    detail: `${archived.length} archived, ${stale?.n ?? 0} now stale`,
  };
}

/**
 * Customers with no coordinates. A count, not a fix.
 *
 * Route optimisation and visit validation both depend on coordinates, and the
 * brief requires the gap surfaced so somebody decides whether capturing them is
 * an early field task rather than a background nicety.
 */
export async function countCustomersWithoutGps(): Promise<Counted> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(customers)
    .where(isNull(customers.gpsLat));

  return { recordsAffected: row?.n ?? 0, detail: `${row?.n ?? 0} customers have no coordinates` };
}

/* --------------------------------------------------------------- hourly */

/**
 * Overdue tasks escalate to the manager.
 *
 * `escalatedAt` is written once and is what makes this idempotent — running the
 * sweep four times an hour costs nothing and tells nobody twice.
 */
export async function escalateOverdueTasks(): Promise<Counted> {
  const hours = (await getConfig())["mbos.tasks.escalationHours"];

  const due = await db
    .update(mbosTasks)
    .set({ escalatedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(mbosTasks.status, "open"),
        isNull(mbosTasks.escalatedAt),
        isNotNull(mbosTasks.dueDate),
        /*
         * `at time zone`, NOT a bare `::timestamptz`.
         *
         * `due_date` is a DATE, and a bare cast resolves its midnight in the
         * SESSION's zone — which is not a property of the row. One pooled
         * connection left in Asia/Kolkata by an earlier query read a task as
         * 18:30Z while the rest read it as 00:00Z, in one process, so a task
         * escalated five and a half hours early or late depending on which
         * connection the job happened to draw. Local Postgres runs in
         * Asia/Kolkata and agrees with itself, which is why it looked correct
         * here and misbehaved on the droplet.
         */
        lt(
          sql`(${mbosTasks.dueDate}::timestamp at time zone ${APP_TIMEZONE}) + (${hours}::int * interval '1 hour')`,
          sql`now()`,
        ),
      ),
    )
    .returning({ id: mbosTasks.id, title: mbosTasks.title, assignedToUserId: mbosTasks.assignedToUserId });

  for (const t of due) {
    if (!t.assignedToUserId) continue;
    /* The salesman is told "your manager has been told", so the manager is
       told. A lookup that fails costs the manager's bell, never the job. */
    let manager: ManagerOf = { ids: [], missing: false };
    let assigneeName = "the salesman";
    try {
      manager = await managerOf(t.assignedToUserId);
      const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, t.assignedToUserId)).limit(1);
      if (u?.name) assigneeName = u.name;
    } catch (err) {
      console.error("[mbos-jobs] task overdue: manager lookup failed", err);
    }
    await notifyEvent("field.task.overdue", {
      message: {
        title: "Task overdue",
        body: `${t.title} assigned to ${assigneeName} is past its date.`,
        kind: "warn",
        /* Whoever is told about SOMEBODY ELSE's task reads it on the Sales
           Dashboard's task list, at a desk; the handset's /tasks is their own. */
        href: "/sales/tasks",
      },
      to: {
        assignee: {
          userId: t.assignedToUserId,
          title: "Task overdue",
          body: `${t.title} is past its date and your manager has been told.`,
          kind: "warn",
          mbosHref: "/tasks",
        },
        manager: manager.ids
          .filter((id) => id !== t.assignedToUserId)
          .map((userId) => ({
            userId,
            title: "Task overdue",
            body: `${t.title} assigned to ${assigneeName} is past its date.${manager.missing ? ` ${NO_MANAGER}.` : ""}`,
            kind: "warn" as const,
            href: "/sales/tasks",
          })),
      },
    });
  }

  return { recordsAffected: due.length, detail: `${due.length} tasks escalated` };
}

/**
 * An approval sitting undecided past its window.
 *
 * Surfaced rather than auto-decided. Nobody's request is approved by a timer —
 * an approval with nowhere to go is a salesman standing in a shop waiting for
 * an answer that is not coming, and the fix is to tell somebody, not to guess.
 */
export async function escalateApprovals(): Promise<Counted> {
  const hours = (await getConfig())["mbos.approvals.escalationHours"];

  const stale = await db
    .select({ id: mbosApprovals.id, requestedByUserId: mbosApprovals.requestedByUserId })
    .from(mbosApprovals)
    .where(
      and(
        eq(mbosApprovals.state, "pending"),
        lt(mbosApprovals.requestedAt, sql`now() - (${hours}::int * interval '1 hour')`),
      ),
    );

  return { recordsAffected: stale.length, detail: `${stale.length} approvals past their window` };
}

/**
 * A sample whose follow-up date passed with no feedback recorded.
 *
 * Flagged, not closed. A sample nobody chased is a sample that was given away,
 * and the whole point is to make somebody chase it.
 */
export async function flagOverdueSamples(): Promise<Counted> {
  const rows = await db
    .select({ id: mbosSamples.id, customerId: mbosSamples.customerId })
    .from(mbosSamples)
    .where(
      and(
        eq(mbosSamples.trialOutcome, "pending"),
        isNotNull(mbosSamples.followUpDate),
        lt(mbosSamples.followUpDate, TODAY),
      ),
    );

  return { recordsAffected: rows.length, detail: `${rows.length} samples past their follow-up` };
}

/**
 * §P — a customer past their own reorder date gets a task, once.
 *
 * The CYCLE is the customer's own measured rhythm and not a company default, so
 * a fortnightly shop is chased at a fortnight and a quarterly one is left alone
 * — which is the whole reason this reads `cycle_days` rather than a flat number.
 *
 * ONCE is the load-bearing word. A nightly pass that raised a task every night
 * would put thirty rows on a salesman's list for one shop that has gone quiet,
 * and a list like that is one people stop reading — which costs far more than
 * the reminder was worth. The guard is the open task itself: while one is
 * standing for this customer nothing new is raised, so the reminder returns
 * only after somebody has dealt with the last one.
 *
 * Only accounts with a MEASURED cycle. `cycle_is_default` means nobody has seen
 * enough orders to know their rhythm, and chasing on the strength of a default
 * is chasing on the strength of a guess — the same rule the Call Log's quiet
 * window already follows.
 */
export async function raiseReorderFollowUps(): Promise<Counted> {
  const day = await today();

  const due = await db.execute<{
    id: string;
    name: string;
    salesmanId: string;
    days: number;
    cycleDays: number;
  }>(sql`
    select c.id, c.name,
           coalesce(c.sales_am_id, c.owner_id) as "salesmanId",
           (${day}::date - c.last_order_date)::int as days,
           c.cycle_days as "cycleDays"
      from customers c
     where c.kind = 'customer'
       and not c.third_party
       and c.status = 'active'
       and c.do_not_contact = false
       and c.last_order_date is not null
       -- A measured cycle only. A default is a guess, and chasing on a guess
       -- is how a quarterly buyer gets rung every month.
       and c.cycle_is_default = false
       and c.cycle_days > 0
       and (${day}::date - c.last_order_date) >= c.cycle_days
       and coalesce(c.sales_am_id, c.owner_id) is not null
       -- Raised ONCE. While a reorder task is standing for this shop nothing
       -- new is raised, so the reminder comes back only after somebody has
       -- dealt with the last one rather than every night for a month.
       and not exists (
         select 1 from mbos_tasks t
          where t.customer_id = c.id
            and t.source_type = 'reorder'
            and t.status in ('open', 'in_progress')
       )
     limit 200
  `);

  for (const row of due) {
    await db
      .insert(mbosTasks)
      .values({
        id: `mbos_task_${randomUUID().slice(0, 12)}`,
        title: `Due to reorder — ${row.name}`,
        description: `Last ordered ${row.days} days ago and they buy about every ${row.cycleDays}. Worth a call or a stop.`,
        assignedToUserId: row.salesmanId,
        priority: row.days >= row.cycleDays * 2 ? "high" : "medium",
        dueDate: day,
        customerId: row.id,
        status: "open",
        sourceType: "reorder",
        sourceId: row.id,
        createdById: row.salesmanId,
        updatedById: row.salesmanId,
      })
      .catch(() => {});
  }

  return { recordsAffected: due.length, detail: `${due.length} due to reorder` };
}

/* ----------------------------------------------------------- composites */

/**
 * What Expo made of the messages it accepted, read back.
 *
 * Hourly, which is comfortably inside Expo's 24-hour receipt window and the
 * only requirement there is. It is the sole path by which a dead token is ever
 * discovered: `DeviceNotRegistered` arrives here and nowhere else, and a token
 * nobody clears is one every future message is thrown away against while the
 * office reads an unbroken run of successes.
 *
 * Cheap by construction — one request per hundred outstanding tickets, and the
 * table is a worklist that empties itself, so a quiet hour costs one query
 * that finds nothing.
 */
async function readPushReceipts(): Promise<Counted> {
  const r = await collectPushReceipts();
  return {
    recordsAffected: r.checked,
    detail: r.checked
      ? `${r.delivered} delivered, ${r.failed} failed, ${r.tokensCleared} dead ${r.tokensCleared === 1 ? "token" : "tokens"} cleared`
      : "no push receipts outstanding",
  };
}

/**
 * Failed pushes older than the retention window, swept.
 *
 * Delivered ones are already gone — deleted the moment their receipt confirmed
 * them, because the notification row is the record and a second copy of "this
 * worked" earns nothing. What is left is the evidence of what did NOT arrive,
 * and it is kept only as long as somebody might read it.
 */
async function sweepPushFailures(): Promise<Counted> {
  const gone = await prunePushFailures();
  return { recordsAffected: gone, detail: `${gone} old push failures cleared` };
}

/**
 * Every recent day's allowances, worked out again.
 *
 * The sync refreshes a day the moment its records land; this is the net under
 * it. The trail that measures a trip arrives in batches, a punch-out can reach
 * the office after the batch that carried the trip, and a refresh that failed
 * in the sync is retried nowhere else. Idempotent — a day whose records have
 * not moved is rewritten to exactly what it already says.
 *
 * Hourly over the last two days, which is where the trail is still arriving;
 * nightly back as far as an expense may still be logged, which is also what
 * fills in the days nobody ever closed under the old Send day.
 */
async function refreshRecentAllowances(windowDays: number): Promise<Counted> {
  const { refreshDayMoney } = await import("./services/expense-submit-service");
  const day = await today();
  /* A tour date with no punch has no day record yet, so make those first. */
  const { tripDaysSince } = await import("./services/tour-trip-service");
  const { ensureDay } = await import("./services/expense-service");
  for (const d of await tripDaysSince(addDays(day, -windowDays))) await ensureDay(d.userId, d.day, null);
  const days = await db.execute<{ userId: string; day: string }>(sql`
    select d.user_id as "userId", d.day::text as day
      from mbos_expense_days d
     where d.day between ${addDays(day, -windowDays)}::date and ${day}::date
  `);
  let done = 0;
  for (const d of days) {
    try {
      await refreshDayMoney(d.userId, d.day);
      done++;
    } catch {
      /* One day that cannot be priced must not stop the rest. */
    }
  }
  return { recordsAffected: done, detail: `${done} of ${days.length} recent days' allowances refreshed` };
}

export async function mbosNightly(): Promise<Counted> {
  const parts = [
    await sweepPushFailures(),
    await closeOpenVisits(),
    /* Who each holiday reaches, before anything is judged against it. */
    await rebuildHolidays(),
    /* Home time before the verdicts, over a week: positions arrive late from
       a phone that was out of signal, and a day's deduction is only as good
       as the trail that has reached the office. */
    await measureHomeTime(7),
    /* AFTER the visit closer above, so what it closed is judged tonight. */
    await rebuildAttendanceVerdicts(),
    await ageLeads(),
    await raiseReorderFollowUps(),
    await countCustomersWithoutGps(),
    /* AFTER the closers, so a day closed tonight is priced tonight. */
    await refreshRecentAllowances((await getConfig())["mbos.expenses.backdatedDaysAllowed"]),
    /* §13 — the sequence, once a day. Its longest interval is four days, so a
       nightly pass is ample and an hourly one would re-derive the same events
       twenty-four times to raise nothing twenty-three of them. */
    await runNurturePass(),
  ];
  return {
    recordsAffected: parts.reduce((a, p) => a + p.recordsAffected, 0),
    detail: parts.map((p) => p.detail).join(" · "),
  };
}

/**
 * The current month's score, rebuilt hourly.
 *
 * The nightly job does both this month and the last one; this does only the
 * current month, and it exists because the handset reads the CACHE. Nightly
 * alone would mean a salesman who took three orders this morning saw
 * yesterday's figures all day, on the one screen whose whole purpose is to
 * tell him where he stands right now.
 *
 * It is one pass over one month of orders for the whole company, which at this
 * size is cheap enough to do every hour and far too expensive to do on every
 * handset's sync.
 */
async function refreshPerformance(): Promise<Counted> {
  const day = await today();
  const { people } = await recomputeSalesPerformance(day.slice(0, 7), day);
  return { recordsAffected: people, detail: `${people} scored for ${day.slice(0, 7)}` };
}

/**
 * The attendance photographs past their window, deleted.
 *
 * HERE rather than in the nightly, because the retention window is a number on
 * a screen. Swept once a night, "72 hours" would mean up to ninety-six for
 * anybody who checked in during the morning — and the gap between what a
 * setting says and what it does is exactly the kind of thing nobody notices
 * until it is the subject of an argument about somebody's pay.
 */
/**
 * Field tasks that collect customer data and whose shop's record now has it,
 * whoever put it there — the CRM, the sheet, another salesman — complete
 * themselves. Hourly is the net under the contact screens, which settle at
 * once.
 */
async function settleTasksFromRecords(): Promise<Counted> {
  const { settleLinkedTasks } = await import("./services/task-link-service");
  const { completed } = await settleLinkedTasks();
  return {
    recordsAffected: completed,
    detail: completed ? `${completed} field tasks completed from the customer record` : "no field task completed from the record",
  };
}

async function sweepSelfies(): Promise<Counted> {
  const { sweepAttendanceSelfies } = await import("./services/attachment-service");
  const { swept } = await sweepAttendanceSelfies();
  return {
    recordsAffected: swept,
    detail: swept ? `${swept} attendance photographs deleted` : "no photographs past their window",
  };
}

/**
 * The last two days' verdicts, on the hour.
 *
 * HERE as well as in the nightly for the same reason the salesman score is: it
 * is a cache a SCREEN reads. A verdict rebuilt only at night means the
 * attendance screen shows every one of today's days as `absent` until the
 * following morning — which is the bug this whole thing was written to end,
 * merely twelve hours smaller. A man who checks out at two o'clock should not
 * read as absent at three.
 *
 * Two days rather than one because a day closes late: a handset that was out
 * of signal at six posts its check-out at nine, and a night shift punched in
 * at ten is punched out after midnight — both land on a date that is no longer
 * today. Anything older than that is the nightly's, which takes no
 * window at all.
 */
/**
 * HOME TIME for the last `days` days, today included — see
 * `home-time-service.ts`. Runs before every verdict pass, because the verdict
 * reads what this writes.
 */
export async function measureHomeTime(days: number): Promise<Counted> {
  const day = await today();
  const { read, written, measured } = await recomputeHomeTime({ from: addDays(day, -(days - 1)), to: day });
  return {
    recordsAffected: written,
    detail: `home time: ${written} of ${read} days changed, ${measured} measured from the trail`,
  };
}

async function judgeRecentDays(): Promise<Counted> {
  await measureHomeTime(2);
  const day = await today();
  const { written, read } = await recomputeAttendanceVerdicts({
    from: addDays(day, -1),
    to: day,
  });
  return { recordsAffected: written, detail: `${written} of ${read} recent days re-judged` };
}

/**
 * Who each state, district, city, area and named holiday reaches, resolved
 * again. Every write that can move the answer already rebuilds it; this is the
 * net under all of them — a salesman granted the field app, or a place tree
 * re-imported, moves it without passing through a holiday screen.
 */
async function rebuildHolidays(): Promise<Counted> {
  const { rebuildHolidayMembers } = await import("./services/holiday-service");
  const { holidays, changed } = await rebuildHolidayMembers();
  return { recordsAffected: changed, detail: `${changed} of ${holidays} holidays re-resolved` };
}

export async function mbosHourly(): Promise<Counted> {
  const parts = [
    await escalateOverdueTasks(),
    await escalateApprovals(),
    await flagOverdueSamples(),
    /* §16 — the chase ladder, hourly, because the day a rung falls due is the
       day somebody should ring rather than the following morning. It is safe
       at any cadence: the count and the task key both move together, so a pass
       that runs twice in an hour asks once. */
    await chaseSampleReviews(),
    await flagSamplesPastDelivery(),
    await refreshPerformance(),
    await rebuildHolidays(),
    await judgeRecentDays(),
    await readPushReceipts(),
    await sweepSelfies(),
    await settleTasksFromRecords(),
    await refreshRecentAllowances(1),
  ];
  return {
    recordsAffected: parts.reduce((a, p) => a + p.recordsAffected, 0),
    detail: parts.map((p) => p.detail).join(" · "),
  };
}

/* ------------------------------------------------- §13/§16 the nurture pass */

/**
 * Anything that can insert and select: `db` itself, or a transaction handle.
 *
 * The two callers are the scheduled pass below and the sample actions, which
 * raise the same tasks inside the transaction that produced the event. Sharing
 * one writer type is what keeps a sample's dispatch and the task chasing it
 * from being two writes that can half-happen.
 */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type NurtureWriter = Tx | typeof db;

/**
 * Who a nurture task belongs to, resolved from the lead.
 *
 * A task with nobody's name on it is a task nobody does, so a row whose owner
 * cannot be resolved is SKIPPED rather than assigned to whoever happens to be
 * handy — and the gap is visible where it belongs, on the console's list of
 * leads with no manager, rather than as work quietly landing on one person.
 */
async function nurtureOwners(
  tx: NurtureWriter,
  customerId: string,
): Promise<{ lead_manager: string | null; salesman: string | null }> {
  const [row] = await tx
    .select({
      leadManagerId: customers.leadManagerId,
      salesAmId: customers.salesAmId,
      ownerId: customers.ownerId,
    })
    .from(customers)
    .where(eq(customers.id, customerId));

  return {
    lead_manager: row?.leadManagerId ?? null,
    /* The salesman half falls through the same way `sales-attribution.ts`
       does — the seat first, the owner after — because the person who is
       expected to collect a GST number is the person whose book it is. */
    salesman: row?.salesAmId ?? row?.ownerId ?? null,
  };
}

/**
 * Raise whatever the sequence says should exist for these events, and nothing
 * that already does.
 *
 * The keys are read back before anything is written, which is what makes this
 * safe to call from a scheduled pass AND from the action that caused the event
 * — the ordinary case is that the action raised it seconds ago and the nightly
 * finds nothing to do. There is no unique index behind this on purpose:
 * `mbos_tasks` is a general table and a partial index for one source type
 * would be a migration in somebody else's file, so the check is a read inside
 * the same transaction instead.
 */
export async function raiseNurtureTasks(
  tx: NurtureWriter,
  input: {
    customerId: string;
    events: readonly NurtureEvent[];
    today: string;
    config: NurtureConfig;
    salesmanId?: string | null;
  },
): Promise<number> {
  if (!input.events.length) return 0;

  /* NO NURTURE TASKS ARE RAISED FOR A DEAD LEAD — it takes no new work, and the
     database would refuse the insert. */
  if (await isLeadDead(input.customerId)) return 0;

  const candidates = tasksDueFor(input.events, input.today, input.config);
  if (!candidates.length) return 0;

  const existing = await tx
    .select({ sourceId: mbosTasks.sourceId })
    .from(mbosTasks)
    .where(
      and(
        eq(mbosTasks.sourceType, NURTURE_SOURCE_TYPE),
        inArray(
          mbosTasks.sourceId,
          candidates.map((c) => c.sourceId),
        ),
      ),
    );
  const held = new Set(existing.map((r) => r.sourceId).filter(Boolean) as string[]);
  /* The handset raises its own review task on receipt. One per sample. */
  for (const c of candidates) {
    if (!c.sourceId.startsWith("sample_received:")) continue;
    const sampleId = c.sourceId.slice(c.sourceId.lastIndexOf(":") + 1);
    if ((await openSampleReviewTaskIds(tx, sampleId)).length) held.add(c.sourceId);
  }

  const owners = await nurtureOwners(tx, input.customerId);
  const rows = candidates
    .filter((c) => !held.has(c.sourceId))
    .map((c) => {
      const assignee =
        c.owner === "salesman" ? (input.salesmanId ?? owners.salesman) : owners[c.owner];
      return assignee ? { task: c, assignee } : null;
    })
    .filter((r): r is { task: (typeof candidates)[number]; assignee: string } => r !== null);

  if (!rows.length) return 0;

  await tx.insert(mbosTasks).values(
    rows.map(({ task, assignee }) => ({
      id: `mbos_task_${randomUUID().slice(0, 12)}`,
      title: task.title,
      description: task.detail,
      assignedToUserId: assignee,
      customerId: input.customerId,
      dueDate: task.dueDate,
      status: "open" as const,
      sourceType: task.sourceType,
      sourceId: task.sourceId,
    })),
  );

  return rows.length;
}

/**
 * The chasing is over — close what was raised for it.
 *
 * Closed rather than deleted, and only where it is still open: a task somebody
 * already did is a record of them doing it, and rewriting its completion note
 * because a job caught up afterwards would take the credit away. `cancelled`
 * is the honest status for work the world overtook — it was never done, and
 * calling it done would put it in the count of what somebody got through.
 */
export async function closeNurtureTasks(
  tx: NurtureWriter,
  sourceIds: readonly string[],
  reason: string,
): Promise<number> {
  if (!sourceIds.length) return 0;
  const closed = await tx
    .update(mbosTasks)
    .set({
      status: "cancelled",
      completionNote: reason,
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(mbosTasks.sourceType, NURTURE_SOURCE_TYPE),
        inArray(mbosTasks.sourceId, [...sourceIds]),
        inArray(mbosTasks.status, ["open", "in_progress"]),
      ),
    )
    .returning({ id: mbosTasks.id });
  return closed.length;
}

/**
 * Every open nurture task raised against one row — the sample, usually.
 *
 * Read by `cancelSample` and by the delivery step, which have to close the
 * chasing without knowing which rungs were ever reached. The key is
 * `<trigger>:<owner>:<after>:<sourceId>` for a sequence row and
 * `sample_review:<sourceId>:<n>` for a chase, so the row's own id appears
 * either at the end or between two colons.
 *
 * **It is matched with string functions rather than with `LIKE`, deliberately.**
 * Every id in this codebase carries an underscore in its prefix — `smp_`,
 * `apr_` — and `_` is LIKE's own single-character wildcard, so `%:smp_a1b2`
 * would happily match a task belonging to `smp` + any character + `a1b2`. That
 * is a closing sweep reaching another sample's tasks, which is silent, rare,
 * and impossible to reproduce from the outside.
 */
export async function openNurtureTaskIdsFor(
  tx: NurtureWriter,
  sourceRowId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ sourceId: mbosTasks.sourceId })
    .from(mbosTasks)
    .where(
      and(
        eq(mbosTasks.sourceType, NURTURE_SOURCE_TYPE),
        inArray(mbosTasks.status, ["open", "in_progress"]),
        or(
          sql`right(${mbosTasks.sourceId}, ${sourceRowId.length + 1}) = ${`:${sourceRowId}`}`,
          sql`strpos(${mbosTasks.sourceId}, ${`:${sourceRowId}:`}) > 0`,
        ),
      ),
    );
  return rows.map((r) => r.sourceId).filter((s): s is string => Boolean(s));
}

/** The task types a sample raises outside the nurture sequence: the handset's. */
const HANDSET_SAMPLE_TASKS = ["sample_review", "sample_in_transit"];

/**
 * The sample is settled — close every open task raised for it, whichever app
 * raised it. One door's verdict used to leave the other door's tasks open.
 */
export async function closeSampleTasks(tx: NurtureWriter, sampleId: string, reason: string): Promise<void> {
  await closeNurtureTasks(tx, await openNurtureTaskIdsFor(tx, sampleId), reason);
  await tx
    .update(mbosTasks)
    .set({ status: "cancelled", completionNote: reason, completedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        inArray(mbosTasks.sourceType, HANDSET_SAMPLE_TASKS),
        eq(mbosTasks.sourceId, sampleId),
        inArray(mbosTasks.status, ["open", "in_progress"]),
      ),
    );
}

/**
 * Every open "ask them how the trial went" task for one sample, under all three
 * spellings: the handset's receipt, the sequence's row and the chase ladder.
 * There is to be one such task at a time.
 */
export async function openSampleReviewTaskIds(tx: NurtureWriter, sampleId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: mbosTasks.id })
    .from(mbosTasks)
    .where(
      and(
        inArray(mbosTasks.status, ["open", "in_progress"]),
        or(
          and(eq(mbosTasks.sourceType, "sample_review"), eq(mbosTasks.sourceId, sampleId)),
          and(
            eq(mbosTasks.sourceType, NURTURE_SOURCE_TYPE),
            or(
              sql`(left(${mbosTasks.sourceId}, 16) = 'sample_received:' and right(${mbosTasks.sourceId}, ${sampleId.length + 1}) = ${`:${sampleId}`})`,
              sql`strpos(${mbosTasks.sourceId}, ${`sample_review:${sampleId}:`}) = 1`,
            ),
          ),
        ),
      ),
    );
  return rows.map((r) => r.id);
}

/** The window the pass looks back over. See `runNurturePass`. */
const NURTURE_LOOKBACK_DAYS = 60;

/**
 * The scheduled half of §13: read what has happened, raise what is due.
 *
 * It looks back a bounded window rather than over the whole book, because the
 * sequence's longest interval is four days and re-deriving five years of
 * events every night to raise nothing is a pass that gets switched off the
 * first time it is slow. Anything older than the window has either been raised
 * already — the keys are stable, so it would be dropped — or belongs to a lead
 * nobody has touched since spring, which is a report rather than a task.
 *
 * ONE OF THE FIFTEEN TRIGGERS IS STILL NOT WIRED HERE, and that is deliberate
 * rather than unfinished: `delivery_completed` needs a dispatch mark MahekOne
 * does not record yet. It raises correctly the moment something calls
 * `raiseNurtureTasks` with it.
 * TODO(integration): `delivery_completed` once dispatch is recorded.
 *
 * **`expected_reorder` USED TO BE ON THAT LIST AND MAHEK HAS DECIDED
 * OTHERWISE.** The argument for leaving it off was that the Call Log already
 * chases a reorder, and a second list chasing the same one would ring the
 * customer twice with two people each believing they were the only one. What
 * that argument missed is that the two lists are not the same list and were
 * never going to be: the Call Log is a telecaller's four hundred names ordered
 * by what is worth doing this morning, and this is one named lead manager's
 * task with a date on it, on an account somebody has been put in charge of. So
 * the rung is raised for the accounts that HAVE a lead manager and for no
 * others — `nurtureOwners` resolves that seat and a row with nobody in it is
 * skipped — which is the narrowest set that honours the decision. The overlap
 * is real on exactly those accounts and is named here rather than papered
 * over: see the note below the query.
 */
export async function runNurturePass(): Promise<Counted> {
  const config = await getConfig();
  const day = await today();
  const since = addDays(day, -NURTURE_LOOKBACK_DAYS);
  const nurtureConfig: NurtureConfig = {
    sampleReviewChaseDays: config["leads.sampleReviewChaseDays"],
  };
  /* The repeat-order call is dated by the queue engine's own `routineDayFor`,
     so it reads the queue's own three settings rather than a second copy of
     the 70% figure. See `expectedReorderEvent`. */
  const routineConfig: RoutineCallConfig = {
    "queue.routineCallPercent": config["queue.routineCallPercent"],
    "queue.routineConfidenceSwing": config["queue.routineConfidenceSwing"],
    "queue.routineMinCycleDays": config["queue.routineMinCycleDays"],
  };

  /* Every date below is derived in the business's own zone, in SQL, naming it
     — a bare cast would put an event that happened at 1am IST on the previous
     day and the whole sequence would be one rung early for anybody working
     late. */
  const dayOf = (column: SQL | AnyColumn) =>
    sql<string>`((${column} AT TIME ZONE ${APP_TIMEZONE})::date)::text`;

  type Candidate = NurtureEvent & { customerId: string; salesmanId: string | null };
  const candidates: Candidate[] = [];

  /* A lead becoming a Prospect: the sequence's own starting gun, and four of
     the fifteen rows hang off it. */
  const prospects = await db
    .select({
      customerId: leadStageTransitions.customerId,
      on: dayOf(leadStageTransitions.at),
    })
    .from(leadStageTransitions)
    .where(
      and(
        eq(leadStageTransitions.toStage, "prospect"),
        sql`((${leadStageTransitions.at} AT TIME ZONE ${APP_TIMEZONE})::date) >= ${since}`,
      ),
    );
  for (const p of prospects) {
    candidates.push({
      trigger: "prospect_created",
      sourceId: p.customerId,
      on: p.on,
      customerId: p.customerId,
      salesmanId: null,
    });
  }

  const negotiations = await db
    .select({
      customerId: leadStageTransitions.customerId,
      on: dayOf(leadStageTransitions.at),
    })
    .from(leadStageTransitions)
    .where(
      and(
        eq(leadStageTransitions.toStage, "negotiation"),
        sql`((${leadStageTransitions.at} AT TIME ZONE ${APP_TIMEZONE})::date) >= ${since}`,
      ),
    );
  for (const n of negotiations) {
    candidates.push({
      trigger: "negotiation",
      sourceId: n.customerId,
      on: n.on,
      customerId: n.customerId,
      salesmanId: null,
    });
  }

  /* A salesman's visit to a lead. The manager's verification call the day
     after is the check that the visit happened and that Mahek was explained,
     which no amount of GPS proves. */
  const visits = await db
    .select({
      id: mbosVisits.id,
      customerId: mbosVisits.customerId,
      salesmanId: mbosVisits.salesmanId,
      on: dayOf(mbosVisits.checkInAt),
    })
    .from(mbosVisits)
    .innerJoin(customers, eq(customers.id, mbosVisits.customerId))
    .where(
      and(
        isNotNull(mbosVisits.checkInAt),
        isNotNull(customers.leadStage),
        /* A third-party shop keeps its old stage; it is a customer somebody else bills, never nurtured as a lead (`everALead`). */
        eq(customers.thirdParty, false),
        sql`((${mbosVisits.checkInAt} AT TIME ZONE ${APP_TIMEZONE})::date) >= ${since}`,
      ),
    );
  for (const v of visits) {
    candidates.push({
      trigger: "salesman_visit",
      sourceId: v.id,
      on: v.on,
      customerId: v.customerId,
      salesmanId: v.salesmanId,
    });
  }

  /* The sample's own three marks. Each is a different question asked of a
     different person, which is why they are three rows of the sequence and not
     one "chase the sample" task that means whatever the reader assumes. */
  const samples = await db
    .select({
      id: mbosSamples.id,
      customerId: mbosSamples.customerId,
      salesmanId: mbosSamples.salesmanId,
      requestedOn: dayOf(mbosSamples.serverCreatedAt),
      dispatchedOn: dayOf(mbosSamples.dispatchedAt),
      receivedOn: dayOf(mbosSamples.receivedAt),
      trialOutcome: mbosSamples.trialOutcome,
      reviewedOn: dayOf(mbosSamples.reviewedAt),
    })
    .from(mbosSamples)
    .where(sql`((${mbosSamples.serverCreatedAt} AT TIME ZONE ${APP_TIMEZONE})::date) >= ${since}`);

  for (const s of samples) {
    const base = { customerId: s.customerId, salesmanId: s.salesmanId };
    candidates.push({ trigger: "sample_requested", sourceId: s.id, on: s.requestedOn, ...base });
    if (s.dispatchedOn) {
      candidates.push({ trigger: "sample_dispatched", sourceId: s.id, on: s.dispatchedOn, ...base });
    }
    if (s.receivedOn) {
      candidates.push({ trigger: "sample_received", sourceId: s.id, on: s.receivedOn, ...base });
    }
    /* `sample_approved` is the CUSTOMER approving it, not the office — the row
       reads "They liked it. Ask what they want and when." An office approval
       is what puts a sample on a courier and nothing to ring anybody about. */
    if (s.trialOutcome === "approved" && s.reviewedOn) {
      candidates.push({ trigger: "sample_approved", sourceId: s.id, on: s.reviewedOn, ...base });
    }
  }

  /* The day the customer said they would place the order. §18's whole point is
     that "interested" is not a report, and this is the task that goes and
     collects the answer on the day that was named.

     A DATE IS ENOUGH HERE, deliberately, and it is the one reader of these
     columns that does not apply §3.4's commitment rule. Everything that
     COUNTS a commitment demands a quantity or a value beside the day — see
     `lib/lead-commitment.ts` — but this raises the follow-up CALL, and a lead
     where nobody could say how much is precisely the one somebody has to ring
     back about. Skipping it here would take the uncounted promises off every
     screen at once, which is the opposite of what keeping them was for. */
  const expected = await db
    .select({ id: customers.id, on: customers.leadExpectedOrderDate })
    .from(customers)
    .where(
      and(
        isNotNull(customers.leadExpectedOrderDate),
        isNotNull(customers.leadStage),
        /* A third-party shop keeps its old stage; it is a customer somebody else bills, never nurtured as a lead (`everALead`). */
        eq(customers.thirdParty, false),
        sql`${customers.leadExpectedOrderDate} >= ${since}`,
      ),
    );
  for (const e of expected) {
    if (!e.on) continue;
    candidates.push({
      trigger: "expected_order_date",
      sourceId: e.id,
      on: e.on,
      customerId: e.id,
      salesmanId: null,
    });
  }

  /* An order from a funnel customer: the delivery is followed from here. */
  const ordered = await db
    .select({
      id: orders.id,
      customerId: orders.customerId,
      on: dayOf(orders.orderedAt),
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(
      and(
        isNotNull(customers.leadStage),
        /* A third-party shop keeps its old stage; it is a customer somebody else bills, never nurtured as a lead (`everALead`). */
        eq(customers.thirdParty, false),
        sql`((${orders.orderedAt} AT TIME ZONE ${APP_TIMEZONE})::date) >= ${since}`,
      ),
    );
  for (const o of ordered) {
    candidates.push({
      trigger: "order_received",
      sourceId: o.id,
      on: o.on,
      customerId: o.customerId,
      salesmanId: null,
    });
  }

  /* A bill falling due on a funnel customer. `due_date` is a stored DATE and
     is compared to another date — there is no instant here to truncate. */
  const dueBills = await db
    .select({ id: bills.id, customerId: bills.customerId, on: bills.dueDate })
    .from(bills)
    .innerJoin(customers, eq(customers.id, bills.customerId))
    .where(
      and(
        isNotNull(bills.dueDate),
        isNotNull(customers.leadStage),
        /* A third-party shop keeps its old stage; it is a customer somebody else bills, never nurtured as a lead (`everALead`). */
        eq(customers.thirdParty, false),
        sql`${bills.dueDate} >= ${since}`,
      ),
    );
  for (const b of dueBills) {
    if (!b.on) continue;
    candidates.push({
      trigger: "payment_due",
      sourceId: b.id,
      on: b.on,
      customerId: b.customerId,
      salesmanId: null,
    });
  }

  /*
   * §13's last rung: the shop whose own rhythm says it is about due to buy
   * again.
   *
   * **THE DAY IS NOT DERIVED IN SQL, and that is the point of reading four
   * columns instead of writing a `CASE`.** `cycle_days * 0.7` is expressible
   * in a query and would have been shorter — and it would be a second
   * definition of the routine percentage, blind to the confidence swing and to
   * the short-cycle carve-out, and silently unchanged on the day somebody
   * edited the setting on the Settings screen. The four columns are the
   * caches `lib/recompute.ts` already maintains; `expectedReorderEvent` turns
   * them into a day by asking the queue engine's own function.
   *
   * **MEASURED CYCLES ONLY, and the filter is in the WHERE clause as well as
   * in the engine.** `cycle_is_default` is true on most of this book — nobody
   * has measured a shop with one order or none — and reading those rows only
   * to have the engine drop every one of them would be a table scan a night
   * for nothing.
   *
   * **`lead_stage` NOT NULL is what keeps this to the funnel**, the same
   * narrowing every other trigger above uses. Without it the pass would offer
   * a repeat-order call on all five thousand shops of the imported master, and
   * the ones that also carry a lead manager would get it — which is not what
   * §13 is, and would land as a list nobody could work in an afternoon. WHERE
   * IT DOES OVERLAP the Call Log's own order chasing is on a funnel account
   * with a lead manager, and that is a real overlap rather than one this
   * comment can argue away: the same shop can be on a telecaller's list for a
   * reorder and on the manager's task list for the same reorder on the same
   * week. Mahek has asked for the call; whether the Call Log should hold those
   * accounts back the way it holds back a working lead is their decision to
   * make and is not taken here.
   */
  const reorderCandidates = await db
    .select({
      id: customers.id,
      lastOrderOn: customers.lastOrderDate,
      cycleDays: customers.cycleDays,
      cycleIsDefault: customers.cycleIsDefault,
      cycleConfidence: customers.cycleConfidence,
    })
    .from(customers)
    .where(
      and(
        isNotNull(customers.leadStage),
        /* A third-party shop keeps its old stage; it is a customer somebody else bills, never nurtured as a lead (`everALead`). */
        eq(customers.thirdParty, false),
        isNotNull(customers.leadManagerId),
        // Nobody is nurtured from the trash.
        isNull(customers.deletedAt),
        isNotNull(customers.lastOrderDate),
        eq(customers.cycleIsDefault, false),
      ),
    );
  for (const r of reorderCandidates) {
    const due = expectedReorderEvent(
      {
        customerId: r.id,
        lastOrderOn: r.lastOrderOn,
        cycleDays: r.cycleDays,
        cycleIsDefault: r.cycleIsDefault,
        cycleConfidence: r.cycleConfidence,
      },
      day,
      routineConfig,
      NURTURE_LOOKBACK_DAYS,
    );
    if (!due) continue;
    candidates.push({ ...due, customerId: r.id, salesmanId: null });
  }

  /* Grouped by customer, because the owner of a task is a fact about the LEAD
     and reading it once per event would be one query per row. */
  const byCustomer = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byCustomer.get(c.customerId);
    if (list) list.push(c);
    else byCustomer.set(c.customerId, [c]);
  }

  let raised = 0;
  for (const [customerId, list] of byCustomer) {
    raised += await raiseNurtureTasks(db, {
      customerId,
      events: list,
      today: day,
      config: nurtureConfig,
      salesmanId: list.find((c) => c.salesmanId)?.salesmanId ?? null,
    });
  }

  return {
    recordsAffected: raised,
    detail: `${raised} nurture tasks raised from ${candidates.length} events`,
  };
}

/**
 * §16 — ask again, and keep asking.
 *
 * The ladder is day 2, then 4, then 6, and the last interval repeats until
 * there is an answer. A ladder that gave up would quietly turn every
 * hard-to-reach customer into a write-off with nobody's decision behind it:
 * the sample was given away, nobody knows what they thought, and no screen
 * ever said so.
 *
 * The count on the sample is what the engine reads to know which rung it is
 * on, so it is bumped in the same transaction as the task. Bumping it without
 * raising the task would silently skip a rung; raising without bumping would
 * ask for ever on day two.
 */
export async function chaseSampleReviews(): Promise<Counted> {
  const config = await getConfig();
  const day = await today();
  const ladder = config["leads.sampleReviewChaseDays"];

  const waiting = await db
    .select({
      id: mbosSamples.id,
      customerId: mbosSamples.customerId,
      salesmanId: mbosSamples.salesmanId,
      state: mbosSamples.state,
      receivedOn: sql<string | null>`((${mbosSamples.receivedAt} AT TIME ZONE ${APP_TIMEZONE})::date)::text`,
      chaseCount: mbosSamples.reviewChaseCount,
      lastChasedOn: sql<string | null>`((${mbosSamples.lastReviewChaseAt} AT TIME ZONE ${APP_TIMEZONE})::date)::text`,
    })
    .from(mbosSamples)
    .where(inArray(mbosSamples.state, ["received", "trial_done"]));

  let chased = 0;
  for (const s of waiting) {
    const due = sampleChaseDue(
      {
        id: s.id,
        state: s.state,
        receivedOn: s.receivedOn,
        chaseCount: s.chaseCount,
        lastChasedOn: s.lastChasedOn,
      },
      day,
      ladder,
    );
    if (!due) continue;
    if (await isLeadDead(s.customerId)) continue;
    /* A lost or parked lead is not being chased for anything. */
    const [lead] = await db
      .select({ stage: customers.leadStage })
      .from(customers)
      .where(eq(customers.id, s.customerId))
      .limit(1);
    if (lead?.stage === "lost" || lead?.stage === "on_hold") continue;

    const owners = await nurtureOwners(db, s.customerId);
    const assignee = owners.lead_manager ?? owners.salesman;
    /* Nobody to chase means nobody to chase. The lead with no manager is the
       console's own list; inventing an assignee here would bury it. */
    if (!assignee) continue;

    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: mbosTasks.id })
        .from(mbosTasks)
        .where(
          and(eq(mbosTasks.sourceType, due.sourceType), eq(mbosTasks.sourceId, due.sourceId)),
        );
      if (existing) return;

      /* One ask on the list at a time. The first ask may already be there, raised
         by the receipt; a later one replaces the unanswered one before it. */
      const open = await openSampleReviewTaskIds(tx, s.id);
      if (open.length && due.chaseNumber === 1) {
        await tx
          .update(mbosSamples)
          .set({ reviewChaseCount: 1, lastReviewChaseAt: new Date(), updatedAt: new Date() })
          .where(eq(mbosSamples.id, s.id));
        return;
      }
      if (open.length) {
        await tx
          .update(mbosTasks)
          .set({ status: "cancelled", completionNote: "Asked again.", completedAt: new Date(), updatedAt: new Date() })
          .where(inArray(mbosTasks.id, open));
      }

      await tx.insert(mbosTasks).values({
        id: `mbos_task_${randomUUID().slice(0, 12)}`,
        title: due.title,
        description: due.detail,
        assignedToUserId: assignee,
        customerId: s.customerId,
        dueDate: due.dueOn,
        /* A third ask is not the same kind of task as a first one. */
        priority: due.chaseNumber >= 3 ? "high" : "medium",
        status: "open",
        sourceType: due.sourceType,
        sourceId: due.sourceId,
      });

      await tx
        .update(mbosSamples)
        .set({
          reviewChaseCount: due.chaseNumber,
          lastReviewChaseAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(mbosSamples.id, s.id));
      chased += 1;
    });
  }

  return { recordsAffected: chased, detail: `${chased} sample reviews chased` };
}

/**
 * A sample sent and not arrived by the day the courier promised.
 *
 * Flagged, never advanced. `state` is what somebody did, and moving a sample to
 * `received` because a date passed would put a delivery on the record that
 * nobody witnessed — the whole reason `receivedAt` says "confirmed by
 * the customer or the salesman, not by the courier".
 *
 * The flag is a task rather than a column: the useful output of "this docket
 * has not moved in five days" is somebody ringing the courier, and a column
 * nobody queries is a fact nobody acts on.
 */
export async function flagSamplesPastDelivery(): Promise<Counted> {
  const day = await today();

  const late = await db
    .select({
      id: mbosSamples.id,
      customerId: mbosSamples.customerId,
      salesmanId: mbosSamples.salesmanId,
      courierName: mbosSamples.courierName,
      trackingNumber: mbosSamples.trackingNumber,
      expected: mbosSamples.expectedDeliveryDate,
    })
    .from(mbosSamples)
    .where(
      and(
        eq(mbosSamples.state, "dispatched"),
        isNotNull(mbosSamples.expectedDeliveryDate),
        lt(mbosSamples.expectedDeliveryDate, TODAY),
      ),
    );

  let flagged = 0;
  for (const s of late) {
    const sourceId = `sample_late:${s.id}`;
    if (await isLeadDead(s.customerId)) continue;
    const owners = await nurtureOwners(db, s.customerId);
    const assignee = owners.lead_manager ?? s.salesmanId;
    if (!assignee) continue;

    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: mbosTasks.id })
        .from(mbosTasks)
        .where(and(eq(mbosTasks.sourceType, NURTURE_SOURCE_TYPE), eq(mbosTasks.sourceId, sourceId)));
      /* Once per sample, not once per night. A parcel five days late is one
         problem, and five identical tasks about it is a list nobody reads. */
      if (existing) return;

      await tx.insert(mbosTasks).values({
        id: `mbos_task_${randomUUID().slice(0, 12)}`,
        title: "Sample has not arrived",
        description:
          `It was due on ${s.expected}` +
          (s.courierName ? ` with ${s.courierName}` : "") +
          (s.trackingNumber ? ` on docket ${s.trackingNumber}` : "") +
          ". Chase the courier, and confirm with the customer whether it has landed.",
        assignedToUserId: assignee,
        customerId: s.customerId,
        dueDate: day,
        priority: "high",
        status: "open",
        sourceType: NURTURE_SOURCE_TYPE,
        sourceId,
      });
      flagged += 1;
    });
  }

  return { recordsAffected: flagged, detail: `${flagged} samples past their delivery date` };
}
