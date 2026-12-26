import "server-only";
import { and, asc, eq, gte, inArray, lte, ne, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  calls,
  customers,
  monthlyTargets,
  orders,
  queueSnapshots,
  reminders,
  users,
} from "@/db/schema";
import { getConfig } from "../config/store";
import { cached } from "../reference-cache";
import { ASSIGNED_TO_SQL, resolveScope, scopedUserIds, scopedToUsers} from "../access-control";
import {
  buildQueue,
  type QueueCandidate,
  type QueueResult,
  callValuePaise,
} from "../engines/queue";
import { nextStep, type NextStep } from "../engines/next-step";
import { today } from "../recompute";
import { leadOrCustomerSql } from "../lead-identity";
import { billedValueSql } from "../order-status";
import { getPaymentFollowUpPlan, paymentCadencesFor, type PaymentCadence } from "./payment-service";
import {
  businessDate,
  dayBoundaryWindow,
  type BusinessDate,
  monthKey,
  previousWorkingDay,
} from "../business-date";

/* ---------------------------------------------------------------------------
 * E2 wiring.
 *
 * The queue is COMPUTED ON REQUEST and never persisted. It changes
 * continuously as calls are logged through the day, and a stale stored queue
 * is worse than a slow computed one.
 * ------------------------------------------------------------------------- */

/**
 * A queue entry plus the customer detail the row and its call panel need.
 * Carried through from the candidate scan so opening a panel costs nothing.
 */
export type QueueRow = QueueResult["entries"][number] & {
  contactPerson: string | null;
  phone: string;
  city: string;
  ownerName: string | null;
  /** Whose call this is, by the assignment rule. Shown on team lists. */
  assignedToName: string | null;
  kind: "lead" | "customer";
  /** Active, or gone quiet past twice their own cycle. Never `deactivated`. */
  status: "active" | "inactive" | "deactivated" | "lost" | "dead";
  /** Asked for already, and waiting on a manager. Stops a second request. */
  deactivationRequested: boolean;
  /** The resolver's cached display word (adds "At Risk"); null = not computed yet. */
  statusWord: string | null;
  slowPayer: boolean;
  lastOrderDate: string | null;
  lastOrderValue: number;
  creditTermDays: number;
  openComplaint: string | null;
  /**
   * How many times in a row we have rung and nobody answered.
   *
   * Carried onto the row so the call panel can say "this is the third attempt"
   * on a No Answer without asking the server a second time — and, more to the
   * point, without counting it itself. The queue's own ladder is built on this
   * number; a second count in a screen is how the badge and the record come to
   * disagree about whether somebody has been tried three times.
   */
  noAnswerCount: number;
  lastNote: string | null;
};

export type QueueView = Omit<QueueResult, "entries"> & {
  entries: QueueRow[];
  /** Progress figures for the header strip. */
  progress: { worked: number; total: number; percent: number };
  /**
   * How many of today's rows were also on the previous working day's list.
   * Null when there is no snapshot to compare against — the first day after
   * deployment, say — because "0 carried over" and "we do not know" are very
   * different things to show a telecaller.
   */
  carriedOver: number | null;
  /** The hour the list settles, so the screen can say when. */
  snapshotHour: number;
  scopeLabel: string;
};

/**
 * Everything the queue engine needs, for one scope, on one day.
 *
 * Shared by the live screen and by the nightly snapshot so the two can never
 * disagree about who was on the list — a snapshot built by a second, slightly
 * different query would be worse than no snapshot at all.
 */
async function queueInputs(
  ids: string[] | null,
  day: string,
  /** Only these customers, for the forward "what happens next" question. */
  onlyCustomerIds?: string[],
) {
  const config = await getConfig();
  const window = dayBoundaryWindow(day, {
    timezone: config["workingDay.timezone"],
    dayBoundaryHour: config["workingDay.dayBoundaryHour"],
    workingDays: config["workingDay.workingDays"],
  });

  // Whose book, by the single definition — a lead answers to its owner, a
  // customer to its sales account manager.
  const ownerFilter = scopedToUsers(ids);

  // Deactivated customers are never candidates.
  /*
   * THREE INDEPENDENT READS, STARTED TOGETHER.
   *
   * The candidates, the reminders and today's skips do not depend on one
   * another — none of the three reads a row the others produce — and they were
   * awaited one after the next, so a page paid three round trips end to end
   * where it needed the slowest of the three. It is the same "one wave, not
   * three" the dashboard already does one layer up, and it matters more here:
   * on a single core the app is not doing anything useful while it waits.
   */
  const rowsPromise = db
    .select({
      /*
       * THE COLUMNS THIS FUNCTION ACTUALLY USES, and not the whole row.
       *
       * `customers` has 121 columns. This read used every one of them and
       * touches 24 — so on a manager's book of 5,143 rows it was building
       * 622,303 JavaScript values per page load to use 123,432 of them, and
       * dragging 1,619 kB out of Postgres to spend 780 kB.
       *
       * On a box with one core that is the whole cost: the SQL was never slow
       * (116 ms measured on the real book), and the time went on parsing rows
       * nobody read. Naming the columns is the single cheapest thing that can
       * be done to the CRM's hot path.
       *
       * ADDING A FIELD TO THE SCREEN MEANS ADDING IT HERE. That is the trade
       * for the speed, and it fails loudly — the mapping below is typed off
       * this object, so a column that is read and not selected does not
       * compile. It cannot silently come back undefined the way a hand-rolled
       * handler's column list can.
       *
       * AND WHAT ONLY THE SHOWN ROWS NEED IS NOT ASKED OF THE WHOLE BOOK.
       * The open complaint and the last note are read by nothing in the
       * engine — no reason turns on either, and neither appears in
       * `QueueCandidate` at all. They are printed on the card and in the call
       * panel, which is at most `queue.maxSizePerUser` rows. Asked here they
       * were two correlated index scans on every candidate: 10,286 of them per
       * page load on a manager's book, to fill in sixty. `callPanelDetail`
       * below asks them once, of the ids that actually survived the ranking,
       * which is the same answer for those rows and no answer at all for the
       * five thousand nobody is going to read.
       *
       * `lastNoOrder` went with them and has no second pass, because nothing
       * reads it anywhere: it was selected, carried through the detail map and
       * never once looked at. The no-order cooldown is decided from
       * `lastAnsweredOutcome`/`lastAnsweredDate`, which is a different pair.
       */
      customer: {
        id: customers.id,
        name: customers.name,
        ownerId: customers.ownerId,
        contactPerson: customers.contactPerson,
        phone: customers.phone,
        city: customers.city,
        /* Worked AS a lead, by the ONE rule — not `kind`, which a third-party
           shop carries as 'lead' underneath. The badge, the Leads filter and
           the call panel's lead strip all read this. */
        kind: leadOrCustomerSql("customers"),
        status: customers.status,
        createdAt: customers.createdAt,
        cycleDays: customers.cycleDays,
        cycleConfidence: customers.cycleConfidence,
        cycleIsDefault: customers.cycleIsDefault,
        lastOrderDate: customers.lastOrderDate,
        lastOrderValue: customers.lastOrderValue,
        lastContactDate: customers.lastContactDate,
        lastConfirmedWhatsappDate: customers.lastConfirmedWhatsappDate,
        creditTermDays: customers.creditTermDays,
        outstanding: customers.outstanding,
        statusWord: customers.statusWord,
        slowPayer: customers.slowPayer,
        doNotContact: customers.doNotContact,
        dncRequested: customers.dncRequested,
        thirdParty: customers.thirdParty,
        leadSalesType: customers.leadSalesType,
        activeInOrderSystem: customers.activeInOrderSystem,
        deactivationRequested: customers.deactivationRequested,
      },
      calledToday: sql<boolean>`exists (
        select 1 from ${calls} c
         where c.customer_id = customers.id
           and c.started_at >= ${window.start}::timestamptz
           and c.started_at <  ${window.end}::timestamptz
      )`,
      /*
       * THE ID HERE, THE NAME IN JAVASCRIPT — and `ASSIGNED_TO_SQL` stays in
       * SQL, because it is the single definition of whose book a record is and
       * re-deriving that CASE in JS would be a second answer to the one
       * question this codebase is most insistent has only one.
       *
       * What changes is only where the NAME comes from. These were two
       * correlated subqueries against `users`, run once per candidate row:
       * 10,286 executions per queue build on a manager's book, and prod shows
       * `users` sequentially scanned 35 million times for exactly this shape.
       * The table has TEN rows. Reading it once and resolving the names in a
       * Map costs one query and a hash lookup.
       *
       * `salesPersonName` comes down as a column now for the same reason: it
       * is the first arm of the coalesce below, and the sheet's salesperson is
       * a NAME that may belong to nobody with an account.
       */
      salesPersonName: customers.salesPersonName,
      assignedToId: sql<string | null>`${ASSIGNED_TO_SQL}`,
      /*
       * What this customer's order is usually worth, in paise — READ OFF THE
       * ROW, not derived per candidate.
       *
       * The MEDIAN, not the average: one drum bought for a job that never
       * repeated should not decide where a shop sits on the calling list for a
       * year, and an average is exactly how it would. Approved orders only,
       * because `orderCountsSql` is the single definition of "did the business
       * sell anything" and a declined order was never a sale; zero where there
       * is no history in the window, which is a prospect, and they are ranked
       * by their reason rather than by a figure nobody has.
       *
       * It was a correlated `percentile_cont(0.5)` here, run
       * once per customer in scope on every load of this screen and of the
       * dashboard — 19,414 of this statement's 30,510 shared buffers on the
       * real book, the largest single part of the most expensive query in the
       * app. `customers.typical_order_paise` is the same figure, cached by
       * `writeCycle` in `lib/recompute.ts` from the rows it already reads for
       * the cycle and the average, on the same cadence as both.
       *
       * The median is over `queue.orderValueLookbackDays`, so changing that
       * setting means re-running the cycle recompute — exactly as changing
       * `escalation.slowPayerGraceDays` means re-running the slow-payer pass.
       */
      typicalOrderPaise: customers.typicalOrderPaise,
      /*
       * The last call that was ANSWERED, and what came of it. What it buys is
       * configuration — "no order" a week, "not interested" a month — so the
       * outcome travels rather than a single hardcoded flag.
       *
       * Note customers.id spelled out: Drizzle renders ${customers.id} as a
       * bare "id", which inside a correlated subquery binds to the INNER
       * table and quietly matches every row.
       */
      lastAnsweredOutcome: sql<string | null>`(
        select c.outcome::text from ${calls} c
         where c.customer_id = customers.id
           and c.interaction_type = 'outbound_call'
           and c.outcome is not null and c.outcome <> 'no_answer'
         order by c.started_at desc limit 1
      )`,
      lastAnsweredDate: sql<string | null>`(
        select (c.started_at at time zone 'Asia/Kolkata')::date::text from ${calls} c
         where c.customer_id = customers.id
           and c.interaction_type = 'outbound_call'
           and c.outcome is not null and c.outcome <> 'no_answer'
         order by c.started_at desc limit 1
      )`,
      /*
       * The UNANSWERED RUN — attempts since the last time somebody answered.
       * Counted rather than stored: a column would have to be reset by every
       * path that reaches the customer, and one missed reset leaves somebody
       * permanently unreachable.
       */
      noAnswerCount: consecutiveNoAnswerSql(sql`customers.id`),
      /* The instant, not the date: the first retry is an hour later. */
      lastNoAnswerAt: sql<string | null>`(
        select to_char(c.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
          from ${calls} c
         where c.customer_id = customers.id
           and c.interaction_type = 'outbound_call'
           and c.outcome = 'no_answer'
         order by c.started_at desc limit 1
      )`,
      /* An order already placed and still working its way through. */
      openOrderStatus: sql<string | null>`(
        select o.status::text from ${orders} o
         where o.customer_id = customers.id
           and o.status in ('pending_approval','captured','confirmed')
         order by o.ordered_at desc limit 1
      )`,
      /*
       * The gap this customer's month still has to make up — the SAME
       * achieved figure the Monthly Targets screen reads, bills by bill date
       * (`billedValueSql`), so the reason a telecaller is given and the figure
       * their manager is looking at cannot differ.
       *
       * It used to spell out three of `PURCHASE_STATUSES`' five, so a delivered
       * order stopped counting and the gap grew back; it read `total_amount`,
       * which is GST-inclusive against a target typed without it; and it
       * extracted the month in the session's zone. The window is built from the
       * target's own year and month, which is why it is composed here rather
       * than passed in.
       */
      targetGap: sql<number>`coalesce((
        select greatest(0, t.target_amount - ${billedValueSql(
          "customers.id",
          "make_date(t.year, t.month, 1)",
          "(make_date(t.year, t.month, 1) + interval '1 month')::date",
        )})
        from ${monthlyTargets} t
        where t.customer_id = customers.id
          and t.year = ${Number(monthKey(day).slice(0, 4))}
          and t.month = ${Number(monthKey(day).slice(5, 7))}
      ), 0)`,
    })
    .from(customers)
    // Not `status = 'active'`: going quiet marks a customer inactive, and the
    // one thing you must still be able to do with them is call. Only a
    // deactivated customer leaves the queue.
    .where(
      and(
        ne(customers.status, "deactivated"),
        // Naming one customer replaces the scope filter rather than narrowing
        // it. A manager logging a call on somebody else's account is entitled
        // to be told what happens next with it — the caller has already been
        // scope-checked — and an owner filter here would answer "no such
        // customer" instead. `ids` still governs which REMINDERS count, which
        // is right: a callback belongs to whoever promised it.
        onlyCustomerIds ? inArray(customers.id, onlyCustomerIds) : ownerFilter,
      ),
    );

  // Pending reminders assigned to whoever is asking, in one query.
  const reminderRowsPromise = db
    .select({
      id: reminders.id,
      customerId: reminders.customerId,
      dueDate: reminders.dueDate,
      note: reminders.note,
      holdOtherReasonsUntilDue: reminders.holdOtherReasonsUntilDue,
    })
    .from(reminders)
    .where(
      and(
        eq(reminders.status, "pending"),
        ids ? inArray(reminders.assignedUserId, ids) : undefined,
      ),
    );

  // Skips are recorded in the audit log rather than as queue rows — there is
  // no stored queue to mark. They last for the business day only.
  const skipsPromise = db.execute<{ entity_id: string; reason: string }>(sql`
    select distinct on (entity_id) entity_id, after_state->>'reason' as reason
      from audit_log
     where action = 'queue.skip'
       and after_state->>'day' = ${day}
     order by entity_id, at desc
  `);

  /*
   * The whole `users` table, once, from the reference cache.
   *
   * Ten rows, the same for everybody, changing only when somebody is hired —
   * exactly what `lib/reference-cache.ts` is for. It replaces two correlated
   * subqueries per candidate row; see the note in the select above.
   */
  const peoplePromise = cached("crm.userNames", () =>
    db.select({ id: users.id, name: users.name }).from(users),
  );

  /* All four in flight before any of them is read — see the note above the
     candidates query. Awaited here, together, and not one at a time. */
  const [rows, reminderRows, skips, people] = await Promise.all([
    rowsPromise,
    reminderRowsPromise,
    skipsPromise,
    peoplePromise,
  ]);
  const nameById = new Map(people.map((p) => [p.id, p.name]));

  /**
   * Who is actually to make this call. Not the owner: whose book a record sits
   * in is `ASSIGNED_TO_SQL`, so on a team list the owner's name would put a
   * call against somebody it was reassigned away from. The sheet's salesperson
   * is shown where there is one and the assigned user underneath — the person
   * who can sign in and work the row is the answer that matters.
   *
   * The coalesce that used to be in SQL, kept identical: a blank
   * `sales_person_name` is not a name, which is what `nullif(…, '')` said.
   */
  const assignedName = (r: { salesPersonName: string | null; assignedToId: string | null }) =>
    (r.salesPersonName?.trim() ? r.salesPersonName : null) ??
    (r.assignedToId ? (nameById.get(r.assignedToId) ?? null) : null);

  const remindersByCustomer = new Map<string, QueueCandidate["reminders"]>();
  for (const r of reminderRows) {
    const list = remindersByCustomer.get(r.customerId) ?? [];
    list.push({
      id: r.id,
      dueDate: r.dueDate,
      note: r.note,
      holdOtherReasonsUntilDue: r.holdOtherReasonsUntilDue,
    });
    remindersByCustomer.set(r.customerId, list);
  }

  const skipReason = new Map(skips.map((s) => [s.entity_id, s.reason]));

  /*
   * The two names attached ONCE, here, so everything downstream reads
   * `row.ownerName` and `row.assignedToName` exactly as it did when they were
   * subqueries. What changed is that they are now two hash lookups against a
   * ten-row Map instead of two correlated scans per candidate.
   */
  const detail = new Map(
    rows.map((r) => [
      r.customer.id,
      {
        ...r,
        ownerName: r.customer.ownerId ? (nameById.get(r.customer.ownerId) ?? null) : null,
        assignedToName: assignedName(r),
      },
    ]),
  );

  const candidates: QueueCandidate[] = rows.map(
    ({
      customer: c,
      calledToday,
      targetGap,
      lastAnsweredOutcome,
      lastAnsweredDate,
      noAnswerCount,
      lastNoAnswerAt,
      openOrderStatus,
      typicalOrderPaise,
    }) => ({
      customerId: c.id,
      name: c.name,
      ownerId: c.ownerId,
      lastOrderDate: c.lastOrderDate,
      cycleDays: c.cycleDays,
      cycleIsDefault: c.cycleIsDefault,
      cycleConfidence: c.cycleConfidence,
      typicalOrderPaise: Number(typicalOrderPaise ?? 0),
      lastContactDate: c.lastContactDate,
      // In the business's own zone, never UTC. `toISOString()` on a
      // timestamptz is the same bug as a bare `::date` in SQL wearing different
      // clothes.
      //
      // A BUSINESS date, because the queue differences it against today to
      // decide when a prospect is due their first call. It was a calendar
      // date, so for the five hours before the day boundary a customer added
      // overnight was measured on one scale against a today on the other.
      createdDate: businessDate(c.createdAt, {
        timezone: config["workingDay.timezone"],
        dayBoundaryHour: config["workingDay.dayBoundaryHour"],
        workingDays: config["workingDay.workingDays"],
      }),
      reminders: remindersByCustomer.get(c.id) ?? [],
      lastConfirmedWhatsappDate: c.lastConfirmedWhatsappDate,
      activeInOrderSystem: c.activeInOrderSystem,
      thirdParty: c.thirdParty,
      // Lost and Dead keep PAYMENT recovery and nothing else (13.3 / 13.5 / 14).
      paymentOnly: c.status === "lost" || c.status === "dead",
      // Which funnel ladder the field team is working this lead up, if any.
      // Null is every lead in the book before the funnel existed, and it is
      // chased on the prospect cadence exactly as it always was.
      leadSalesType: c.leadSalesType ?? null,
      calledToday: Boolean(calledToday),
      doNotContact: c.doNotContact,
      doNotContactPending: c.dncRequested,
      skippedTodayReason: skipReason.get(c.id) ?? null,
      outstanding: c.outstanding,
      targetGap: Number(targetGap ?? 0),
      lastAnsweredOutcome: lastAnsweredOutcome ?? null,
      lastAnsweredDate: lastAnsweredDate ?? null,
      noAnswerCount: Number(noAnswerCount ?? 0),
      lastNoAnswerAt: lastNoAnswerAt ?? null,
      openOrderStatus: openOrderStatus ? orderStatusLabel(openOrderStatus) : null,
      /* Filled in below, from the collections engine's own conclusion. */
      paymentCallDue: null,
    }),
  );

  return { config, rows, detail, candidates };
}

/**
 * The two fields that are read off a queue row and nowhere else — the open
 * complaint and the last note somebody wrote.
 *
 * THE SECOND PASS, and it is asked of the survivors rather than of the book.
 * Neither field decides anything: the engine never sees them, so they cannot
 * move a customer onto the list, off it, or up it. They are printed on the
 * card and in the call panel, which is the ranked entries and nothing else.
 * Asking them in the candidate scan meant two correlated index scans per
 * customer to fill in the sixty rows a telecaller can see.
 *
 * It is exactly equivalent by construction: the SQL is the same text against
 * the same rows, and the ids handed in are the ids the answer is attached to.
 * An id with no row back — a customer deleted between the two reads — answers
 * null for both, which is what an empty subquery answered before.
 */
async function callPanelDetail(customerIds: string[]) {
  const detail = new Map<
    string,
    { openComplaint: string | null; lastNote: string | null }
  >();
  if (!customerIds.length) return detail;

  const rows = await db
    .select({
      id: customers.id,
      /* `customers.id` spelled out inside both subqueries for the reason the
         rest of this file keeps repeating: Drizzle renders `${customers.id}`
         as a bare `"id"`, which binds to the INNER table and matches
         everything. */
      openComplaint: sql<string | null>`(
        select c.description from complaints c
         where c.customer_id = customers.id
           and c.status in ('open','in_progress','awaiting_customer')
         order by c.created_at desc limit 1
      )`,
      lastNote: sql<string | null>`(
        select c.notes from ${calls} c
         where c.customer_id = customers.id and c.notes is not null
         order by c.started_at desc limit 1
      )`,
    })
    .from(customers)
    .where(inArray(customers.id, customerIds));

  for (const r of rows) {
    detail.set(r.id, { openComplaint: r.openComplaint, lastNote: r.lastNote });
  }
  return detail;
}

/**
 * The day's list for whoever is asking, settled, with the progress figures.
 *
 * ONE PIPELINE, TWO CALLERS. `getQueue` decorates what comes out of here for
 * the screen; `queueProgress` reads the four integers off it and stops. They
 * were two code paths for a while and that is the shape this codebase is most
 * insistent about avoiding — "twelve of forty worked" computed one way on the
 * Call Log and another way on the dashboard is two answers to a question a
 * telecaller reads as one, and nothing on either screen would say which.
 */
async function settledQueueForRequest() {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  const day = await today();
  const { config, detail, candidates } = await queueInputs(ids, day);

  /*
   * The collections engine's own conclusion, folded in — NOT re-derived.
   *
   * It owns the cadence: a quiet window measured from the due date, a message
   * every few days through it, calls opening on day 16 and the customer
   * resting between them. Working any of that out again here would be a
   * second copy of a rule that has already been got right once.
   *
   * What this does is show the answer on the calling list, so a telecaller
   * works one list rather than two — the customers this engine says are due a
   * payment call arrive at the top, with the money and the days on the row.
   */
  if (config["queue.includePaymentDue"]) {
    const plan = await getPaymentFollowUpPlan();
    const dueToday = new Map(
      plan.calls.map((c) => [
        c.customerId,
        { totalOverdue: c.totalOverdue, daysOverdue: c.daysOverdue },
      ]),
    );
    for (const c of candidates) {
      c.paymentCallDue = dueToday.get(c.customerId) ?? null;
    }
  }

  /*
   * THE DAY'S LIST, settled once.
   *
   * The list used to be worked out afresh on every load, which meant it could
   * reshuffle under a telecaller mid-morning because a colleague logged a call
   * or a bill fell due. It is built once per business day now and read from
   * storage after that, so the day is something a person can plan and "twelve
   * of forty worked" is a real figure rather than a fraction of a moving
   * denominator.
   *
   * NO CRON REQUIRED. The first read of the day builds it. A scheduled job can
   * warm it before anybody signs in — `npm run jobs -- build-queues` — but
   * nothing depends on that job having run, which matters on a deployment
   * where the scheduler is somebody else's to switch on.
   */
  const live = buildQueue(candidates, day, config, Date.now());
  const result = await settleDayList(ctx.user.id, day, live, candidates, config);

  // "Worked" is how many of today's candidates have already been called —
  // derived from the calls table, not from a stored queue row.
  const worked = candidates.filter((c) => c.calledToday).length;
  const total = result.totalQualified + worked;

  return {
    ctx,
    ids,
    day,
    config,
    detail,
    candidates,
    result,
    progress: {
      worked,
      total,
      percent: total ? Math.round((worked / total) * 100) : 0,
    },
  };
}

/**
 * The four integers the dashboard draws, and nothing else.
 *
 * The dashboard builds the queue to print "12 / 40, 28 still to work" and a
 * percentage. It was calling `getQueue`, which on a manager's book meant the
 * whole candidate scan, the ranking, the call-panel detail for sixty rows and
 * a second snapshot read for the carried-over count — all of it discarded
 * except four numbers.
 *
 * What this DOES NOT do is answer them some cheaper way. It runs the same
 * pipeline and reads the same fields off it, because the alternative was a
 * second derivation of "how many are still to work" and that is the number
 * this codebase can least afford to have two answers to. What it saves is
 * everything downstream of the answer: the second pass for the call panel,
 * the per-row decoration of sixty entries, and the previous working day's
 * snapshot read, which only the Call Log's carried-over line ever looks at.
 *
 * It settles the day exactly as `getQueue` does, deliberately. Whichever
 * screen a telecaller opens first is the one that fixes the composition of
 * their day, and a dashboard that read the list without settling it would
 * leave the first Call Log load of the morning building a list against a
 * book that had already moved.
 */
export async function queueProgress(): Promise<{
  /** How many rows are still to work — `getQueue().entries.length`. */
  stillToWork: number;
  worked: number;
  total: number;
  percent: number;
}> {
  const { result, progress } = await settledQueueForRequest();
  return { stillToWork: result.entries.length, ...progress };
}

/**
 * What happens next with one customer, and why.
 *
 * The forward question, answered from live data every time it is asked. The
 * copy stored on a call row is what somebody was TOLD; this is what is true
 * now, and the two are meant to be able to differ.
 *
 * Null when there is nothing to answer about — a deactivated customer, or one
 * that has gone since the call was logged.
 */
/**
 * HOW MANY TIMES IN A ROW WE HAVE RUNG AND NOBODY ANSWERED.
 *
 * Counted rather than stored: a column would have to be reset by every path
 * that reaches the customer, and one missed reset leaves somebody permanently
 * unreachable. The window is "since the last call that ended in anything else",
 * which is what makes an answered call clear the ladder without a reset step.
 *
 * It is a FRAGMENT taking the customer-id expression rather than two copies of
 * the same query, because the queue asks it of every row at once — correlated
 * against `customers.id` — while `saveInteraction` asks it of one known
 * customer in order to stamp which attempt a No Answer was. Two spellings of
 * one ladder is two answers to "is this the third time", and the screens would
 * disagree with the record.
 *
 * The outer column is written out in full (`customers.id`, not a Drizzle
 * reference) because Drizzle renders `${customers.id}` as a bare `"id"`, which
 * inside a correlated subquery binds to the INNER table and silently makes the
 * condition false.
 */
export function consecutiveNoAnswerSql(customerId: SQL | string) {
  return sql<number>`(
    select count(*)::int from ${calls} c
     where c.customer_id = ${customerId}
       and c.interaction_type = 'outbound_call'
       and c.outcome = 'no_answer'
       and c.started_at > coalesce((
         select c2.started_at from ${calls} c2
          where c2.customer_id = ${customerId}
            and c2.outcome is not null and c2.outcome <> 'no_answer'
          order by c2.started_at desc limit 1
       ), '-infinity'::timestamptz)
  )`;
}

export async function nextStepForCustomer(
  customerId: string,
): Promise<NextStep | null> {
  return (await nextStepsForCustomers([customerId])).get(customerId) ?? null;
}

/**
 * `nextStepForCustomer` for many customers in ONE pass: the queue's inputs and
 * the collections cadence are read once for all of them, and the pure engine
 * then runs per customer. Asked one at a time, the Reminders screen paid a
 * full queue read per upcoming reminder — thousands of round trips for one
 * page. The answers are the same; only the number of reads changed.
 */
export async function nextStepsForCustomers(
  customerIds: string[],
): Promise<Map<string, NextStep | null>> {
  const out = new Map<string, NextStep | null>();
  const ids = [...new Set(customerIds)];
  if (!ids.length) return out;
  const ctx = await resolveScope();
  const day = await today();
  const { config, candidates } = await queueInputs([ctx.user.id], day, ids);
  const cadences = config["queue.includePaymentDue"]
    ? await paymentCadencesFor(candidates.map((c) => c.customerId))
    : new Map<string, PaymentCadence>();
  const now = Date.now();

  for (const candidate of candidates) {
    // The collections engine's own conclusion, folded in exactly as the queue
    // folds it in — the verdict for today, and the date behind it so the search
    // can roll forward.
    let paymentNextCallOn: string | null = null;
    const cadence = cadences.get(candidate.customerId);
    if (cadence) {
      paymentNextCallOn = cadence.nextCallOn;
      if (cadence.nextCallOn <= day) {
        candidate.paymentCallDue = {
          totalOverdue: cadence.totalOverdue,
          daysOverdue: cadence.daysOverdue,
        };
      }
    }
    out.set(candidate.customerId, nextStep({ candidate, paymentNextCallOn }, day, config, now));
  }
  return out;
}

/** The snapshot job's view: one telecaller's list, ranked as they would see it. */
export async function queueCandidatesFor(userId: string, day: string) {
  const { candidates } = await queueInputs([userId], day);
  return candidates;
}

/**
 * The stored status as a sentence. `pending_approval` is what the column
 * says; "waiting for accounts to approve" is what a telecaller needs to know
 * before ringing somebody about it.
 */
function orderStatusLabel(status: string): string {
  switch (status) {
    case "pending_approval":
      return "waiting for accounts to approve";
    case "captured":
      return "taken, not yet dispatched";
    case "confirmed":
      return "confirmed, awaiting dispatch";
    default:
      return status.replace(/_/g, " ");
  }
}

/**
 * Read the day's list, building and storing it the first time it is asked for.
 *
 * WHAT IS FROZEN is the composition: who is on the list, why, and in what
 * order. WHAT STAYS LIVE is whether each row still needs doing.
 *
 * That distinction is the whole design. A list frozen completely would go on
 * asking a telecaller to chase an order the customer placed an hour ago, which
 * is the one thing the specification is most emphatic about. A list not frozen
 * at all is the moving target this replaces. So:
 *
 *   · a row whose customer has since been called, skipped, ordered, or been
 *     marked do-not-contact is dropped from the callable list and appears in
 *     the held-back strip with the reason, exactly as it would have done;
 *
 *   · a REMINDER falling due today is added the moment it does. A promise made
 *     to a customer cannot wait for tomorrow's list, and it is the only thing
 *     urgent enough to reopen a settled day.
 */
async function settleDayList(
  userId: string,
  day: BusinessDate,
  live: QueueResult,
  candidates: QueueCandidate[],
  config: Awaited<ReturnType<typeof getConfig>>,
): Promise<QueueResult> {
  const stored = await db
    .select()
    .from(queueSnapshots)
    .where(and(eq(queueSnapshots.day, day), eq(queueSnapshots.userId, userId)))
    .orderBy(asc(queueSnapshots.rank));

  if (!stored.length) {
    // First read of the business day. Write what the engine just decided.
    if (live.entries.length) {
      await db
        .insert(queueSnapshots)
        .values(
          live.entries.map((e, i) => ({
            day,
            userId,
            customerId: e.customerId,
            score: e.score,
            reasons: e.reasons,
            rank: i,
          })),
        )
        // Two tabs opening at once is one list, not a crash.
        .onConflictDoNothing();
    }
    return live;
  }

  /*
   * The day is already settled. Rebuild its entries from the stored rows, in
   * the stored order, and let today's live state decide what is still callable.
   */
  const liveById = new Map(live.entries.map((e) => [e.customerId, e]));
  const heldById = new Map(live.suppressed.map((h) => [h.customerId, h]));
  const byId = new Map(candidates.map((c) => [c.customerId, c]));

  const entries: QueueResult["entries"] = [];
  const suppressed = [...live.suppressed.filter((h) => !liveById.has(h.customerId))];

  for (const row of stored) {
    const candidate = byId.get(row.customerId);
    // Out of the book entirely since the list was settled — reassigned, or
    // deactivated. Not held back: it is not this person's to explain.
    if (!candidate) continue;

    const stillLive = liveById.get(row.customerId);
    if (stillLive) {
      // Keep the settled reason and rank; a customer does not get re-ranked
      // mid-morning because their outstanding moved.
      entries.push({
        customerId: row.customerId,
        name: candidate.name,
        score: row.score,
        reasons: (row.reasons.length
          ? row.reasons
          : stillLive.reasons) as QueueResult["entries"][number]["reasons"],
        outstanding: candidate.outstanding,
        // Recomputed from the settled reason against today's figures. The
        // RANK is frozen — a customer is not re-ranked mid-morning because
        // their outstanding moved — so this only ever describes the row; it
        // does not move it.
        callValue: callValuePaise(
          (row.reasons[0]?.kind ?? stillLive.reasons[0].kind) as Parameters<
            typeof callValuePaise
          >[0],
          candidate,
        ),
        targetGap: candidate.targetGap,
        daysSinceContact: stillLive.daysSinceContact,
      });
      continue;
    }

    // No longer callable. Say why, rather than letting it vanish.
    const held = heldById.get(row.customerId);
    if (!suppressed.some((h) => h.customerId === row.customerId)) {
      suppressed.push({
        customerId: row.customerId,
        name: candidate.name,
        reason: held?.reason ?? "Dealt with since the list was settled",
      });
    }
  }

  /*
   * A promise falling due today reopens the settled list — and only that.
   * Anything else waits for tomorrow, which is the point of settling it.
   */
  const settledIds = new Set(stored.map((r) => r.customerId));
  const promises = live.entries.filter(
    (e) =>
      !settledIds.has(e.customerId) &&
      e.reasons.some(
        (r) => r.kind === "reminderDueToday" || r.kind === "reminderOverdue",
      ),
  );
  if (promises.length) {
    entries.unshift(...promises);
    await db
      .insert(queueSnapshots)
      .values(
        promises.map((e, i) => ({
          day,
          userId,
          customerId: e.customerId,
          score: e.score,
          reasons: e.reasons,
          rank: -1 - i,
        })),
      )
      .onConflictDoNothing();
  }

  const limit = config["queue.maxSizePerUser"];
  return {
    entries: limit > 0 ? entries.slice(0, limit) : entries,
    suppressed,
    totalQualified: entries.length,
  };
}

export async function getQueue(): Promise<QueueView> {
  const { ctx, ids, day, config, detail, result, candidates, progress } =
    await settledQueueForRequest();

  // Carried over: on today's list and on the previous working day's too. Not
  // "was due yesterday and ignored" — a row can legitimately reappear — but
  // the plain fact that it has been waiting more than one day.
  const previous = previousWorkingDay(day, {
    timezone: config["workingDay.timezone"],
    dayBoundaryHour: config["workingDay.dayBoundaryHour"],
    workingDays: config["workingDay.workingDays"],
  });

  /*
   * The two screen-only fields and yesterday's list, in one wave.
   *
   * Neither read depends on the other, and both are known the moment the
   * ranking is — so awaiting them one after the next would pay two round
   * trips for the slower of the two. The same "one wave, not three" the
   * candidate scan above already does.
   */
  const [panel, snapshotRows] = await Promise.all([
    callPanelDetail(result.entries.map((e) => e.customerId)),
    db
      .select({ customerId: queueSnapshots.customerId })
      .from(queueSnapshots)
      .where(
        ids
          ? and(
              eq(queueSnapshots.day, previous),
              inArray(queueSnapshots.userId, ids),
            )
          : eq(queueSnapshots.day, previous),
      ),
  ]);

  // Re-attach the customer detail the screen and call panel need. The scan
  // already read these rows, so this costs nothing extra.
  /* The candidate carries the derived figures the customer row does not —
     among them the no-answer ladder's own count, which the call panel prints
     on a No Answer rather than counting a second time. */
  const candidateById = new Map(candidates.map((x) => [x.customerId, x]));

  const entries: QueueRow[] = result.entries.map((e) => {
    const row = detail.get(e.customerId)!;
    const c = row.customer;
    return {
      ...e,
      contactPerson: c.contactPerson,
      phone: c.phone,
      city: c.city,
      ownerName: row.ownerName,
      assignedToName: row.assignedToName,
      kind: c.kind,
      // Active or inactive, said on the card. It is `recomputeInactiveWatch`
      // that writes this — twice the customer's own cycle with no order — and
      // it clears itself the moment one arrives. The queue no longer holds
      // these customers back, so the badge is the only thing telling a
      // telecaller which conversation they are about to have.
      status: c.status,
      deactivationRequested: c.deactivationRequested,
      statusWord: c.statusWord ?? null,
      slowPayer: c.slowPayer,
      lastOrderDate: c.lastOrderDate,
      lastOrderValue: c.lastOrderValue,
      creditTermDays: c.creditTermDays,
      openComplaint: panel.get(e.customerId)?.openComplaint ?? null,
      noAnswerCount: candidateById.get(e.customerId)?.noAnswerCount ?? 0,
      lastNote: panel.get(e.customerId)?.lastNote ?? null,
    };
  });

  const yesterdaysList = new Set(snapshotRows.map((r) => r.customerId));

  return {
    ...result,
    entries,
    carriedOver: yesterdaysList.size
      ? entries.filter((e) => yesterdaysList.has(e.customerId)).length
      : null,
    snapshotHour: config["queue.snapshotHour"],
    progress,
    scopeLabel:
      ctx.scope.kind === "own" ? `${ctx.user.name}'s book` : "Whole team",
  };
}

/**
 * ONE CUSTOMER, ready to be called, whether or not the queue ranked them
 * today.
 *
 * The Reminders screen's Call button lands on the Call Log with a customer
 * named, and that customer is routinely not on the list: they were called this
 * morning, or held back by a cooldown, or sit past `queue.maxSizePerUser`. The
 * promise is owed to them regardless, so the panel opens with what the record
 * itself can supply and no queue reason attached — because there is none, and
 * inventing one would put a sentence in front of a telecaller that nothing
 * decided.
 *
 * Out of scope answers the same as missing, exactly as the attachment endpoint
 * does: a screen that distinguishes the two is a way to find out who somebody
 * else's customers are.
 */
export async function adHocCallTarget(customerId: string) {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);

  const [row] = await db
    .select({
      id: customers.id,
      name: customers.name,
      contactPerson: customers.contactPerson,
      phone: customers.phone,
      city: customers.city,
      // The same worked-as kind the ranked rows carry, so a shop reached from
      // a promise is not a lead here and a customer one row up.
      kind: leadOrCustomerSql("customers"),
      outstanding: customers.outstanding,
      lastOrderDate: customers.lastOrderDate,
      lastOrderValue: customers.lastOrderValue,
      creditTermDays: customers.creditTermDays,
      ownerName: sql<
        string | null
      >`(select name from users u where u.id = customers.owner_id)`,
    })
    .from(customers)
    .where(and(eq(customers.id, customerId), scopedToUsers(ids)));

  return row ?? null;
}

/** Everything the call panel needs for one queue customer. */
export async function getQueueCustomer(customerId: string) {
  const [row] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, customerId));
  return row ?? null;
}

export { gte, lte };
