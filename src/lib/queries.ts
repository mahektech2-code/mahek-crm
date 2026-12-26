import "server-only";
import { cache } from "react";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql, type Column, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { summariseTrials, type ProviderSummary } from "@/lib/engines/read-trial";
import { notificationAppSql } from "@/lib/notification-app-sql";
import { popsUpIn } from "@/lib/notification-feed";
import { APP_TIMEZONE, asDate, calendarDate } from "@/lib/business-date";
import type { TrackedMessage } from "@/lib/whatsapp-status";
import {
  TIMELINE_KINDS,
  TIMELINE_PAGE,
  type TimelineKind,
} from "@/lib/timeline-kinds";
import {
  aiReadTrials,
  bills,
  calls,
  complaints,
  customerAmChanges,
  customers,
  employees,
  helpArticles,
  notifications,
  orders,
  users,
} from "@/db/schema";
import { ASSIGNED_TO_SQL, canFor, resolveScope, scopedUserIds, scopedToUsers} from "./access-control";
import { UNASSIGNED_FILTER_VALUE } from "./am-filters";
import { requireUser } from "./auth";
import { getScope } from "./scope";
import { today as businessToday } from "./recompute";
import { daysBetween, monthKey, type DateRange } from "./business-date";
import { eodMetricsFor, eodMetricsForRange } from "./services/eod-service";
import { personDirectory } from "./services/person-identity-service";
import { placeFilterOptions, placeFilterSql } from "./services/place-filter-service";
import type { PlaceFilterOptions, PlaceFilterValues, PlaceNames } from "./place-filters";
import { callDetailsFor } from "./services/call-detail-service";
import { NOTHING_RECORDED, type OrderProducts } from "./order-lines";
import { orderProductsFor } from "./services/order-lines-service";
import type { CallDetailView } from "./call-detail";
import { getConfig } from "./config/store";
import { invoicedOrderCountSql } from "./services/invoiced-orders";
import { NEW_CUSTOMER_AT, REGULAR_CUSTOMER_AT, relationshipStageFor, type RelationshipStage } from "./relationship-stage";
import { upcomingBirthdays, type UpcomingBirthday } from "./customer-contacts";

/* ---------------------------------------------------------------------------
 * Reads for the screens. Every one resolves scope, so a missed check cannot
 * leak another telecaller's book.
 * ------------------------------------------------------------------------- */

export const today = businessToday;

export async function currentPeriod(): Promise<string> {
  return monthKey(await businessToday());
}

/**
 * Reminders due today and complaints still open — the pair behind the sidebar
 * badges, the CRM launcher tile and the top of the dashboard.
 *
 * It was written out three times, and the three had already drifted. The
 * sidebar honoured the My book / Team switch (`scope === "team" && isManager`)
 * and the launcher did not (`isManager` alone) — so a manager who had chosen
 * My book read their own reminders in the sidebar and the whole team's on the
 * tile it sits beside, with nothing on either saying which was which. That is
 * the drift the one-function rule exists to stop, and it is why this is a
 * function rather than three careful copies.
 *
 * The switch wins, because it is a thing somebody set on purpose.
 *
 * Request-memoised: the launcher and the CRM layout both ask, and on `/apps`
 * inside one render that would otherwise be the same pair of counts twice.
 */
export const crmBadgeCounts = cache(async function crmBadgeCounts(): Promise<{
  dueReminders: number;
  openComplaints: number;
}> {
  const user = await requireUser();
  /* The CRM's level, named rather than read off the request: the launcher asks
     for these counts too, from a page that is in no app, and there the
     account's widest level would count a CRM associate's badges team-wide. */
  const scope = await getScope(user, "crm");
  const teamWide = scope === "team";
  const day = await businessToday();

  const [row] = await db.execute<{ reminders: number; complaints: number }>(sql`
    select
      (select count(*) from reminders r
        where r.status = 'pending' and r.due_date <= ${day}::date
          and (${teamWide} or r.assigned_user_id = ${user.id})
          -- the same count the Reminders list shows: none for a trashed lead
          and not exists (select 1 from customers x where x.id = r.customer_id and x.deleted_at is not null))::int as reminders,
      -- The Complaints list's own narrowing, scopedToUsers: whose book the
      -- customer sits in now, never the original owner (a handover moves
      -- sales_am_id, not owner_id), and nothing for a trashed lead.
      (select count(*) from complaints c
        join customers on customers.id = c.customer_id
        where c.status in ('open','in_progress','awaiting_customer')
          and customers.deleted_at is null
          and (${teamWide} or ${scopedToUsers([user.id])}))::int as complaints
  `);

  return {
    dueReminders: row?.reminders ?? 0,
    openComplaints: row?.complaints ?? 0,
  };
});

/* ------------------------------------------ deactivation and reactivation */

export type CustomerStatusRequest = {
  customerId: string;
  customerName: string;
  /** `deactivate` — please close this account. `reactivate` — please reopen it. */
  kind: "deactivate" | "reactivate" | "do_not_contact";
  reason: string | null;
  /** Null on requests raised before the asker was recorded. Say so; do not guess. */
  askedBy: string | null;
  /** The asker's account — who may Withdraw it. Null where nobody was recorded. */
  askedById: string | null;
  /**
   * The IST calendar date the request was raised on, computed by Postgres.
   *
   * NOT an instant for the screen to truncate. Returning a full ISO timestamp
   * and slicing the first ten characters off it in the component would be the
   * §11 bug in two halves — `toISOString()` answers in UTC, so a request raised
   * at 21:00 UTC is the NEXT day in Asia/Kolkata and would display a day early.
   * Split across two files, the grep that guards this cannot see it.
   */
  askedOn: string | null;
  /** Whose book it is, so a manager knows who to ring about it. */
  assignedTo: string | null;
  status: string;
  outstanding: number;
  lastOrderDate: string | null;
};

/**
 * EVERY UNANSWERED REQUEST, both directions, oldest first.
 *
 * NOT SCOPED. A request is work for whoever decides it, not for whoever raised
 * it — scoping this to a manager's own book would hide requests raised by
 * telecallers whose customers sit in somebody else's, which is most of them.
 * The route already refuses anybody without `customer.deactivate`.
 *
 * Oldest first because the oldest ask is the one somebody has been waiting on,
 * and because six of these have been waiting since before there was a screen to
 * answer them from.
 *
 * `outstanding` and `lastOrderDate` ride along because they are the two facts
 * that change the answer: closing an account that still owes money is a
 * different decision from closing one that is square, and a customer who
 * ordered last week is not finished whatever the request says.
 */
export async function listCustomerStatusRequests(): Promise<CustomerStatusRequest[]> {
  const rows = await db.execute<{
    customer_id: string;
    customer_name: string;
    kind: "deactivate" | "reactivate" | "do_not_contact";
    reason: string | null;
    asked_by: string | null;
    asked_by_id: string | null;
    asked_on: string | null;
    assigned_to: string | null;
    status: string;
    outstanding: number;
    last_order_date: string | null;
  }>(sql`
    -- NOT ALIASED. ASSIGNED_TO_SQL is written against the customers table by
    -- name, so aliasing it here would leave that fragment referencing a table
    -- which is not in scope — the same class of mistake as the bare-column one
    -- the section 11 tests guard, in the other direction.
    select customers.id                as customer_id,
           customers.name              as customer_name,
           'deactivate'                as kind,
           customers.deactivation_reason as reason,
           u.name                      as asked_by,
           customers.deactivation_requested_by_id as asked_by_id,
           (customers.deactivation_requested_at at time zone 'Asia/Kolkata')::date as asked_on,
           a.name                      as assigned_to,
           customers.status            as status,
           coalesce(customers.outstanding, 0)::bigint as outstanding,
           customers.last_order_date   as last_order_date
      from customers
      left join users u on u.id = customers.deactivation_requested_by_id
      left join users a on a.id = ${ASSIGNED_TO_SQL}
     where customers.deactivation_requested
    union all
    select customers.id, customers.name, 'reactivate',
           customers.reactivation_reason,
           u.name, customers.reactivation_requested_by_id,
           (customers.reactivation_requested_at at time zone 'Asia/Kolkata')::date,
           a.name, customers.status,
           coalesce(customers.outstanding, 0)::bigint,
           customers.last_order_date
      from customers
      left join users u on u.id = customers.reactivation_requested_by_id
      left join users a on a.id = ${ASSIGNED_TO_SQL}
     where customers.reactivation_requested
    union all
    select customers.id, customers.name, 'do_not_contact',
           'They asked not to be called again',
           u.name, customers.dnc_requested_by_id,
           (customers.dnc_requested_at at time zone 'Asia/Kolkata')::date,
           a.name, customers.status,
           coalesce(customers.outstanding, 0)::bigint,
           customers.last_order_date
      from customers
      left join users u on u.id = customers.dnc_requested_by_id
      left join users a on a.id = ${ASSIGNED_TO_SQL}
     where customers.dnc_requested
     -- Nulls last: a request with no recorded date is one of the old ones, and
     -- it belongs at the bottom rather than pretending to be the newest.
     order by asked_on asc nulls last, customer_name asc
  `);

  return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
    customerId: String(r.customer_id),
    customerName: String(r.customer_name),
    kind: r.kind as "deactivate" | "reactivate" | "do_not_contact",
    reason: (r.reason as string | null) ?? null,
    askedBy: (r.asked_by as string | null) ?? null,
    askedById: (r.asked_by_id as string | null) ?? null,
    askedOn: (r.asked_on as string | null) ?? null,
    assignedTo: (r.assigned_to as string | null) ?? null,
    status: String(r.status),
    outstanding: Number(r.outstanding ?? 0),
    lastOrderDate: (r.last_order_date as string | null) ?? null,
  }));
}

/** Whether this person has an undecided close/reopen request of their own — lets them in to withdraw it. */
export async function hasOwnStatusRequest(userId: string): Promise<boolean> {
  const [row] = await db.execute<{ yes: boolean }>(sql`
    select exists (
      select 1 from customers
       where (deactivation_requested and deactivation_requested_by_id = ${userId})
          or (reactivation_requested and reactivation_requested_by_id = ${userId})
       union all
      select 1 from customer_status_requests
       where status = 'pending' and requested_by_id = ${userId}
    ) as yes
  `);
  return Boolean(row?.yes);
}

/** How many requests are waiting. The sidebar badge and the screen agree. */
export async function customerStatusRequestCount(): Promise<number> {
  /* A badge for a queue the caller cannot decide is a number pointing at a
     screen they are refused — the same capability the screen asks. */
  const user = await requireUser();
  if (!(await canFor(user, "customer.deactivate"))) return 0;
  const [row] = await db.execute<{ n: number }>(sql`
    select (count(*) filter (where deactivation_requested)
          + count(*) filter (where reactivation_requested)
          + count(*) filter (where dnc_requested))::int as n
      from customers
  `);
  return row?.n ?? 0;
}

/**
 * Memoised for the REQUEST, the way `resolveScope` and `getCurrentUser`
 * already are — not cached across requests, which for a scoped read would be
 * a way to serve one person another's book.
 *
 * A manager's dashboard asked for it three times in one render — twice through
 * `rangeActivity` (the period and the one before it) and once through
 * `teamRange` — and each answer then fanned out into one twenty-subquery EOD
 * query PER PERSON. The duplication was never in the loop; it was in the list
 * the loop is built from.
 */
export const listTeam = cache(async function listTeam() {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  return db
    .select()
    .from(users)
    .where(
      and(eq(users.active, true), ids ? inArray(users.id, ids) : undefined),
    )
    .orderBy(asc(users.name));
});

/**
 * Everybody who can HOLD a book, which is not the same question as whose book
 * the reader may see.
 *
 * `listTeam()` is scoped, and the reassignment picker was built from it — so
 * an admin looking at My book was offered exactly one person, themselves, and
 * a manager was offered their own reporting line. Whose account it becomes is
 * a fact about the staff list, not about the actor's view, and scoping it
 * turned a choice of ten into a choice of one with nothing saying why.
 *
 * Deliberately unscoped, and it is a list of NAMES AND ROLES — no customer
 * data, nothing a scope exists to protect. The capability check on the action
 * is what decides whether anybody may act on it.
 *
 * Inactive accounts are left out: giving a book to somebody who has left is
 * the thing reassignment exists to undo.
 */
export async function listAssignableUsers(): Promise<
  Array<{ id: string; name: string; role: string }>
> {
  return db
    .select({ id: users.id, name: users.name, role: users.role })
    .from(users)
    .where(eq(users.active, true))
    .orderBy(asc(users.name));
}

/**
 * Who may be the BACK OFFICE account manager: every account, plus every
 * CURRENT employee from the HRMS master.
 *
 * The two seats take different lists on purpose. Sales decides whose calling
 * queue an account lands in, so it can only be somebody who signs in — a name
 * with no account cannot be given work to do, and `ASSIGNED_TO_SQL` would
 * resolve it to nobody. Back office is dispatch, billing and paperwork: it
 * drives no queue and no scope, so the seventy-one people on the employee
 * sheet are as valid an answer as the ten who have logins, and refusing them
 * meant the real answer usually could not be recorded at all.
 *
 * An employee is returned with an `emp:` id, which is not a `users` id and is
 * never written to one — the action resolves it back to a name. `customers
 * .backOfficeName` already exists for exactly this: the sheet has always
 * named people who have no account.
 *
 * Memoised for the request. The customers list asks for it twice on one
 * render — once for the picker, and once inside `salesManagerSuggestions`,
 * which needs the same ids to key its answer on — so without this the two
 * reads of `users` and the employee master happen twice for one screen, and
 * the two lists could in principle be built a moment apart.
 */
export const listBackOfficeCandidates = cache(async function listBackOfficeCandidates(): Promise<
  Array<{ id: string; name: string; role: string }>
> {
  const [accounts, staff] = await Promise.all([
    listAssignableUsers(),
    db
      .select({ id: employees.id, name: employees.name })
      .from(employees)
      /*
       * CURRENT employees, and only them. The master is a lifetime record —
       * 45 of its 71 rows are leavers, and a leaver is never a valid answer
       * to "who handles the paperwork on this account". They are kept in the
       * table rather than deleted, because payroll history outlives a
       * spreadsheet edit; they are simply not offered.
       *
       * `eq(active)` rather than `ne(inactive)`: `unknown` means the sheet did
       * not state a status, and an unstated one must not read as "still
       * here" on a list whose whole job is to name somebody who is.
       */
      .where(eq(employees.status, "active"))
      .orderBy(asc(employees.name)),
  ]);

  const takenNames = new Set(accounts.map((a) => a.name.trim().toLowerCase()));
  const dir = await personDirectory();
  const accountIds = new Set(accounts.map((a) => a.id));
  return [
    ...accounts,
    // Somebody with both an account and an employee row is ONE person, and the
    // account is the better half of them — it can be given a queue. Offering
    // both spellings would make the list a puzzle about which Sunita to pick.
    ...staff
      .filter((e) => {
        const acc = dir.accountOfEmployee(e.id);
        return !(acc && accountIds.has(acc)) && !takenNames.has(e.name.trim().toLowerCase());
      })
      .map((e) => ({ id: `emp:${e.id}`, name: e.name, role: "employee" })),
  ];
});

/**
 * Who a Salesman or Lead owner's OWN manager suggests as the Sales manager,
 * keyed on the same candidate id `listBackOfficeCandidates` returns —
 * `listBackOfficeCandidates()[i].id` in, `listBackOfficeCandidates()[i].id`
 * or undefined out — so a form can set one field's value straight from the
 * other's without inventing a second id space.
 *
 * The org chart (`employee_reporting`) is keyed on EMPLOYEES; a candidate
 * account is turned into its employee through `personDirectory` (the stored
 * `users.employee_id` first), and the manager back into a candidate the same
 * way — by id end to end, so a rename changes no suggestion. Somebody the
 * directory cannot place resolves to nothing rather than a guess.
 *
 * This is a SUGGESTION only. It only ever fills a field nobody has answered
 * yet — `salesManagerId` still means whatever a person chose or the sheet
 * never wrote, and this is not a source anything downstream may read.
 */
export async function salesManagerSuggestions(): Promise<Record<string, string>> {
  const [dir, candidates] = await Promise.all([personDirectory(), listBackOfficeCandidates()]);
  const ids = new Set(candidates.map((c) => c.id));
  /* Candidate id → employee, and employee → candidate id: an account where the
     person holds one, else their `emp:` row. By id end to end. */
  const employeeOf = (cid: string) => (cid.startsWith("emp:") ? cid.slice(4) : dir.employeeOfAccount(cid));
  const candidateOf = (employeeId: string) => {
    const acc = dir.accountOfEmployee(employeeId);
    if (acc && ids.has(acc)) return acc;
    return ids.has(`emp:${employeeId}`) ? `emp:${employeeId}` : undefined;
  };
  const suggestions: Record<string, string> = {};
  for (const c of candidates) {
    const emp = employeeOf(c.id);
    const mgr = emp ? dir.managerOfEmployee(emp) : null;
    const pick = mgr ? candidateOf(mgr) : undefined;
    if (pick && pick !== c.id) suggestions[c.id] = pick;
  }
  return suggestions;
}

/* ------------------------------------------------------------- customers */

/**
 * WHAT THE TELECALLER WAS TOLD, on the last call that was logged.
 *
 * Read from the `calls` row rather than derived, and that is the whole point:
 * these columns are the record of what the screen said on the day somebody
 * logged the call, not a cache of today's answer. The two are allowed to
 * differ — a customer who has ordered since has a different next call now —
 * so anything drawing this has to say when it was told, and must not present
 * a three-week-old date as a live commitment.
 *
 * Null where nobody has logged a call, which is most of a fresh book. An
 * empty cell is the honest answer there: nothing has been promised because
 * nobody has spoken to them.
 */
export type StoredNextStep = {
  kind: "booked" | "scheduled" | "decide" | "none";
  /** Null on `decide` and `none`, where there genuinely is no date. */
  date: string | null;
  reason: string | null;
  headline: string | null;
  detail: string | null;
  /** The day the call that produced this was logged. */
  toldOn: string;
};

export type CustomerRow = typeof customers.$inferSelect & {
  /** Distinct successful invoiced orders; null where the read did not ask. */
  invoicedOrders?: number;
  /** New / Regular Customer, derived from `invoicedOrders`. Null: none yet, a lead, or third-party. */
  relationshipStage?: RelationshipStage | null;
  ownerName: string | null;
  salesAmName: string | null;
  salesManagerName: string | null;
  backOfficeAmName: string | null;
  openComplaints: number;
  /**
   * Orders whose goods came here on somebody else's bill. This is the evidence
   * the marking decision rests on — a name is a guess, "received 14 deliveries"
   * is a fact — so it sits on the row rather than behind a filter.
   */
  deliveredOrders: number;
  /** The next call, as of the last call logged against them. Null if none. */
  nextStep: StoredNextStep | null;
  /**
   * Third-party customers billed through this account — the other end of the
   * same relationship. On a distributor's row it is the fact that explains why
   * goods leave on their bill and arrive somewhere else.
   */
  servedShops: number;
  /**
   * Where the shop is, by name, off the reviewed location tree — see
   * `place-tree-service.ts`. Absent on reads that do not ask for it; null
   * rungs are rungs nobody could place.
   */
  place?: PlaceNames;
  /**
   * Contacts whose birthday falls inside `customers.birthdayHeadsUpDays`,
   * soonest first. Absent on reads that do not ask for it.
   */
  birthdays?: UpcomingBirthday[];
};

/**
 * The four rungs of a shop's place as one JSON object, for a SELECT list.
 *
 * Scalar subqueries rather than four joins onto one table, for the reason the
 * seat names beside it give: four left joins to `places` on one row is where
 * column aliasing goes wrong quietly. `customers.` is spelled out because a
 * bare column inside a correlated subquery binds to the inner table.
 */
export const PLACE_NAMES_SQL = sql<PlaceNames>`json_build_object(
  'state', (select p.name from places p where p.id = customers.resolved_state_id),
  'district', (select p.name from places p where p.id = customers.resolved_district_id),
  'city', (select p.name from places p where p.id = customers.resolved_city_id),
  'area', (select p.name from places p where p.id = customers.resolved_area_id)
)`;

/**
 * The customer status label, in SQL.
 *
 * The same rule as `customerStatusLabel` in lib/format.ts, which is the
 * definition — this exists only because the list is now filtered and counted
 * in Postgres, and a filter cannot call a TypeScript function. Two statements
 * of one rule is a drift risk, so an integration test asserts they agree for
 * every combination rather than trusting that they do.
 *
 * The closed statuses win, a third-party shop gets no automatic status, a
 * stored `inactive` is Inactive, and `status_word` (the resolver's cache)
 * adds the one word the stored enum cannot carry: At Risk. "New" and "Slow
 * payer" are not statuses and are no longer produced.
 */
export const STATUS_LABEL_SQL = sql<string>`
  case
    when customers.status = 'deactivated' then 'Deactivated'
    when customers.status = 'dead'        then 'Dead'
    when customers.status = 'lost'        then 'Lost'
    when customers.third_party            then 'Active'
    when customers.status = 'inactive'    then 'Inactive'
    when customers.status_word = 'At Risk' then 'At Risk'
    else 'Active'
  end
`;

export type CustomerListFilters = {
  query?: string;
  /**
   * A label from customerStatusLabel, or absent for all of them. `,`-separated
   * for more than one — every multi-value field here is, so `customerFilterClause`
   * has one place (`inList`) that turns any of them into an `in (…)`.
   */
  status?: string;
  /** A NAME, matched against what the column shows — see the two SQL consts. */
  salesAm?: string;
  /** The line manager above the sales seat. A NAME, like the two beside it. */
  salesManager?: string;
  backOfficeAm?: string;
  /**
   * WHERE THE SHOP IS — state, district, city and area, each a `,`-separated
   * list of place ids off the reviewed location tree. See `lib/place-filters.ts`.
   *
   * It used to be one filter over `customers.city`, which is whatever the
   * sheet typed: 1,165 spellings of a few hundred places, whole postal
   * addresses among them. The tree is what those collapse into.
   */
  places?: PlaceFilterValues;
  /**
   * "yes" for accounts marked as shops we deliver to, "no" for the rest, and
   * "delivered" for the ones the sheet shows receiving goods — whether or not
   * anybody has marked them yet. The third is the one that makes the marking
   * screen usable: it is the evidence, not the decision. `,`-separated for more
   * than one, validated by `accountTypeParam` before it ever reaches here.
   */
  thirdParty?: string;
  /**
   * THE RELATIONSHIP STAGE: "new" (1-2 invoiced orders), "regular" (3 or more),
   * `,`-separated for both. Derived from the invoiced-order count, never stored
   * (`lib/relationship-stage.ts`); direct customers only.
   */
  relationship?: string;
  /** "column:asc" or "column:desc" — see `resolveSort`. Absent sorts by name. */
  sort?: string;
  page?: number;
  perPage?: number;
};

export type CustomerListPage = {
  rows: CustomerRow[];
  /** Matching the filters. */
  total: number;
  /** In the whole book, before any filter. */
  bookTotal: number;
  page: number;
  pageCount: number;
  /** Over the FILTERED set, not the page — the tiles describe the search. */
  totals: {
    outstanding: number;
    slowPayers: number;
    withComplaints: number;
    /** The split, over everything the other filters match. */
    directCustomers: number;
    thirdParties: number;
  };
};

/**
 * One page of the customer list, filtered and counted in the database.
 *
 * The screen used to receive every row and do this in the browser. That was
 * honest at fifty-two records and stopped being so at eleven hundred: the page
 * carried the entire book over the wire to show twenty-five of it, and the
 * totals above the table were summed on the client from data it had all been
 * sent anyway.
 */
/* ---------------------------------------------------------------------------
 * Who an account answers to, as a NAME, in SQL.
 *
 * Defined once because three things have to agree about it: the column on the
 * customers list, the filter above that list, and the set of names the filter
 * offers. They did not. The filter tested `owner_id`'s name while the column
 * showed `coalesce(sales_person_name, sales_am_id)` — different people on most
 * rows, because the projection fills the sheet's name and `owner_id` is
 * whoever the record was imported under. Picking a name filtered a column
 * nobody could see, which reads exactly like a filter that does nothing.
 *
 * SALES is kind-aware, because the screen is: a lead answers to its owner and a
 * customer to its sales account manager, falling back to the owner. The
 * expression mirrors that fallback chain exactly, or the two disagree again on
 * whichever rows the chain reaches for.
 *
 * BACK OFFICE reads the account first and the sheet's name second — the
 * opposite order to sales, and deliberately so. `sales_am_id` is bulk-assigned
 * by the import, so reading it first names the telecaller who owns the book on
 * every customer; `back_office_am_id` is only ever set by a real link or by
 * somebody choosing, so it is the better answer where it exists.
 * ------------------------------------------------------------------------- */

/*
 * `am_decided_at` is checked here for the same reason `ASSIGNED_TO_SQL` checks
 * it: the fallback to the owner is for a seat NOBODY HAS SET, not for one
 * somebody has deliberately emptied. Missing that check here — while
 * `ASSIGNED_TO_SQL` already had it — meant unassigning the sales seat moved
 * the account for scope, the queue and collections, while this column,
 * reading straight through the empty `sales_am_id` and `sales_person_name` to
 * `owner_id`, went on showing whoever ran the import. It looked exactly like
 * the unassign had silently failed to save.
 */
/*
 * THE ACCOUNT FIRST, the typed name only where no account holds the seat
 * (owner, 2026-11-18). This read `sales_person_name` first because the party
 * sheet was the authority on who sells to an account. The sheets are retired,
 * every named salesman's seat holds his account, and a name read first meant a
 * rename in HRMS did not reach this column until something rewrote the text.
 * What is left for the text is a seat held by no person at all — "South Zone",
 * "Marathwada" — which is still worth showing rather than a blank.
 */
export const SALES_AM_NAME_SQL = sql<string | null>`case
  when customers.kind = 'lead'
    then (select name from users u where u.id = customers.owner_id)
  when customers.am_decided_at is not null
    then coalesce(
      (select name from users u where u.id = customers.sales_am_id),
      customers.sales_person_name
    )
  else coalesce(
    (select name from users u where u.id = customers.sales_am_id),
    customers.sales_person_name,
    (select name from users u where u.id = customers.owner_id)
  )
end`;

/**
 * The line manager above the sales seat.
 *
 * The account first and the stored name second, like back office and NOT like
 * sales. `sales_person_name` is a mirror of the customer master and is read
 * first up there because the sheet is the better authority on who sells to an
 * account; nothing outside MahekOne states a sales manager at all, so both
 * halves of this seat are only ever set by somebody choosing, and the one that
 * can be resolved to a live account is the better of the two.
 *
 * There is no fallback to the owner. A customer with no sales manager has no
 * sales manager, and falling through to whoever imported the book would put
 * one name against eleven hundred accounts and call it a line management
 * structure.
 */
export const SALES_MANAGER_NAME_SQL = sql<string | null>`coalesce(
  (select name from users u where u.id = customers.sales_manager_id),
  customers.sales_manager_person_name
)`;

export const BACK_OFFICE_AM_NAME_SQL = sql<string | null>`coalesce(
  (select name from users u where u.id = customers.back_office_am_id),
  customers.back_office_name
)`;

/**
 * Who runs the relationship, by name.
 *
 * NO `coalesce` and no name column behind it, unlike all three seats above.
 * Those fall back to a name the customer master states, because a sales person
 * or a back office clerk can be somebody with no MahekOne login and the screen
 * still has to say who they are. This seat cannot: it grants SIGHT of the
 * account, so it is only ever a `users` row, and a spelling with nobody behind
 * it would be a relationship handed to a name that cannot open it.
 */
export const RELATIONSHIP_OWNER_NAME_SQL = sql<string | null>`(
  select name from users u where u.id = customers.relationship_owner_id
)`;

/**
 * The names each filter can offer.
 *
 * Read from the SAME expressions the column renders, and not from `users`,
 * because most of these people have no MahekOne account: the customer master
 * names "Back Office Calling", "Marathwada" and "Company Own" as salespeople,
 * and a dropdown built from the staff list cannot reach a single one of those
 * rows. A filter that cannot offer a value the table is showing is a filter
 * somebody tries once.
 *
 * Scoped like the list itself, so a telecaller is not shown the names of
 * people whose accounts they cannot see.
 */
/**
 * WHAT THE FOUR PLACE FILTERS OFFER, counted over the scoped book.
 *
 * It used to be every `customers.city` string in the book — several hundred,
 * whole postal addresses among them. It is the reviewed tree now: a state
 * list, then the districts, cities and areas under whatever is picked above.
 * See `placeFilterOptions`.
 */
export async function listPlaceFilterOptions(
  picks: PlaceFilterValues = {},
): Promise<PlaceFilterOptions> {
  const ctx = await resolveScope();
  const scoped = scopedToUsers(scopedUserIds(ctx.scope));
  return placeFilterOptions({
    from: sql`customers`,
    alias: "customers",
    where: scoped ? and(scoped, NOT_A_LEAD_SQL) : NOT_A_LEAD_SQL,
    picks,
  });
}

/**
 * `btrim` with its default character set, in JavaScript — SPACES only.
 *
 * Deliberately not `String.prototype.trim`, which also eats tabs, newlines
 * and every other Unicode space. The options list has to offer exactly the
 * values `inListOrUnassigned` can match, and that comparison runs Postgres's
 * `btrim`: a name stored with a trailing tab is one value to `btrim` and a
 * different one to `trim`, so trimming harder here would put an option in the
 * dropdown that the WHERE it feeds can never find.
 */
function btrimSpaces(value: string): string {
  return value.replace(/^ +/, "").replace(/ +$/, "");
}

/**
 * The three seat filters' option lists, in ONE pass over the book.
 *
 * It was three, one per seat, and each one was a `select distinct` over an
 * expression carrying correlated `(select name from users …)` subqueries — so
 * Postgres probed the thirteen-row `users` table once per customer per seat.
 * Measured on production that was 7,219 sequential scans of `users` and 164ms
 * to answer with about nine names, on four pages, on every load.
 *
 * What is read instead is the INPUTS: the ids and the stored name columns the
 * three expressions are built from, deduplicated as a tuple, which on the real
 * book is a few dozen rows rather than 2,587. `users` is read once, whole, and
 * the ids are resolved against it in JavaScript.
 *
 * The three chains below are transcriptions of `SALES_AM_NAME_SQL`,
 * `SALES_MANAGER_NAME_SQL` and `BACK_OFFICE_AM_NAME_SQL` and must stay
 * transcriptions — the comments above each of those carry the reasoning for
 * why the fallbacks are ordered as they are, and a filter offering a name the
 * column does not render is a filter somebody tries once. The stored name
 * columns are still read FIRST or SECOND exactly as each expression reads
 * them, because those people may have no MahekOne login at all.
 *
 * The `users` read is deliberately unfiltered: the subqueries it replaces never
 * checked `active`, and dropping a leaver here would silently remove
 * their name from a filter over accounts that still carry it.
 *
 * Memoised for the request, like `crmBadgeCounts` and `listTeam` above it.
 * These names move on a nightly projection rather than per request, and four
 * pages ask for them — the CRM and Accounts customer lists and both target
 * screens — some of them beside a second read of the same book.
 */
export const listAmFilterOptions = cache(async function listAmFilterOptions(): Promise<{
  sales: string[];
  salesManager: string[];
  backOffice: string[];
}> {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  const scoped = scopedToUsers(ids);

  const [userRows, rows] = await Promise.all([
    db.select({ id: users.id, name: users.name }).from(users),
    db
      .selectDistinct({
        kind: customers.kind,
        decided: sql<boolean>`customers.am_decided_at is not null`,
        salesPersonName: customers.salesPersonName,
        salesAmId: customers.salesAmId,
        ownerId: customers.ownerId,
        salesManagerId: customers.salesManagerId,
        salesManagerPersonName: customers.salesManagerPersonName,
        backOfficeAmId: customers.backOfficeAmId,
        backOfficeName: customers.backOfficeName,
      })
      .from(customers)
      // The book this table shows — not a lead — as `listPlaceFilterOptions` reads it.
      .where(scoped ? and(scoped, NOT_A_LEAD_SQL) : NOT_A_LEAD_SQL),
  ]);

  const nameById = new Map(userRows.map((u) => [u.id, u.name]));
  const nameOf = (id: string | null) => (id ? nameById.get(id) ?? null : null);
  // `coalesce`: the first argument that is not null. An empty string is a
  // value and survives it, which is why the trimming below is a separate step
  // rather than folded into the chain.
  const coalesce = (...values: Array<string | null>) =>
    values.find((v) => v !== null) ?? null;

  const sales = new Set<string>();
  const salesManager = new Set<string>();
  const backOffice = new Set<string>();

  const keep = (into: Set<string>, value: string | null) => {
    if (value === null) return;
    const trimmed = btrimSpaces(value);
    // `nullif(btrim(…), '')` — a seat holding nothing but spaces is a seat
    // nobody has answered, and offering it as a filter option would draw a
    // blank row in the dropdown.
    if (trimmed) into.add(trimmed);
  };

  for (const r of rows) {
    keep(
      sales,
      r.kind === "lead"
        ? nameOf(r.ownerId)
        : r.decided
          ? coalesce(nameOf(r.salesAmId), r.salesPersonName)
          : coalesce(nameOf(r.salesAmId), r.salesPersonName, nameOf(r.ownerId)),
    );
    keep(salesManager, coalesce(nameOf(r.salesManagerId), r.salesManagerPersonName));
    keep(backOffice, coalesce(nameOf(r.backOfficeAmId), r.backOfficeName));
  }

  // Sorted here rather than in SQL deliberately: `localeCompare` is what
  // ordered this list before, and Postgres's collation is not the same
  // comparison. Fifteen strings.
  const sorted = (set: Set<string>) => [...set].sort((a, b) => a.localeCompare(b));
  return {
    sales: sorted(sales),
    salesManager: sorted(salesManager),
    backOffice: sorted(backOffice),
  };
});

/**
 * What a set of filters MEANS, as one clause, scope included.
 *
 * Exported because the customer list is no longer the only thing that has to
 * agree with it. "Move everything under Rahul to Sunita" is a write against
 * whatever the screen is showing, and the honest way to do that is for the
 * write to run the same clause the list ran rather than a second reading of
 * the same five filters. Two spellings of "which customers" is how a bulk
 * action comes to move a set nobody reviewed.
 *
 * The scope is part of it, deliberately: somebody acting on "all matching"
 * acts on what they can see and nothing behind it.
 */
export async function customerFilterClause(
  filters: CustomerListFilters = {},
): Promise<SQL | undefined> {
  const ctx = await resolveScope();
  const scoped = scopedToUsers(scopedUserIds(ctx.scope));
  const picked = customerFiltersOnly(filters);
  if (!scoped) return picked;
  return picked ? and(scoped, picked) : scoped;
}

/**
 * WHO THIS READER MAY TOUCH, and nothing else — no filters, and NOT the
 * customer table's own narrowing.
 *
 * `customerFilterClause({})` used to be exactly this, which is why the two
 * bulk actions reach for it when they are given a list of IDS rather than a
 * set of filters: the ids name the records and the clause was only ever there
 * so a hand-built request cannot reach past what its author can see. It stopped
 * being exactly this the day the customer table dropped leads, and the two are
 * answering different questions now — "may this person act on this record" and
 * "is this record on that screen".
 *
 * A LEAD'S RECORD PAGE IS STILL REACHABLE, from Lead Management, and it still
 * offers the sales manager seat. Left on `customerFilterClause`, setting it
 * there would have been refused with "Those customers no longer exist." — a
 * sentence that is not true about a record somebody is looking at, on a screen
 * that draws the control.
 *
 * The FILTERS path of both actions goes on reading `customerFilterClause`,
 * because there the promise is the other one: the accounts that move are the
 * accounts on the screen you pressed it from.
 */
export async function customerScopeClause(): Promise<SQL | undefined> {
  const ctx = await resolveScope();
  return scopedToUsers(scopedUserIds(ctx.scope));
}

/**
 * The same five filters, and NOT the scope.
 *
 * Every caller above wants both, which is why they are welded together there.
 * The Monthly Targets shortfall wants one: `targetVisibilityClause` is that
 * screen's own answer to who may see a target, and it is deliberately WIDER
 * than `scopedToUsers` by one seat — a sales manager has no other way to find
 * the accounts they are named on. ANDing the two narrows back to the
 * intersection, which silently takes that seat away again, on the screen the
 * seat was added for.
 *
 * So what is shared is the reading of the five filters, which is the part that
 * would drift if it were typed twice, and each caller states its own scope.
 */
export function customerFiltersOnly(
  filters: CustomerListFilters = {},
): SQL | undefined {
  /*
   * A LEAD IS NOT ON THE CUSTOMER TABLE, and this is the one place that is
   * enforced rather than a rule each screen remembers.
   *
   * It is not a filter — nothing on any screen can turn it off — which is why
   * it is pushed before the five that are. Everything that answers "which
   * customers" for this table reads this function: the list, the tiles above
   * it, the book total, and the two bulk actions that act on whatever the
   * filters match. Enforced in the list alone, "Transfer sales manager" over
   * a filtered book would have moved three and a half thousand leads nobody
   * had seen on the screen they pressed it from.
   *
   * See `NOT_A_LEAD_SQL` for why it is not `kind <> 'lead'`.
   */
  // Nor is a lead in the trash — not in the list, its tiles, its total or
  // anything a bulk action reaches.
  const where: SQL[] = [NOT_A_LEAD_SQL, sql`customers.deleted_at is null`];

  const q = filters.query?.trim();
  if (q) {
    const like = `%${q}%`;
    where.push(sql`(
      customers.name ilike ${like}
      or customers.contact_person ilike ${like}
      or customers.phone like ${like}
      or customers.city ilike ${like}
      or exists (
        select 1 from places p
         where p.id in (customers.resolved_district_id, customers.resolved_city_id,
                        customers.resolved_area_id)
           and p.name ilike ${like}
      )
    )`);
  }
  if (filters.status) where.push(inList(STATUS_LABEL_SQL, filters.status));
  // The same expressions the column renders, so a name picked here always
  // matches the rows showing that name. `inListOrUnassigned` rather than
  // `inList`: these three are the only filters whose column can be NULL, and
  // `=`/`in` never match NULL — a picked "Unassigned" needs its own clause.
  if (filters.salesAm) {
    where.push(inListOrUnassigned(SALES_AM_NAME_SQL, filters.salesAm));
  }
  if (filters.salesManager) {
    where.push(inListOrUnassigned(SALES_MANAGER_NAME_SQL, filters.salesManager));
  }
  if (filters.backOfficeAm) {
    where.push(inListOrUnassigned(BACK_OFFICE_AM_NAME_SQL, filters.backOfficeAm));
  }
  const placed = placeFilterSql(filters.places ?? {}, "customers");
  if (placed) where.push(placed);
  if (filters.thirdParty) {
    // Several of these are structurally different queries, not different
    // values of one column — "lead" excludes the mark, "delivered" is an
    // `exists` over orders — so a multi-select here is an OR of whichever
    // per-value clauses were picked, built from the same one-value function
    // every caller passing a single value already used.
    const picked = splitMulti(filters.thirdParty).map(thirdPartyClause);
    if (picked.length === 1) where.push(picked[0]);
    else if (picked.length > 1) where.push(sql`(${or(...picked)})`);
  }

  if (filters.relationship) {
    const picked = splitMulti(filters.relationship).flatMap((w) =>
      w === "new"
        ? [sql`(${invoicedOrderCountSql("customers.id")} between ${NEW_CUSTOMER_AT} and ${REGULAR_CUSTOMER_AT - 1})`]
        : w === "regular"
          ? [sql`(${invoicedOrderCountSql("customers.id")} >= ${REGULAR_CUSTOMER_AT})`]
          : [],
    );
    if (picked.length) {
      where.push(sql`(customers.kind = 'customer' and not customers.third_party and (${sql.join(picked, sql` or `)}))`);
    }
  }

  return where.length ? and(...where) : undefined;
}

/** `,`-separated in the URL and in every filter field — one split, one place. */
export function splitMulti(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * One value becomes `= x`; more than one becomes `in (x, y, …)`. Built by
 * hand rather than with Drizzle's `inArray` because `expr` here is a raw
 * computed `sql<T>` fragment — a label or a resolved name — never a real
 * column `inArray` could bind to.
 */
export function inList(expr: SQL, commaSeparated: string): SQL {
  const values = splitMulti(commaSeparated);
  if (values.length <= 1) return sql`${expr} = ${values[0] ?? commaSeparated}`;
  return sql`${expr} in (${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )})`;
}

/**
 * Like `inList`, but for the three AM filters, whose expression coalesces to
 * NULL when nobody holds the seat. `UNASSIGNED_FILTER_VALUE` is pulled out of
 * the picked values and turned into its own `is null`, then OR'd with an
 * `inList` over whatever real names are left — so "Unassigned" can be picked
 * on its own or alongside actual people without either clause losing rows the
 * other should have matched.
 */
export function inListOrUnassigned(expr: SQL, commaSeparated: string): SQL {
  const values = splitMulti(commaSeparated);
  const named = values.filter((v) => v !== UNASSIGNED_FILTER_VALUE);
  const wantsUnassigned = named.length !== values.length;

  const namedClause = named.length ? inList(expr, named.join(",")) : undefined;
  const unassignedClause = wantsUnassigned ? sql`${expr} is null` : undefined;

  if (namedClause && unassignedClause) return sql`(${or(namedClause, unassignedClause)})`;
  return namedClause ?? unassignedClause ?? sql`false`;
}

/**
 * A clickable column header, everywhere one exists: "column:asc" or
 * "column:desc" in the URL, turned into an ORDER BY against a fixed map of
 * sortable columns for that table. Unknown or missing input falls back to
 * `fallback` at "asc" — a stale `?sort=` from before a column was renamed, or
 * simply no sort picked yet, must read as the table's ordinary order rather
 * than throwing or silently returning nothing.
 *
 * The map, not a bare column name from the URL, decides what CAN be sorted —
 * `?sort=password_hash:asc` must not become a real ORDER BY on a column
 * nobody offered.
 */
export function resolveSort<T extends string>(
  columns: Record<T, SQL | Column>,
  sort: string | undefined,
  fallback: T,
  /**
   * THE TIEBREAKER, AND IT IS REQUIRED RATHER THAN OPTIONAL.
   *
   * Both callers page with OFFSET over a sort that ties constantly — city,
   * outstanding and the three seat names on the customers list; target,
   * achieved and gap on the monthly targets, where most customers share a
   * target of zero and an achieved of zero, so the ties are the ordinary case
   * rather than the edge. With one sort term the order WITHIN a tie is left to
   * the planner, and it is free to choose differently for `offset 25` than it
   * did for `offset 0`: a customer appears on page two and again on page
   * three, while another appears on neither, and nothing on the screen says
   * so. It is the same rule the customer timeline already states — a paged
   * read needs a tiebreaker in its sort — arriving at the two screens that
   * page in SQL.
   *
   * Required, because an optional one is a parameter the next paged list will
   * omit without noticing. A caller that genuinely has a unique sort column
   * passes it here and loses nothing.
   */
  tiebreak: SQL | Column,
): SQL[] {
  const [rawColumn, rawDirection] = (sort ?? "").split(":");
  const column = (rawColumn && rawColumn in columns ? rawColumn : fallback) as T;
  const direction = rawDirection === "desc" ? "desc" : "asc";
  return [
    direction === "desc" ? desc(columns[column]) : asc(columns[column]),
    desc(tiebreak),
  ];
}

/**
 * A DIRECT CUSTOMER, in SQL: an account we invoice ourselves.
 *
 * `kind = 'customer'` on its own is not the answer, because the mark is the
 * more specific one — a shop we deliver to and do not bill is routinely a
 * `customer` by kind, since we may have invoiced it last month. See
 * `lib/account-types.ts`, which states the same rule for the screens.
 *
 * It is a constant rather than a literal in each caller because two things
 * have to agree about it: the Customers list's own type filter, and the
 * Monthly Targets list, which is direct customers and nothing else. A second
 * spelling is how one of them quietly starts counting a lead.
 */
export const DIRECT_CUSTOMER_SQL = sql`customers.kind = 'customer' and not customers.third_party`;

/**
 * WHO CARRIES A MONTHLY TARGET: every account we invoice — a direct customer
 * AND a third-party customer (Dec 2026), which behaves like a direct one. Not
 * a lead, and not the older third-party shops that are `kind = 'lead'` because
 * we never billed them: their goods are billed to the parent, so the rupees
 * already count to THAT account's month.
 */
export const TARGETABLE_CUSTOMER_SQL = sql`customers.kind = 'customer'`;

/**
 * NOT A LEAD, in SQL — the rule the whole customer table is narrowed by.
 *
 * A lead is an account that has never ordered, and everything anybody does to
 * one — the ladder, §28's gates, the qualification call, the capture form —
 * is in Lead Management. On this book that was 3,634 of 5,926 rows: the
 * largest single category on the customer table was accounts that are not
 * customers, listed on the one screen with none of the controls for working
 * them. The table has two types now, Direct customer and Third-party
 * customer, and `lib/account-types.ts` says the same thing for the screens.
 *
 * It is the NEGATION of the `lead` filter this file used to offer and not a
 * bare `kind <> 'lead'`, and that difference is the whole of it: the mark
 * wins over the kind, so a shop we deliver to and do not bill is routinely a
 * `lead` by kind — it has never been invoiced by us, because its distributor
 * is. `kind <> 'lead'` would take those shops off the third-party list, which
 * is the one list they belong on, and the count above the table would fall
 * with nothing on the screen saying why.
 */
export const NOT_A_LEAD_SQL = sql`not (customers.kind = 'lead' and not customers.third_party)`;

/** The shop has a distributor we can still bill: linked, and that account is neither deactivated nor deleted. */
const ACTIVE_DISTRIBUTOR_SQL = sql`exists (
  select 1 from customer_distributors d
    join customers dc on dc.id = d.distributor_customer_id
   where d.customer_id = customers.id
     and dc.status not in ('deactivated','lost','dead') and dc.deleted_at is null
)`;

/** One account-type filter's own clause — the value `customerFilterClause` used to inline directly. */
function thirdPartyClause(value: string): SQL {
  switch (value) {
    case "yes":
      return sql`customers.third_party`;
    case "no":
      return sql`not customers.third_party`;
    // A marked account is not offered as a direct customer, because the mark
    // is the more specific answer to the same question. Reading the kind
    // alone would put every marked shop back in the list the filter exists to
    // take it out of.
    //
    // There is no `lead` case any more, and it is gone from `ACCOUNT_TYPE_CODES`
    // in the same breath, so nothing can ask for one: every row this function
    // is consulted about has already been through `NOT_A_LEAD_SQL`, and a
    // clause that can only be false is a filter that answers "no customers"
    // to somebody who asked for leads.
    case "customer":
      return DIRECT_CUSTOMER_SQL;
    case "nodistributor":
      /*
       * DISTRIBUTOR PENDING (Dec 2026): third-party, and nobody who can bill
       * them is on record — no arrangement at all, or the one there names a
       * distributor that has since been deactivated or removed. Derived, never
       * stored, so deactivating a distributor moves its shops here by itself
       * and none of them becomes a direct customer.
       */
      return sql`customers.third_party and not ${ACTIVE_DISTRIBUTOR_SQL}`;
    case "assigned":
      /* The other half, so Pending + Assigned is every third-party shop. */
      return sql`customers.third_party and ${ACTIVE_DISTRIBUTOR_SQL}`;
    case "delivered":
      // Goods actually went here, on somebody else's bill. `customers.id`
      // spelled out: Drizzle renders the column reference bare, and a bare
      // `id` inside a correlated subquery binds to the INNER table and
      // matches every row.
      return sql`exists (
        select 1 from orders o where o.delivery_customer_id = customers.id
      )`;
    default:
      // An unrecognised value matches nothing rather than everything — the
      // safe direction for a filter nobody asked for.
      return sql`false`;
  }
}

/** What the Customers list may be sorted by, and the expression each reads. */
const CUSTOMER_SORT_COLUMNS = {
  name: customers.name,
  status: STATUS_LABEL_SQL,
  outstanding: customers.outstanding,
  lastOrder: customers.lastOrderDate,
  // The tree's city, then its area — so a sorted list reads Mumbai's suburbs
  // together rather than scattered by however the sheet spelled each one.
  city: sql`(select p.name from places p where p.id = customers.resolved_city_id) || ' ' ||
            coalesce((select p.name from places p where p.id = customers.resolved_area_id), '')`,
} satisfies Record<string, SQL | Column>;

export async function listCustomersPage(
  filters: CustomerListFilters = {},
): Promise<CustomerListPage> {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  const perPage = Math.min(Math.max(filters.perPage ?? 25, 1), 200);

  const scoped = scopedToUsers(ids);
  const clause = await customerFilterClause(filters);

  // One pass for the count and the tiles. Summing these in the browser meant
  // sending every row to add them up.
  const [agg] = await db
    .select({
      total: sql<number>`count(*)::int`,
      outstanding: sql<number>`coalesce(sum(${customers.outstanding}), 0)::bigint`,
      slowPayers: sql<number>`count(*) filter (where ${customers.slowPayer})::int`,
      /*
       * The split, over everything the OTHER filters match.
       *
       * Counted here rather than in the browser because the browser holds one
       * page of twenty-five. It is the number that says how the marking work is
       * going, and without it nobody can tell without running SQL.
       */
      directCustomers: sql<number>`count(*) filter (
        where customers.kind = 'customer' and not customers.third_party)::int`,
      thirdParties: sql<number>`count(*) filter (where customers.third_party)::int`,
      withComplaints: sql<number>`count(*) filter (where (
        select count(*) from ${complaints}
         where complaints.customer_id = customers.id
           and ${complaints.status} in ('open','in_progress','awaiting_customer')
      ) > 0)::int`,
    })
    .from(customers)
    .where(clause);

  /*
   * THE BOOK, and the book is what this table can show.
   *
   * `NOT_A_LEAD_SQL` beside the scope, because "2,292 of 5,926 in the book"
   * is a sentence that invites somebody to go looking for the missing three
   * and a half thousand on this screen, where they are not and are never
   * going to be. The denominator has to be the same population as the
   * numerator or it is not telling anybody anything.
   */
  const [book] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(customers)
    .where(scoped ? and(scoped, NOT_A_LEAD_SQL) : NOT_A_LEAD_SQL);

  const total = Number(agg?.total ?? 0);
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  const birthdayDay = await businessToday();
  const birthdayWindow = (await getConfig())["customers.birthdayHeadsUpDays"];
  const page = Math.min(Math.max(filters.page ?? 1, 1), pageCount);

  const rows = await db
    .select({
      customer: customers,
      ownerName: users.name,
      // The customer master's Sales Person first, and the linked account only
      // where the sheet is silent. Reading the account first showed the
      // telecaller who owns the book as the salesperson on every customer.
      salesAmName: SALES_AM_NAME_SQL,
      // The line manager above the sales seat. Read the same way in all three
      // places this row is built, or the list and the record page would show
      // two different answers about one account.
      salesManagerName: SALES_MANAGER_NAME_SQL,
      // The ACCOUNT first here, and the sheet's name second — the opposite of
      // the sales side above, deliberately. `sales_am_id` is bulk-assigned by
      // the import, so reading it first names the telecaller who owns the book
      // on every customer; `back_office_am_id` is only ever set by a real link
      // or a manager choosing somebody, so it is the better answer where it
      // exists, and the sheet's name is what stands in when it does not.
      backOfficeAmName: BACK_OFFICE_AM_NAME_SQL,
      openComplaints: sql<number>`(
        select count(*)::int from ${complaints}
         where complaints.customer_id = customers.id
           and ${complaints.status} in ('open','in_progress','awaiting_customer')
      )`,
      // How many distinct successful invoiced orders: the relationship stage is
      // derived from it and stored nowhere (`lib/relationship-stage.ts`).
      invoicedOrders: invoicedOrderCountSql("customers.id"),
      // `customers.id` spelled out for the reason the file already documents:
      // Drizzle renders the reference bare, and a bare `id` inside a correlated
      // subquery binds to the inner table and quietly matches everything.
      deliveredOrders: sql<number>`(
        select count(*)::int from orders o
         where o.delivery_customer_id = customers.id
      )`,
      /*
       * ONE SUBQUERY, not five. The five columns belong to a single call — the
       * last one that produced a next step — and reading them as five
       * correlated scalars would let them come from five different calls the
       * day two are logged in the same second.
       */
      nextStep: sql<StoredNextStep | null>`(
        select json_build_object(
                 'kind', c.next_step_kind,
                 'date', c.next_step_date::text,
                 'reason', c.next_step_reason,
                 'headline', c.next_step_headline,
                 'detail', c.next_step_detail,
                 'toldOn', to_char(c.started_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD')
               )
          from calls c
         where c.customer_id = customers.id and c.next_step_kind is not null
         order by c.started_at desc, c.id desc
         limit 1
      )`,
      // The other end of the delivery chain, and spelled out for the same
      // reason as the line above it: Drizzle renders a column reference bare,
      // and a bare `id` inside a correlated subquery binds to the inner table.
      place: PLACE_NAMES_SQL,
      servedShops: sql<number>`(
        select count(*)::int from customer_distributors d
         where d.distributor_customer_id = customers.id
      )`,
      // Only the contacts with a birthday on record — the window is applied in
      // JS by `upcomingBirthdays`, the same rule the record and the call
      // drawer use, so the three cannot disagree about whose birthday is near.
      birthdayContacts: sql<Array<{ id: string; name: string | null; role: string; birthDay: number; birthMonth: number }> | null>`(
        select json_agg(json_build_object(
                 'id', cc.id, 'name', cc.name, 'role', cc.role,
                 'birthDay', cc.birth_day, 'birthMonth', cc.birth_month))
          from customer_contacts cc
         where cc.customer_id = customers.id and cc.birth_month is not null
      )`,
    })
    .from(customers)
    .leftJoin(users, eq(users.id, customers.ownerId))
    .where(clause)
    .orderBy(...resolveSort(CUSTOMER_SORT_COLUMNS, filters.sort, "name", customers.id))
    .limit(perPage)
    .offset((page - 1) * perPage);

  return {
    rows: rows.map((r) => ({
      ...r.customer,
      ownerName: r.ownerName,
      salesAmName: r.salesAmName,
      salesManagerName: r.salesManagerName,
      backOfficeAmName: r.backOfficeAmName,
      openComplaints: Number(r.openComplaints),
      invoicedOrders: Number(r.invoicedOrders),
      relationshipStage: relationshipStageFor({
        kind: r.customer.kind,
        thirdParty: r.customer.thirdParty,
        invoicedOrders: Number(r.invoicedOrders),
      }),
      deliveredOrders: Number(r.deliveredOrders),
      servedShops: Number(r.servedShops),
      nextStep: r.nextStep ?? null,
      place: r.place,
      birthdays: r.birthdayContacts?.length
        ? upcomingBirthdays(r.birthdayContacts, birthdayDay, birthdayWindow)
        : [],
    })),
    total,
    bookTotal: Number(book?.n ?? 0),
    page,
    pageCount,
    totals: {
      directCustomers: Number(agg?.directCustomers ?? 0),
      thirdParties: Number(agg?.thirdParties ?? 0),
      outstanding: Number(agg?.outstanding ?? 0),
      slowPayers: Number(agg?.slowPayers ?? 0),
      withComplaints: Number(agg?.withComplaints ?? 0),
    },
  };
}

export async function listCustomers(): Promise<CustomerRow[]> {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  const scoped = scopedToUsers(ids);

  const rows = await db
    .select({
      customer: customers,
      ownerName: users.name,
      // Subqueries rather than two more joins: three left joins to the same
      // table on one row is where column aliasing starts going wrong quietly.
      // The customer master's Sales Person first, and the linked account only
      // where the sheet is silent. Reading the account first showed the
      // telecaller who owns the book as the salesperson on every customer.
      salesAmName: SALES_AM_NAME_SQL,
      // The line manager above the sales seat. Read the same way in all three
      // places this row is built, or the list and the record page would show
      // two different answers about one account.
      salesManagerName: SALES_MANAGER_NAME_SQL,
      // The ACCOUNT first here, and the sheet's name second — the opposite of
      // the sales side above, deliberately. `sales_am_id` is bulk-assigned by
      // the import, so reading it first names the telecaller who owns the book
      // on every customer; `back_office_am_id` is only ever set by a real link
      // or a manager choosing somebody, so it is the better answer where it
      // exists, and the sheet's name is what stands in when it does not.
      backOfficeAmName: BACK_OFFICE_AM_NAME_SQL,
      openComplaints: sql<number>`(
        select count(*)::int from ${complaints}
         where complaints.customer_id = customers.id
           and ${complaints.status} in ('open','in_progress','awaiting_customer')
      )`,
      deliveredOrders: sql<number>`(
        select count(*)::int from orders o
         where o.delivery_customer_id = customers.id
      )`,
      /*
       * ONE SUBQUERY, not five. The five columns belong to a single call — the
       * last one that produced a next step — and reading them as five
       * correlated scalars would let them come from five different calls the
       * day two are logged in the same second.
       */
      nextStep: sql<StoredNextStep | null>`(
        select json_build_object(
                 'kind', c.next_step_kind,
                 'date', c.next_step_date::text,
                 'reason', c.next_step_reason,
                 'headline', c.next_step_headline,
                 'detail', c.next_step_detail,
                 'toldOn', to_char(c.started_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD')
               )
          from calls c
         where c.customer_id = customers.id and c.next_step_kind is not null
         order by c.started_at desc, c.id desc
         limit 1
      )`,
      // The other end of the delivery chain, and spelled out for the same
      // reason as the line above it: Drizzle renders a column reference bare,
      // and a bare `id` inside a correlated subquery binds to the inner table.
      servedShops: sql<number>`(
        select count(*)::int from customer_distributors d
         where d.distributor_customer_id = customers.id
      )`,
    })
    .from(customers)
    .leftJoin(users, eq(users.id, customers.ownerId))
    .where(scoped ? and(scoped, NOT_A_LEAD_SQL) : NOT_A_LEAD_SQL)
    .orderBy(asc(customers.name));

  return rows.map((r) => ({
    ...r.customer,
    ownerName: r.ownerName,
    salesAmName: r.salesAmName,
    salesManagerName: r.salesManagerName,
    backOfficeAmName: r.backOfficeAmName,
    openComplaints: Number(r.openComplaints),
    deliveredOrders: Number(r.deliveredOrders),
    servedShops: Number(r.servedShops),
    nextStep: r.nextStep ?? null,
  }));
}

/**
 * Request-memoised: the customer record page asks for it twice, once in
 * `generateMetadata` to title the tab and once in the page itself, and Next
 * runs those in the same request. Nothing WRITES through here, so there is no
 * save that could read its own stale answer back.
 */
export const getCustomer = cache(async function getCustomer(
  customerId: string,
) {
  const rows = await db
    .select({
      customer: customers,
      ownerName: users.name,
      // The customer master's Sales Person first, and the linked account only
      // where the sheet is silent. Reading the account first showed the
      // telecaller who owns the book as the salesperson on every customer.
      salesAmName: SALES_AM_NAME_SQL,
      // The line manager above the sales seat. Read the same way in all three
      // places this row is built, or the list and the record page would show
      // two different answers about one account.
      salesManagerName: SALES_MANAGER_NAME_SQL,
      // The ACCOUNT first here, and the sheet's name second — the opposite of
      // the sales side above, deliberately. `sales_am_id` is bulk-assigned by
      // the import, so reading it first names the telecaller who owns the book
      // on every customer; `back_office_am_id` is only ever set by a real link
      // or a manager choosing somebody, so it is the better answer where it
      // exists, and the sheet's name is what stands in when it does not.
      backOfficeAmName: BACK_OFFICE_AM_NAME_SQL,
      // §Q. Read here so the record page can name it. No fallback, because
      // this seat has no name column to fall back to — see the SQL above.
      relationshipOwnerName: RELATIONSHIP_OWNER_NAME_SQL,
      // The customer's grade (A+ to C). It lives on the ERP's side of the
      // record — the Sales Party field Mahek Plus kept — and is read from
      // there rather than copied, so the CRM and the ERP show one grade.
      grade: sql<string | null>`(select p.grade from erp_customer_profiles p where p.customer_id = customers.id)`,
      // The same subquery `listCustomers` reads — the last call that produced
      // a next step, and nothing else, or the record page and the customers
      // list would disagree about the same customer's next call.
      nextStep: sql<StoredNextStep | null>`(
        select json_build_object(
                 'kind', c.next_step_kind,
                 'date', c.next_step_date::text,
                 'reason', c.next_step_reason,
                 'headline', c.next_step_headline,
                 'detail', c.next_step_detail,
                 'toldOn', to_char(c.started_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD')
               )
          from calls c
         where c.customer_id = customers.id and c.next_step_kind is not null
         order by c.started_at desc, c.id desc
         limit 1
      )`,
      place: PLACE_NAMES_SQL,
    })
    .from(customers)
    .leftJoin(users, eq(users.id, customers.ownerId))
    // A lead in the trash is opened from the Admin Console's Trash and from
    // nowhere else: here it answers as missing, like one out of scope.
    .where(and(eq(customers.id, customerId), isNull(customers.deletedAt)))
    .limit(1);
  if (!rows[0]) return null;
  return {
    ...rows[0].customer,
    ownerName: rows[0].ownerName,
    salesAmName: rows[0].salesAmName,
    salesManagerName: rows[0].salesManagerName,
    backOfficeAmName: rows[0].backOfficeAmName,
    relationshipOwnerName: rows[0].relationshipOwnerName,
    grade: rows[0].grade ?? null,
    nextStep: rows[0].nextStep ?? null,
    place: rows[0].place,
  };
});

/* -------------------------------------------------------------- timeline */

export type { TimelineKind };

export type TimelineEntry = {
  id: string;
  kind: TimelineKind;
  at: Date;
  actor: string;
  content: string;
  meta?: string;
  /**
   * What a CALL recorded beyond its note — why they rang, who rang, the
   * answers, the next action, the opportunity. Absent on every other kind and
   * on every call that predates those columns, which draw as they always did.
   */
  detail?: CallDetailView | null;
  /** What an ORDER entry may show of its products. Absent on every other kind. */
  products?: OrderProducts;
};

/** Where a page of the timeline stopped, so the next one can carry on. */
export type TimelineCursor = { at: string; id: string };

export type TimelinePage = {
  entries: TimelineEntry[];
  /** The last entry of this page, or null where the history is exhausted. */
  cursor: TimelineCursor | null;
  /** Whether asking again would return anything. */
  more: boolean;
};

/**
 * ONE BRANCH PER KIND, so a filtered read touches one table.
 *
 * The seven were a single hard-coded `union all`, which meant every read of
 * this timeline — including "show me the Bills" — scanned the calls, the
 * messages, the orders, the reminders, the complaints and the receipts as
 * well. Composed instead, `kind: "Bill"` is a query against `bills` and
 * nothing else.
 */
/**
 * A REMINDER A CALL SET IS PART OF THAT CALL, and the full history says so on
 * one row.
 *
 * Saving a call with a callback writes two records — the call, and the
 * reminder it raised — and the reminder's note is the call's note copied
 * across. Listed as two entries a minute apart, the same sentence appeared
 * twice and read as a call saved twice. So in the unfiltered timeline the
 * reminder is FOLDED into its call: the call's line carries "callback 03 Oct,
 * pending", and its own row is left out. `reminders.call_id` is what ties
 * them, and only a reminder whose call exists is folded — one set on its own,
 * from the reminders screen or a payment promise, keeps its own row.
 *
 * Filtering by Reminder still lists every reminder, because that view is the
 * question "what have we promised to come back about" and a callback set on a
 * call is the commonest answer to it. Folding is the All view only.
 *
 * The reminder's note is repeated beside it only where it SAYS SOMETHING the
 * call does not — "Promised ₹40,000." in front of the call's own words is
 * exactly the figure somebody needs before ringing back.
 */
const FOLDED_REMINDER_SQL = sql`
  exists (select 1 from calls fc where fc.id = r.call_id and fc.customer_id = r.customer_id)`;

function timelineBranch(
  kind: TimelineKind,
  customerId: string,
  fold: boolean,
): SQL {
  switch (kind) {
    case "Call":
      return sql`
        select c.id, 'Call' as kind, c.started_at as at, u.name as actor,
               coalesce(c.notes, c.outcome::text, 'Call logged') as content,
               nullif(concat_ws(' · ', c.connection_status, c.outcome, rr.reminders_set), '') as meta
          from calls c join users u on u.id = c.user_id
          left join lateral (
            select string_agg(
                     concat(
                       case r.type when 'payment_promise' then 'payment check ' else 'callback ' end,
                       to_char(r.due_date, 'DD Mon'), ', ', r.status,
                       case when r.note is distinct from coalesce(c.notes, '')
                            then concat(' (', r.note, ')') end
                     ),
                     ' · ' order by r.due_date, r.id
                   ) as reminders_set
              from reminders r
             where r.customer_id = c.customer_id and r.call_id = c.id
          ) rr on ${fold ? sql`true` : sql`false`}
         where c.customer_id = ${customerId}`;
    case "Opportunity":
      return sql`
        select o.id, 'Opportunity' as kind, o.created_at as at, u.name as actor,
               concat('Opportunity: ', o.product) as content,
               -- Every part is optional and the row says only what was
               -- answered. A blank estimate is nobody having put a figure on
               -- it, which is not zero, so it is left out rather than printed
               -- as ₹0 — which reads as an opportunity judged worthless.
               nullif(concat_ws(' · ',
                 o.estimated_quantity,
                 case when o.estimated_value_paise is not null
                   then concat('₹', to_char(round(o.estimated_value_paise / 100.0), 'FM9G99G99G999'))
                 end,
                 case when o.expected_order_date is not null
                   then concat('expected ', to_char(o.expected_order_date, 'DD Mon'))
                 end
               ), '') as meta
          from call_opportunities o join users u on u.id = o.user_id
         where o.customer_id = ${customerId}`;
    case "WhatsApp":
      return sql`
        select m.id, 'WhatsApp', coalesce(m.confirmed_sent_at, m.sent_at, m.prepared_at),
               u.name, coalesce(m.template_name, 'WhatsApp message'),
               concat_ws(' · ', m.resolved_destination, m.status)
          from wa_messages m join users u on u.id = m.user_id
         where m.customer_id = ${customerId}
        union all
        /* What the Studio sent from the company number: the CRM holds no row of its own for it. */
        select a.id, 'WhatsApp', a.occurred_at, a.sender_name,
               case when a.kind = 'message' then coalesce(a.caption, a.content_name) else a.content_name end,
               concat_ws(' · ', 'Studio', sm.status)
          from studio_activities a join studio_wa_messages sm on sm.id = a.wa_message_id
         where a.customer_id = ${customerId} and a.channel = 'kapso' and a.action = 'kapso_handed'`;
    case "Order":
      return sql`
        select o.id, 'Order', o.ordered_at, coalesce(u.name, 'Order system'),
               case
                 /* A TeleCRM or handset order is a TO until the Order Hub's two checks give it its order number. */
                 when o.status = 'pending_approval' and exists (
                   select 1 from erp_order_intakes i where i.origin_order_id = o.id and i.status <> 'verified')
                   then (select concat('TO-', i.to_no, ' · ', case i.status when 'correction' then 'sent back for correction'
                           when 'hold' then 'on hold' when 'cancelled' then 'cancelled' else 'being checked' end)
                           from erp_order_intakes i where i.origin_order_id = o.id)
                 when o.status = 'pending_approval' then 'Order waiting for approval'
                 when o.status = 'declined' then 'Order declined'
                 else concat('Order ', replace(o.status::text, '_', ' '))
               end,
               -- A declined order says why on the timeline. The telecaller has
               -- to ring the customer back, and hunting for the reason is how
               -- that call gets made badly or not at all.
               concat_ws(' · ',
                 concat('₹', to_char(round(o.total_amount / 100.0), 'FM9G99G99G999')),
                 o.decline_reason)
          from orders o left join users u on u.id = o.user_id
         where o.customer_id = ${customerId}
        union all
        /* A third-party shop's order is activity, never a Mahek sale, and says so. */
        select a.id, 'Order', a.occurred_at, coalesce(u.name, 'Order sheet'),
               case when a.cancelled_at is null then 'Third-party activity order (not a Mahek sale)'
                    else 'Third-party activity order cancelled' end,
               concat_ws(' · ',
                 case when a.amount_paise is not null then concat('₹', to_char(round(a.amount_paise / 100.0), 'FM9G99G99G999')) end,
                 a.note)
          from third_party_activities a left join users u on u.id = a.user_id
         where a.customer_id = ${customerId} and a.kind = 'order'`;
    case "Reminder":
      return sql`
        select r.id, 'Reminder', r.created_at, u.name, r.note,
               concat('Due ', to_char(r.due_date, 'DD Mon'), ' · ', r.status)
          from reminders r join users u on u.id = r.assigned_user_id
         where r.customer_id = ${customerId}
           ${fold ? sql`and not ${FOLDED_REMINDER_SQL}` : sql``}`;
    case "Complaint":
      return sql`
        select cm.id, 'Complaint', cm.created_at, u.name, cm.description,
               concat(cm.category, ' · ', cm.status)
          from complaints cm join users u on u.id = cm.logged_by_user_id
         where cm.customer_id = ${customerId}`;
    case "Payment":
      // Receipts, not allocation lines: one arrival of money is one entry,
      // however many bills it was spread across. A reported receipt appears
      // the moment it is reported and says it is waiting, and a rejected one
      // STAYS — a transfer that never landed is a fact about the account, and
      // dropping it leaves the next person wondering why the balance never
      // moved.
      return sql`
        select pr.id, 'Payment',
               -- A DATE COLUMN, so the cast has to name the zone. See the note
               -- on the Bill branch below: a bare cast to timestamptz is
               -- evaluated in the SESSION zone, and the session's zone is not
               -- a property of the row.
               pr.received_at::timestamp at time zone ${APP_TIMEZONE},
               coalesce(u.name, 'Accounts'),
               case pr.status
                 when 'reported' then concat('Payment of ₹', to_char(round(pr.amount / 100.0), 'FM9G99G99G999'), ' reported')
                 when 'rejected' then concat('Payment of ₹', to_char(round(pr.amount / 100.0), 'FM9G99G99G999'), ' could not be found')
                 else concat('Payment received ₹', to_char(round(pr.amount / 100.0), 'FM9G99G99G999'))
               end,
               concat_ws(' · ', pr.mode, pr.reference,
                 case pr.status
                   when 'reported' then 'waiting for accounts to confirm'
                   when 'rejected' then pr.reject_reason
                 end)
          from payment_receipts pr left join users u on u.id = pr.reported_by_id
         where pr.customer_id = ${customerId}
        union all
        select a.id, 'Payment', a.occurred_at, coalesce(u.name, 'Order sheet'),
               concat('Third-party activity payment ₹', to_char(round(coalesce(a.amount_paise, 0) / 100.0), 'FM9G99G99G999'), ' (not Mahek money)'),
               concat_ws(' · ', a.mode, a.reference, a.note)
          from third_party_activities a left join users u on u.id = a.user_id
         where a.customer_id = ${customerId} and a.kind = 'payment'`;
    case "Bill":
      return sql`
        select b.id, 'Bill',
               /*
                * bill_date IS A DATE, AND A DATE IS NOT AN INSTANT until
                * something says which midnight is meant.
                *
                * A bare cast to timestamptz asks Postgres, and Postgres
                * answers with the SESSION's timezone — so the same bill came
                * back as 2026-08-21T00:00:00Z on one connection and
                * 2026-08-20T18:30:00Z on another, in the same process, because
                * one connection had been left in Asia/Kolkata by an earlier
                * test and the rest were on the server default. A row whose
                * instant depends on which connection served it cannot be
                * ordered, and it certainly cannot be paged: a keyset taken
                * from one page excluded nothing on the next, and five rows
                * came back twice.
                *
                * It is the rule this codebase already documents for the
                * opposite cast, in the other direction: never turn a date and
                * a timestamp into each other without naming the zone. The
                * stored date means midnight in Asia/Kolkata, so that is what
                * is written.
                */
               b.bill_date::timestamp at time zone ${APP_TIMEZONE}, 'Accounts',
               concat('Bill ', b.bill_no, ' raised'),
               concat('₹', to_char(round(b.amount / 100.0), 'FM9G99G99G999'))
          from bills b where b.customer_id = ${customerId}`;
  }
}

/**
 * The unified customer timeline, A PAGE AT A TIME.
 *
 * It used to return the whole history to the customer record, which was fine
 * on a demo book and not on a real one: COLOUR CAMP has 3,504 entries, and all
 * 3,504 were serialised into the page and rendered into the DOM. The record of
 * the oldest, biggest accounts — the ones somebody most needs to read before
 * ringing — was the hardest to read, because everything under the timeline
 * (the orders, the bills, the payments, the arrangement) sat below a hundred
 * screens of it. The page grew with the account's age, which is backwards.
 *
 * ORDERED BY `at` AND THEN BY `id`, which the single-column sort could not be:
 * a thousand bills carry the same midnight timestamp, so `at` alone leaves
 * their order to the planner. That is invisible until it is paged, and then it
 * is a row appearing on two pages while another appears on none.
 *
 * `before` is a KEYSET, not an offset. Offsets re-read and re-sort everything
 * skipped, and shift under a write — an order logged while somebody reads page
 * three pushes a row they have already seen onto page four.
 */
export async function customerTimeline(
  customerId: string,
  opts: { limit?: number; kind?: TimelineKind; before?: TimelineCursor } = {},
): Promise<TimelinePage> {
  const limit = opts.limit ?? TIMELINE_PAGE;
  const kinds = opts.kind ? [opts.kind] : [...TIMELINE_KINDS];

  // Folded only where both halves are on the page — see FOLDED_REMINDER_SQL.
  const fold = !opts.kind;
  const branches = kinds.map((k) => timelineBranch(k, customerId, fold));
  const union = sql.join(branches, sql` union all `);
  const keyset = opts.before
    ? sql`where (t.at, t.id) < (${opts.before.at}::timestamptz, ${opts.before.id})`
    : sql``;

  const rows = await db.execute<{
    id: string;
    kind: TimelineEntry["kind"];
    at: Date;
    actor: string;
    content: string;
    meta: string | null;
  }>(sql`
    select * from (${union}) as t(id, kind, at, actor, content, meta)
    ${keyset}
    order by t.at desc, t.id desc
    limit ${limit + 1}
  `);

  // One more than asked for, purely to find out whether there is a next page.
  // A "Load older" button that turns out to load nothing is worse than one
  // that was never drawn.
  const entries = rows.slice(0, limit).map((r) => ({
    id: r.id,
    kind: r.kind,
    at: new Date(r.at),
    actor: r.actor,
    content: r.content,
    meta: r.meta ?? undefined,
  }));
  /* The detail behind each CALL on this page — one read for the whole page, and
     only for the calls: a bill or a message has nothing to add. A failure here
     must never cost the page its rows, so it degrades to the plain timeline. */
  const callIds = entries.filter((e) => e.kind === "Call").map((e) => e.id);
  const details = await callDetailsFor(callIds).catch(() => new Map<string, CallDetailView>());
  for (const e of entries) {
    if (e.kind === "Call") (e as TimelineEntry).detail = details.get(e.id) ?? null;
  }
  /* The products on each ORDER entry, read the same way. A failed read leaves
     them absent, so the row never claims nothing was recorded. */
  const orderEntryIds = entries.filter((e) => e.kind === "Order").map((e) => e.id);
  const entryProducts = await orderProductsFor(orderEntryIds).catch(() => null);
  if (entryProducts) {
    for (const e of entries) {
      if (e.kind === "Order") (e as TimelineEntry).products = entryProducts.get(e.id) ?? NOTHING_RECORDED;
    }
  }
  const last = entries[entries.length - 1];

  return {
    entries,
    cursor: last ? { at: last.at.toISOString(), id: last.id } : null,
    more: rows.length > limit,
  };
}

export type TimelineCounts = { all: number } & Record<TimelineKind, number>;

/**
 * How many of each kind there are IN THE WHOLE HISTORY.
 *
 * The pills counted what had been loaded, which is why the record used to read
 * every row: a capped read would have printed "Bill 34" beside an account with
 * 1,060 of them, and nothing on the screen would have said it was a slice.
 * Counting in SQL is what lets the list be a page and the numbers stay true —
 * and it is seven `count(*)`s on indexed `customer_id` columns, which is the
 * cheap half of what the old read was doing anyway.
 */
export async function customerTimelineCounts(
  customerId: string,
): Promise<TimelineCounts> {
  const [row] = await db.execute<Record<string, number>>(sql`
    select
      (select count(*)::int from calls where customer_id = ${customerId}) as "Call",
      (select count(*)::int from call_opportunities where customer_id = ${customerId}) as "Opportunity",
      ((select count(*)::int from wa_messages where customer_id = ${customerId})
        + (select count(*)::int from studio_activities a join studio_wa_messages sm on sm.id = a.wa_message_id
            where a.customer_id = ${customerId} and a.channel = 'kapso' and a.action = 'kapso_handed')) as "WhatsApp",
      ((select count(*)::int from orders where customer_id = ${customerId})
        + (select count(*)::int from third_party_activities where customer_id = ${customerId} and kind = 'order')) as "Order",
      (select count(*)::int from reminders where customer_id = ${customerId}) as "Reminder",
      (select count(*)::int from complaints where customer_id = ${customerId}) as "Complaint",
      ((select count(*)::int from payment_receipts where customer_id = ${customerId})
        + (select count(*)::int from third_party_activities where customer_id = ${customerId} and kind = 'payment')) as "Payment",
      (select count(*)::int from bills where customer_id = ${customerId}) as "Bill",
      (select count(*)::int from reminders r
        where r.customer_id = ${customerId} and ${FOLDED_REMINDER_SQL}) as "folded"
  `);

  const counts = Object.fromEntries(
    TIMELINE_KINDS.map((k) => [k, Number(row?.[k] ?? 0)]),
  ) as Record<TimelineKind, number>;

  return {
    ...counts,
    // The All pill counts the rows the All view lists: a reminder folded into
    // its call is on that call's line, not a row of its own. The Reminder pill
    // still counts every reminder, because its filter still lists every one.
    all:
      TIMELINE_KINDS.reduce((n, k) => n + counts[k], 0) -
      Number(row?.folded ?? 0),
  };
}

/* ------------------------------------------------------- credit note asks */

export type PendingCreditNote = {
  complaintId: string;
  customerId: string;
  customerName: string;
  category: string;
  amount: number | null;
  billNo: string | null;
  raisedAt: Date;
  raisedByName: string | null;
  ageDays: number;
};

/**
 * §6.2 — credit notes asked for and not yet answered.
 *
 * There is no Accounts app and no defined recipient, so a request has nowhere
 * to go. Rather than let it sit invisible on a complaint, it is surfaced as a
 * list a manager can work. This is deliberately interim: a credit note has
 * financial consequences and cannot stay unrouted indefinitely.
 */
export async function pendingCreditNotes(): Promise<PendingCreditNote[]> {
  const rows = await db.execute<{
    complaint_id: string;
    customer_id: string;
    customer_name: string;
    category: string;
    amount: number | null;
    bill_no: string | null;
    raised_at: Date;
    raised_by: string | null;
    age_days: number;
  }>(sql`
    select cm.id as complaint_id, cm.customer_id, c.name as customer_name,
           cm.category::text as category, cm.cn_amount as amount,
           b.bill_no, cm.created_at as raised_at, u.name as raised_by,
           extract(day from now() - cm.created_at)::int as age_days
      from complaints cm
      join customers c on c.id = cm.customer_id
      left join bills b on b.id = cm.bill_id
      left join users u on u.id = cm.logged_by_user_id
     where cm.request_cn = true
       and coalesce(cm.cn_status, 'requested') in ('requested', 'under_review')
     order by cm.created_at asc
  `);

  return rows.map((r) => ({
    complaintId: r.complaint_id,
    customerId: r.customer_id,
    customerName: r.customer_name,
    category: r.category,
    amount: r.amount === null ? null : Number(r.amount),
    billNo: r.bill_no,
    raisedAt: new Date(r.raised_at),
    raisedByName: r.raised_by,
    ageDays: Number(r.age_days),
  }));
}

/* -------------------------------------------------------- message history */

export type CustomerMessage = {
  id: string;
  at: Date;
  by: string;
  status: string;
  /** Which route it took — the manual copy-paste path, or the API. */
  channelLabel: string;
  /** The number or group name it actually went to. */
  destination: string;
  destKind: "personal" | "group";
  templateName: string | null;
  /** Empty for older rows that recorded a template but no body. */
  body: string;
  edited: boolean;
  /** The receipts, for the tracker: every one written by WhatsApp or a person. */
  receipts: TrackedMessage;
  /** Sent by a founder's automation rule rather than a person. */
  viaRule: boolean;
};

/**
 * Every message ever prepared for one customer, newest first. The timeline
 * carries a one-line summary of each; this is the full text, because a
 * telecaller asked what we actually said needs to read it, not infer it.
 */
/**
 * The messages, NEWEST FIRST AND BOUNDED, with the true total beside them.
 *
 * Every send is kept and every body is rendered in full, so an account that
 * has been chased for a year — a reminder every four days, plus whatever
 * campaigns went out — put a hundred message bubbles on the record before
 * anything else on it could be reached. The same rule the timeline next door
 * now follows: the panel is a fixed height, the read is a page, and the count
 * is the whole history so the sentence at the top stays true.
 */
/** A timestamp from raw SQL as ISO, or null — raw rows can carry strings. */
function isoOf(v: unknown): string | null {
  const d = asDate(v);
  return d ? d.toISOString() : null;
}

export async function customerMessages(
  customerId: string,
  limit = 50,
): Promise<{ messages: CustomerMessage[]; total: number }> {
  const rows = await db.execute<{
    id: string;
    at: Date;
    by: string;
    status: string;
    mode: string;
    destination: string;
    dest_kind: "personal" | "group";
    template_name: string | null;
    body: string;
    edited: boolean;
    prepared_at: unknown;
    sent_at: unknown;
    confirmed_sent_at: unknown;
    delivered_at: unknown;
    read_at: unknown;
    failure_reason: string | null;
    trigger_id: string | null;
    replied_at: unknown;
  }>(sql`
    select m.id,
           coalesce(m.confirmed_sent_at, m.sent_at, m.copied_at, m.prepared_at) as at,
           u.name as by, m.status::text as status, m.mode::text as mode,
           m.resolved_destination as destination, m.dest_kind::text as dest_kind,
           m.template_name, m.body, m.edited,
           m.prepared_at, m.sent_at, m.confirmed_sent_at, m.delivered_at, m.read_at,
           m.failure_reason, m.trigger_id,
           (select min(r.received_at) from wa_replies r
             where r.customer_id = m.customer_id
               and r.received_at > coalesce(m.sent_at, m.confirmed_sent_at, m.prepared_at)) as replied_at
      from wa_messages m join users u on u.id = m.user_id
     where m.customer_id = ${customerId}
     order by at desc, m.id desc
     limit ${limit}
  `);

  const [count] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from wa_messages where customer_id = ${customerId}
  `);

  return {
    messages: rows.map((r) => ({
      id: r.id,
      at: new Date(r.at),
      by: r.by,
      status: r.status,
      channelLabel: r.mode === "automatic" ? "Sent by API" : "Sent by hand",
      destination: r.destination,
      destKind: r.dest_kind,
      templateName: r.template_name,
      body: r.body ?? "",
      edited: r.edited,
      viaRule: Boolean(r.trigger_id),
      receipts: {
        status: r.status,
        mode: r.mode,
        preparedAt: isoOf(r.prepared_at) ?? new Date(r.at).toISOString(),
        sentAt: isoOf(r.sent_at),
        confirmedSentAt: isoOf(r.confirmed_sent_at),
        deliveredAt: isoOf(r.delivered_at),
        readAt: isoOf(r.read_at),
        failureReason: r.failure_reason,
        repliedAt: isoOf(r.replied_at),
      },
    })),
    total: Number(count?.n ?? 0),
  };
}

/* ------------------------------------------------------------ interactions */

export type InteractionRow = {
  id: string;
  occurredAt: Date;
  customerId: string;
  customerName: string;
  userName: string;
  channel: string;
  connection: string | null;
  outcome: string | null;
  note: string | null;
  produced: string | null;
  sourceModule: string | null;
  /** What this call said would happen next. Null on calls logged before it existed. */
  nextStep: StoredNextStep | null;
  /** Why they rang, who rang, the answers and the next action. Null where the call recorded none. */
  detail: CallDetailView | null;
  /** The products of the order this call produced. */
  orderProducts?: OrderProducts;
};

export async function listInteractions(limit = 400): Promise<InteractionRow[]> {
  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);

  const rows = await db
    .select({ call: calls, customerName: customers.name, userName: users.name })
    .from(calls)
    .innerJoin(customers, eq(customers.id, calls.customerId))
    .innerJoin(users, eq(users.id, calls.userId))
    .where(ids ? inArray(calls.userId, ids) : undefined)
    .orderBy(desc(calls.startedAt))
    .limit(limit);

  const details = await callDetailsFor(rows.map((r) => r.call.id)).catch(
    () => new Map<string, CallDetailView>(),
  );
  const callProducts = await orderProductsFor(rows.flatMap((r) => r.call.orderId ?? [])).catch(() => null);

  return rows.map(({ call: c, customerName, userName }) => ({
    id: c.id,
    detail: details.get(c.id) ?? null,
    /* Only a call that produced an order; absent where the products could not be read. */
    orderProducts: c.orderId && callProducts ? (callProducts.get(c.orderId) ?? NOTHING_RECORDED) : undefined,
    occurredAt: c.startedAt,
    customerId: c.customerId,
    customerName,
    userName,
    channel: "Call",
    connection: c.connectionStatus,
    outcome: c.outcome,
    note: c.notes,
    produced:
      [
        c.orderId && "Order",
        c.reminderId && "Reminder",
        c.complaintId && "Complaint",
      ]
        .filter(Boolean)
        .join(" · ") || null,
    sourceModule: c.sourceModule,
    /*
     * What this call said would happen next — the row's OWN answer, not the
     * customer's current one. On a history table that is the right half of the
     * pair: the line says what was logged and what was said about it at the
     * time, which is what somebody scanning back through a week is reading it
     * for. Calls logged before these columns existed carry null, and nothing
     * reconstructs one — a reconstruction would be today's answer wearing an
     * old call's date.
     */
    nextStep: c.nextStepKind
      ? {
          kind: c.nextStepKind,
          date: c.nextStepDate,
          reason: c.nextStepReason,
          headline: c.nextStepHeadline,
          detail: c.nextStepDetail,
          toldOn: calendarDate(c.startedAt),
        }
      : null,
  }));
}

/* ------------------------------------------------------------ day activity */

export type DayActivity = Awaited<ReturnType<typeof eodMetricsFor>> & {
  connectRate: number;
};

// Numeric only. `noOrderReasons` and `promisedCustomers` are arrays, and
// `+=` on an array is JavaScript coercing it to a string, not summing it —
// they are merged separately in `rangeActivity`, the same way
// `aggregateTeamEod` in the EOD engine already has to.
const ZERO_METRICS = () => ({
  callsAttempted: 0,
  callsConnected: 0,
  callsInbound: 0,
  callsMissed: 0,
  ordersWithoutCall: 0,
  queueWorked: 0,
  ordersCaptured: 0,
  ordersCount: 0,
  ordersValue: 0,
  ordersBoxes: 0,
  ordersLooseCans: 0,
  followUpsMade: 0,
  promisesCount: 0,
  promisesValue: 0,
  paymentsConfirmed: 0,
  remindersClosed: 0,
  remindersCreated: 0,
  remindersCarriedForward: 0,
  complaintsLogged: 0,
  whatsappSent: 0,
  noOrderCount: 0,
  queueAssigned: 0,
  highPriorityPending: 0,
  paymentAssigned: 0,
  paymentCallsMade: 0,
  paymentWaSent: 0,
  paymentActioned: 0,
  targetAchieved: 0,
  targetAmount: 0,
});

export async function dayActivity(
  userId: string | null,
  day?: string,
): Promise<DayActivity> {
  const target = day ?? (await businessToday());
  return rangeActivity(userId, { from: target, to: target });
}

/**
 * The same figures over a span of days — the dashboard's week and month.
 *
 * A null user is the whole team in scope, summed. It is one query per person
 * either way, because the span is a window on the same query rather than a
 * query per day: a month costs exactly what a day costs.
 *
 * The connect rate is computed from the SUMMED calls, never averaged from
 * each person's or each day's rate. Averaging rates weights somebody who made
 * four calls the same as somebody who made ninety.
 */
export async function rangeActivity(
  userId: string | null,
  range: DateRange,
): Promise<DayActivity> {
  const perPerson = userId
    ? [await eodMetricsForRange(userId, range)]
    : await Promise.all((await listTeam()).map((u) => eodMetricsForRange(u.id, range)));

  const numeric = perPerson.reduce((acc, m) => {
    for (const k of Object.keys(acc) as Array<keyof typeof acc>) acc[k] += m[k];
    return acc;
  }, ZERO_METRICS());

  const noOrderReasons: Array<{ label: string; count: number }> = [];
  for (const m of perPerson) {
    for (const reason of m.noOrderReasons) {
      const existing = noOrderReasons.find((x) => x.label === reason.label);
      if (existing) existing.count += reason.count;
      else noOrderReasons.push({ ...reason });
    }
  }

  const metrics = {
    ...numeric,
    noOrderReasons,
    promisedCustomers: perPerson.flatMap((m) => m.promisedCustomers),
  };

  return {
    ...metrics,
    connectRate: metrics.callsAttempted
      ? Math.round((metrics.callsConnected / metrics.callsAttempted) * 100)
      : 0,
  };
}

export type TeamMemberDay = {
  user: typeof users.$inferSelect;
  activity: DayActivity;
  overdueReminders: number;
  targetPercent: number;
};

export async function teamDay(day?: string): Promise<TeamMemberDay[]> {
  const target = day ?? (await businessToday());
  return teamRange({ from: target, to: target });
}

/**
 * The per-person table over a span.
 *
 * Overdue reminders are counted as at the END of the span and not summed over
 * it: a reminder overdue on Monday and still overdue on Friday is one overdue
 * reminder, and adding it up daily would report five.
 */
export async function teamRange(range: DateRange): Promise<TeamMemberDay[]> {
  const team = await listTeam();

  return Promise.all(
    team.map(async (user) => {
      const m = await eodMetricsForRange(user.id, range);
      const [row] = await db.execute<{ overdue: number }>(sql`
        select count(*)::int as overdue from reminders r
         where r.assigned_user_id = ${user.id} and r.status = 'pending'
           and r.due_date < ${range.to}::date
      `);
      return {
        user,
        activity: {
          ...m,
          connectRate: m.callsAttempted
            ? Math.round((m.callsConnected / m.callsAttempted) * 100)
            : 0,
        },
        overdueReminders: Number(row?.overdue ?? 0),
        targetPercent: m.targetAmount
          ? Math.round((m.targetAchieved / m.targetAmount) * 100)
          : 0,
      };
    }),
  );
}

/* ----------------------------------------------------------- notifications */

export async function listNotifications(userId: string) {
  return db
    .select()
    .from(notifications)
    .where(eq(notifications.userId, userId))
    .orderBy(desc(notifications.createdAt))
    .limit(30);
}

/**
 * The live bell's answer, FOR ONE APP: the newest thirty of that app's
 * notifications (general ones included) and the TRUE unread count among them
 * — the badge used to count unread among the thirty it had, so a person with
 * forty unread was told thirty. Beside it, the newest across every app and
 * the unread per app, so the bell can say what is waiting elsewhere without a
 * second request.
 *
 * `app` null is a screen in no app: everything, as the bell always was.
 */
export async function notificationFeed(userId: string, app: string | null = null) {
  const appExpr = notificationAppSql();
  /* A handset-only notification is the phone's and is in no web bell, All apps included. */
  const mine = and(eq(notifications.userId, userId), sql`${appExpr} is distinct from 'field'`);
  const inApp = app === null ? undefined : or(sql`${appExpr} = ${app}`, sql`${appExpr} is null`);
  const pick = {
    id: notifications.id,
    title: notifications.title,
    body: notifications.body,
    kind: notifications.kind,
    href: notifications.href,
    read: notifications.read,
    createdAt: notifications.createdAt,
    remindAt: notifications.remindAt,
    app: sql<string | null>`${appExpr}`,
  };
  const newest = (where: SQL | undefined) =>
    db.select(pick).from(notifications).where(where).orderBy(desc(notifications.createdAt), desc(notifications.id)).limit(30);
  const [items, all, due, byApp] = await Promise.all([
    newest(and(mine, inApp)),
    app === null ? Promise.resolve(null) : newest(mine),
    /* Read apart from the newest thirty, which a reminder can fall out of while it waits. */
    popsUpIn(app)
      ? db
          .select(pick)
          .from(notifications)
          .where(and(mine, inApp, eq(notifications.read, false), sql`${notifications.remindAt} <= now()`))
          .orderBy(asc(notifications.remindAt))
          .limit(30)
      : Promise.resolve([]),
    db
      .select({ app: sql<string | null>`${appExpr}`, unread: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(mine, eq(notifications.read, false)))
      .groupBy(sql`1`),
  ]);
  const shape = (rows: typeof items) =>
    rows.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      kind: n.kind,
      href: n.href,
      app: n.app ?? null,
      read: n.read,
      createdAt: n.createdAt.toISOString(),
      remindAt: n.remindAt ? n.remindAt.toISOString() : null,
    }));
  const counts = byApp.map((r) => ({ app: r.app ?? null, unread: Number(r.unread) }));
  const unread = counts
    .filter((r) => app === null || r.app === null || r.app === app)
    .reduce((t, r) => t + r.unread, 0);
  return {
    items: shape(items),
    unread,
    all: all === null ? shape(items) : shape(all),
    due: shape(due),
    byApp: counts,
    now: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------- help */

export async function listHelpArticles() {
  const ctx = await resolveScope();
  const rows = await db
    .select()
    .from(helpArticles)
    .where(eq(helpArticles.active, true))
    .orderBy(asc(helpArticles.category), asc(helpArticles.title));
  // Filtered to the caller's role.
  return rows.filter(
    (a) => a.roles.includes(ctx.role) || a.roles.includes("all"),
  );
}

/* ---------------------------------------------------------------- search */

export async function globalSearch(q: string) {
  const term = q.trim();
  if (term.length < 2) return { customers: [], bills: [], products: [] };

  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  const like = `%${term}%`;
  const digits = term.replace(/\D/g, "");

  const [cust, bill] = await Promise.all([
    db
      .select({
        id: customers.id,
        name: customers.name,
        city: customers.city,
        phone: customers.phone,
      })
      .from(customers)
      .where(
        and(
          or(
            sql`${customers.name} ilike ${like}`,
            sql`${customers.contactPerson} ilike ${like}`,
            digits.length >= 4
              ? sql`${customers.phone} like ${"%" + digits + "%"}`
              : undefined,
          ),
          scopedToUsers(ids),
          NOT_A_LEAD_SQL,
        ),
      )
      .limit(8),
    db
      .select({
        id: bills.id,
        billNo: bills.billNo,
        amount: bills.amount,
        customerId: bills.customerId,
        customerName: customers.name,
      })
      .from(bills)
      .innerJoin(customers, eq(customers.id, bills.customerId))
      .where(
        and(
          sql`${bills.billNo} ilike ${like}`,
          scopedToUsers(ids),
        ),
      )
      .limit(5),
  ]);

  /**
   * Products are searched too, and unlike customers and bills they are not
   * scoped: the catalogue is the same catalogue for everybody, and a
   * telecaller asking "do we sell M5x4 in 20 litre" is asking about the
   * business, not about their own book.
   *
   * The same matching the order form uses — formulation, brand and alias as
   * well as the name — so a product found here and a product found there are
   * never two different answers to one question.
   */
  const product = await db.execute<{
    id: string;
    name: string;
    formulation: string | null;
    packing: string | null;
  }>(sql`
    select p.id, p.name, f.name as formulation, p.packing
      from products p
      left join product_formulations f on f.id = p.formulation_id
      left join product_brands b on b.id = p.brand_id
     where p.active = true
       and (
         p.name ilike ${like}
         or coalesce(f.name, '') ilike ${like}
         or coalesce(b.name, '') ilike ${like}
         or exists (
              select 1 from product_aliases a
               where a.product_id = p.id and a.name ilike ${like}
            )
       )
     order by
       case when p.name ilike ${term + "%"} then 0
            when p.name ilike ${like} then 1
            else 2 end,
       p.display_order, p.name
     limit 5
  `);

  return {
    customers: cust,
    bills: bill,
    products: product.map((p) => ({
      id: p.id,
      name: p.name,
      subtitle: [p.formulation, p.packing].filter(Boolean).join(" · "),
    })),
  };
}

/**
 * Every time this account changed hands, newest first.
 *
 * Names are read from the ROW rather than joined to `users`, because the row
 * stored them at the time. Somebody who has since left keeps their name here —
 * a history that renders "unknown" for the person a change was made away from
 * answers the wrong half of the question it exists for.
 */
export async function listAmChanges(customerId: string) {
  const rows = await db
    .select({
      id: customerAmChanges.id,
      role: customerAmChanges.role,
      fromName: customerAmChanges.fromName,
      toName: customerAmChanges.toName,
      reasonCode: customerAmChanges.reasonCode,
      note: customerAmChanges.note,
      changedAt: customerAmChanges.changedAt,
      changedBy: sql<string | null>`(
        select name from users u where u.id = customer_am_changes.changed_by_id
      )`,
    })
    .from(customerAmChanges)
    .where(eq(customerAmChanges.customerId, customerId))
    .orderBy(desc(customerAmChanges.changedAt));

  return rows.map((r) => ({
    ...r,
    changedAt: r.changedAt as Date,
  }));
}

export { daysBetween, lte, orders, calls };

/* ------------------------------------------------------- reading trial */

/** The trial's window: long enough to collect a verdict, short enough to read after a provider changes its model. */
const READ_TRIAL_DAYS = 90;
/** A ceiling, not a page — the summary is counts, and twice this many reads is past deciding anything. */
const READ_TRIAL_ROW_CAP = 5000;

/**
 * Sarvam beside OpenAI, per feature — Admin Console → Integrations. Counts
 * only: the rows hold verdicts, never a value read (`engines/read-trial.ts`).
 */
export async function readTrialSummary(): Promise<{
  leadScan: ProviderSummary[];
  expenseBill: ProviderSummary[];
  days: number;
  since: Date | null;
}> {
  const rows = await db
    .select({
      feature: aiReadTrials.feature,
      provider: aiReadTrials.provider,
      ok: aiReadTrials.ok,
      ms: aiReadTrials.ms,
      fields: aiReadTrials.fields,
      createdAt: aiReadTrials.createdAt,
    })
    .from(aiReadTrials)
    .where(sql`${aiReadTrials.createdAt} > now() - make_interval(days => ${READ_TRIAL_DAYS})`)
    .orderBy(desc(aiReadTrials.createdAt))
    .limit(READ_TRIAL_ROW_CAP);
  const oldest = rows.at(-1)?.createdAt;
  return {
    leadScan: summariseTrials(rows, "lead_scan"),
    expenseBill: summariseTrials(rows, "expense_bill"),
    days: READ_TRIAL_DAYS,
    since: oldest ? asDate(oldest) : null,
  };
}
