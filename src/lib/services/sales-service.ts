import "server-only";
import { arrangedByOffice } from "@/lib/journey-day-edit";
import { QUAL_NEXT } from "@/lib/qualification-next";
import { convertedOff, notConverted } from "../lead-action-window";
import { bandFor, type HealthBand } from "../engines/inactivity";
import {
  LEGACY_SALES_TYPE,
  splitFilter,
  UNASSIGNED,
  type FilterOption,
  type LeadFilters,
} from "../lead-filters";
import type { LeadSalesType } from "../lead-labels";
import { foldStageOptions, stagesForFilterKey } from "../lead-display";
import type { LeadView } from "../lead-views";
import { orderCountsSql } from "../order-status";
import { confirmedCommitmentSql } from "../lead-commitment";
import type { LeadPriority } from "../lead-priority";
import type { BusinessDate } from "../business-date";
import { cache } from "react";
import { crmSalesManagerScopeFor, inCrmSalesManagerWorkspace, teamOwnerIdsFor } from "./crm-sales-manager-scope";
import { isPlatformAdmin, levelInApp, requestAppId } from "../access-control";
import { scopeStanding } from "../sales-gate";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE } from "../business-date";
import { today } from "../recompute";
import { TERRITORY_REGION_SQL, qualify, stateKeySql } from "@/lib/territory-sql";
import { placeFilterOptions, placeFilterSql, placeNameSql } from "@/lib/services/place-filter-service";
import type { PlaceFilterOptions, PlaceFilterValues } from "@/lib/place-filters";
import { rankShopCities } from "@/lib/journey-days";
import { planCityList } from "@/lib/journey-cities";
import { canonicalState, stateKey, stateVariants } from "@/lib/india-states";
import { mergeMasterWithBook } from "@/lib/geography/territory-options";
import { metresBetween } from "@/lib/geo";
import { NOBODY, type TerritorySeat } from "@/lib/territory-seats";
import { dropInaccurateFixes } from "../engines/trail-gaps";
import { leaveDebitDays } from "@/lib/engines/leave";
import { leaveGivenBackSql } from "@/lib/leave-given-back-sql";
import { expenseStateSql, isTourClaimApprovalSql } from "@/lib/expense-money-sql";
import { shopNameSql } from "./shop-name-sql";

/* ---------------------------------------------------------------------------
 * Every read the Sales Dashboard makes.
 *
 * The office end of MBOS. Until this file existed, nothing in MahekOne selected
 * a single `mbos_*` row — the handsets had been filing visits, orders, money,
 * hours, leave and approvals into tables no screen displayed, which is a
 * quieter kind of broken than an error: everything worked, and nobody could
 * see any of it.
 *
 * Two rules run through it.
 *
 * **Raw SQL, and every column of the outer table qualified.** Drizzle renders
 * `${customers.id}` as a bare `"id"`, which inside a correlated subquery binds
 * to the INNER table and silently makes the condition false. Written out as
 * `customers.id`, as AGENTS.md requires.
 *
 * **Never cast a stored timestamp to a date without naming the zone.** Every
 * day window here carries `AT TIME ZONE` or an explicit `+05:30`, because a
 * bare `::date` reads in the session zone and puts a 9am visit on the wrong
 * day the moment the database is not set to Asia/Kolkata.
 * ------------------------------------------------------------------------- */

/** A day boundary in the business zone, for use inside a raw query. */
const IST_DAY = sql.raw(`at time zone '${APP_TIMEZONE}'`);

/**
 * HOW LONG A LEAD HAS BEEN QUIET, AND A LEAD NOBODY HAS EVER TOUCHED IS THE
 * QUIETEST THERE IS.
 *
 * `lead_last_activity_date` is nullable, and this read `coalesce(day - it, 0)`
 * — so a lead raised four months ago that nobody has ever logged anything
 * against came back as nought days quiet. Nought is never at or past
 * `mbos.leads.staleDays`, so the row printed "0 days", the stale strip did not
 * count it, and its name was not among the four that strip prints: the one
 * place somebody looks for abandoned leads was the place hiding the most
 * abandoned ones.
 *
 * The honest fallback is the lead's own AGE — nothing has happened since it was
 * raised, so that is exactly how long it has been quiet. The day boundary is
 * named on the way, because `created_at` is a timestamp and a bare cast would
 * date a 1am lead to the day before.
 *
 * ONE definition, read by both row selects and by the stale count and the
 * names beside it. Four spellings of one rule is three that can drift.
 */
const QUIET_DAYS_SQL = (day: string) => sql`
  coalesce(
    ${day}::date - c.lead_last_activity_date,
    ${day}::date - (c.created_at ${IST_DAY})::date,
    0
  )`;

/* ═══════════════════════════════════════════════════════════════════ scope */

export type ManagerScope = {
  national: boolean;
  regions: string[];
  /**
   * The salesmen this manager may see. Null for a national manager, which is
   * NOT the same as an empty list — empty means a regional manager whose
   * regions contain nobody, and they should see nothing rather than everything.
   */
  salesmanIds: string[] | null;
  /**
   * SET ONLY INSIDE THE CRM SALES MANAGER WORKSPACE (`crm-sales-manager-scope.ts`).
   * When present the lead clause is `sales_manager_id = <this>` and nothing
   * else — see `leadsVisible`. Absent everywhere else, which is why no other
   * screen's scope moved.
   */
  salesManagerId?: string;
  /**
   * SET WITH `salesManagerId`: the people who answer to that Sales Manager, and
   * the manager. A lead they own is in the book as well as one carrying the
   * seat — see `teamOwnerIdsFor`.
   */
  teamOwnerIds?: string[];
  /**
   * SET ONLY FOR AN ASSOCIATE (`scopeStanding` = "own"): their book and nothing
   * else. It exists so `seatVisible` can leave out the "nobody owns it" arm,
   * which was written for managers — see `leadsVisible`.
   */
  own?: boolean;
  /**
   * SET ONLY FOR AN ASSOCIATE WHO HOLDS THE CRM SALES MANAGER MODULE (and only on
   * a CRM request): the leads carrying their Sales Manager seat, and the leads
   * owned by the people who answer to them (see `teamOwnerIdsFor`). `seatVisible`
   * ADDS these to the own book, so an Associate-level Sales Manager sees her team
   * everywhere the lead lists and the record read are narrowed — and it only
   * ever widens READS: every write asks `assertCustomerInScope`, which this does
   * not touch.
   */
  teamBook?: { seatId: string; ownerIds: string[] };
};

/**
 * Which patch the signed-in manager covers.
 *
 * **Resolved here rather than passed in.** Every read in this file would
 * otherwise take a scope argument, and a filter a caller can forget to pass is
 * a filter that leaks — the failure is silent, looks like working software,
 * and shows a regional manager the whole country's figures. Reading the
 * session inside the service means there is no call site that can get it
 * wrong.
 *
 * **No territory rows means national — FOR A MANAGER.** That is what let the
 * hierarchy ship without changing what a single existing grant meant, and it
 * is the same rule `app_module_access` uses for modules. An associate never
 * reaches it: see the level check at the top of the function.
 *
 * Cached per request: the sidebar asks, then every query on the screen asks
 * again, and it is two round trips either way.
 */
const baseManagerScope = cache(async function managerScope(): Promise<ManagerScope> {
  const { requireUser } = await import("../auth");

  let user: Awaited<ReturnType<typeof requireUser>>;
  try {
    user = await requireUser();
  } catch {
    /* No request to read a session from — a script, a job or a test. There is
     * no manager to scope to, so nothing is narrowed. Every caller in that
     * situation is trusted code rather than a browser. */
    return { national: true, regions: [], salesmanIds: null };
  }
  const userId = user.id;

  /*
   * THE LEVEL FIRST, and only then the territory.
   *
   * This function read no level at all, and "no region rows means national" is
   * a rule about MANAGERS — the people a region is ever allocated to. Applied
   * to everybody, it answered national for every associate in the building: a
   * telecaller on `/crm/leads` was shown every lead in the company, and a
   * salesman given the Sales Dashboard to read his own day could open any
   * colleague's trail, and — through `canReadAttendanceSelfie` — any
   * colleague's check-in photograph by id. It failed OPEN, silently, for
   * exactly the people the narrowing was never written for.
   *
   * `scopeStanding` (in `sales-gate.ts`, pure and tested) decides how far this
   * person looks before a single territory row is read. An associate sees
   * their own book; a manager or app administrator gets the regional rule
   * below, unchanged; a platform administrator and the founder's desk are
   * national. The level is read for the app the REQUEST is in — the CRM or the
   * Sales Dashboard — and where the request names no app (`/api/sales/*`, the
   * launcher badge, `/api/attachments`) it is read against the Sales Dashboard,
   * which is the only app whose screens this scope draws.
   *
   * It can only NARROW: nobody who is a manager anywhere this is asked loses a
   * row, and the arm that widens — platform administrator — was already
   * national through `placeScope` on the one screen that asked.
   */
  const requestApp = await requestAppId();
  const [platformAdmin, levelInRequestApp, levelInSales] = await Promise.all([
    isPlatformAdmin(user),
    requestApp === "crm" || requestApp === "sales" || requestApp === "founder"
      ? levelInApp(user, requestApp)
      : Promise.resolve(null),
    levelInApp(user, "sales"),
  ]);
  const standing = scopeStanding({ platformAdmin, requestApp, levelInRequestApp, levelInSales });
  if (standing === "national") return { national: true, regions: [], salesmanIds: null };
  if (standing === "own") {
    const own: ManagerScope = { national: false, regions: [], salesmanIds: [userId], own: true };
    /* An Associate who holds the Sales Manager module is a Sales Manager for the
       people who report to her, whatever her LEVEL says. Her own book stays, and
       her seat and her team are added to it — on the CRM only; the Sales
       Dashboard keeps the scope it always had. Nobody without the module gets
       anything: the module is the grant, the Org Chart only says whose leads. */
    if (requestApp === "crm") {
      const { associateTeamBook } = await import("./crm-sales-manager-scope");
      const teamBook = await associateTeamBook(user);
      if (teamBook) return { ...own, teamBook };
    }
    return own;
  }

  const rows = await db.execute<{ region: string }>(sql`
    -- REGIONS ONLY. The table also holds a salesman's working cities now, and
    -- reading one of those as an oversight region would narrow a manager's
    -- console to a city on the day somebody allocated him one.
    select region from mbos_user_territories
     where user_id = ${userId} and kind = 'region'
  `);

  if (!rows.length) return { national: true, regions: [], salesmanIds: null };

  /* Every spelling of every region on the patch, folded the same way the chip
     list folds them. Compared as raw text a manager allocated "Gujarat" would
     oversee the 31 customers spelled that way and not the 97 spelled "Gujrat"
     — most of the state missing from their console, with nothing saying so. */
  const regions = rows.map((r) => canonicalState(r.region));
  const keys = [...new Set(regions.flatMap((r) => stateVariants(r)))];
  if (!keys.length) return { national: true, regions: [], salesmanIds: null };
  const list = sql`(${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`;

  /* A salesman is in scope when any shop in his book is. The book is the
   * territory — `customers.territory_region` — rather than a second field on
   * the person, which would be a third place for the same fact to disagree.
   *
   * **AND A SALESMAN WITH NO BOOK AT ALL IS IN EVERY REGIONAL MANAGER'S
   * SCOPE**, which is the second arm. A join through `customers` cannot tell
   * "works somebody else's patch" from "has been allocated nothing yet" —
   * both produce no rows — so an unallocated handset was invisible to every
   * manager in the company rather than to the wrong one. Not merely pinless:
   * `onlyMine` drops the whole ROW, so he was missing from the Live map's team
   * list, its no-signal count and its dead-trail banner alike, and a manager
   * had no way to tell him from somebody who simply had not checked in.
   *
   * That is the failure this codebase already names on the handset side — an
   * empty screen is the one outcome nobody debugs, because it looks like
   * having no work. It arrives here pointed the other way, on the one screen
   * somebody opens to find out whether a new phone is working at all, which is
   * exactly the day a salesman has no book yet.
   *
   * It is deliberately NOT "every handset holder regardless of region", though
   * that is the wider rule the same argument could be read to support.
   * `managerScope` is what `canReadAttendanceSelfie` and
   * `canReadTravelLegPhoto` narrow by, and this file already carries the scar
   * of that path failing OPEN; widening it to the whole company would hand
   * every `sales` holder every salesman's check-in photograph by id. An
   * unallocated person is a much narrower carve-out, and it closes itself the
   * moment somebody gives him a book.
   *
   * It can only ADD rows and never remove one, so no manager loses sight of
   * anybody they can see today. Somebody nobody has given a book to is
   * nobody's to hide. */
  const men = await db.execute<{ id: string }>(sql`
    select distinct u.id
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      join customers c on coalesce(c.sales_am_id, c.owner_id) = u.id
     where ${sql.raw(stateKeySql(qualify(TERRITORY_REGION_SQL, "c")))} in ${list}
    union
    select u.id
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
     where not exists (
       select 1 from customers c where coalesce(c.sales_am_id, c.owner_id) = u.id
     )
  `);

  return { national: false, regions, salesmanIds: men.map((m) => m.id) };
});

/**
 * The CRM Sales Manager's scope, resolved once per request. Kept apart from
 * `baseManagerScope` so a request that is NOT in that workspace can never be
 * handed it, and one that is can never be handed the territory answer.
 */
const crmManagerScope = cache(async function crmManagerScope(): Promise<ManagerScope> {
  const { requireUser } = await import("../auth");
  const user = await requireUser();
  const scope = crmSalesManagerScopeFor(user);
  if (!scope.salesManagerId) return scope;
  return { ...scope, teamOwnerIds: await teamOwnerIdsFor(user.id) };
});

/**
 * The scope every lead read here narrows by. Territory-based everywhere except
 * the CRM Sales Manager workspace, which reads `customers.sales_manager_id` —
 * see `crm-sales-manager-scope.ts` for why the two cannot be one rule.
 */
export async function managerScope(): Promise<ManagerScope> {
  if (await inCrmSalesManagerWorkspace()) return crmManagerScope();
  return baseManagerScope();
}

/**
 * WHICH LEADS A MANAGER MAY SEE — `onlyMine` plus the ones nobody holds.
 *
 * `onlyMine` renders `owner_id in (…)`, and `in` NEVER MATCHES NULL. On a book
 * where every lead has an owner that is the same list either way; on this one
 * it hid 3,265 of 3,776 leads from every regional manager in the company —
 * 86% of the lead book, invisible on the one screen that exists to get leads
 * assigned, with the count on the desk card above the table saying "nobody is
 * working these" and the table beneath it showing none of them.
 *
 * They cannot be narrowed by territory either, which is the fix that looks
 * right and delivers nothing: an unowned lead has no salesman to place it, and
 * on prod not one of those 3,265 rows carries a state, so a region clause
 * would show a manager exactly zero of them.
 *
 * So a lead nobody owns is visible to every manager who can open this screen.
 * It is the argument `managerScope` already makes one function above, about a
 * salesman nobody has given a book to: somebody nobody has been given is
 * nobody's to hide, and an empty screen is the one outcome nobody debugs.
 * Ownership is what this widens on and nothing else — a lead somebody else's
 * salesman owns stays theirs.
 *
 * It can only ADD rows, so no manager loses sight of anything they see today.
 */
export function leadsVisible(scope: ManagerScope, column = "c.owner_id") {
  return sql`${notTrashed(column)} ${seatVisible(scope, column)}`;
}

/**
 * NOT IN THE TRASH, on the table the caller's column names. Every lead list,
 * count and record loader comes through `leadsVisible`, so a deleted lead
 * leaves all of them here — for every viewer, including the national ones the
 * seat narrowing below says nothing to. The alias is read off the column the
 * caller already passes: `c.owner_id`, `a.owner_id`, `customers.owner_id`, or
 * one of the book-of-account expressions written over `c`.
 */
function notTrashed(column: string) {
  const plain = /^\s*(\w+)\.owner_id\s*$/.exec(column);
  const alias = plain ? plain[1] : /\bc\./.test(column) ? "c" : null;
  return alias ? sql.raw(`and ${alias}.deleted_at is null`) : sql``;
}

function seatVisible(scope: ManagerScope, column: string) {
  /* The CRM Sales Manager's book: their seat, exactly. Unowned leads and leads
     with an owner but no Sales Manager are deliberately NOT included — they are
     nobody's until somebody names a Sales Manager, and `assertCustomerInScope`
     would refuse every action on them anyway. The column is the owner column's
     sibling on the same table, so the alias each caller passes is kept. */
  if (scope.salesManagerId) {
    /* A column that is not an owner column has no sibling seat to compare, and
       guessing one would fail OPEN. Nothing in this workspace passes one. */
    if (!/owner_id$/.test(column)) return sql`and false`;
    const seat = column.replace(/owner_id$/, "sales_manager_id");
    const team = scope.teamOwnerIds ?? [];
    if (!team.length) return sql`and ${sql.raw(seat)} = ${scope.salesManagerId}`;
    const owners = sql.join(team.map((i) => sql`${i}`), sql`, `);
    return sql`and (${sql.raw(seat)} = ${scope.salesManagerId} or ${sql.raw(column)} in (${owners}))`;
  }
  if (scope.salesmanIds === null) return sql``;
  const ids = scope.salesmanIds.length ? scope.salesmanIds : [""];
  const inIds = sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`;
  /* A LEAD A SALES MANAGER HAS TAKEN INTO THEIR BOOK IS NOT "NOBODY'S". The
     "unowned" arm below is for leads no one holds (a website enquiry waiting to
     be assigned). A lead a Sales Manager raised carries no owner by default but
     does carry their seat, and showing it to every Telecaller put a manager's
     lead on the whole desk. For an associate, an unowned lead is therefore
     visible only while no Sales Manager holds it — or when the associate is
     that Sales Manager. It reaches a Telecaller by being assigned to them, and
     then the owner column says so. Managers keep the whole arm: they assign.
     Only an owner column has a sibling seat to compare; any other column keeps
     the old rule rather than guess. */
  if (scope.own && /owner_id$/.test(column)) {
    const seat = sql.raw(column.replace(/owner_id$/, "sales_manager_id"));
    /* AN ASSOCIATE WHO IS ALSO A SALES MANAGER adds her seat and her team to her
       own book: one `or`, so a lead that qualifies by two paths is still one row. */
    const book = scope.teamBook
      ? sql` or ${seat} = ${scope.teamBook.seatId}${
          scope.teamBook.ownerIds.length
            ? sql` or ${sql.raw(column)} in (${sql.join(scope.teamBook.ownerIds.map((i) => sql`${i}`), sql`, `)})`
            : sql``
        }`
      : sql``;
    return sql`and (${sql.raw(column)} in ${inIds}
                or (${sql.raw(column)} is null and (${seat} is null or ${seat} in ${inIds}))${book})`;
  }
  return sql`and (${sql.raw(column)} in ${inIds}
              or ${sql.raw(column)} is null)`;
}

/**
 * WHOSE BOOK A CONVERTED ACCOUNT IS IN, spelled for the alias these queries use.
 *
 * `ASSIGNED_TO_SQL` is the authority and says the same thing about the table
 * called `customers`; the lead-list reads cannot use it because they alias. It
 * is the sales seat once somebody has decided, and the sales seat falling back
 * to the owner before anybody did — the lead arm is deliberately absent, since a
 * converted account is by construction no longer a lead. Exported so the
 * Handovers screen and the `handover` view read ONE definition.
 */
export const BOOK_OF_ACCOUNT_SQL = `case when c.am_decided_at is not null
                        then c.sales_am_id
                        else coalesce(c.sales_am_id, c.owner_id) end`;

/**
 * THE SCOPE A VIEW IS NARROWED BY, which is the owner column for every view but
 * one.
 *
 * `handover` is about CONVERTED ACCOUNTS, whose book is the sales seat rather
 * than the lead's owner — the rule the Handovers screen has always applied, so
 * the view and the screen show a manager the same accounts. Everything else is
 * `leadsVisible` exactly as before.
 *
 * (A Sales Manager seat reads `sales_manager_id`, a sibling of the OWNER column
 * only; `leadsVisible` answers false for any other column rather than guess, so
 * the `handover` view is empty inside that seat. That is the same answer the
 * Handovers screen gives there: the seat is released at conversion.)
 */
export function scopeNarrowing(scope: ManagerScope, view?: LeadView) {
  return view === "handover"
    ? leadsVisible(scope, BOOK_OF_ACCOUNT_SQL)
    : leadsVisible(scope);
}

/**
 * `and <alias>.id in (…)`, or nothing at all for a national manager.
 *
 * An empty list produces `in ('')`, which matches nothing — deliberately. A
 * regional manager whose regions contain no salesmen sees none, and the
 * alternative (falling through to unfiltered) is the leak this whole mechanism
 * exists to prevent.
 */
export function onlyMine(scope: ManagerScope, column: string) {
  if (scope.salesmanIds === null) return sql``;
  const ids = scope.salesmanIds.length ? scope.salesmanIds : [""];
  return sql`and ${sql.raw(column)} in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`;
}

/**
 * AN ADMIN IS NOT NARROWED BY A TERRITORY, and this is the one place that is
 * decided.
 *
 * Allocating somebody a region says which patch they OVERSEE. On a manager
 * that is the whole of their remit; on an administrator it is an extra job on
 * top of running the system, and reading it as a ceiling meant the person who
 * can see every screen in MahekOne could not see Kerala on one map. That is
 * how this was reported: an admin holding six states saw 4,205 of 4,930 pins
 * and read the missing 725 as deleted data.
 *
 * It is resolved HERE rather than inside `managerScope`, and the distinction
 * is the point. That function is what `canReadAttendanceSelfie` and
 * `canReadTravelLegPhoto` narrow by, and this file already carries the scar of
 * that path failing OPEN — widening it would hand out photographs of
 * employees. This widens three WHERE clauses on one coverage screen and
 * nothing else.
 */
export const placeScope = cache(async function placeScope(): Promise<ManagerScope> {
  const scope = await managerScope();
  if (scope.salesmanIds === null) return scope;
  try {
    const { requireUser } = await import("../auth");
    const user = await requireUser();
    if (user.role === "admin") return { national: true, regions: [], salesmanIds: null };
  } catch {
    /* No session — a script, a job or a test. `managerScope` already answers
       national in that case, so reaching here means there IS a scope to keep;
       keeping it is the safe direction. */
  }
  return scope;
});

/**
 * THE SAME SCOPE, ASKED AS A GEOGRAPHY RATHER THAN AS A LIST OF PEOPLE.
 *
 * `onlyMine` narrows by WHOSE BOOK a shop is in, which is right for a worklist
 * — a manager's queue is his team's work. It is the wrong axis for the
 * Territory screen, whose whole question is geographic: "who covers Nagpur",
 * "how much of Maharashtra has nobody". Answered through the owner, the second
 * half of that question cannot be answered at all, because a shop with nobody
 * on it matches no salesman and `x in (…)` never matches NULL.
 *
 * On the real book that is not an edge case. 1,408 of 1,606 active customers
 * carry neither a sales AM nor an owner — the imported book, which nobody has
 * allocated yet — so a regional manager saw 135 shops in 96 cities out of
 * 4,930 pinned ones and read it as his data having been deleted. The shops he
 * most needs to see on a coverage map are exactly the ones this dropped.
 *
 * So: a shop is his if it SITS in one of his regions, or if it belongs to one
 * of his salesmen wherever it sits. Both arms are legitimately his, and it can
 * only ever ADD rows to what `onlyMine` already allowed — no manager loses
 * sight of anything they can see today.
 *
 * **It is deliberately NOT a change to `managerScope` itself.** That function
 * is what `canReadAttendanceSelfie` and `canReadTravelLegPhoto` narrow by, and
 * this file already carries the scar of that path failing OPEN. Widening the
 * scope would hand out photographs; widening one screen's WHERE clause does
 * not. A national manager is still national, and a regional one still sees
 * only his regions.
 */
export function mineByPlace(scope: ManagerScope, ownerColumn: string, alias: string) {
  if (scope.salesmanIds === null) return sql``;
  const keys = [...new Set(scope.regions.flatMap((r) => stateVariants(r)))];
  const here = keys.length
    ? sql`${sql.raw(stateKeySql(qualify(TERRITORY_REGION_SQL, alias)))} in (${sql.join(
        keys.map((k) => sql`${k}`),
        sql`, `,
      )})`
    : sql`false`;
  const ids = scope.salesmanIds.length ? scope.salesmanIds : [""];
  const theirs = sql`${sql.raw(ownerColumn)} in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`;
  return sql`and (${here} or ${theirs})`;
}

/**
 * A request somebody took back is not waiting on anybody.
 *
 * Withdrawing leave marks `cancelled_at` on the request and deliberately does
 * NOT touch the approval — the office never decided anything, so recording a
 * decision would be a lie, and `mbos_approval_state` has no word for "taken
 * back" that an APK already in somebody's pocket would understand. So the
 * approval stays `pending` for ever and every read of the queue has to know it.
 *
 * Every read, which is the point of writing it once: the queue itself, the
 * count on the dashboard, the sidebar badge and the "oldest thing waiting"
 * figure. Miss one and a withdrawn request quietly becomes a desk that looks
 * three days behind.
 */
const NOT_WITHDRAWN = sql`
  and not exists (
    select 1 from mbos_leave_requests l
     where l.id = ap.subject_id
       and ap.type = 'leave'
       and l.cancelled_at is not null
  )`;

/* ═════════════════════════════════════════════════════════════════ the team */

export type Salesman = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  initials: string;
  active: boolean;
  /** Null where they have never signed in on a handset. */
  deviceBoundAt: Date | null;
  /** When the handset last spoke to MahekOne. Null where it never has. */
  lastSeenAt: Date | null;
  /** The handset bound to them now, so it can be released. Null if none is. */
  boundDeviceId: string | null;
  lastLoginAt: Date | null;
  customerCount: number;
  /**
   * Where he WORKS. Empty means his whole book, which is the safe default and
   * a deliberate one — allocating cities to eight people and forgetting the
   * ninth must not empty her handset.
   *
   * Regions are excluded: those are a manager's oversight patch, set on its own
   * screen, and a salesman's dialog must not appear able to change them.
   */
  /** Where he works. `parent` is the state a city sits in — see `PARENT_KIND`. */
  territories: { kind: string; value: string; parent: string }[];
  /**
   * His latest answer to that allocation, from the handset — accepted, or a
   * request for different cities with the Approvals queue's verdict. Null
   * where he has never answered. `signature` is the allocation he was looking
   * at; compare it with `areasSignature(territories)` to know whether an
   * acceptance still stands.
   */
  areaAnswer: {
    kind: "accept" | "change";
    at: string;
    signature: string;
    requested: string[];
    reason: string | null;
    state: string;
  } | null;
  /**
   * Where he LIVES, for the expense policy's "away from his hometown" — one
   * town or several, a day in any of them being a day at home. Picked from the
   * reviewed place tree; `placeId` is null on a town typed before the picker.
   * Empty where nobody has set one.
   */
  hometowns: { city: string; state: string | null; placeId: string | null }[];
};

/**
 * Who is in the field.
 *
 * Holding the `field` app IS the definition — it is what MBOS sign-in checks,
 * so anybody it lets onto a handset appears here and nobody else does. Reading
 * a role instead would answer a different question and the two would drift the
 * first time somebody covered a territory.
 *
 * Inactive accounts are listed rather than hidden. A leaver's book still has
 * customers in it and somebody has to move them; a person missing from a list
 * reads as a broken list.
 */
export async function fieldTeam(): Promise<Salesman[]> {
  const scope = await managerScope();
  return db.execute<Salesman>(sql`
    select u.id, u.name, u.email, u.phone, u.initials, u.active,
           u.last_login_at as "lastLoginAt",
           (select min(d.bound_at) from mbos_devices d
             where d.user_id = u.id and d.active) as "deviceBoundAt",
           (select max(d.last_seen_at) from mbos_devices d
             where d.user_id = u.id and d.active) as "lastSeenAt",
           /* The handset currently bound, so it can be released from this row.
              A salesman who changes phone cannot sign in on the new one while
              the old binding stands, and until now the only way to lift it was
              a screen he could not reach. Newest wins where a row somehow
              carries two: the one he is actually holding is the one he last
              signed in on. */
           (select d.device_id from mbos_devices d
             where d.user_id = u.id and d.active
             order by d.bound_at desc limit 1) as "boundDeviceId",
           (select count(*)::int from customers c
             where coalesce(c.sales_am_id, c.owner_id) = u.id
               and c.status = 'active') as "customerCount",
           -- Where he WORKS, which narrows the book above rather than being
           -- part of it. Regions are excluded: those are a manager's oversight
           -- patch, set on its own screen, and showing them here would read as
           -- something this dialog can change.
           coalesce((
             select json_agg(json_build_object('kind', t.kind, 'value', t.region,
                                               'parent', coalesce(t.parent, ''))
                             order by t.parent, t.kind, t.region)
               from mbos_user_territories t
              where t.user_id = u.id and t.kind <> 'region'
           ), '[]'::json) as "territories",
           (select json_build_object(
                     'kind', r.kind, 'at', r.server_created_at, 'signature', r.signature,
                     'requested', r.requested_places, 'reason', r.reason,
                     'state', case when r.kind = 'accept' then 'accepted' else coalesce(
                       (select a.state::text from mbos_approvals a
                         where a.subject_id = r.id and a.subject_type = 'territory_request'
                         order by a.requested_at desc limit 1), 'pending') end)
              from mbos_territory_requests r
             where r.user_id = u.id
             order by r.server_created_at desc
             limit 1) as "areaAnswer",
           coalesce((
             select json_agg(json_build_object('city', h.city, 'state', h.state, 'placeId', h.place_id)
                             order by h.set_at, h.city)
               from expense_hometowns h
              where h.user_id = u.id
           ), '[]'::json) as "hometowns"
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
     where true ${onlyMine(scope, "u.id")}
     order by u.active desc, u.name asc
  `) as unknown as Salesman[];
}

/* ═══════════════════════════════════════════════════════════════ the day */

export type SalesmanDay = {
  id: string;
  name: string;
  initials: string;
  active: boolean;
  /** Null where the day has not been started. */
  checkInAt: Date | null;
  checkOutAt: Date | null;
  withinGeofence: boolean | null;
  regularisationRequested: boolean;
  visits: number;
  /** Visits saved with the checklist unsatisfied — the salesman gave a reason. */
  unverifiedVisits: number;
  orders: number;
  orderValuePaise: number;
  collectedPaise: number;
  plannedStops: number;
  walkedStops: number;
};

export type TeamDay = {
  day: string;
  people: SalesmanDay[];
  totals: {
    checkedIn: number;
    outOf: number;
    visits: number;
    orders: number;
    orderValuePaise: number;
    collectedPaise: number;
    plannedStops: number;
    walkedStops: number;
  };
};

/**
 * What the field is doing, for one day.
 *
 * One query with subselects rather than one query per person: a team of twelve
 * asking eight questions each is ninety-six round trips to draw a screen
 * somebody refreshes every ten minutes.
 *
 * **The money is what the salesman said, not what the business has seen.**
 * Orders are counted as CAPTURED — `mbos` orders sit at `pending_approval`
 * until accounts decide — and collections count reported receipts, which are
 * not confirmed money. Both are the honest figure for this screen, because the
 * question it answers is "what did the team do today", and a manager reading a
 * collections total here must not think it has cleared the bank. The screen
 * says which is which.
 */
export async function teamDay(day?: string): Promise<TeamDay> {
  const on = day ?? (await today());
  const scope = await managerScope();

  const people = (await db.execute<SalesmanDay>(sql`
    select u.id, u.name, u.initials, u.active,
           att.check_in_at as "checkInAt",
           att.check_out_at as "checkOutAt",
           att.within_geofence as "withinGeofence",
           coalesce(att.regularisation_requested, false) as "regularisationRequested",

           (select count(*)::int from mbos_visits v
             where v.salesman_id = u.id
               and (v.check_in_at ${IST_DAY})::date = ${on}::date) as "visits",
           (select count(*)::int from mbos_visits v
             where v.salesman_id = u.id
               and (v.check_in_at ${IST_DAY})::date = ${on}::date
               and v.verified = false) as "unverifiedVisits",

           (select count(*)::int from orders o
             where o.created_by_id = u.id and o.source = 'mbos'
               and (o.ordered_at ${IST_DAY})::date = ${on}::date) as "orders",
           (select coalesce(sum(o.total_amount), 0)::bigint from orders o
             where o.created_by_id = u.id and o.source = 'mbos'
               and (o.ordered_at ${IST_DAY})::date = ${on}::date) as "orderValuePaise",

           (select coalesce(sum(r.amount), 0)::bigint from payment_receipts r
             where r.reported_by_id = u.id and r.source = 'mbos'
               and r.received_at = ${on}::date
               and r.status <> 'rejected') as "collectedPaise",

           (select count(*)::int from mbos_journey_stops s
              join mbos_journey_plans p on p.id = s.plan_id
             where p.user_id = u.id and p.plan_date = ${on}::date) as "plannedStops",
           (select count(*)::int from mbos_journey_stops s
              join mbos_journey_plans p on p.id = s.plan_id
             where p.user_id = u.id and p.plan_date = ${on}::date
               and s.status = 'visited') as "walkedStops"

      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join mbos_attendance_days att
             on att.user_id = u.id and att.day = ${on}::date
     where true ${onlyMine(scope, "u.id")}
     order by u.active desc, att.check_in_at asc nulls last, u.name asc
  `)) as unknown as SalesmanDay[];

  const sum = (get: (p: SalesmanDay) => number) =>
    people.reduce((n, p) => n + Number(get(p) ?? 0), 0);

  return {
    day: on,
    people,
    totals: {
      checkedIn: people.filter((p) => p.checkInAt).length,
      outOf: people.filter((p) => p.active).length,
      visits: sum((p) => p.visits),
      orders: sum((p) => p.orders),
      orderValuePaise: sum((p) => p.orderValuePaise),
      collectedPaise: sum((p) => p.collectedPaise),
      plannedStops: sum((p) => p.plannedStops),
      walkedStops: sum((p) => p.walkedStops),
    },
  };
}

/* ════════════════════════════════════════════════════════ the shell's counts */

export type ConsoleCounts = {
  /** "11 salesmen · All India · 7 regions" */
  teamLine: string;
  /** The full patch, for the header's hover — see `patch` below. */
  scopeDetail: string;
  /** "6 of 11 in the field" */
  liveLine: string;
  tasks: number;
  unplanned: number;
  /** Days the salesman refused. Waiting on the manager to answer. */
  refused: number;
  orders: number;
  samples: number;
  leave: number;
  expenses: number;
};

/**
 * Every number the sidebar badges, in one round trip.
 *
 * The sidebar draws on every route, so asking these one screen at a time is
 * eight round trips per navigation that nobody can see and everybody pays for.
 *
 * A count is only ever what is WAITING — the design draws no badge at zero,
 * because a zero beside a heading reads as a problem rather than as an empty
 * queue. The numbers are returned raw and the shell decides that.
 *
 * THE "regions" COUNT MAY NOT READ `territory_region` DIRECTLY, which is what
 * it did. That column is empty on every one of the 5,915 rows in production and
 * `customers.region` is the one the sheet fills — `TERRITORY_REGION_SQL` is the
 * fall-through and the ONE definition of this geography, and reading the raw
 * column instead is exactly the failure that file was written about. It counted
 * zero on every book in the company, so the console header has said "no
 * territory set" since it shipped, printed beside the very list of states it
 * was contradicting. Folded with `stateKeySql` as well, because the sheet holds
 * Gujrat beside Gujarat and a distinct over the raw text counts one state
 * twice.
 *
 * This note is out here rather than inside the query because the SQL is a
 * template literal, and a backtick in a comment inside one ends the string.
 */
export async function consoleCounts(
  day: string,
  tomorrow: string,
): Promise<ConsoleCounts> {
  const scope = await managerScope();
  const mine = (col: string) => onlyMine(scope, col);
  const rows = await db.execute<Record<string, number>>(sql`
    select
      (select count(*)::int from users u
         join app_access a on a.user_id = u.id and a.app = 'field'
        where u.active ${mine("u.id")}) as "team",
      (select count(*)::int from users u
         join app_access a on a.user_id = u.id and a.app = 'field'
         join mbos_attendance_days d on d.user_id = u.id and d.day = ${day}::date
        where u.active and d.check_in_at is not null and d.check_out_at is null
          ${mine("u.id")}) as "live",
      -- WHERE THE BOOK ACTUALLY IS. See the note above this function for why
      -- it may not read territory_region directly.
      (select count(distinct ${sql.raw(stateKeySql(qualify(TERRITORY_REGION_SQL, "c")))})::int
         from customers c
        where ${sql.raw(qualify(TERRITORY_REGION_SQL, "c"))} is not null
          and c.status = 'active'
          ${mine("coalesce(c.sales_am_id, c.owner_id)")}) as "regions",

      (select count(*)::int from mbos_tasks t
         join users u on u.id = t.assigned_to_user_id
         join app_access a on a.user_id = u.id and a.app = 'field'
        where t.status in ('open', 'in_progress') ${mine("u.id")}) as "tasks",

      (select count(*)::int from users u
         join app_access a on a.user_id = u.id and a.app = 'field'
        where u.active ${mine("u.id")}
          and not exists (select 1 from mbos_journey_plans p
                           where p.user_id = u.id and p.plan_date = ${tomorrow}::date)) as "unplanned",

      /* Days he has refused. These are waiting on the MANAGER, which is what
       * a badge should count — an unplanned day is waiting on nobody in
       * particular and would sit permanently at the size of the team. */
      (select count(*)::int from mbos_journey_plans p
        where p.day_state = 'refused' and p.plan_date >= ${day}::date
          ${mine("p.user_id")}) as "refused",

      (select count(*)::int from orders o
        where o.source = 'mbos' and o.status = 'pending_approval'
          ${mine("o.created_by_id")}) as "orders",

      (select count(*)::int from mbos_samples s
        where s.trial_outcome = 'pending'
          and s.follow_up_date is not null
          and s.follow_up_date < ${day}::date ${mine("s.salesman_id")}) as "samples",

      (select count(*)::int from mbos_approvals ap
        where ap.state = 'pending' and ap.type = 'leave'
          ${NOT_WITHDRAWN}
          ${mine("ap.requested_by_user_id")}) as "leave",
      (select count(*)::int from mbos_approvals ap
        where ap.state = 'pending' and ap.type = 'expense_claim'
          and not ${isTourClaimApprovalSql("ap")}
          ${mine("ap.requested_by_user_id")}) as "expenses"
  `);

  const r = rows[0] ?? {};
  const n = (k: string) => Number(r[k] ?? 0);

  const team = n("team");
  const regions = n("regions");

  /*
   * THE PATCH, NAMED OR COUNTED — never spelled out at any length.
   *
   * This joined every region with a comma, so a manager holding five states got
   * "Andhra Pradesh, Maharashtra, Odisha, Rajasthan, West Bengal" in a header
   * bar that also has to hold a search box, three controls and his own name.
   * It does not wrap and it did not shrink, so it pushed the user chip off the
   * right edge of the screen — the whole right-hand end of the header was
   * unreachable, and the design's own example is "11 salesmen · All India ·
   * 7 states", a count rather than a list.
   *
   * One or two are still NAMED, because that is the answer somebody wants and
   * it is short. Three or more is a count, with the full list on the hover of
   * the element that prints it — the names are not lost, they stop being the
   * thing that breaks the bar.
   */
  const patch = scope.national
    ? "All India"
    : scope.regions.length <= 2
      ? scope.regions.join(" and ")
      : `${scope.regions.length} states`;

  return {
    /*
     * NO `title` HERE ANY MORE.
     *
     * It answered "National sales manager" / "<State> sales manager" from the
     * SCOPE, and the header drew it as the person's designation — so an
     * associate granted this app was greeted as a national manager, in a rank
     * the company does not issue and nothing stores. The header reads the
     * LEVEL held on this app now (`lib/hat-labels.ts`), and the scope this was
     * derived from is still said plainly in `teamLine` and `scopeDetail`
     * below: "11 salesmen · All India · 7 regions" is the same fact without
     * the invented title.
     */
    /* The full patch, for the hover. A count is quick to read and it is not an
       answer, so the answer has to be one gesture away. */
    scopeDetail: scope.national
      ? "Every state — a national manager sees the whole field team"
      : `Oversees ${scope.regions.join(", ")}`,
    teamLine: [
      `${team} ${team === 1 ? "salesman" : "salesmen"}`,
      /* The scope, not just the headcount. It is how a regional manager knows
       * at a glance that they are looking at their own patch. */
      patch,
      /*
       * WHERE THE BOOK IS, which is a different question to where he may look,
       * and worth printing only where the two can differ. A regional manager's
       * customers are inside his patch by definition, so "5 states · 5 states"
       * would be the same fact twice; a national manager's spread is the only
       * thing in the line that is not a constant.
       */
      ...(scope.national
        ? [regions ? `${regions} ${regions === 1 ? "state" : "states"}` : "no customer names a state"]
        : []),
    ].join(" · "),
    liveLine: `${n("live")} of ${team} in the field`,
    tasks: n("tasks"),
    unplanned: n("unplanned"),
    refused: n("refused"),
    orders: n("orders"),
    samples: n("samples"),
    leave: n("leave"),
    expenses: n("expenses"),
  };
}

/* ══════════════════════════════════════════════════════════════ approvals */

export type PendingApproval = {
  id: string;
  type: string;
  subjectType: string;
  subjectId: string;
  reason: string | null;
  requestedAt: Date;
  requestedByName: string;
  requestedById: string;
  /** What is actually being asked for, in words, read from the subject row. */
  summary: string;
  amountPaise: number | null;
  customerName: string | null;
};

/**
 * Everything waiting on a decision, oldest first.
 *
 * Oldest first and not by type: the queue is a list of people waiting, and a
 * salesman standing in a shop on a credit approval has been waiting longer than
 * whoever asked for leave this morning. Sorting by kind would bury him under
 * whatever the manager finds most interesting.
 *
 * The summary is joined from the subject rather than stored on the approval.
 * `mbos_approvals` deliberately carries only who asked, what for and why — the
 * amount lives on the expense, the dates live on the leave request, and copying
 * either onto the approval would make two rows that can disagree about one
 * request.
 */
export async function pendingApprovals(): Promise<PendingApproval[]> {
  const scope = await managerScope();
  return db.execute<PendingApproval>(sql`
    select ap.id, ap.type::text as type, ap.subject_type as "subjectType",
           ap.subject_id as "subjectId", ap.reason,
           ap.requested_at as "requestedAt",
           ap.requested_by_user_id as "requestedById",
           u.name as "requestedByName",

           case ap.type
             -- A CLAIM IS RAISED ON THE DAY NOW, not on one expense: since
             -- the expense submit flow, subject_type is 'mbos_expense_days'
             -- and subject_id a day id, so the old lookup by expense id
             -- matched nothing and every claim read "cannot find". Both
             -- shapes are read, because approvals raised before still exist.
             when 'expense_claim' then
               coalesce(
                 case when ap.subject_type = 'mbos_expense_days' then
                   (select 'Expenses for ' || to_char(d.day, 'DD Mon') ||
                           coalesce(' — ' || nullif(
                             (select count(*) from mbos_expenses e
                               where e.expense_day_id = d.id
                                 and e.superseded_by_id is null), 0)::text || ' claimed', '') ||
                           coalesce(', ' || d.destination_city, '')
                      from mbos_expense_days d where d.id = ap.subject_id)
                 else
                   (select e.category || ' — ' || to_char(e.amount_paise / 100.0, 'FM99,99,999') ||
                           ' on ' || to_char(e.expense_date, 'DD Mon')
                      from mbos_expenses e where e.id = ap.subject_id)
                 end,
                 'An expense claim the office cannot find')
             when 'tour' then
               coalesce(
                 (select 'Tour to ' || coalesce((select string_agg(x, ', ')
                                     from jsonb_array_elements_text(t.cities) x), 'somewhere unnamed') ||
                         ', ' || to_char(t.start_date, 'DD Mon') ||
                         case when t.end_date > t.start_date
                              then ' to ' || to_char(t.end_date, 'DD Mon') else '' end ||
                         coalesce(' — ' || t.purpose, '')
                    from mbos_tours t where t.id = ap.subject_id),
                 'A tour the office cannot find')
             when 'distributor_appointment' then 'Appointing a distributor'
             when 'leave' then
               coalesce(
                 (select l.leave_type::text || ' leave, ' ||
                         to_char(l.from_date, 'DD Mon') ||
                         case when l.to_date > l.from_date
                              then ' to ' || to_char(l.to_date, 'DD Mon') else '' end ||
                         case when l.half_day then ' (half day)' else '' end
                    from mbos_leave_requests l where l.id = ap.subject_id),
                 'A leave request the office cannot find')
             when 'sample' then
               coalesce(
                 (select coalesce(s.quantity_cans::text || ' cans', 'A sample') ||
                         coalesce(' of ' || p.name, '')
                    from mbos_samples s
                    left join products p on p.id = s.product_id
                   where s.id = ap.subject_id),
                 'A sample request the office cannot find')
             when 'order' then
               coalesce(
                 (select 'Order ' || coalesce(o.order_no, 'not yet numbered')
                    from orders o where o.id = ap.subject_id),
                 'An order the office cannot find')
             when 'attendance_regularisation' then
               coalesce(
                 (select 'The day of ' || to_char(d.day, 'DD Mon')
                    from mbos_attendance_days d where d.id = ap.subject_id),
                 'A day the office cannot find')
             when 'territory' then
               coalesce(
                 (select 'Wants to work ' ||
                         coalesce((select string_agg(x, ', ')
                                     from jsonb_array_elements_text(t.requested_places) x), 'elsewhere') ||
                         coalesce(' instead of ' ||
                                  (select string_agg(x, ', ')
                                     from jsonb_array_elements_text(t.current_places) x), '')
                    from mbos_territory_requests t where t.id = ap.subject_id),
                 'A request for different cities the office cannot find')
             else ap.subject_type
           end as summary,

           case ap.type
             when 'expense_claim' then
               case when ap.subject_type = 'mbos_expense_days' then
                 coalesce(
                   (select d.submitted_claimed_paise from mbos_expense_days d
                     where d.id = ap.subject_id),
                   (select sum(e.amount_paise) from mbos_expenses e
                     where e.expense_day_id = ap.subject_id and e.superseded_by_id is null))
               else
                 (select e.amount_paise from mbos_expenses e where e.id = ap.subject_id)
               end
             when 'tour' then
               (select t.estimated_cost_paise from mbos_tours t where t.id = ap.subject_id)
             when 'order' then
               (select o.total_amount from orders o where o.id = ap.subject_id)
             else null
           end as "amountPaise",

           case ap.type
             when 'order' then
               (select c.name from orders o join customers c on c.id = o.customer_id
                 where o.id = ap.subject_id)
             when 'sample' then
               (select c.name from mbos_samples s join customers c on c.id = s.customer_id
                 where s.id = ap.subject_id)
             else null
           end as "customerName"

      from mbos_approvals ap
      join users u on u.id = ap.requested_by_user_id
     where ap.state = 'pending' ${NOT_WITHDRAWN} and not ${isTourClaimApprovalSql("ap")}
       ${onlyMine(scope, "ap.requested_by_user_id")}
     order by ap.requested_at asc
     limit 200
  `) as unknown as PendingApproval[];
}

/** For the sidebar badge and the launcher tile. */
/*
 * NARROWED EXACTLY AS THE LIST IS. The badge counted the whole company's queue
 * while `pendingApprovals` beneath it showed a regional manager their own
 * patch, so the sidebar said 31 over a list of four — the number people trust
 * is the one on the badge, and it was the one that was wrong. It also said, to
 * anybody holding the app, how much was waiting across every team they could
 * not see.
 */
export async function pendingApprovalCount(): Promise<number> {
  const scope = await managerScope();
  const rows = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from mbos_approvals ap
         where ap.state = 'pending' ${NOT_WITHDRAWN} and not ${isTourClaimApprovalSql("ap")}
           ${onlyMine(scope, "ap.requested_by_user_id")}`,
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * The oldest thing waiting, in hours.
 *
 * The badge says how many; this says whether the desk is on top of them. A
 * count of three is a quiet morning or a scandal depending entirely on how long
 * the oldest one has been sitting there.
 */
export async function oldestApprovalHours(): Promise<number> {
  /* The same narrowing as the count beside it, for the same reason. */
  const scope = await managerScope();
  const rows = await db.execute<{ hours: number }>(sql`
    select coalesce(
             floor(extract(epoch from (now() - min(ap.requested_at))) / 3600), 0
           )::int as hours
      from mbos_approvals ap
     where ap.state = 'pending' ${NOT_WITHDRAWN} and not ${isTourClaimApprovalSql("ap")}
       ${onlyMine(scope, "ap.requested_by_user_id")}
  `);
  return Number(rows[0]?.hours ?? 0);
}

export type DecidedApproval = {
  id: string;
  type: string;
  state: string;
  requestedByName: string;
  approverName: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  approvedAmountPaise: number | null;
};

/** What has been decided lately, so a manager can see their own record. */
export async function recentDecisions(limit = 50): Promise<DecidedApproval[]> {
  return db.execute<DecidedApproval>(sql`
    select ap.id, ap.type::text as type, ap.state::text as state,
           u.name as "requestedByName", d.name as "approverName",
           ap.decided_at as "decidedAt", ap.decision_note as "decisionNote",
           ap.approved_amount_paise as "approvedAmountPaise"
      from mbos_approvals ap
      join users u on u.id = ap.requested_by_user_id
      left join users d on d.id = ap.approver_user_id
     where ap.state <> 'pending'
     order by ap.decided_at desc nulls last
     limit ${limit}
  `) as unknown as DecidedApproval[];
}

/* ═══════════════════════════════════════════════════════════════ field work */

export type TaskRow = {
  id: string;
  title: string;
  description: string | null;
  salesmanId: string;
  salesmanName: string;
  initials: string;
  /** Null where the task names no shop — several kinds legitimately do not. */
  customerId: string | null;
  customerName: string | null;
  dueDate: string | null;
  priority: string;
  status: string;
  completionNote: string | null;
  raisedBy: string | null;
  createdAt: Date;
  /** Days past due. Zero where it is not late. */
  overdueDays: number;
  /** The assignment it is one row of, where the office set it with a form. */
  campaignId: string | null;
  /** Set where the salesman moved it: the day he moved it to, and why. */
  snoozedTo: string | null;
  snoozeReason: string | null;
  originalDueDate: string | null;
};

/**
 * What each salesman has been asked to do.
 *
 * `overdueDays` is computed in SQL against the business date rather than in the
 * browser, so a task is late by the same number of days on every screen and in
 * whatever timezone the office happens to be read from.
 */
export async function tasksList(day: string): Promise<TaskRow[]> {
  const scope = await managerScope();
  return db.execute<TaskRow>(sql`
    select t.id, t.title, t.description,
           t.assigned_to_user_id as "salesmanId",
           u.name as "salesmanName", u.initials,
           c.name as "customerName",
           t.due_date::text as "dueDate",
           t.priority::text as priority,
           t.status::text as status,
           t.completion_note as "completionNote",
           b.name as "raisedBy",
           t.server_created_at as "createdAt",
           greatest(0, ${day}::date - t.due_date)::int as "overdueDays",
           t.campaign_id as "campaignId",
           t.snoozed_to::text as "snoozedTo", t.snooze_reason as "snoozeReason",
           t.original_due_date::text as "originalDueDate"
      from mbos_tasks t
      join users u on u.id = t.assigned_to_user_id
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join customers c on c.id = t.customer_id
      left join users b on b.id = t.assigned_by_user_id
     -- A trashed lead's tasks wait with it, and come back if it does.
     where (c.id is null or c.deleted_at is null) ${onlyMine(scope, "u.id")}
     order by
       case t.status when 'open' then 0 when 'in_progress' then 1 else 2 end,
       t.due_date asc nulls last
     limit 400
  `) as unknown as TaskRow[];
}

export type VisitCompetitor = {
  competitorName: string;
  productName: string | null;
  pricePaise: number | null;
  rateNote: string | null;
  creditTerms: string | null;
  creditDays: number | null;
  deliveryNote: string | null;
  strengths: string | null;
  weaknesses: string | null;
};

export type VisitRow = {
  id: string;
  salesmanId: string;
  /** The business day it was made on, in Asia/Kolkata. */
  day: string | null;
  /** The planned stop it answered. Null on an off-plan visit. */
  journeyPlanStopId: string | null;
  salesmanName: string;
  initials: string;
  /**
   * The account behind the name, so a list can open it.
   *
   * Every list in the console named a customer and none of them could open
   * one — the shop was plain text while the salesman beside it was a link.
   * Carried here rather than looked up on a click: the join is already made
   * to get the name.
   */
  customerId: string;
  customerName: string;
  /** `customer` or `lead`, and the third-party mark beside it — what kind of door it was. */
  customerKind: string;
  customerThirdParty: boolean;
  /** Where the shop is, from the place tree where it has one. */
  customerCity: string | null;
  checkInAt: Date | null;
  durationSeconds: number | null;
  outcome: string;
  verified: boolean;
  locationMismatch: boolean;
  unverifiedReason: string | null;
  /** Metres from the shop's own pin, kept whatever the outcome. Null where
   * there was nothing to check against — see `unverifiedReason`. */
  distanceFromShopM: number | null;
  acceptedAt: Date | null;
  wasPlanned: boolean;
  deviationReason: string | null;
  photos: number;
  notes: string | null;
  transcript: string | null;
  /**
   * WHAT THE HANDSET BROUGHT BACK FROM THE SHOP, which this screen used to
   * reduce to a count. The two photographs and the voice note are attachment
   * ids, read through `/api/attachments/[id]`; the competitors are the
   * `mbos_competitor_records` the salesman filed on this visit, which no web
   * screen read at all.
   */
  shopPhotoId: string | null;
  custPhotoId: string | null;
  voiceNoteId: string | null;
  transcriptIsAi: boolean | null;
  nextFollowUpDate: string | null;
  checkOutAt: Date | null;
  tookPayment: boolean;
  raisedComplaint: boolean;
  gaveSample: boolean;
  competitors: VisitCompetitor[];
  orderValuePaise: number;
  /** Where the check-in and check-out actually landed — for a manager who
   * wants to see the point itself rather than read the mismatch sentence. */
  checkInLat: number | null;
  checkInLng: number | null;
  checkInAccuracyM: number | null;
  checkOutLat: number | null;
  checkOutLng: number | null;
  checkOutAccuracyM: number | null;
  /**
   * What the salesman typed to get past a refused check-in, in his own words.
   *
   * The server folds it into `unverifiedReason`'s sentence as well, because
   * that is the column every existing screen reads — this is here so a screen
   * can show what he actually wrote rather than only what was written about
   * him, which is the same argument `distanceFromShopM` carries one field up.
   */
  checkInOverrideReason: string | null;
  /** "The shop's pin is wrong" — asked, decided, or never raised. */
  pinCorrection: "requested" | "accepted" | "rejected" | null;
  pinCorrectionDecidedAt: Date | null;
};

/**
 * Every visit on a day, with what it produced and whether it could be verified.
 *
 * An unverified visit is not a suspicious one. The handset saves a visit
 * whatever the checklist says — refusing would teach people to stop logging
 * them — and records the reason it could not be verified. That reason is the
 * column a manager actually reads.
 */
export async function visitsList(day: string): Promise<VisitRow[]> {
  return visitsBetween({ from: day, to: day });
}

/**
 * The columns of a `VisitRow` and the joins they need, with no WHERE — one
 * copy, so the Visit log and Activity history read one row shape.
 */
function visitSelect(): SQL {
  return sql`
    select v.id, v.salesman_id as "salesmanId",
           (v.check_in_at ${IST_DAY})::date::text as "day",
           v.journey_plan_stop_id as "journeyPlanStopId", u.name as "salesmanName", u.initials,
           c.id as "customerId", ${shopNameSql("c")} as "customerName",
           c.kind::text as "customerKind", c.third_party as "customerThirdParty",
           ${placeNameSql("c", "city", "city")} as "customerCity",
           v.check_in_at as "checkInAt", v.duration_seconds as "durationSeconds",
           v.outcome::text as outcome, v.verified,
           v.location_mismatch as "locationMismatch",
           v.unverified_reason as "unverifiedReason",
           v.distance_from_shop_m as "distanceFromShopM",
           v.accepted_at as "acceptedAt",
           v.was_planned as "wasPlanned", v.deviation_reason as "deviationReason",
           v.notes, v.transcript,
           (case when v.shop_photo_id is not null then 1 else 0 end
            + case when v.cust_photo_id is not null then 1 else 0 end)::int as "photos",
           coalesce((select o.total_amount from orders o where o.id = v.linked_order_id), 0)
             as "orderValuePaise",
           v.check_in_lat as "checkInLat", v.check_in_lng as "checkInLng",
           v.check_in_accuracy_m as "checkInAccuracyM",
           v.check_out_lat as "checkOutLat", v.check_out_lng as "checkOutLng",
           v.check_out_accuracy_m as "checkOutAccuracyM",
           v.check_in_override_reason as "checkInOverrideReason",
           v.pin_correction::text as "pinCorrection",
           v.pin_correction_decided_at as "pinCorrectionDecidedAt",
           v.shop_photo_id as "shopPhotoId", v.cust_photo_id as "custPhotoId",
           v.voice_note_id as "voiceNoteId", v.transcript_is_ai as "transcriptIsAi",
           v.next_follow_up_date::text as "nextFollowUpDate",
           v.check_out_at as "checkOutAt",
           (v.linked_payment_id is not null) as "tookPayment",
           (v.linked_complaint_id is not null) as "raisedComplaint",
           (v.linked_sample_id is not null) as "gaveSample",
           coalesce((
             select jsonb_agg(jsonb_build_object(
                      'competitorName', cr.competitor_name,
                      'productName', cr.product_name,
                      'pricePaise', cr.price_paise,
                      'rateNote', cr.rate_note,
                      'creditTerms', cr.credit_terms,
                      'creditDays', cr.credit_days,
                      'deliveryNote', cr.delivery_note,
                      'strengths', cr.strengths,
                      'weaknesses', cr.weaknesses
                    ) order by cr.competitor_name)
               from mbos_competitor_records cr
              where cr.visit_id = v.id
           ), '[]'::jsonb) as "competitors"
      from mbos_visits v
      join users u on u.id = v.salesman_id
      join customers c on c.id = v.customer_id
  `;
}

/**
 * Every visit in a window, optionally one salesman's — the same columns as a
 * day's list, so the Visits tab and a salesman's calendar read one row shape.
 *
 * The cap is per call: a day for the team is 400, a month for one salesman
 * rarely comes near it, and `limit` lets the calendar ask for more.
 */
export async function visitsBetween(filter: {
  from: string;
  to: string;
  salesmanId?: string;
  limit?: number;
}): Promise<VisitRow[]> {
  const scope = await managerScope();
  const who = filter.salesmanId ? sql`and v.salesman_id = ${filter.salesmanId}` : sql``;
  return db.execute<VisitRow>(sql`
    ${visitSelect()}
     where (v.check_in_at ${IST_DAY})::date between ${filter.from}::date and ${filter.to}::date
       ${who}
       ${onlyMine(scope, "u.id")}
     order by v.check_in_at desc nulls last
     limit ${filter.limit ?? 400}
  `) as unknown as VisitRow[];
}

/* ═════════════════════════════════════ field activity backfill (historical) */

export type FieldActivityRow = {
  id: string;
  visitDate: string | null;
  salesmanId: string | null;
  salesmanName: string | null;
  employeeNameRaw: string | null;
  customerId: string | null;
  customerName: string | null;
  customerNameRaw: string | null;
  durationMinutes: number | null;
  meetingType: string | null;
  meetingPurpose: string | null;
  meetingNote: string | null;
  issueNote: string | null;
  location: string | null;
  customerMatchStatus: "pending" | "matched" | "ambiguous" | "unmatched";
  matchNote: string | null;

  /* What the detail view reads — every row carries it, because a page is two
     hundred rows and a second round trip per click buys nothing. */
  activityId: string;
  rowNumber: number;
  reminderDate: string | null;
  moodRaw: string | null;
  salesmanMatchStatus: "pending" | "matched" | "ambiguous" | "unmatched";
  /** The MahekOne sign-in, where the name matched one. */
  salesmanAccountActive: boolean | null;
  /** HRMS, through the account's employee link — the cross-check on a date. */
  employmentStatus: string | null;
  dateOfJoining: string | null;
  dateOfLeaving: string | null;
  customerCity: string | null;
  /** Every cell exactly as the sheet gave it, in the sheet's column order. */
  raw: Record<string, string>;
  issues: { column: string; value: string; problem: string }[];
  /** When this row was last read from the sheet, in IST, already worded. */
  readAt: string;
};

/**
 * A ROW NOBODY OWNS IS NOBODY'S TO HIDE.
 *
 * `onlyMine(scope, "u.id")` over a LEFT JOIN excluded every row whose salesman
 * did not resolve, because `u.id` is NULL there and `x in (…)` never matches
 * NULL. On this backfill that is ALL 33,058 of them — the import ran on
 * 1 September and the only salesman with a matching account was created on the
 * 10th — so a scoped manager opened this screen and read "Nothing in this
 * range" under a message blaming the date filter.
 *
 * Which is the exact opposite of what the screen is for. Its own subtitle says
 * rows that do not resolve "are shown here so they can be reviewed": an
 * unresolved row is the WORK, and scoping it away by the very field that has
 * not been filled in yet means the screen is empty precisely when it has the
 * most to show.
 *
 * So an unmatched row is visible to anybody who can open this screen, and a
 * matched one still narrows to the manager who owns that salesman. It is the
 * same carve-out `managerScope` already makes for a salesman with no book at
 * all, for the same reason: nobody can be the wrong manager for a row that is
 * nobody's.
 */
function mineOrNobodys(scope: ManagerScope, column: string) {
  if (scope.salesmanIds === null) return sql``;
  const ids = scope.salesmanIds.length ? scope.salesmanIds : [""];
  return sql`and (${sql.raw(column)} is null or ${sql.raw(column)} in (${sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  )}))`;
}

/** The columns of a `FieldActivityRow` and their joins, with no WHERE. */
function sheetActivitySelect(): SQL {
  return sql`
    select f.id, f.visit_date::text as "visitDate",
           f.matched_salesman_id as "salesmanId", u.name as "salesmanName",
           f.employee_name as "employeeNameRaw",
           f.matched_customer_id as "customerId", c.name as "customerName",
           f.customer_name as "customerNameRaw",
           f.duration_minutes as "durationMinutes",
           f.meeting_type as "meetingType", f.meeting_purpose as "meetingPurpose",
           f.meeting_note as "meetingNote", f.issue_note as "issueNote",
           f.location, f.customer_match_status as "customerMatchStatus",
           f.match_note as "matchNote",
           f.activity_id as "activityId", f.row_number as "rowNumber",
           f.reminder_date::text as "reminderDate", f.mood_raw as "moodRaw",
           f.salesman_match_status as "salesmanMatchStatus",
           u.active as "salesmanAccountActive",
           e.status::text as "employmentStatus",
           e.date_of_joining::text as "dateOfJoining",
           e.date_of_leaving::text as "dateOfLeaving",
           c.city as "customerCity",
           f.raw, f.issues,
           to_char(f.updated_at ${IST_DAY}, 'DD Mon YYYY, HH24:MI') as "readAt"
      from sheet_field_activity_rows f
      left join users u on u.id = f.matched_salesman_id
      left join employees e on e.id = u.employee_id
      left join customers c on c.id = f.matched_customer_id
  `;
}

/* ═════════════════════════════════════════════ activity history (unified) */

/*
 * MBOS IS THE RECORD; THE OLD APP IS ITS PAST.
 *
 * Activity history used to read the EMP 2.0 sheet and nothing else, so a
 * visit logged on a handset — the app the team actually works in — was on
 * the Visit log and never here. It now reads both, as one list newest first:
 * every MBOS visit, and the old app's rows only BEFORE
 * `fieldActivity.cutoverDate`. From that date the sheet stops being stored
 * at all (see the sync service), so this clause is the second half of one
 * rule rather than a filter hiding live data.
 *
 * A past day can carry both, because some men typed a visit into each app
 * during the overlap. They are different records and each row says which
 * app it came from — merging them would be guessing which two are one visit.
 */

export type ActivitySource = "mbos" | "sheet";
export type ActivityMatch = "matched" | "ambiguous" | "unmatched";

export type ActivityHistoryRow =
  | { source: "mbos"; visit: VisitRow }
  | { source: "sheet"; sheet: FieldActivityRow };

export type ActivityHistoryFilter = {
  from: string;
  to: string;
  /** "u:<user id>" for an account, "n:<name>" for a name only the sheet carries. */
  salesman?: string;
  source?: ActivitySource;
  /** The old app's customer match — only meaningful with `source: "sheet"`. */
  match?: ActivityMatch;
  page?: number;
  perPage?: number;
};

const ACTIVITY_PER_PAGE = 50;

type Clauses = { mbos: SQL; sheet: SQL };

/** Imported lazily, as every reader of it here does — `config/store` reaches
 *  back into places that reach back here. */
async function activityCutover(): Promise<string> {
  const { getConfig } = await import("../config/store");
  return (await getConfig())["fieldActivity.cutoverDate"];
}

async function activityClauses(
  filter: Omit<ActivityHistoryFilter, "page" | "perPage">,
  cutover: string,
): Promise<Clauses> {
  const scope = await managerScope();
  let mbosWho = sql``;
  let sheetWho = sql``;
  if (filter.salesman?.startsWith("u:")) {
    const id = filter.salesman.slice(2);
    mbosWho = sql`and v.salesman_id = ${id}`;
    sheetWho = sql`and f.matched_salesman_id = ${id}`;
  } else if (filter.salesman?.startsWith("n:")) {
    // A name nobody has an account under has no MBOS visits by definition.
    mbosWho = sql`and false`;
    sheetWho = sql`and f.employee_name = ${filter.salesman.slice(2)}`;
  }
  const sheetMatch = filter.match ? sql`and f.customer_match_status = ${filter.match}` : sql``;
  return {
    mbos: sql`
      (v.check_in_at ${IST_DAY})::date between ${filter.from}::date and ${filter.to}::date
      ${mbosWho}
      ${onlyMine(scope, "u.id")}`,
    sheet: sql`
      f.status = 'present'
      and f.visit_date between ${filter.from}::date and ${filter.to}::date
      and f.visit_date < ${cutover}::date
      ${sheetWho}
      ${sheetMatch}
      ${mineOrNobodys(scope, "u.id")}`,
  };
}

/**
 * One page of the merged history, newest day first; within a day the MBOS
 * visits (which carry a time) come first, latest check-in on top, then the
 * old app's rows in the sheet's own order.
 */
export async function activityHistory(filter: ActivityHistoryFilter): Promise<{
  rows: ActivityHistoryRow[];
  total: number;
  page: number;
  perPage: number;
  cutover: string;
  /** Anything at all, regardless of filter — so an empty screen can say why. */
  everAnything: boolean;
}> {
  const cutover = await activityCutover();
  const w = await activityClauses(filter, cutover);
  const wantMbos = filter.source !== "sheet" && !filter.match;
  const wantSheet = filter.source !== "mbos";

  const keyed = sql`
    ${wantMbos ? sql`
      select 'mbos' as src, v.id, (v.check_in_at ${IST_DAY})::date as day,
             0 as tier, extract(epoch from v.check_in_at)::bigint as ord
        from mbos_visits v
        join users u on u.id = v.salesman_id
        join customers c on c.id = v.customer_id
       where ${w.mbos}` : sql`select null::text as src, null::text as id, null::date as day, 0 as tier, 0::bigint as ord where false`}
    union all
    ${wantSheet ? sql`
      select 'sheet' as src, f.id, f.visit_date as day, 1 as tier, f.row_number::bigint as ord
        from sheet_field_activity_rows f
        left join users u on u.id = f.matched_salesman_id
       where ${w.sheet}` : sql`select null::text, null::text, null::date, 0, 0::bigint where false`}
  `;

  const counted = await db.execute<{ n: number }>(sql`select count(*)::int as n from (${keyed}) k`);
  const total = Number(counted[0]?.n ?? 0);
  const perPage = filter.perPage ?? ACTIVITY_PER_PAGE;
  const page = Math.min(Math.max(1, filter.page ?? 1), Math.max(1, Math.ceil(total / perPage)));

  const keys = (await db.execute<{ src: ActivitySource; id: string }>(sql`
    select src, id from (${keyed}) k
     order by day desc nulls last, tier, ord desc, id desc
     limit ${perPage} offset ${(page - 1) * perPage}
  `)) as unknown as { src: ActivitySource; id: string }[];

  const mbosIds = keys.filter((k) => k.src === "mbos").map((k) => k.id);
  const sheetIds = keys.filter((k) => k.src === "sheet").map((k) => k.id);
  const [visits, sheets] = await Promise.all([
    mbosIds.length
      ? (db.execute<VisitRow>(sql`
          ${visitSelect()}
           where v.id in (${sql.join(mbosIds.map((i) => sql`${i}`), sql`, `)})
        `) as unknown as Promise<VisitRow[]>)
      : Promise.resolve([] as VisitRow[]),
    sheetIds.length
      ? (db.execute<FieldActivityRow>(sql`
          ${sheetActivitySelect()}
           where f.id in (${sql.join(sheetIds.map((i) => sql`${i}`), sql`, `)})
        `) as unknown as Promise<FieldActivityRow[]>)
      : Promise.resolve([] as FieldActivityRow[]),
  ]);
  const visitById = new Map(visits.map((v) => [v.id, v]));
  const sheetById = new Map(sheets.map((r) => [r.id, r]));
  const rows: ActivityHistoryRow[] = [];
  for (const k of keys) {
    if (k.src === "mbos") {
      const visit = visitById.get(k.id);
      if (visit) rows.push({ source: "mbos", visit });
    } else {
      const sheet = sheetById.get(k.id);
      if (sheet) rows.push({ source: "sheet", sheet });
    }
  }

  // Unfiltered and unscoped, only to choose a sentence; no row of it is shown.
  const everAnything =
    total > 0 ||
    Number(
      (
        await db.execute<{ n: number }>(sql`
          select ((select count(*) from mbos_visits) + (select count(*) from sheet_field_activity_rows where status = 'present'))::int as n
        `)
      )[0]?.n ?? 0,
    ) > 0;

  return { rows, total, page, perPage, cutover, everAnything };
}

/**
 * How many rows each chip would show, over the whole filtered range rather
 * than the page — MBOS and the old app, and the old app by customer match.
 */
export async function activityHistoryCounts(
  filter: Omit<ActivityHistoryFilter, "page" | "perPage" | "source" | "match">,
): Promise<{ all: number; mbos: number; sheet: number; matched: number; ambiguous: number; unmatched: number }> {
  const cutover = await activityCutover();
  const w = await activityClauses(filter, cutover);
  const [m, s] = await Promise.all([
    db.execute<{ n: number }>(sql`
      select count(*)::int as n
        from mbos_visits v
        join users u on u.id = v.salesman_id
        join customers c on c.id = v.customer_id
       where ${w.mbos}
    `),
    db.execute<{ status: string; n: number }>(sql`
      select f.customer_match_status as status, count(*)::int as n
        from sheet_field_activity_rows f
        left join users u on u.id = f.matched_salesman_id
       where ${w.sheet}
       group by f.customer_match_status
    `),
  ]);
  const out = { all: 0, mbos: Number(m[0]?.n ?? 0), sheet: 0, matched: 0, ambiguous: 0, unmatched: 0 };
  for (const r of s) {
    const n = Number(r.n);
    out.sheet += n;
    if (r.status === "matched" || r.status === "ambiguous" || r.status === "unmatched") out[r.status] = n;
  }
  out.all = out.mbos + out.sheet;
  return out;
}

/**
 * Everybody the salesman filter can offer: accounts with MBOS visits or with
 * old-app rows matched to them, then the names only the sheet carries (most
 * of the old app's men never had a MahekOne sign-in).
 */
export async function activityHistorySalesmen(): Promise<{
  accounts: { id: string; name: string }[];
  sheetNames: { name: string; rows: number }[];
}> {
  const scope = await managerScope();
  const cutover = await activityCutover();
  const [accounts, sheetNames] = await Promise.all([
    db.execute<{ id: string; name: string }>(sql`
      select u.id, u.name
        from users u
       where (exists (select 1 from mbos_visits v where v.salesman_id = u.id)
              or exists (select 1 from sheet_field_activity_rows f
                          where f.matched_salesman_id = u.id and f.status = 'present'
                            and f.visit_date < ${cutover}::date))
         ${onlyMine(scope, "u.id")}
       order by u.name
    `),
    db.execute<{ name: string; rows: number }>(sql`
      select f.employee_name as name, count(*)::int as rows
        from sheet_field_activity_rows f
       where f.status = 'present'
         and f.employee_name is not null
         and f.matched_salesman_id is null
         and f.visit_date < ${cutover}::date
       group by f.employee_name
       order by f.employee_name
    `),
  ]);
  return {
    accounts: accounts as unknown as { id: string; name: string }[],
    sheetNames: sheetNames as unknown as { name: string; rows: number }[],
  };
}

export type LeadRow = {
  id: string;
  name: string;
  companyName: string | null;
  mobile: string | null;
  /** The reviewed tree's city, or what the sheet typed where the tree has none. */
  city: string | null;
  area: string | null;
  district: string | null;
  state: string | null;
  source: string;
  estimatedPotentialPaise: number | null;
  /**
   * §4.1 — HOW HARD TO PUSH THIS ONE, which is the manager's word and not the
   * estimate above it. `lib/lead-priority.ts` carries the argument for why two
   * fields share the same three words.
   *
   * NULL IS THE ORDINARY CASE, and the cell says so in words rather than being
   * left blank: nobody has judged this lead, which is not the same fact as
   * somebody having judged it low. The list is deliberately NOT sorted by it —
   * see the note on the order by in `leadsPage`.
   */
  priority: LeadPriority | null;
  stage: string;
  salesmanId: string | null;
  salesmanName: string | null;
  initials: string | null;
  /**
   * Who coordinates the conversion, once the lead is qualified. Distinct from
   * the salesman above, who keeps the book and keeps making the visits — see
   * `customers.leadManagerId`. Null until a lead is qualified.
   */
  leadManagerId: string | null;
  leadManagerName: string | null;
  /** Why a held or stuck lead is not moving. Null while it is progressing. */
  holdReason: string | null;
  /** How many times anybody has stood in this shop. Counted, never cached. */
  visitCount: number;
  /**
   * THE THREE DAYS A LEAD CAN BE CARRYING AT ONCE, and the screen answers with
   * the earliest of them.
   *
   * `nextFollowUpDate` is the salesman's own diary and is what this row has
   * always had. `nextActionDate` is §24's — the action, the day, the person and
   * what that person is expected to come back with, written together, and what
   * every upward move since the funnel landed has demanded. `holdResumeDate` is
   * a park somebody deliberately set, and counts only while the rung still says
   * `on_hold`: the column outlives the resume, so a lead unparked in March
   * would otherwise go on being owed for ever on a day it already honoured.
   *
   * All three are selected rather than collapsed into one in SQL, because the
   * cell has to say WHICH day it is drawing — "you said you would go back on
   * the 14th" and "back off hold since the 14th" are two different mornings.
   * `lib/lead-owed.ts` is the one place the earliest is picked; the sort and
   * the filter below reach the same answer through `OWED_DATE_SQL` rather than
   * through a second reading of it.
   */
  nextFollowUpDate: string | null;
  nextActionDate: string | null;
  holdResumeDate: string | null;
  lastActivityDate: string | null;
  /** Days since anything happened. What "stale" is measured from. */
  quietDays: number;
  /** Days since the lead was raised. */
  ageDays: number;
  /**
   * Days on the CURRENT rung, `business day - lead_stage_since`, clamped at 0.
   * NULL where no stage date is recorded: it is deliberately not coalesced to 0,
   * which a screen would read as "arrived today".
   */
  stageDays?: number | null;
  notes: string | null;
  hasGps: boolean;
  createdAt: Date;
  archived: boolean;
  archivedAt: Date | null;
  lostReason: string | null;
  /** When the lead was made permanently Dead, or null. */
  deadAt: string | null;
  /** A request to mark it Dead is waiting on its manager. */
  deadRequestPending: boolean;
  /** Set on conversion. The lead is not deleted — it is where the account began. */
  convertedCustomerId: string | null;
  convertedAt: Date | null;
  /**
   * The linked customer's real derived facts, read where a lead has become
   * one. Null on everything else — a lead that has never ordered is in NO
   * health band, and inventing one here would be the exact mistake §owner
   * dashboard's health bands were written to avoid.
   */
  customerHealthScore: number | null;
  customerStatus: string | null;
  customerLastOrderDate: string | null;
  customerCycleDays: number | null;
  /**
   * The retention band — the ONE definition of "gone quiet", the same one
   * `customers.status`, the Call Log and the owner's report read. Computed in
   * JS from the two columns above rather than as a CASE in the query, because
   * a second copy of that rule is a copy that drifts. Null where the lead has
   * never ordered: no band, and the screen says so in words.
   */
  customerHealthBand: HealthBand | null;
  customerOutstandingPaise: number | null;
  /* ─────────────────────────────────────────────────────────── §7's facts
   *
   * FIVE COLUMNS THAT EXIST TO FEED ONE PURE FUNCTION.
   * `engines/lead-role-action.ts` turns a lead plus a VANTAGE into the
   * instruction that vantage is being given, and it is the piece of business
   * logic the specification calls the most important in the pipeline — so what
   * it needs rides on the read that already runs rather than on a query per
   * row. Three of the five are correlated subqueries against tables this row
   * already owns; none of them adds a join, because every bare column in the
   * builder would become ambiguous and the clause is spliced into three
   * statements that do not all join `users`.
   */
  /** Which of the three ladders. Null is the fourth answer — see `leadSalesType`. */
  salesType: LeadSalesType | null;
  /**
   * The back office SEAT, and it is selected for the VANTAGE rather than for
   * the screen: `lead-vantage.ts` reads it to decide whether the person
   * looking at this row is the one who has to dispatch the sample on it.
   */
  backOfficeAmId: string | null;
  /** The Sales Manager seat, for the vantage. */
  salesManagerId: string | null;
  /** The Sales Manager has verified this Prospect. */
  verified: boolean;
  /** The Sales Manager's verdict on the Qualification, if any. */
  /** A Calling desk request is waiting on the manager. */
  deskRequest: boolean | null;
  submitHeld: boolean;
  returned: boolean;
  qualificationReview: "verified" | "incomplete" | "clarification" | null;
  /** Every Qualification answer is in and the review has been asked for. */
  qualificationReady: boolean;
  /**
   * §3.4 — a FORECAST somebody recorded, and never a sale. The two expected-
   * order columns are what a customer SAID on a phone call, which is the whole
   * reason the sales manager's verb in Negotiation forks on it: a commitment
   * on file with no order against it is money left on the table, and it is
   * exactly those leads the danger tone has to surface out of four hundred.
   */
  hasCommitment: boolean;
  /**
   * §8.4's EXPECTED SALES VALUE, and the two columns beside it that say whether
   * it is a commitment at all.
   *
   * `hasCommitment` above answers §3.4's question — a day AND a size — and it
   * is what every counter reads. These three are what the SCREEN has to print,
   * because "expected" with no figure on it is the state §3.4 exists to stop
   * anybody counting and is still worth seeing: a lead where all anybody knows
   * is "around the 25th" is a lead nobody has asked how much, and that is a
   * question with somebody's name on it rather than an empty cell.
   *
   * THE QUANTITY IS CANS and the lead's own requirement is LITRES. Two units on
   * one screen, and they are not convertible: there is no SKU at commitment, so
   * nothing here can turn one into the other, and a cell that printed them as
   * one number would be worse than either. Every place they are drawn says
   * which.
   */
  expectedOrderDate: string | null;
  expectedOrderCans: number | null;
  expectedOrderValuePaise: number | null;
  /**
   * §8.4's PRODUCT and MONTHLY REQUIREMENT — the commercial size of a lead, and
   * the two answers `estimatedPotentialPaise` has been standing in for.
   *
   * The product is the SKU somebody resolved at qualification
   * (`lead_required_product_id`), not the free-text `lead_requirement`: the
   * requirement is what a shop said in its own words and routinely describes a
   * job rather than a can, so drawing it in a 170px column would print half a
   * sentence and cut the rest off. The record shows both; a scannable column
   * shows the one that is a name.
   *
   * The requirement is LITRES, always — §L: there is no SKU at capture, a
   * prospect says "about two hundred litres a month" long before anybody knows
   * what pack it comes in, and cans would be a unit nobody agreed the size of.
   */
  requiredProductName: string | null;
  monthlyVolumeLitres: number | null;
  /** A counting order exists — `PURCHASE_STATUSES`, never three statuses typed here. */
  hasOrder: boolean;
  /** A sample somebody asked for and nobody has sent. What lights the back office up. */
  sampleAwaitingDispatch: boolean;
};

/*
 * ONE LEAD, so this reads `customers`.
 *
 * The screen reads `lead_stage is not null` rather than `kind = 'lead'`, and
 * leaves out what has CONVERTED through `notConverted` — Mahek's rule is that
 * a lead that became a customer is no longer on a Leads list. Not `kind`
 * either way: `kind` flips at an order, while a ladder can end on a winning
 * rung or a shop be marked third-party without one. The funnel and the
 * Handovers view still read converted leads; `lead_converted_at` is what says
 * it happened.
 *
 * The customer-health columns used to come from a join to the converted
 * record. There is no second record now, so they are this row's own, shown
 * only once it has actually been won — an unconverted lead would otherwise
 * report the column defaults as though they were a health reading.
 */
const LEAD_ROW_SELECT = sql`
    select c.id, c.name, c.company_name as "companyName", c.phone as mobile,
           ${placeNameSql("c", "city", "city")} as city,
           ${placeNameSql("c", "area", "area")} as area,
           ${placeNameSql("c", "district")} as district,
           ${placeNameSql("c", "state")} as state,
           /* COALESCED, and NO BACKTICKS in this comment: it sits inside a
            * sql template literal, and one backtick ends the literal.
            *
            * LeadRow.source is typed as a plain string and the screen calls
            * .replace() on it. mbos_leads.source was NOT NULL with a default
            * of 'manual'; customers.lead_source is nullable, so collapsing the
            * two tables quietly removed an invariant three screens were
            * written against - 42 leads with a null source took the whole page
            * down with "Cannot read properties of null". The cast in
            * db.execute of LeadRow is unchecked, so neither tsc nor a test
            * could see it; the guarantee has to be restored here in the SQL. */
           coalesce(c.lead_source, 'manual') as source,
           c.lead_estimated_potential_paise as "estimatedPotentialPaise",
           /* The manager's priority, cast to text like every other enum read
            * here - the screens compare it against the plain words in
            * lib/lead-priority.ts and a pg enum arrives as a string anyway.
            * NO BACKTICKS in this comment: it sits inside a sql template
            * literal and one backtick would end the literal. */
           c.lead_priority::text as priority,
           c.lead_stage::text as stage,
           c.owner_id as "salesmanId",
           u.name as "salesmanName", u.initials,
           /* The coordinating seat. It is NOT the owner and must not be drawn
            * as one: the salesman above still holds the book and still makes
            * the visits. This is who runs the conversation about price, terms
            * and samples once the lead is qualified. */
           c.lead_manager_id as "leadManagerId",
           lm.name as "leadManagerName",
           c.lead_hold_reason as "holdReason",
           /* The same count the handset is sent, from the same expression, so
            * the office and the salesman cannot disagree about how many times
            * somebody has been to a shop. */
           (select count(*)::int from mbos_visits v
             where v.customer_id = c.id) as "visitCount",
           /* The three days a lead can owe somebody. See the note on LeadRow -
            * the cell draws the EARLIEST and says which of the three it is, so
            * all three are selected rather than collapsed here. NO BACKTICKS in
            * this comment: it sits inside a sql template literal, and one
            * backtick ends the literal. */
           c.lead_next_follow_up_date::text as "nextFollowUpDate",
           c.lead_next_action_date::text as "nextActionDate",
           c.lead_hold_resume_date::text as "holdResumeDate",
           c.lead_last_activity_date::text as "lastActivityDate",
           c.lead_notes as notes,
           (c.gps_lat is not null and c.gps_lng is not null) as "hasGps",
           c.created_at as "createdAt",
           c.lead_archived as archived,
           c.lead_archived_at as "archivedAt",
           c.lead_lost_reason as "lostReason",
           c.lead_dead_at::text as "deadAt",
           exists (select 1 from lead_dead_requests dr
                    where dr.customer_id = c.id and dr.state = 'pending') as "deadRequestPending",
           case when c.lead_converted_at is not null then c.id end as "convertedCustomerId",
           c.lead_converted_at as "convertedAt",
           case when c.lead_converted_at is not null then c.health_score end as "customerHealthScore",
           case when c.lead_converted_at is not null then c.status::text end as "customerStatus",
           case when c.lead_converted_at is not null then c.last_order_date::text end as "customerLastOrderDate",
           case when c.lead_converted_at is not null and not c.third_party then c.cycle_days end as "customerCycleDays",
           case when c.lead_converted_at is not null then c.outstanding end as "customerOutstandingPaise",
           /* §7's five facts. They are here rather than in a read of their own
            * because the instruction a lead carries is wanted on EVERY row of
            * the list, and a per-row query for it would be four hundred round
            * trips to answer a column. NO BACKTICKS in this comment: it sits
            * inside a sql template literal, and one backtick ends the literal.
            *
            * The sales type is cast to text like every other enum read here -
            * the screens compare it against the plain words in
            * lib/lead-labels.ts, and a pg enum arrives as a string anyway. */
           c.lead_sales_type::text as "salesType",
           c.back_office_am_id as "backOfficeAmId",
           c.sales_manager_id as "salesManagerId",
           /* Where the Qualification hand-off stands, so the list names the
            * same job the record does. Ready-for-review is the flow's own
            * stored next action, written by settleQualificationState. NO
            * BACKTICKS in this comment: it sits inside a sql template literal. */
           (c.lead_verified_at is not null) as "verified",
           (c.prospect_request_state in ('awaiting', 'followup')) as "deskRequest",
           (c.lead_submit_held_at is not null and c.lead_verified_at is null) as "submitHeld",
           (c.lead_returned_at is not null) as "returned",
           c.lead_qualification_review::text as "qualificationReview",
           (c.lead_next_action = ${QUAL_NEXT.review}) as "qualificationReady",
           /* A FORECAST, not a sale - and EITHER HALF NO LONGER COUNTS,
            * which is a reversal. It used to read a date with no size or a
            * size with no date as somebody having asked the question and
            * written the answer down, on the reasoning that demanding both
            * would read a half-recorded commitment as none. What that cost is
            * what S3.4 is about: this column forks roleAction, and a lead
            * where all anybody knew was "around the 25th" escalated the sales
            * manager to Confirm actual order - an order nobody had ever
            * agreed a quantity or a price for. The rule is date AND quantity
            * OR value, and it is confirmedCommitmentSql in
            * lib/lead-commitment.ts rather than typed out here, because a
            * second copy of it is a second answer about one lead. NO
            * BACKTICKS in this comment: it sits inside a sql template
            * literal, and one backtick ends the literal. */
           ${sql.raw(confirmedCommitmentSql("c"))} as "hasCommitment",
           /* S8.4's expected sales value, and the day and the size that decide
            * whether it is a commitment at all. The quantity is CANS and the
            * requirement two lines down is LITRES; nothing converts between
            * them, because there is no SKU at commitment and
            * products.priceSource is still unset. NO BACKTICKS in this comment:
            * it sits inside a sql template literal, and one backtick ends the
            * literal. */
           c.lead_expected_order_date::text as "expectedOrderDate",
           c.lead_expected_order_cans as "expectedOrderCans",
           c.lead_expected_order_value_paise as "expectedOrderValuePaise",
           /* S8.4's product and monthly requirement. The product is the SKU
            * somebody resolved at qualification rather than the free-text
            * lead_requirement, which is a sentence and not a name - the record
            * draws both and a scannable column draws the one that fits. */
           rp.name as "requiredProductName",
           c.lead_monthly_volume_litres as "monthlyVolumeLitres",
           /* What counts as a sale is PURCHASE_STATUSES through
            * orderCountsSql, never a status list typed into a query. */
           exists (select 1 from orders o
                    where o.customer_id = c.id
                      and ${orderCountsSql("o")}) as "hasOrder",
           /* APPROVED AND NOT YET SENT, AND THE FIRST HALF IS A CORRECTION.
            * This read 'requested' as well as 'approved', on the reasoning
            * that the two states before dispatch are both a parcel somebody is
            * waiting on. They are not. A REQUEST is a salesman asking; nobody
            * has agreed to give the stock away yet, and the back office cannot
            * pack a can against it - so telling them to "Dispatch sample" on a
            * lead whose sample no manager has looked at asks them to do the
            * one thing the approval step exists to stop. Worse, a sample the
            * manager REFUSES leaves the instruction standing, because a
            * rejected sample is no longer 'requested' but the lead may carry
            * another that still is. The desk's own worklist has always keyed
            * on 'approved' alone (samplesAwaitingDispatch, one file over);
            * this is the per-lead instruction catching up with it, so the two
            * cannot say different things about one shop.
            *
            * Everything past 'dispatched' is out of the desk's hands, and
            * 'rejected' and 'cancelled' are somebody having decided - none of
            * those is a parcel anybody is waiting on either. */
           exists (select 1 from mbos_samples s
                    where s.customer_id = c.id
                      and s.state = 'approved') as "sampleAwaitingDispatch"
`;

/** Prospects each salesman is working, and how long since anybody touched one. */
export async function leadsList(day: string): Promise<LeadRow[]> {
  const scope = await managerScope();
  return withHealthBand(day, await db.execute<LeadRow>(sql`
    ${LEAD_ROW_SELECT},
           ${QUIET_DAYS_SQL(day)}::int as "quietDays",
           (${day}::date - (c.created_at ${IST_DAY})::date)::int as "ageDays",
           (case when c.lead_stage_since is null then null
                else greatest(${day}::date - c.lead_stage_since, 0) end)::int as "stageDays"
      from customers c
      left join users u on u.id = c.owner_id
      left join users lm on lm.id = c.lead_manager_id
      /* The one product somebody named at qualification. A LEFT join, because
         most of the book has never been asked - and an inner one here would
         silently shorten the leads list to the leads that had answered. */
      left join products rp on rp.id = c.lead_required_product_id
     where c.lead_stage is not null
       and c.lead_archived = false
       and ${notConverted()}
       ${onlyMine(scope, "c.owner_id")}
     ${LEADS_ORDER_SQL}
     limit 400
  `) as unknown as LeadRow[]);
}

/* ═════════════════════════════════════════════ narrowing the leads list */

/**
 * THE DAY THIS LEAD NEXT WANTS SOMEBODY, IN SQL — the counterpart of
 * `leadOwed` in `lib/lead-owed.ts`, and the reasoning lives there.
 *
 * The earliest of §24's action, the salesman's own promise and a park coming
 * back. `least` ignores nulls and answers null only when all three are, which
 * is what keeps `nulls last` meaning "owes nobody anything" in the sort below.
 * The park is wrapped in a `case` rather than read bare, because
 * `lead_hold_resume_date` outlives the resume and a lead unparked in March
 * would otherwise sort for ever against a day it already honoured — the same
 * guard `parkComesBack` keeps in `lead-action-window.ts`.
 *
 * IT IS ONE EXPRESSION FOR THREE READERS: the filter bar's Next dropdown, the
 * order the table is drawn in, and the order `leadIdsMatching` walks so "select
 * everything this filter reaches" names the rows somebody is looking at. Those
 * three sorted and cut on `lead_next_follow_up_date` alone while the cell they
 * describe now draws the earliest of three, which is a table disagreeing with
 * the bar above it about the word "overdue".
 *
 * IT IS DELIBERATELY WIDER THAN `overdueWindow`, and the two name each other.
 * `lead-action-window.ts` answers about §24's action and the park ALONE, and it
 * is right to: the Today and Overdue VIEWS are §24's own worklist, and a
 * salesman's diary entry is not something §24 ever demanded. This is the BOOK,
 * and the book has to show a promise somebody broke whichever column it was
 * written in. The handset settled the same split for the same reason — see
 * `LEAD_WHENS` in `mbos-app/src/engines/leads.ts`. What neither may do is use
 * one word for two populations without saying so, which is why `lead-views.ts`
 * spells the difference out on the view itself.
 */
const OWED_DATE_SQL: SQL = sql`least(
  c.lead_next_action_date,
  c.lead_next_follow_up_date,
  case when c.lead_stage = 'on_hold' then c.lead_hold_resume_date end
)`;

/**
 * The order every read of this list is drawn in: what is owed soonest first,
 * then whatever has been quiet longest, then the id so a page boundary cannot
 * put one lead on two pages.
 */
const LEADS_ORDER_SQL: SQL = sql`order by ${OWED_DATE_SQL} asc nulls last,
                     c.lead_last_activity_date asc nulls last, c.id desc`;

/**
 * THE ORDER A WORKLIST VIEW READS IN, which is the order the screen it replaces
 * always had — a worklist is ordered by what is worst, not by what is owed.
 *
 *   - `parked`: by the day it comes back, NO DAY FIRST. A park with no day named
 *     is the one nothing will ever make due, so it leads rather than hides.
 *   - `unworked`: NO PLAN AT ALL before a plan whose day has gone, then oldest.
 *   - `handover`: longest-waiting first.
 *
 * Every other view keeps the default. A tiebreaker closes each, or a paged list
 * shows one row on two pages.
 */
/**
 * THE ORDER THE SALES MANAGER DESK LOADS ITS BOOK IN — live leads first, and the
 * newest of them first.
 *
 * The desk loads at most `DESK_PAGES` x 200 rows and regroups them in the
 * browser, so this order decides which rows SURVIVE the cap, never how they are
 * drawn. The default order sorts a lead nobody owes anything on to the very end
 * (no owed date, newest activity), and lost leads sit among the rest: a seat
 * holding 1,413 leads of which 25 were live lost its five newest to the cap. A
 * lost lead is history the desk does not list, so it goes last and cannot push
 * live work out; `id desc` closes the order so a page boundary cannot put one
 * lead on two pages.
 */
const DESK_ORDER_SQL: SQL = sql`order by (c.lead_stage = 'lost') asc, c.created_at desc, c.id desc`;

function leadsOrderFor(view: LeadView | undefined): SQL {
  switch (view) {
    case "parked":
      return sql`order by (c.lead_hold_resume_date is null) desc,
                         c.lead_hold_resume_date asc, c.id asc`;
    case "unworked":
      return sql`order by case when c.lead_next_action is null
                                or c.lead_next_action_date is null
                                or c.lead_next_action_owner_id is null then 0 else 1 end,
                         c.lead_next_action_date asc nulls first,
                         c.lead_stage_since asc nulls first, c.id asc`;
    case "handover":
      return sql`order by c.lead_converted_at asc nulls last, c.id asc`;
    default:
      return LEADS_ORDER_SQL;
  }
}

/**
 * WHAT THE FILTER BAR MEANS, IN SQL — one clause, built from the same option
 * values `lib/lead-filters.ts` hands the dropdowns.
 *
 * Every predicate here is over a STORED column, which is what lets the list be
 * filtered and paged in the database rather than in a browser holding all 400
 * rows. The one derived value on the screen that is NOT here is the retention
 * band: it is `bandFor`'s, computed in JS on purpose, and `lead-filters.ts`
 * carries the paragraph on why the filter does not offer it.
 *
 * Empty means "all", matching `MultiSelect`'s own contract — an unticked
 * dropdown adds no clause rather than matching nothing.
 */
/*
 * EXPORTED, because the board asks the same question of the same book.
 *
 * `/sales/leads` and `/sales/leads/board` are one population drawn two ways,
 * and they share a filter bar down to the seven column names. A second copy of
 * this clause is two answers to "which leads am I looking at" — and the half
 * that drifts is invisible, because both screens look right on their own and
 * only disagree about a count nobody is comparing.
 */
/**
 * `and (<the view>)`, or nothing at all.
 *
 * One spelling, read by the page of rows, by the counts around it and by the
 * cross-page selection, so none of the three can be looking at a different
 * list. It is the conjunction that lives here and the predicate that lives in
 * `lead-views-service.ts`, because that file's own clause is spliced into a
 * `count(*) filter (where …)` as well and a fragment carrying its own `and`
 * could only be used in one of the two shapes.
 *
 * The import is dynamic because the view service reads this file for
 * `leadFilterClause`, `leadsVisible` and `managerScope` — a static edge back
 * would be a cycle, and a cycle in a module two dozen screens import is the
 * kind that only shows up as an undefined export at runtime.
 */
async function viewNarrowing(view: LeadView | undefined, day: string) {
  if (!view || view === "all" || view === "archived") return sql``;
  const { leadViewClause } = await import("./lead-views-service");
  return sql`and (${await leadViewClause(view, day)})`;
}

export function leadFilterClause(
  filters: LeadFilters,
  day: string,
  health: { atRiskBelow: number; strongAtOrAbove: number },
) {
  const parts: ReturnType<typeof sql>[] = [];

  /** One bucket list becomes `(a or b or c)`, or nothing at all. */
  const anyOf = (values: string[], predicate: (v: string) => ReturnType<typeof sql> | null) => {
    const clauses = values.map(predicate).filter((c): c is ReturnType<typeof sql> => c !== null);
    if (!clauses.length) return;
    parts.push(sql`and (${sql.join(clauses, sql` or `)})`);
  };

  /*
   * FREE TEXT, AND IT REACHES THE OWNER'S NAME.
   *
   * Every word has to appear somewhere rather than the whole string appearing
   * as one: "rakesh nagpur" is two facts about one shop, and a single ILIKE
   * over the joined haystack would find neither. Six is the cap — past that it
   * is not a search, and an unbounded loop here is an unbounded query.
   *
   * The owner is a CORRELATED SUBQUERY and not a join, because this clause is
   * spliced into three statements and only one of them joins `users`: the
   * count and the stale summary select from `customers` alone, so a bare
   * `u.name` here would take them down. "Everything Rakesh has" is the
   * commonest thing anybody types into a box above a list of leads, and a
   * search that answers nothing to it reads as a broken search box rather than
   * as a field it does not cover.
   *
   * Escaped before it is bound: `%` and `_` are wildcards to ILIKE and
   * ordinary characters to whoever typed them, so a search for "50_litre"
   * must not quietly match "50 litre".
   */
  for (const word of (filters.search ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
    const like = `%${word.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    parts.push(sql`and concat_ws(' ', c.name, c.company_name, c.phone, c.city, c.area,
                                 c.lead_notes,
                                 (select u2.name from users u2 where u2.id = c.owner_id))
                   ilike ${like}`);
  }

  const owners = splitFilter(filters.owner);
  if (owners.length) {
    const ids = owners.filter((o) => o !== UNASSIGNED);
    const clauses: ReturnType<typeof sql>[] = [];
    if (ids.length) {
      clauses.push(sql`c.owner_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
    }
    // "Nobody" is its own clause: `in (…)` never matches NULL, so an owner
    // filter that only listed ids could never find the leads nobody holds —
    // which are the ones a manager opens this screen for.
    if (ids.length !== owners.length) clauses.push(sql`c.owner_id is null`);
    parts.push(sql`and (${sql.join(clauses, sql` or `)})`);
  }

  const sources = splitFilter(filters.source);
  if (sources.length) {
    // The same COALESCE the SELECT applies, or a lead with no source could be
    // offered as "manual" in the dropdown and then not match it.
    parts.push(
      sql`and coalesce(c.lead_source, 'manual') in (${sql.join(
        sources.map((v) => sql`${v}`),
        sql`, `,
      )})`,
    );
  }

  const tracks = splitFilter(filters.salesType);
  if (tracks.length) {
    const named = tracks.filter((t) => t !== LEGACY_SALES_TYPE);
    const clauses: ReturnType<typeof sql>[] = [];
    if (named.length) {
      clauses.push(
        sql`c.lead_sales_type::text in (${sql.join(named.map((v) => sql`${v}`), sql`, `)})`,
      );
    }
    /* The same shape the owner filter uses one block up, and for the same
       reason: `in (…)` never matches NULL, so a track filter that only listed
       the three enum values could never find the leads that carry none — and
       those are a real population, not an absence. */
    if (named.length !== tracks.length) clauses.push(sql`c.lead_sales_type is null`);
    parts.push(sql`and (${sql.join(clauses, sql` or `)})`);
  }

  /* A pick is a DISPLAY stage (or a rung off the bar — On hold, Lost) and it
     stands for every stored rung drawn under it, so "Customer" finds `won` and
     "First order" finds Delivery and Payment. A raw rung in the URL — the
     tiles, an old bookmark — still means itself and whatever it displays
     under. A filter naming nothing known matches nothing rather than being
     dropped, which would read as the filter being ignored. */
  const picked = splitFilter(filters.stage);
  if (picked.length) {
    const stages = [...new Set(picked.flatMap(stagesForFilterKey))];
    parts.push(
      stages.length
        ? sql`and c.lead_stage::text in (${sql.join(stages.map((v) => sql`${v}`), sql`, `)})`
        : sql`and false`,
    );
  }

  /*
   * WHERE THE SHOP IS — state, district, city and area off the reviewed
   * location tree, the same clause the customer list runs. See
   * `lib/place-filters.ts`.
   */
  const placed = placeFilterSql(
    { state: filters.state, district: filters.district, city: filters.city, area: filters.area },
    "c",
  );
  if (placed) parts.push(sql`and ${placed}`);

  anyOf(splitFilter(filters.potential), (v) => {
    const p = sql`coalesce(c.lead_estimated_potential_paise, 0)`;
    switch (v) {
      // Nothing typed and a typed zero are the same answer to "what could this
      // shop spend": nobody has judged it. See the note on `potential` — a
      // stored estimate of zero is not an opportunity worth nothing.
      case "none": return sql`${p} = 0`;
      case "under50k": return sql`${p} > 0 and ${p} < 5000000`;
      case "50kto2l": return sql`${p} >= 5000000 and ${p} <= 20000000`;
      case "over2l": return sql`${p} > 20000000`;
      default: return null;
    }
  });

  /*
   * §4.1 — the manager's priority, and "none" is the option this filter is
   * mostly opened for.
   *
   * `in (…)` never matches NULL, which is the same trap the owner filter one
   * screen up carries its own paragraph about — so the unjudged leads need a
   * clause of their own or they could not be found at all, and they are most
   * of the book. "Which of mine has nobody been through" is the question a
   * manager asks of a field their team has just been given.
   */
  anyOf(splitFilter(filters.priority), (v) => {
    const p = sql`c.lead_priority`;
    switch (v) {
      case "high": return sql`${p} = 'high'`;
      case "medium": return sql`${p} = 'medium'`;
      case "low": return sql`${p} = 'low'`;
      case "none": return sql`${p} is null`;
      default: return null;
    }
  });

  /*
   * §8.4's NEXT DROPDOWN, AND IT USED TO READ ONE OF THREE COLUMNS.
   *
   * It was `c.lead_next_follow_up_date` alone — the salesman's own diary — so
   * "Overdue" missed every lead whose only commitment is §24's next action,
   * which is every lead anybody has moved up a rung since the funnel landed,
   * and every parked lead sitting past the day it was supposed to come back.
   * Nothing on the screen said so: the dropdown answered confidently and the
   * population it named was a fraction of the one it claimed.
   *
   * It reads `OWED_DATE_SQL` now — the same earliest-of-three the cell beneath
   * it draws and the same expression the list is sorted by — so the bar, the
   * column and the row order cannot answer differently about one lead. "None
   * promised" is a stronger claim than it was: nothing owed on ANY of the
   * three, which is exactly §24's exception desk.
   *
   * It stays WIDER than the Today and Overdue VIEWS on this same screen, and
   * that is a decision rather than a leftover — `OWED_DATE_SQL` carries the
   * argument, and `lead-views.ts` says it on the view itself.
   */
  anyOf(splitFilter(filters.next), (v) => {
    const d = OWED_DATE_SQL;
    switch (v) {
      case "overdue": return sql`${d} is not null and ${d} < ${day}::date`;
      case "today": return sql`${d} = ${day}::date`;
      case "week": return sql`${d} > ${day}::date and ${d} <= ${day}::date + 7`;
      case "later": return sql`${d} > ${day}::date + 7`;
      case "none": return sql`${d} is null`;
      default: return null;
    }
  });

  anyOf(splitFilter(filters.age), (v) => {
    // The same expression the row's own "N days old" is selected from, so a
    // row can never sit in a bucket its own age contradicts.
    const age = sql`(${day}::date - (c.created_at ${IST_DAY})::date)`;
    switch (v) {
      case "week": return sql`${age} < 7`;
      case "month": return sql`${age} >= 7 and ${age} < 30`;
      case "quarter": return sql`${age} >= 30 and ${age} < 90`;
      case "older": return sql`${age} >= 90`;
      default: return null;
    }
  });

  anyOf(splitFilter(filters.health), (v) => {
    /* `health_score`, NOT `customer_health_score`: the row's alias is
       `customerHealthScore` because the lead and the customer are one row and
       the screen reads the second half of it, and the column it comes from is
       plain `health_score`. Guessing from the alias is a query that throws at
       the database and nowhere else. */
    const scored = sql`c.lead_converted_at is not null and c.health_score is not null`;
    switch (v) {
      case "lead": return sql`c.lead_converted_at is null`;
      case "unscored": return sql`c.lead_converted_at is not null and c.health_score is null`;
      case "watch": return sql`${scored} and c.health_score < ${health.atRiskBelow}`;
      case "middle":
        return sql`${scored} and c.health_score >= ${health.atRiskBelow}
                   and c.health_score < ${health.strongAtOrAbove}`;
      case "strong": return sql`${scored} and c.health_score >= ${health.strongAtOrAbove}`;
      default: return null;
    }
  });

  return parts.length ? sql.join(parts, sql` `) : sql``;
}

export type LeadsPage = {
  rows: LeadRow[];
  /** Matching the filters. */
  total: number;
  /** In the whole scoped list, before any filter — "of 511". */
  listTotal: number;
  page: number;
  pageCount: number;
  perPage: number;
  /** Over the FILTERED set, not the page: the strip describes the search. */
  stale: { count: number; names: string[] };
};

/**
 * FIFTEEN, which is what a manager reads without scrolling.
 *
 * It was ten, itself a correction of the four hundred this screen used to draw
 * in one go. Ten leaves half the panel empty under a filter bar that is most of
 * a screen on its own, so the answer to "who is on this list" arrives as a
 * pager rather than as a list. Fifteen fills it without costing anything the
 * database notices; the Pager offers 50 and 100 for a filter somebody has
 * already narrowed down.
 */
export const LEADS_PER_PAGE = 15;
const LEADS_PER_PAGE_MAX = 200;

/**
 * ONE PAGE of the leads list, filtered and counted in the database.
 *
 * The screen used to receive up to 400 rows and render every one of them —
 * eight columns, an expandable panel and a row menu apiece — which is the same
 * waste `listCustomersPage` was written to stop, arriving on a different
 * screen. What made it worse here is that nothing was narrowed first: the only
 * control was a funnel chip that filtered the BARS and not the table, so the
 * only way to find one lead among five hundred was the browser's own find.
 *
 * The counts around the table are taken over the filtered set rather than the
 * page, for the reason the customers list already carries: a total that
 * changed as you paged would be a different number on every click.
 */
export async function leadsPage(
  day: string,
  options: {
    archived?: boolean;
    filters?: LeadFilters;
    /*
     * §8.4 — WHICH VIEW OF THE BOOK, and it is a NAME rather than a clause.
     *
     * The caller says "overdue" and this resolves it; handing a `SQL` in would
     * let a screen invent a narrowing the summary strip above it knows nothing
     * about, and the tile's number and the list behind it would stop being one
     * clause — which is the whole thing `lead-views-service.ts` exists to
     * guarantee. It is also what keeps the export and the cross-page selection
     * honest: they take the same name and resolve it through the same
     * function, so a file downloaded from a view holds the view.
     */
    view?: LeadView;
    page?: number;
    perPage?: number;
    /** The Sales Manager desk's capped load: live leads first, newest first. Changes WHICH rows a cap keeps, never which rows match. */
    deskOrder?: boolean;
  } = {},
): Promise<LeadsPage> {
  const scope = await managerScope();
  const { getConfig } = await import("../config/store");
  const config = await getConfig();
  const archived = options.archived ?? false;
  const filters = options.filters ?? {};
  const perPage = Math.min(Math.max(options.perPage ?? LEADS_PER_PAGE, 1), LEADS_PER_PAGE_MAX);

  const where = sql`
     where c.lead_stage is not null
       and c.lead_archived = ${archived}
       ${convertedOff(options.view)}
       ${scopeNarrowing(scope, options.view)}
       ${await viewNarrowing(options.view, day)}`;
  const narrowed = leadFilterClause(filters, day, {
    atRiskBelow: config["mbos.health.atRiskBelow"],
    strongAtOrAbove: config["mbos.health.strongAtOrAbove"],
  });
  const staleDays = config["mbos.leads.staleDays"];

  /*
   * The counts and the stale summary in ONE pass over the filtered set.
   *
   * `stale` is what the strip above the table names, and it has to describe
   * the SEARCH rather than the page: on page 3 of a filtered list, "4 leads
   * nobody has touched" counted over the ten rows in front of you is a
   * sentence about nothing. The four names are the ones the strip prints, so
   * they are taken here rather than by scanning whatever the page happened to
   * load.
   */
  const [counts] = await db.execute<{
    total: number;
    staleCount: number;
    staleNames: string[] | null;
  }>(sql`
    select count(*)::int as total,
           count(*) filter (
             where c.lead_stage::text not in ('won', 'lost')
               and ${QUIET_DAYS_SQL(day)} >= ${staleDays}::int
           )::int as "staleCount",
           (array_agg(c.name order by c.lead_last_activity_date asc nulls first)
              filter (
                where c.lead_stage::text not in ('won', 'lost')
                  and ${QUIET_DAYS_SQL(day)} >= ${staleDays}::int
              ))[1:4] as "staleNames"
      from customers c
      ${where}
      ${narrowed}
  `);

  // The whole scoped list, before any filter — "12 of 511", so a filter that
  // empties the table still says what it emptied.
  const [book] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from customers c ${where}
  `);

  const total = Number(counts?.total ?? 0);
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(Math.max(options.page ?? 1, 1), pageCount);

  const rows = await db.execute<LeadRow>(sql`
    ${LEAD_ROW_SELECT},
           ${QUIET_DAYS_SQL(day)}::int as "quietDays",
           (${day}::date - (c.created_at ${IST_DAY})::date)::int as "ageDays",
           (case when c.lead_stage_since is null then null
                else greatest(${day}::date - c.lead_stage_since, 0) end)::int as "stageDays"
      from customers c
      left join users u on u.id = c.owner_id
      left join users lm on lm.id = c.lead_manager_id
      /* The one product somebody named at qualification. A LEFT join, because
         most of the book has never been asked - and an inner one here would
         silently shorten the leads list to the leads that had answered. */
      left join products rp on rp.id = c.lead_required_product_id
      ${where}
      ${narrowed}
     /*
      * §4.1 — THE PRIORITY IS NOT IN THIS SORT, AND THAT IS DELIBERATE.
      *
      * It is null on every lead the day the column ships and it stays null on
      * whatever a manager never gets to, which is most of the book. Sorted on,
      * that field would put every unjudged lead at one end of the list with
      * nothing on the screen saying why — the high ones at the top read as the
      * list working, and the several hundred nobody has been through read as
      * the tail of the book rather than as the work outstanding. Sorting them
      * to the TOP is worse again: an unjudged lead would outrank one a manager
      * deliberately marked high.
      *
      * The order stays what somebody PROMISED and when anybody last touched it
      * — a worklist ordered by what is owed, which does not change because a
      * second opinion arrived beside it. Priority is a BADGE on the row and a
      * FILTER above it instead, so "show me the high ones" and "show me the
      * ones nobody has judged" are both one click and neither is imposed on
      * everybody else's reading of the list.
      */
     ${archived
       ? sql`order by c.lead_archived_at desc nulls last, c.id desc`
       : options.deskOrder
         ? DESK_ORDER_SQL
         : leadsOrderFor(options.view)}
     limit ${perPage} offset ${(page - 1) * perPage}
  `) as unknown as LeadRow[];

  return {
    rows: await withHealthBand(day, rows),
    total,
    listTotal: Number(book?.n ?? 0),
    page,
    pageCount,
    perPage,
    stale: {
      count: Number(counts?.staleCount ?? 0),
      names: counts?.staleNames ?? [],
    },
  };
}

/**
 * HOW MANY LEADS ONE BATCH TOUCHES, AND IT IS ONE NUMBER.
 *
 * It lives here, beside the filter that produces the selection, because both
 * ends have to agree: a cap the screen tells somebody and a cap the server
 * applies that differ by a hundred means "Select all 200" is followed by a
 * confirm button reading "Apply to 200" and a server that moves half of them —
 * with the rest neither moved nor refused, because a lead nobody attempted is
 * not a refusal either, and the answer comes back a clean success.
 */
export const LEAD_BULK_CAP = 200;

/**
 * EVERY LEAD THE FILTER REACHES, AS IDS, FOR A SELECTION THAT CROSSES PAGES.
 *
 * "Everything Rakesh has" is a hundred and forty leads over ten pages, and a
 * multi-select that can only reach the fifteen in front of somebody is one they
 * work around by setting the page size to two hundred — which is the slow page
 * the paging exists to prevent.
 *
 * It runs the SAME clause and the SAME order the table ran, so "the first 200"
 * names the two hundred somebody is actually looking at rather than an
 * arbitrary two hundred. The cap is the bulk actions' own: a selection larger
 * than they accept must not be offered, or the refusal arrives after the
 * review.
 */
export async function leadIdsMatching(
  day: string,
  options: { archived?: boolean; filters?: LeadFilters; view?: LeadView; cap?: number } = {},
): Promise<{ ids: string[]; capped: boolean }> {
  const scope = await managerScope();
  const { getConfig } = await import("../config/store");
  const config = await getConfig();
  const archived = options.archived ?? false;
  const cap = options.cap ?? LEAD_BULK_CAP;

  const rows = await db.execute<{ id: string }>(sql`
    select c.id
      from customers c
     where c.lead_stage is not null
       and c.lead_archived = ${archived}
       ${convertedOff(options.view)}
       ${scopeNarrowing(scope, options.view)}
       ${await viewNarrowing(options.view, day)}
       ${leadFilterClause(options.filters ?? {}, day, {
         atRiskBelow: config["mbos.health.atRiskBelow"],
         strongAtOrAbove: config["mbos.health.strongAtOrAbove"],
       })}
     ${archived
       ? sql`order by c.lead_archived_at desc nulls last, c.id desc`
       : leadsOrderFor(options.view)}
     limit ${cap + 1}
  `);
  return { ids: rows.slice(0, cap).map((r) => r.id), capped: rows.length > cap };
}

/**
 * The leads a bulk action may actually TOUCH, narrowed the same way.
 *
 * Asked by the writes rather than trusted from the payload: a server action is
 * a URL, and the ids arrive in a body somebody can write by hand. Holding the
 * Sales Dashboard is not the same question as being allowed to move this
 * particular lead, and without this one posted request moves two hundred of
 * another manager's leads onto your own salesman's handset, notifies both real
 * owners, and writes two hundred audit rows saying it was legitimate.
 *
 * `leadsVisible` rather than a second narrowing, so what a batch may change is
 * exactly what the screen that offered it may show — including the leads
 * nobody owns, which that helper deliberately lets through.
 */
export async function leadsInScope(ids: string[]) {
  if (!ids.length) return [];
  const scope = await managerScope();
  return db.execute<{
    id: string;
    name: string;
    companyName: string | null;
    city: string | null;
    ownerId: string | null;
    leadArchived: boolean;
  }>(sql`
    select c.id, c.name, c.company_name as "companyName", c.city,
           c.owner_id as "ownerId", c.lead_archived as "leadArchived"
      from customers c
     -- lead-identity-ok: ids a list already chose (the Handovers view sends converted ones on purpose)
     where c.lead_stage is not null
       and c.id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
       ${leadsVisible(scope)}
  `);
}

/**
 * WHAT THERE IS TO FILTER BY, read off the book rather than declared.
 *
 * Owner, source and stage are values the rows actually hold, so the dropdowns
 * are built from a `group by` over the same scoped list the table shows: a
 * salesman who joined this morning is offered because he is in the data, and
 * a source nobody has used since March stops being offered on its own. A
 * hand-kept list would be a second place to remember, and the half nobody
 * remembers is the half that goes stale.
 *
 * They are counted over the UNFILTERED list on purpose. A dropdown whose
 * options disappear as you tick boxes in the dropdown beside it is one you
 * cannot widen a search from — you would have to clear the other filter first
 * to find out the option existed.
 */
export async function leadFilterOptions(
  archived = false,
): Promise<{
  owners: Array<FilterOption & { count: number }>;
  sources: Array<FilterOption & { count: number }>;
  stages: Array<FilterOption & { count: number }>;
}> {
  const scope = await managerScope();
  const where = sql`
     where c.lead_stage is not null
       and c.lead_archived = ${archived}
       and ${notConverted()}
       ${leadsVisible(scope)}`;

  const [owners, sources, stages] = await Promise.all([
    db.execute<{ value: string | null; label: string | null; count: number }>(sql`
      select c.owner_id as value, u.name as label, count(*)::int as count
        from customers c
        left join users u on u.id = c.owner_id
        ${where}
       group by c.owner_id, u.name
       order by count(*) desc, u.name asc
    `),
    db.execute<{ value: string; count: number }>(sql`
      select coalesce(c.lead_source, 'manual') as value, count(*)::int as count
        from customers c
        ${where}
       group by 1
       order by count(*) desc, 1 asc
    `),
    db.execute<{ value: string; count: number }>(sql`
      select c.lead_stage::text as value, count(*)::int as count
        from customers c
        ${where}
       group by 1
       order by count(*) desc, 1 asc
    `),
  ]);

  return {
    owners: owners.map((o) => ({
      // A lead nobody holds is a real row and a real answer, so it is an
      // option rather than a blank one nothing can select.
      value: o.value ?? UNASSIGNED,
      label: o.label ?? "Nobody",
      count: Number(o.count),
    })),
    // The label is the screen's own wording, `_` to a space, so what the
    // dropdown offers reads exactly like the cell it filters.
    sources: sources.map((r) => ({
      value: r.value,
      label: r.value.replace(/_/g, " "),
      count: Number(r.count),
    })),
    // ONE option per stage people see: the raw rungs are folded by
    // `displayStageOf`, so "Won" and "Customer" are not two options for one
    // stage. The value is the display key, which the filter expands back to
    // every rung under it (`stagesForFilterKey`).
    stages: foldStageOptions(stages),
  };
}

/**
 * Fill in each row's retention band.
 *
 * `bandFor` is the one definition of "has this customer gone quiet", shared
 * with `customers.status`, the Call Log and the owner's retention report.
 * Spelling it as a CASE expression in the query above would have been a second
 * copy of a rule whose entire point is that there is one — and the copy drifts
 * the day somebody changes a multiplier on the Settings screen.
 *
 * Null stays null: a lead that has never ordered is in NO band, which the
 * screen says in words rather than drawing one it invented.
 */
async function withHealthBand(day: string, rows: LeadRow[]): Promise<LeadRow[]> {
  const { getConfig } = await import("../config/store");
  const config = await getConfig();
  return rows.map((r) => ({
    ...r,
    customerHealthBand:
      bandFor(
        {
          lastOrderDate: (r.customerLastOrderDate as BusinessDate | null) ?? null,
          cycleDays: Number(r.customerCycleDays ?? 0),
        },
        day as BusinessDate,
        config,
      )?.band ?? null,
  }));
}

/*
 * `archivedLeadsList` used to sit here, and `leadsPage({ archived: true })` is
 * what replaced it: the same select, the same order, now filtered and paged
 * like the working list beside it. Deleted rather than left exported, because
 * a function nothing calls is a second answer to "what does the archive show"
 * waiting for somebody to call the wrong one.
 */

/** How many leads are filed away, for the link that leads there. */
export async function archivedLeadsCount(): Promise<number> {
  const scope = await managerScope();
  const rows = await db.execute<{ n: number }>(sql`
    select count(*)::int as n
      from customers c
     where c.lead_stage is not null
       and c.lead_archived = true
       -- The archived list it links to leaves converted and third-party shops
       -- out (convertedOff); counting them here made the link promise rows
       -- the list does not show.
       and ${notConverted()}
       ${onlyMine(scope, "c.owner_id")}
  `);
  return Number(rows[0]?.n ?? 0);
}

/* ═══════════════════════════════════════════════════════════════ commercial */

export type FieldOrder = {
  id: string;
  orderNo: string | null;
  /**
   * The ERP order this field order became, where it became one — through its
   * TO (`erp_order_intakes.origin_order_id`) or by the book adopting it. What
   * the row links to: there is no other record of one order.
   */
  erpOrderNo: number | null;
  salesmanId: string | null;
  salesmanName: string | null;
  customerId: string;
  customerName: string;
  orderedAt: Date;
  totalAmountPaise: number;
  status: string;
  creditLimitPaise: number | null;
  outstandingPaise: number;
  creditBlocked: boolean;
  creditTermDays: number | null;
  lines: number;
  cans: number;
  /** Hours since it was captured. What "waiting" is measured in. */
  waitingHours: number;
  /**
   * WHAT WAS ORDERED, and what happened to it after — the half of a field
   * order this screen used to reduce to "3 lines". The lines are the handset's
   * own `orders.line_items`, product named as text. The confirmations are the
   * shop's word, written by the handset's order-progress update and read by
   * no web screen until now: a goods-short report from a shop is the one thing
   * about an order a manager most needs to see.
   */
  lineItems: { product: string; quantity: number; unitPrice: number; amount: number }[];
  deliveryShopName: string | null;
  expectedDispatch: string | null;
  creditDays: number | null;
  declineReason: string | null;
  customerConfirmedAt: Date | null;
  customerConfirmedNote: string | null;
  deliveryConfirmedAt: Date | null;
  deliveryDiscrepancy: string | null;
};

/**
 * Orders taken in the field.
 *
 * An order here is the customer saying yes, not the business. It sits at
 * `pending_approval` until accounts decide, and this screen shows what that
 * decision is up against — the customer's limit and what they already owe,
 * beside the value. The decision itself is accounts', deliberately: the person
 * chasing the target does not sign off the orders that hit it.
 */
/**
 * WHAT MAKES AN ORDER ONE SOMEBODY HAS TO ARGUE ABOUT, in SQL rather than in
 * the screen.
 *
 * It was a predicate in `orders/page.tsx`, run over whatever rows happened to
 * come back — which meant the "over the limit" count was a count of the capped
 * page and not of the book. Written once here, the summary and the filtered
 * list cannot disagree about which orders those are.
 */
const OVER_LIMIT = sql`(
  c.credit_blocked
  or (c.credit_limit_paise is not null
      and coalesce(c.outstanding, 0) + o.total_amount > c.credit_limit_paise)
)`;

/** How many field orders exist at all, and what is waiting inside them. */
export type FieldOrderSummary = {
  /** Every pending order in scope, not a count of one page of them. */
  waiting: number;
  waitingValuePaise: number;
  overLimit: number;
  /** Hours the oldest pending one has been waiting. Zero where none is. */
  oldestWaitingHours: number;
  total: number;
};

/**
 * THE FIGURES, OVER THE WHOLE BOOK.
 *
 * The screen used to derive all of these from `fieldOrders()`, which is capped
 * at 300 and ordered newest-first — so "Taken in the field: 300 · all time" was
 * a constant wearing a label, and an order stuck in approval longer than 300
 * orders ago was absent from the count as well as from the queue. A queue that
 * silently loses its oldest item is the worst direction for that bug.
 */
export async function fieldOrderSummary(): Promise<FieldOrderSummary> {
  const scope = await managerScope();
  const [row] = await db.execute<FieldOrderSummary>(sql`
    select
      count(*) filter (where o.status = 'pending_approval')::int as "waiting",
      coalesce(sum(o.total_amount) filter (where o.status = 'pending_approval'), 0)::bigint
        as "waitingValuePaise",
      count(*) filter (where o.status = 'pending_approval' and ${OVER_LIMIT})::int
        as "overLimit",
      coalesce(max(floor(extract(epoch from (now() - o.created_at)) / 3600))
                 filter (where o.status = 'pending_approval'), 0)::int
        as "oldestWaitingHours",
      count(*)::int as "total"
      from orders o
      join customers c on c.id = o.customer_id
     where o.source = 'mbos' ${onlyMine(scope, "o.created_by_id")}
  `);
  return (
    row ?? {
      waiting: 0,
      waitingValuePaise: 0,
      overLimit: 0,
      oldestWaitingHours: 0,
      total: 0,
    }
  );
}

const FIELD_ORDER_LIMIT = 300;

/**
 * One view of the order book, narrowed in SQL and capped with the count beside
 * it.
 *
 * The narrowing is deliberately NOT a filter over a fetched page: "waiting" and
 * "over the limit" are the two views somebody opens this screen to work, and
 * both are rare inside a long tail of settled orders. Filtering the newest 300
 * answered a question about the newest 300.
 */
export async function fieldOrders(
  show: "all" | "waiting" | "overlimit" = "all",
): Promise<{ rows: FieldOrder[]; total: number; capped: boolean }> {
  const only =
    show === "waiting"
      ? sql`and o.status = 'pending_approval'`
      : show === "overlimit"
        ? sql`and o.status = 'pending_approval' and ${OVER_LIMIT}`
        : sql``;
  const scope = await managerScope();

  const [counted] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n
      from orders o
      join customers c on c.id = o.customer_id
     where o.source = 'mbos' ${only} ${onlyMine(scope, "o.created_by_id")}
  `);
  const total = counted?.n ?? 0;

  const rows = (await db.execute<FieldOrder>(sql`
    select o.id, o.order_no as "orderNo",
           coalesce(
             (select e.order_no from erp_order_intakes i
                join erp_orders e on e.intake_id = i.id
               where i.origin_order_id = o.id
               order by e.order_no limit 1),
             case when o.external_ref ~ '^ERP-[0-9]+$' then substring(o.external_ref from 5)::int end
           ) as "erpOrderNo",
           o.created_by_id as "salesmanId", u.name as "salesmanName",
           o.customer_id as "customerId", c.name as "customerName",
           o.ordered_at as "orderedAt",
           o.total_amount as "totalAmountPaise",
           o.status::text as status,
           c.credit_limit_paise as "creditLimitPaise",
           coalesce(c.outstanding, 0) as "outstandingPaise",
           c.credit_blocked as "creditBlocked",
           c.credit_term_days as "creditTermDays",
           coalesce(jsonb_array_length(o.line_items), 0)::int as "lines",
           coalesce((select sum((x->>'quantity')::int)
                       from jsonb_array_elements(coalesce(o.line_items, '[]'::jsonb)) x), 0)::int
             as "cans",
           floor(extract(epoch from (now() - o.created_at)) / 3600)::int as "waitingHours",
           coalesce(o.line_items, '[]'::jsonb) as "lineItems",
           ds.name as "deliveryShopName",
           o.expected_dispatch::text as "expectedDispatch",
           o.credit_days as "creditDays",
           o.decline_reason as "declineReason",
           o.customer_confirmed_at as "customerConfirmedAt",
           o.customer_confirmed_note as "customerConfirmedNote",
           o.delivery_confirmed_at as "deliveryConfirmedAt",
           o.delivery_discrepancy as "deliveryDiscrepancy"
      from orders o
      join customers c on c.id = o.customer_id
      left join customers ds on ds.id = o.delivery_customer_id and ds.id <> o.customer_id
      left join users u on u.id = o.created_by_id
     where o.source = 'mbos' ${only} ${onlyMine(scope, "o.created_by_id")}
     order by o.ordered_at desc
     limit ${FIELD_ORDER_LIMIT}
  `)) as unknown as FieldOrder[];

  return { rows, total, capped: total > FIELD_ORDER_LIMIT };
}

export type FieldReceipt = {
  id: string;
  receiptNo: string | null;
  salesmanId: string | null;
  salesmanName: string | null;
  /**
   * The account behind the name, so a list can open it.
   *
   * Every list in the console named a customer and none of them could open
   * one — the shop was plain text while the salesman beside it was a link.
   * Carried here rather than looked up on a click: the join is already made
   * to get the name.
   */
  customerId: string;
  customerName: string;
  amountPaise: number;
  mode: string;
  reference: string | null;
  receivedAt: string;
  status: string;
  depositedAt: Date | null;
  note: string | null;
  /** Days since it was collected. The deposit window is counted in these. */
  heldDays: number;
  /** Photographs filed under the receipt — the cheque, and the deposit slip. */
  photoIds: string[];
  depositProofId: string | null;
};

/**
 * Money the field says it has collected.
 *
 * The screen this feeds is about two different things and the design says so:
 * what has been reported, and who is still holding company CASH. Cash is a
 * personal liability for the man carrying it — a transfer is already in the
 * bank and a cheque is banked by the office — so only cash is counted against
 * the deposit window.
 */
const FIELD_RECEIPT_LIMIT = 300;

/**
 * CASH IS ITS OWN QUESTION AND IT IS NEVER CAPPED, said in SQL.
 *
 * `payment_receipts` is a log and the table below it can honestly be a page of
 * one — but "who is holding company cash" is not a page of anything, it is a
 * complete answer with a person's name on it. The screen used to derive it by
 * filtering the newest 300 receipts, which is the one cap that could not be
 * afforded: the list is ordered newest-first, so the OLDEST undeposited cash —
 * the money the screen exists to chase — was the first thing dropped.
 *
 * The predicate is the screen's own, unchanged: cash, not yet banked, and not
 * rejected. A `reversed` receipt stays in, because the note was physically
 * held whatever became of it afterwards.
 */
const CASH_IN_HAND = sql`
  lower(r.mode) = 'cash'
  and r.deposited_at is null
  and r.status <> 'rejected'
`;

/**
 * The SELECT both reads share, so the log and the cash list cannot come back
 * shaped differently — they land in the same `FieldReceipt` and are drawn by
 * the same row.
 */
const RECEIPT_COLUMNS = sql`
    select r.id, r.receipt_no as "receiptNo",
           r.reported_by_id as "salesmanId", u.name as "salesmanName",
           c.id as "customerId", c.name as "customerName",
           r.amount as "amountPaise", r.mode, r.reference,
           r.received_at::text as "receivedAt",
           r.status::text as status,
           r.deposited_at as "depositedAt",
           r.note,
           (current_date - r.received_at)::int as "heldDays",
           -- The cheque and the deposit slip, which the handset uploads under
           -- the receipt. Only Accounts' review drawer ever drew them.
           coalesce((select array_agg(f.id order by f.uploaded_at)
                       from attachments f
                      where f.status = 'available'
                        and (   (f.parent_type = 'payment_receipt' and f.parent_id = r.id)
                             or f.id = r.deposit_proof_id)), '{}') as "photoIds",
           r.deposit_proof_id as "depositProofId"
      from payment_receipts r
      join customers c on c.id = r.customer_id
      left join users u on u.id = r.reported_by_id
`;

export type FieldReceipts = {
  /** The log: newest first, capped, with the count beside it. */
  rows: FieldReceipt[];
  total: number;
  capped: boolean;
  /** Every unbanked cash note in scope, oldest first. Uncapped, deliberately. */
  cash: FieldReceipt[];
  /** Counted over the whole log rather than over `rows`. */
  reported: number;
  confirmed: number;
};

export async function fieldReceipts(): Promise<FieldReceipts> {
  const scope = await managerScope();

  const [counted] = await db.execute<{
    total: number;
    reported: number;
    confirmed: number;
  }>(sql`
    select count(*)::int as "total",
           count(*) filter (where r.status = 'reported')::int as "reported",
           count(*) filter (where r.status = 'confirmed')::int as "confirmed"
      from payment_receipts r
     where r.source = 'mbos' ${onlyMine(scope, "r.reported_by_id")}
  `);

  const cash = (await db.execute<FieldReceipt>(sql`
    ${RECEIPT_COLUMNS}
     where r.source = 'mbos' and ${CASH_IN_HAND}
       ${onlyMine(scope, "r.reported_by_id")}
     order by r.received_at asc, r.created_at asc
  `)) as unknown as FieldReceipt[];

  const rows = (await db.execute<FieldReceipt>(sql`
    ${RECEIPT_COLUMNS}
     where r.source = 'mbos' ${onlyMine(scope, "r.reported_by_id")}
     order by r.received_at desc, r.created_at desc
     limit ${FIELD_RECEIPT_LIMIT}
  `)) as unknown as FieldReceipt[];

  const total = counted?.total ?? 0;
  return {
    rows,
    total,
    capped: total > FIELD_RECEIPT_LIMIT,
    cash,
    reported: counted?.reported ?? 0,
    confirmed: counted?.confirmed ?? 0,
  };
}

export type FieldInvoice = {
  id: string;
  billNo: string;
  customerName: string;
  salesmanId: string | null;
  salesmanName: string | null;
  billDate: string;
  dueDate: string | null;
  amountPaise: number;
  paidPaise: number;
  openPaise: number;
  overdueDays: number;
  paymentPosition: string;
  /** Whose bill — for the link to their ledger. */
  customerId: string;
  /** The ERP order number the bill was raised against, where there is one. */
  erpOrderNo: number | null;
};

/**
 * What has been billed against the field's book, and what is left on each.
 *
 * "After confirmed money only", as the design puts it. `paid_amount` counts
 * confirmed receipts and nothing else, so a bill a salesman has reported money
 * against still stands at its full amount here — which is exactly the row
 * somebody needs an explanation on, and `paymentPosition` is it: `unstated`
 * means nobody has spoken for this bill either way, and it is held out of
 * outstanding rather than counted as debt.
 */
/** What the Invoices screen is narrowed to. Mirrors the chips on it. */
export type FieldInvoiceShow = "open" | "overdue" | "unstated" | "all";

/**
 * WHICH BILLS THE FIELD SCREEN IS ASKING ABOUT — one clause, three readers.
 *
 * The page, the totals and the aging strip must agree about what "this list"
 * is, and three functions each spelling the set out for themselves is three
 * answers waiting to differ.
 *
 * `stated` is the pivot the chips turn on: a bill nobody has spoken for counts
 * as neither paid nor owed, so it is neither open nor settled, and it has its
 * own chip rather than being quietly folded into one of theirs.
 */
function fieldInvoiceWhere(scope: ManagerScope, show: FieldInvoiceShow, q?: string) {
  const narrow =
    show === "open"
      ? sql`and b.payment_position = 'stated' and b.amount > b.paid_amount`
      : show === "overdue"
        ? sql`and b.payment_position = 'stated' and b.amount > b.paid_amount
              and b.due_date is not null and b.due_date < current_date`
        : show === "unstated"
          ? sql`and b.payment_position <> 'stated'`
          : sql``;

  /* Bill number, customer, salesman — the three things somebody arrives here
     holding. Not the amount: a figure typed into a search box is one read off
     this screen, and matching it returns the row already being looked at. */
  const term = q?.trim();
  const search = term
    ? sql`and (b.bill_no ilike ${"%" + term + "%"}
            or c.name ilike ${"%" + term + "%"}
            or coalesce(u.name, '') ilike ${"%" + term + "%"})`
    : sql``;

  return sql`
     where exists (select 1 from app_access a
                    where a.user_id = coalesce(c.sales_am_id, c.owner_id) and a.app = 'field')
       ${onlyMine(scope, "coalesce(c.sales_am_id, c.owner_id)")}
       ${narrow}
       ${search}`;
}

/**
 * ONE PAGE OF THE FIELD'S BILLS.
 *
 * This used to be `limit 300` with no paging and no count — and the screen
 * printed that 300 in a tile headed "Bills in all". The real number is 8,682.
 * Every figure on the screen was computed from the 300 biggest balances and
 * presented as the whole book: not slow, WRONG, and wrong in the direction
 * nobody checks, because 300 is a plausible number of bills.
 *
 * So the cap is gone and the questions are asked separately — the page here,
 * the figures in `fieldInvoiceTotals`, the strip in `fieldInvoiceAges`. Same
 * shape as the Accounts bill ledger, and for the same reasons.
 */
export async function fieldInvoicesPage(
  filter: { show: FieldInvoiceShow; q?: string },
  paging: { page: number; perPage: number },
): Promise<{ rows: FieldInvoice[]; total: number }> {
  const scope = await managerScope();
  const where = fieldInvoiceWhere(scope, filter.show, filter.q);
  const perPage = Math.min(Math.max(paging.perPage, 1), 200);
  const page = Math.max(paging.page, 1);

  const [rows, counted] = await Promise.all([
    db.execute<FieldInvoice>(sql`
      select b.id, b.bill_no as "billNo", c.name as "customerName",
             c.id as "customerId",
             (select substring(o.external_ref from 5)::int from orders o
               where o.id = b.order_id and o.source = 'erp' and o.external_ref ~ '^ERP-[0-9]+$') as "erpOrderNo",
             coalesce(c.sales_am_id, c.owner_id) as "salesmanId",
             u.name as "salesmanName",
             b.bill_date::text as "billDate",
             b.due_date::text as "dueDate",
             b.amount as "amountPaise",
             b.paid_amount as "paidPaise",
             (b.amount - b.paid_amount) as "openPaise",
             greatest(0, current_date - b.due_date)::int as "overdueDays",
             b.payment_position::text as "paymentPosition"
        from bills b
        join customers c on c.id = b.customer_id
        left join users u on u.id = coalesce(c.sales_am_id, c.owner_id)
        ${where}
       /* The biggest debt first, as it always was — and b.id behind it,
          because thousands of bills share a balance of zero and once a list is
          paged an unstable sort is a row on two pages and another on none. */
       order by (b.amount - b.paid_amount) desc, b.due_date asc nulls last, b.id desc
       limit ${perPage} offset ${(page - 1) * perPage}
    `),
    db.execute<{ n: number }>(sql`
      select count(*)::int as n
        from bills b
        join customers c on c.id = b.customer_id
        left join users u on u.id = coalesce(c.sales_am_id, c.owner_id)
        ${where}
    `),
  ]);

  return {
    rows: rows as unknown as FieldInvoice[],
    total: Number(counted[0]?.n ?? 0),
  };
}

/**
 * The four counts and the two sums the tiles show, over the WHOLE book.
 *
 * One aggregate row rather than four queries or, as it was, four `filter()`
 * calls over whatever happened to be in the browser. The chips carry these
 * counts too, so a chip says how many it would show before it is pressed.
 */
export async function fieldInvoiceTotals(): Promise<{
  all: number;
  open: number;
  overdue: number;
  unstated: number;
  owedPaise: number;
  overdueOwedPaise: number;
}> {
  const scope = await managerScope();
  const where = fieldInvoiceWhere(scope, "all");
  const rows = await db.execute<{
    all: number;
    open: number;
    overdue: number;
    unstated: number;
    owed: string;
    overdueOwed: string;
  }>(sql`
    select count(*)::int as all,
           count(*) filter (
             where b.payment_position = 'stated' and b.amount > b.paid_amount
           )::int as open,
           count(*) filter (
             where b.payment_position = 'stated' and b.amount > b.paid_amount
               and b.due_date is not null and b.due_date < current_date
           )::int as overdue,
           count(*) filter (where b.payment_position <> 'stated')::int as unstated,
           coalesce(sum(b.amount - b.paid_amount) filter (
             where b.payment_position = 'stated' and b.amount > b.paid_amount
           ), 0) as owed,
           coalesce(sum(b.amount - b.paid_amount) filter (
             where b.payment_position = 'stated' and b.amount > b.paid_amount
               and b.due_date is not null and b.due_date < current_date
           ), 0) as "overdueOwed"
      from bills b
      join customers c on c.id = b.customer_id
      left join users u on u.id = coalesce(c.sales_am_id, c.owner_id)
      ${where}
  `);
  const r = rows[0];
  return {
    all: r?.all ?? 0,
    open: r?.open ?? 0,
    overdue: r?.overdue ?? 0,
    unstated: r?.unstated ?? 0,
    owedPaise: Number(r?.owed ?? 0),
    overdueOwedPaise: Number(r?.overdueOwed ?? 0),
  };
}

/**
 * The aging strip: the open bills only, two columns each.
 *
 * A settled bill has no overdue days and an unstated one is held out of the
 * strip entirely — presenting an unknown as a debt is the mistake that put
 * nine crore of imaginary collections on this screen's ancestors. So the whole
 * question lives in a few hundred rows.
 */
export async function fieldInvoiceAges(): Promise<
  Array<{ overdueDays: number; openPaise: number }>
> {
  const scope = await managerScope();
  const where = fieldInvoiceWhere(scope, "open");
  const rows = await db.execute<{ overdueDays: number; openPaise: string }>(sql`
    select greatest(0, current_date - b.due_date)::int as "overdueDays",
           (b.amount - b.paid_amount) as "openPaise"
      from bills b
      join customers c on c.id = b.customer_id
      left join users u on u.id = coalesce(c.sales_am_id, c.owner_id)
      ${where}
  `);
  return rows.map((r) => ({
    overdueDays: Number(r.overdueDays ?? 0),
    openPaise: Number(r.openPaise ?? 0),
  }));
}

export type FieldSample = {
  id: string;
  /**
   * The account behind the name, so a list can open it.
   *
   * Every list in the console named a customer and none of them could open
   * one — the shop was plain text while the salesman beside it was a link.
   * Carried here rather than looked up on a click: the join is already made
   * to get the name.
   */
  customerId: string;
  customerName: string;
  salesmanId: string;
  salesmanName: string;
  productName: string | null;
  quantityCans: number | null;
  requestedDate: string | null;
  deliveredAt: Date | null;
  followUpDate: string | null;
  trialOutcome: string;
  feedbackNotes: string | null;
  approvalId: string | null;
  approvalState: string | null;
  /** Days past the follow-up date. Zero where it is not late. */
  lateDays: number;
};

/** Stock given away on trial, and the feedback nobody chased. */
const FIELD_SAMPLE_LIMIT = 300;

export type FieldSamples = {
  rows: FieldSample[];
  total: number;
  capped: boolean;
  awaiting: number;
  late: number;
  /**
   * The verdict that opens a negotiation, and the ONLY success this column can
   * state. It counted `converted`, which `mbos_sample_outcome` has never
   * carried — pending, approved, rejected, more_testing is the whole list — so
   * Postgres refused the literal at parse time with a 22P02 and every read of
   * this screen answered 500. A sample does not "convert"; a shop's order
   * does, and that is a different record with a different table behind it.
   */
  approved: number;
};

/**
 * Stock given away on trial, and the feedback nobody chased.
 *
 * **THE ORDER IS WHAT IS OWED, not what is newest.** It was `requested_date
 * desc`, which put the samples this screen exists to find — the ones sent
 * months ago that nobody ever went back to — at the very bottom, under the
 * cap. The screen then counted "past the date" by filtering what came back,
 * so the older the neglect the less likely it was to be counted. Pending
 * first, latest first inside that, and the counts come from SQL over the
 * whole book either way.
 */
export async function fieldSamples(): Promise<FieldSamples> {
  const scope = await managerScope();

  const [counted] = await db.execute<{
    total: number;
    awaiting: number;
    late: number;
    approved: number;
  }>(sql`
    select count(*)::int as "total",
           count(*) filter (where s.trial_outcome = 'pending')::int as "awaiting",
           count(*) filter (where s.trial_outcome = 'pending'
                              and current_date > s.follow_up_date)::int as "late",
           count(*) filter (where s.trial_outcome = 'approved')::int as "approved"
      from mbos_samples s
     where true ${onlyMine(scope, "s.salesman_id")}
  `);

  const rows = (await db.execute<FieldSample>(sql`
    select s.id, c.id as "customerId", c.name as "customerName",
           s.salesman_id as "salesmanId", u.name as "salesmanName",
           p.name as "productName", s.quantity_cans as "quantityCans",
           s.requested_date::text as "requestedDate",
           s.delivered_at as "deliveredAt",
           s.follow_up_date::text as "followUpDate",
           s.trial_outcome::text as "trialOutcome",
           s.feedback_notes as "feedbackNotes",
           (select ap.id from mbos_approvals ap
             where ap.subject_id = s.id and ap.type = 'sample'
             order by ap.requested_at desc limit 1) as "approvalId",
           (select ap.state::text from mbos_approvals ap
             where ap.subject_id = s.id and ap.type = 'sample'
             order by ap.requested_at desc limit 1) as "approvalState",
           greatest(0, current_date - s.follow_up_date)::int as "lateDays"
      from mbos_samples s
      join customers c on c.id = s.customer_id
      join users u on u.id = s.salesman_id
      left join products p on p.id = s.product_id
     where true ${onlyMine(scope, "s.salesman_id")}
     order by
       case when s.trial_outcome = 'pending' then 0 else 1 end,
       greatest(0, current_date - s.follow_up_date) desc,
       s.requested_date desc nulls last
     limit ${FIELD_SAMPLE_LIMIT}
  `)) as unknown as FieldSample[];

  const total = counted?.total ?? 0;
  return {
    rows,
    total,
    capped: total > FIELD_SAMPLE_LIMIT,
    awaiting: counted?.awaiting ?? 0,
    late: counted?.late ?? 0,
    approved: counted?.approved ?? 0,
  };
}

/* ═══════════════════════════════════════════════════════════════════ people */

export type AttendanceRow = {
  id: string;
  day: string;
  salesmanId: string;
  salesmanName: string;
  initials: string;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  status: string;
  withinGeofence: boolean | null;
  geofenceDistanceM: number | null;
  regularisationRequested: boolean;
  regularisationReason: string | null;
  autoCheckedOut: boolean;
  workedSeconds: number | null;
  visits: number;
  /**
   * Of the days he punched in over the window before this one, how many he
   * never punched out of — closed by the nightly sweep, or still open. The
   * window is `mbos.attendance.missedPunchOutWindowDays`, the same number the
   * handset counts its own figure over, so the two cannot disagree about one
   * man's month.
   */
  missedPunchOuts: number;
  punchedDays: number;
  /**
   * Every arrival and departure of the day, with the photograph taken at each.
   *
   * The day-level `check_in_selfie_id`/`check_out_selfie_id` are the first-in
   * and last-out mirrors and are deliberately NOT what this screen reads: a
   * salesman who breaks for lunch and comes out again in the evening has three
   * arrivals, and showing one photograph for the day would verify the first and
   * assert nothing whatever about the other two.
   *
   */
  sessions: {
    inAt: string | null;
    outAt: string | null;
    inSelfieId: string | null;
    outSelfieId: string | null;
  }[];
  /**
   * Which of those ids can still be opened.
   *
   * Asked of the attachments table rather than worked out from the retention
   * window, because the two can honestly differ: a photograph taken on a Monday
   * with no signal and synced on Wednesday is younger than the day it belongs
   * to, and the window runs from when it arrived. An id present in a session
   * and absent from this list is a photograph that WAS taken and has since been
   * deleted — which is a different thing to say than "none was taken", and the
   * screen says it differently.
   */
  availableSelfieIds: string[];
  /*
   * HOME TIME — see `home-time-service.ts`. All derived except the restore,
   * which is a manager's. `homeMeasured` null is a day never measured (it
   * predates the feature, or the half-hourly pass has not reached it yet).
   */
  homeMeasured: string | null;
  homeLeftAt: Date | null;
  homeBackAt: Date | null;
  homeClosedAt: Date | null;
  homeStartSeconds: number | null;
  homeEndSeconds: number | null;
  homeDeductSeconds: number | null;
  homeGapSeconds: number | null;
  furthestFromHomeM: number | null;
  beyondNearHomeSeconds: number | null;
  nearHome: string | null;
  nearHomeVisits: number | null;
  clockSkewMs: number | null;
  homeRestoredAt: Date | null;
  homeRestoredByName: string | null;
  homeRestoreReason: string | null;
  locationDowngradedAt: Date | null;
  locationDowngradedTo: string | null;
  /** Whether he has an approved pin at all, today. */
  hasHomePin: boolean;
  /** His own near-home distance, or null for the company's. */
  nearHomeKm: number | null;
  /** Readings the phone marked as fake that day; null where it could not say. */
  mockFixes: number | null;
  stillSeconds: number | null;
  vehicleSeconds: number | null;
  homeEvents: number | null;
};

/**
 * Who started the day, when, and from where.
 *
 * **This is not the `attendance` table.** That one is a sign-in log with an
 * unfortunate name — it says somebody opened MahekOne, from home, at 2am. This
 * is `mbos_attendance_days`, the real check-in system, and the difference
 * matters on a screen a manager might pay somebody from.
 *
 * Everybody in the field appears, including those who never checked in: a
 * missing row IS the fact worth seeing, and a list that only shows people who
 * turned up cannot answer the question the screen exists for.
 */
export async function attendanceForDay(day: string): Promise<AttendanceRow[]> {
  const scope = await managerScope();
  const { getConfig } = await import("../config/store");
  const windowDays = (await getConfig())["mbos.attendance.missedPunchOutWindowDays"];
  return db.execute<AttendanceRow>(sql`
    select coalesce(d.id, u.id) as id,
           ${day}::text as day,
           u.id as "salesmanId", u.name as "salesmanName", u.initials,
           d.check_in_at as "checkInAt", d.check_out_at as "checkOutAt",
           coalesce(d.status::text, 'absent') as status,
           d.within_geofence as "withinGeofence",
           d.geofence_distance_m as "geofenceDistanceM",
           coalesce(d.regularisation_requested, false) as "regularisationRequested",
           d.regularisation_reason as "regularisationReason",
           coalesce(d.auto_checked_out, false) as "autoCheckedOut",
           d.worked_seconds as "workedSeconds",
           (select count(*)::int from mbos_visits v
             where v.salesman_id = u.id
               and (v.check_in_at ${IST_DAY})::date = ${day}::date) as "visits",
           /* The window ENDS the day before the one on screen: today is still
              being worked, and counting its open session would mark everybody
              down every afternoon. The parameter is typed, because an untyped
              one beside a date resolves as date minus date. */
           (select count(*)::int from mbos_attendance_days w
             where w.user_id = u.id and w.check_in_at is not null
               and w.day >= ${day}::date - ${windowDays}::int and w.day < ${day}::date
               and (w.auto_checked_out or w.check_out_at is null)) as "missedPunchOuts",
           (select count(*)::int from mbos_attendance_days w
             where w.user_id = u.id and w.check_in_at is not null
               and w.day >= ${day}::date - ${windowDays}::int and w.day < ${day}::date) as "punchedDays",
           /* The day as the handset reported it. Null on a row written before
              sessions existed, which the screen falls back from rather than
              drawing an empty list. */
           coalesce(d.sessions, '[]'::jsonb) as "sessions",
           /* Which photographs are still openable, asked of the attachments
              table itself. The sessions column names its ids for ever — that
              is the point of keeping them — so an id present there says a
              photograph was TAKEN and says nothing about whether it still
              exists. (No backticks in here: this is inside a sql template and
              one would end it.) */
           coalesce((select jsonb_agg(a.id) from attachments a
                      where a.parent_type = 'mbos_attendance'
                        and a.parent_id = d.id
                        and a.status = 'available'), '[]'::jsonb)
             as "availableSelfieIds",
           d.home_measured as "homeMeasured",
           d.home_left_at as "homeLeftAt",
           d.home_back_at as "homeBackAt",
           d.home_closed_at as "homeClosedAt",
           d.home_start_seconds as "homeStartSeconds",
           d.home_end_seconds as "homeEndSeconds",
           d.home_deduct_seconds as "homeDeductSeconds",
           d.home_gap_seconds as "homeGapSeconds",
           d.furthest_from_home_m as "furthestFromHomeM",
           d.beyond_near_home_seconds as "beyondNearHomeSeconds",
           d.near_home as "nearHome",
           d.near_home_visits as "nearHomeVisits",
           d.clock_skew_ms as "clockSkewMs",
           d.home_restored_at as "homeRestoredAt",
           (select r.name from users r where r.id = d.home_restored_by_id) as "homeRestoredByName",
           d.home_restore_reason as "homeRestoreReason",
           d.location_downgraded_at as "locationDowngradedAt",
           d.location_downgraded_to as "locationDowngradedTo",
           exists (select 1 from mbos_home_pins hp
                    where hp.user_id = u.id and hp.status = 'approved') as "hasHomePin",
           u.mbos_near_home_km as "nearHomeKm",
           d.mock_fixes as "mockFixes",
           d.still_seconds as "stillSeconds",
           d.vehicle_seconds as "vehicleSeconds",
           d.home_events as "homeEvents"
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join mbos_attendance_days d on d.user_id = u.id and d.day = ${day}::date
     where u.active ${onlyMine(scope, "u.id")}
     order by d.check_in_at asc nulls last, u.name asc
  `) as unknown as AttendanceRow[];
}

export type LeaveRow = {
  id: string;
  salesmanId: string;
  salesmanName: string;
  initials: string;
  leaveType: string;
  fromDate: string;
  toDate: string;
  halfDay: boolean;
  days: number;
  reason: string | null;
  cancelledAt: Date | null;
  approvalId: string | null;
  approvalState: string | null;
  decisionNote: string | null;
  approverName: string | null;
  decidedAt: Date | null;
  requestedAt: Date | null;
  /** Somebody else in the field off on an overlapping day. */
  clashesWith: string | null;
};

/**
 * Leave asked for, and what stands in the way of saying yes.
 *
 * `clashesWith` is the design's idea and a good one: two salesmen off in the
 * same week leaves those shops unworked, and a manager approving the second
 * request usually cannot see the first. It is computed rather than stored,
 * because it is a question about the state of the calendar at the moment
 * somebody looks.
 */
const LEAVE_LIMIT = 300;

export type LeaveRequests = {
  /** Pending first, so the queue is never the part the cap drops. */
  rows: LeaveRow[];
  total: number;
  capped: boolean;
  waiting: number;
  approved: number;
};

export async function leaveRequests(): Promise<LeaveRequests> {
  const scope = await managerScope();

  /* Counted over every request rather than over the page. The queue is safe
     either way — the list is ordered pending-first, so what is waiting can
     never be the part a cap drops — but "Approved" was a count of however many
     approved requests happened to fit under 300 after the pending ones. */
  const [counted] = await db.execute<{
    total: number;
    waiting: number;
    approved: number;
  }>(sql`
    select count(*)::int as "total",
           count(*) filter (where l.cancelled_at is null
                              and (ap.state is null or ap.state = 'pending'))::int as "waiting",
           count(*) filter (where l.cancelled_at is null and ap.state = 'approved')::int
             as "approved"
      from mbos_leave_requests l
      left join mbos_approvals ap
             on ap.subject_id = l.id and ap.type = 'leave'
     where true ${onlyMine(scope, "l.user_id")}
  `);

  const rows = (await db.execute<LeaveRow>(sql`
    select l.id, l.user_id as "salesmanId", u.name as "salesmanName", u.initials,
           l.leave_type::text as "leaveType",
           l.from_date::text as "fromDate", l.to_date::text as "toDate",
           l.half_day as "halfDay", l.days, l.reason,
           l.cancelled_at as "cancelledAt",
           ap.id as "approvalId",
           ap.state::text as "approvalState",
           ap.decision_note as "decisionNote",
           d.name as "approverName",
           ap.decided_at as "decidedAt",
           ap.requested_at as "requestedAt",
           /* Who ELSE is off on these days.
            *
            * "Else" is load-bearing and was missing: without the user check a
            * person's own request could name them, which reads as a clash with
            * themselves. And a REFUSED request is not somebody being off — it
            * counted here, so the banner warned about two salesmen away in one
            * week when one of them had already been told no. Waiting counts,
            * because two requests decided one at a time by somebody who cannot
            * see the other is the whole reason this column exists. */
           (select string_agg(distinct u2.name, ', ')
              from mbos_leave_requests l2
              join users u2 on u2.id = l2.user_id
              left join mbos_approvals ap2
                     on ap2.subject_id = l2.id and ap2.type = 'leave'
             where l2.id <> l.id
               and l2.user_id <> l.user_id
               and l2.cancelled_at is null
               and coalesce(ap2.state::text, 'pending') in ('pending', 'approved')
               and l2.from_date <= l.to_date
               and l2.to_date >= l.from_date) as "clashesWith"
      from mbos_leave_requests l
      join users u on u.id = l.user_id
      left join mbos_approvals ap
             on ap.subject_id = l.id and ap.type = 'leave'
      left join users d on d.id = ap.approver_user_id
     where true ${onlyMine(scope, "l.user_id")}
     order by
       case when ap.state = 'pending' then 0 else 1 end,
       l.from_date desc
     limit ${LEAVE_LIMIT}
  `)) as unknown as LeaveRow[];

  const total = counted?.total ?? 0;
  return {
    rows,
    total,
    capped: total > LEAVE_LIMIT,
    waiting: counted?.waiting ?? 0,
    approved: counted?.approved ?? 0,
  };
}

export type ExpenseRow = {
  id: string;
  salesmanId: string;
  salesmanName: string;
  initials: string;
  category: string;
  amountPaise: number;
  expenseDate: string;
  remarks: string | null;
  billPhotoId: string | null;
  approvalId: string | null;
  approvalState: string | null;
  approvedAmountPaise: number | null;
  decisionNote: string | null;
  /** What this person has already claimed in the same category this month. */
  monthToDatePaise: number;
};

/**
 * What the field spent, and what it is owed back.
 *
 * `monthToDatePaise` is what makes a cap mean anything on this screen: a
 * ₹1,840 fuel claim is unremarkable on its own and is the fourth one this
 * month against a ₹6,000 cap. The cap itself is configuration and lives with
 * the settings; this supplies the number to compare it against.
 */
const EXPENSE_CLAIM_LIMIT = 300;

export type ExpenseClaims = {
  /** Pending first, so the queue is never the part the cap drops. */
  rows: ExpenseRow[];
  total: number;
  waiting: number;
};

/**
 * What the field spent, and what is still waiting on somebody.
 *
 * **THE SCREEN DOES NOT READ THIS.** `/sales/expenses` reads `claimDays`,
 * which is scoped to a month and bounded by it; this is the whole book, and
 * its one caller is the team brief — prose a manager quotes. So the count has
 * to be counted rather than measured off the page, for the reason the orders
 * and samples reads beside it already carry: `mbos_expenses` is one row per
 * expense LINE and not per day, so three hundred is a few months of an active
 * team rather than a ceiling nobody reaches.
 *
 * The ordering means the queue itself is safe either way — what is pending
 * leads the list — but "N waiting" was a count of however many pending claims
 * happened to fit, and a brief that understates what is waiting on somebody
 * reads exactly like a brief that is up to date.
 */
export async function expenseClaims(): Promise<ExpenseClaims> {
  const scope = await managerScope();

  const [counted] = await db.execute<{ total: number; waiting: number }>(sql`
    select count(*)::int as "total",
           count(*) filter (where ap.state is null or ap.state = 'pending')::int as "waiting"
      from mbos_expenses e
      left join mbos_approvals ap
             on ap.subject_id = e.id and ap.type = 'expense_claim'
     where e.settlement_tour_id is null ${onlyMine(scope, "e.user_id")}
  `);

  const rows = (await db.execute<ExpenseRow>(sql`
    select e.id, e.user_id as "salesmanId", u.name as "salesmanName", u.initials,
           e.category::text as category,
           e.amount_paise as "amountPaise",
           e.expense_date::text as "expenseDate",
           e.remarks, e.bill_photo_id as "billPhotoId",
           ap.id as "approvalId",
           ap.state::text as "approvalState",
           ap.approved_amount_paise as "approvedAmountPaise",
           ap.decision_note as "decisionNote",
           coalesce((select sum(e2.amount_paise) from mbos_expenses e2
                      where e2.user_id = e.user_id
                        and e2.category = e.category
                        and date_trunc('month', e2.expense_date) =
                            date_trunc('month', e.expense_date)), 0) as "monthToDatePaise"
      from mbos_expenses e
      join users u on u.id = e.user_id
      left join mbos_approvals ap
             on ap.subject_id = e.id and ap.type = 'expense_claim'
     where e.settlement_tour_id is null ${onlyMine(scope, "e.user_id")}
     order by
       case when ap.state = 'pending' then 0 else 1 end,
       e.expense_date desc
     limit ${EXPENSE_CLAIM_LIMIT}
  `)) as unknown as ExpenseRow[];

  return {
    rows,
    total: counted?.total ?? 0,
    waiting: counted?.waiting ?? 0,
  };
}

/* ═════════════════════════════════════════════════════ overview and admin */

export type LastKnown = {
  salesmanId: string;
  salesmanName: string;
  initials: string;
  active: boolean;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  /** Where the handset last reported from, and when. */
  lat: number | null;
  lng: number | null;
  seenAt: Date | null;
  place: string | null;
  accuracyM: number | null;
  onLeave: boolean;
  /**
   * Whether this salesman's handset actually has the OS's background
   * location permission — see `mbos_devices.background_location_granted`.
   * False is the answer that matters: tracking has fallen back to a timer
   * that dies the moment the phone locks, which is the real cause behind a
   * trail with real gaps in it. Null means never reported, not refused.
   */
  backgroundTrackingGranted: boolean | null;
  /**
   * WHY THE MAP IS EMPTY, where the handset was able to say.
   *
   * "No fix today" has four ordinary causes and used to be one sentence for
   * all of them: the background permission refused, location switched off on
   * the phone, no signal, or a flat battery. They are four different
   * conversations — one is a settings screen, one is a charger, and one is
   * nobody's fault at all — and a manager guessing between them rings a
   * salesman to ask him to read out his own permissions.
   *
   * Every one of these is NULLABLE and stays drawn as unknown when it is
   * null. Handsets already in the field report none of it and will go on
   * doing so until they are updated, which is not a fault to display.
   */
  deviceModel: string | null;
  appVersion: string | null;
  locationPermission: string | null;
  locationServicesEnabled: boolean | null;
  connectionType: string | null;
  batteryPercent: number | null;
  batteryCharging: boolean | null;
  /** Whether a call would ring — `normal`, `vibrate`, `silent` — as of `deviceStateAt`. Null: a build too old to say. */
  ringerMode: string | null;
  /** Do Not Disturb on: calls are held whatever the ringer says. */
  dnd: boolean | null;
  /** `wifi`, `cellular` or `none`, with the cell's generation, bars (0–4) and carrier. */
  network: string | null;
  cellGen: string | null;
  signalLevel: number | null;
  carrier: string | null;
  /**
   * When the three readings above were taken — NOT when they were drawn.
   *
   * There is no live reading here and the screen must never imply one: the
   * handset speaks when it syncs, so a battery figure is minutes old inside a
   * working day and hours old outside one. This is what lets the row say "64%
   * at 09:14" instead of "64%", the same way a travelling salesman's distance
   * carries the age of the fix it was measured from.
   */
  deviceStateAt: Date | null;
  /**
   * The last time the HANDSET SPOKE, which is the only honest answer to "is
   * his internet off".
   *
   * A phone with no connection cannot report that it has no connection, so
   * nothing the handset sends could ever carry that fact. Silence carries it,
   * and this is the silence measured.
   */
  lastHeardAt: Date | null;
  /**
   * THE TRAIL'S OWN NEWEST FIX, which `seenAt` above cannot answer.
   *
   * `seenAt` is the newest of three sources — the trail, the check-in and each
   * visit — and that is right for "where is he", which is what it is for. It
   * is the wrong reading of "is his tracking working", because a check-in
   * leaves a fix whatever the trail is doing: a salesman whose tracking never
   * started once ran a whole day with a pin, a place and a time on this list
   * and not one position in `mbos_positions`, and nothing on any screen could
   * tell that apart from a man standing still. Null means the trail has
   * produced nothing at all today — see `trailIsDead` in `handset-health`.
   */
  trailSeenAt: Date | null;
  /**
   * WHETHER THE DAY OPENED ON A PHONE THAT COULD SHOW IT WOULD RECORD IT.
   *
   * The handset gates its own check-in now, and the three facts behind that
   * decision ride the attendance row: what it could check, whether the man
   * claimed to have done the steps nothing can check, and what was still
   * outstanding when he claimed it. They are here because a gate that stops a
   * man working is a support call, and the office has to be able to answer it
   * — and because the claim is only worth anything read against the trail that
   * did or did not follow it.
   *
   * Null throughout on a handset too old to say, which is every handset in the
   * field until it is updated. Never read null as "nothing was wrong".
   */
  setupReady: boolean | null;
  setupAcknowledgedAt: Date | null;
  setupUnverified: string[] | null;
  /**
   * Whether the background machinery is running — see the columns on
   * `mbos_devices`. `registered` is what the OS answered; `lastRunAt` is the
   * only evidence it meant it, and `trackerStalledAt` is the handset's own
   * watchdog catching it accepted and silent.
   */
  backgroundSyncRegistered: boolean | null;
  backgroundSyncLastRunAt: Date | null;
  trackerStalledAt: Date | null;
  /**
   * MBOS'S OWN RECORDER — see the columns on `mbos_devices`.
   *
   * `running` is whether the foreground service is up and `lastFixAt` is the
   * only evidence it means anything: a service can hold its notification and
   * have a provider that has quietly stopped delivering, which is invisible
   * everywhere else. `refusedAt` is the PLATFORM refusing to start it, which
   * is a one-tap fix and a different conversation from a battery manager
   * killing a running one. Null throughout on every handset until it is
   * updated, and never read as "not running".
   */
  locationServiceRunning: boolean | null;
  locationServiceLastFixAt: Date | null;
  /**
   * WHEN A BATCH WAS LAST ACCEPTED — the one reading here taken at our end,
   * and the only thing that separates a recorder that is sending from one that
   * merely believes it is. Read against `deviceStateAt` rather than against
   * now; see `handsetNotes`.
   */
  locationServiceLastUploadAt: Date | null;
  locationServiceStartsToday: number | null;
  locationServiceRefusedAt: Date | null;
  locationServiceRefusal: string | null;
  /** What the phone can prove about itself (0384) — see `handsetNotes`. */
  integrityVerdict: string | null;
  isEmulator: boolean | null;
  devOptionsOn: boolean | null;
  activityPermission: string | null;
  geofenceState: string | null;
  /**
   * Unsent fixes still on the phone, and when that was true. Null means this
   * build does not say — never zero, which is a handset reporting itself clear.
   */
  queuedPositions: number | null;
  queuedPositionsAt: Date | null;
};

/**
 * Where each salesman last reported from.
 *
 * **Three sources, and the newest of them wins.** The trail is a fix every few
 * minutes while the day is open; a check-in and each visit leave one apiece.
 * Reading only the trail would blank a handset whose tracking is off or whose
 * permission was refused — those two still leave visits, and a visit is a
 * position somebody stood at.
 *
 * The time on the answer is the time of the fix and never "now". A salesman who
 * checked in at nine and whose phone has had no signal since reads as nine
 * o'clock, which is the honest thing and the whole reason `seenAt` is on the
 * row rather than implied by the screen drawing it.
 */
export async function lastKnownPositions(day: string): Promise<LastKnown[]> {
  return lastKnownPositionsFor(await managerScope(), day);
}

/**
 * The same read, with the scope HANDED IN — and it is the one place in this
 * file that does that.
 *
 * Every other read resolves `managerScope()` for itself, for the reason that
 * function's own note gives: a filter a caller can forget to pass is a filter
 * that leaks, silently, on a screen that looks like working software. That
 * argument is untouched and this is not an exception to it.
 *
 * What forced it is that the Live map's stream is ONE request that outlives
 * the moment it was made. `managerScope` reads the session through
 * `requireUser`, which reads the request's own cookies; a tick firing two
 * minutes later runs in no request at all, and asking there either throws or —
 * far worse — falls into the `catch` that answers "a script, a job or a test,
 * so nothing is narrowed", which is `national: true`. That is this codebase's
 * own named failure mode arriving at a new door: the narrowing would fail OPEN
 * and a manager would be streamed the whole country.
 *
 * So the stream resolves the scope ONCE, inside the request, and hands the
 * resolved answer to every tick. The parameter is first and required, so it
 * cannot be forgotten the way an optional one could.
 */
export async function lastKnownPositionsFor(
  scope: ManagerScope,
  day: string,
): Promise<LastKnown[]> {
  return db.execute<LastKnown>(sql`
    /*
     * EACH SALESMAN'S NEWEST FIX TODAY, LOOKED UP RATHER THAN SCANNED.
     *
     * This read used to turn every stored instant into an Indian date and
     * compare that with the day, which no index can answer, so every Live map refresh read the whole
     * of mbos_positions — 650,000 rows, months of trail — twice, to keep a
     * handful: about a second each time and 15% of all database time on
     * 16 Nov 2026. The day is now a half-open range of instants, and the newest
     * point per person comes from mbos_positions_user_at_idx /
     * mbos_visits_salesman_idx one salesman at a time. Same three sources,
     * same "newest wins", same answer — compared column for column against the
     * old read on production for eight days before this shipped — in about
     * three milliseconds, and no slower as the trail grows.
     */
    with bounds as (
      select (${day}::date)::timestamp ${IST_DAY} as lo,
             (${day}::date + 1)::timestamp ${IST_DAY} as hi
    ),
    people as (
      select u.id from users u join app_access a on a.user_id = u.id and a.app = 'field'
       where u.active
    ),
    latest as (
      select pe.id as uid, f.lat, f.lng, f.at, f.place, f.acc
        from people pe cross join bounds b
        cross join lateral (
          select * from (
            (select v.check_in_lat as lat, v.check_in_lng as lng, v.check_in_at as at,
                    ${shopNameSql("c")} as place, v.check_in_accuracy_m as acc
               from mbos_visits v
               join customers c on c.id = v.customer_id
              where v.salesman_id = pe.id and v.check_in_at >= b.lo and v.check_in_at < b.hi
                and v.check_in_lat is not null
              order by v.check_in_at desc limit 1)
            union all
            (select d.check_in_lat, d.check_in_lng, d.check_in_at,
                    'Punched in', d.check_in_accuracy_m
               from mbos_attendance_days d
              where d.user_id = pe.id and d.day = ${day}::date and d.check_in_lat is not null)
            union all
            /* The trail. It carries no place name, because it is a point between two
               shops rather than at one — saying "On the road" is the truth and a
               reverse-geocoded street name would be a guess dressed as a fact. */
            (select p.lat, p.lng, p.at, null, p.accuracy_m
               from mbos_positions p
              where p.user_id = pe.id and p.at >= b.lo and p.at < b.hi
              order by p.at desc limit 1)
          ) s order by s.at desc limit 1
        ) f
    ),
    /* The trail ALONE, deliberately not folded into the fixes above: the whole
       point of it is to be readable apart from the check-in and the visits
       that would otherwise stand in for it. See trailSeenAt on the type. */
    trail as (
      select pe.id as uid,
             (select max(p.at) from mbos_positions p
               where p.user_id = pe.id and p.at >= b.lo and p.at < b.hi) as at
        from people pe cross join bounds b
    )
    select u.id as "salesmanId", u.name as "salesmanName", u.initials, u.active,
           d.check_in_at as "checkInAt", d.check_out_at as "checkOutAt",
           f.lat, f.lng, f.at as "seenAt", f.place, f.acc as "accuracyM",
           (d.status = 'on_leave') as "onLeave",
           dev.background_location_granted as "backgroundTrackingGranted",
           dev.model as "deviceModel", dev.app_version as "appVersion",
           dev.location_permission as "locationPermission",
           dev.location_services_enabled as "locationServicesEnabled",
           dev.connection_type as "connectionType",
           dev.battery_percent as "batteryPercent",
           dev.battery_charging as "batteryCharging",
           dev.ringer_mode as "ringerMode",
           dev.dnd as "dnd",
           dev.network as "network",
           dev.cell_gen as "cellGen",
           dev.signal_level as "signalLevel",
           dev.carrier as "carrier",
           dev.device_state_at as "deviceStateAt",
           dev.last_seen_at as "lastHeardAt",
           dev.queued_positions as "queuedPositions",
           dev.queued_positions_at as "queuedPositionsAt",
           tr.at as "trailSeenAt",
           d.setup_ready as "setupReady",
           d.setup_acknowledged_at as "setupAcknowledgedAt",
           d.setup_unverified as "setupUnverified",
           dev.background_sync_registered as "backgroundSyncRegistered",
           dev.background_sync_last_run_at as "backgroundSyncLastRunAt",
           dev.tracker_stalled_at as "trackerStalledAt",
           dev.location_service_running as "locationServiceRunning",
           dev.location_service_last_fix_at as "locationServiceLastFixAt",
           dev.location_service_last_upload_at as "locationServiceLastUploadAt",
           dev.location_service_starts_today as "locationServiceStartsToday",
           dev.location_service_refused_at as "locationServiceRefusedAt",
           dev.location_service_refusal as "locationServiceRefusal",
           dev.integrity_verdict as "integrityVerdict",
           dev.is_emulator as "isEmulator",
           dev.dev_options_on as "devOptionsOn",
           dev.activity_permission as "activityPermission",
           dev.geofence_state as "geofenceState"
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join mbos_attendance_days d on d.user_id = u.id and d.day = ${day}::date
      left join latest f on f.uid = u.id
      left join trail tr on tr.uid = u.id
      left join mbos_devices dev on dev.user_id = u.id and dev.active
     where u.active ${onlyMine(scope, "u.id")}
     order by f.at desc nulls last, u.name asc
  `) as unknown as LastKnown[];
}

export type TrackPoint = {
  lat: number;
  lng: number;
  at: Date;
  accuracyM: number | null;
  /** The phone's own speed, m/s — `trackForDay` only; the thinned team read leaves it out. */
  speedMps?: number | null;
  /** Activity Recognition's word for the fix — `trackForDay` only. */
  activity?: string | null;
  /** Set on the points that are a visit rather than a plain fix. */
  place: string | null;
};

/**
 * One person's day, in order, uncapped in any way that would thin it.
 *
 * The line a manager actually wants: a beat worked from one end to the other
 * looks completely unlike an afternoon spent in one place, and neither is
 * visible in a list of visits.
 *
 * Visits are folded in and NAMED, because they are the points that mean
 * something — a track with the shops marked on it answers "did he get to
 * Sadar" without anybody counting pins. The plain fixes carry no name at all
 * rather than a guessed one.
 *
 * The limit is generous rather than a real cap: this is one person's one day,
 * not the whole team's (see `tracksForDay` for that). At the three-second
 * sampling both `mbos.location.trackEverySeconds` and
 * `mbos.location.trailKeepEverySeconds` default to, a twelve-hour day of
 * unbroken tracking is around 14,000 fixes — so 20,000 was already inside
 * reach of a long day and a forgotten check-out together, and the failure
 * would be a trail that stops dead in the afternoon with nothing saying why.
 * It is NOT thinned to make the number smaller: this is the road-by-road view
 * a manager opened deliberately, and the whole point of it is the fixes
 * between the stops.
 */
export async function trackForDay(salesmanId: string, day: string): Promise<TrackPoint[]> {
  const scope = await managerScope();
  /* Scope is applied to the SUBJECT rather than to the rows: a manager who may
     not see this salesman gets an empty day, not somebody else's. */
  if (scope.salesmanIds !== null && !scope.salesmanIds.includes(salesmanId)) return [];

  const rows = (await db.execute<TrackPoint>(sql`
    select p.lat, p.lng, p.at, p.accuracy_m as "accuracyM", null::text as place,
           p.speed_mps as "speedMps", p.activity
      from mbos_positions p
     where p.user_id = ${salesmanId}
       and (p.at ${IST_DAY})::date = ${day}::date
    union all
    select v.check_in_lat, v.check_in_lng, v.check_in_at, v.check_in_accuracy_m, ${shopNameSql("c")},
           null::double precision, null::text
      from mbos_visits v
      join customers c on c.id = v.customer_id
     where v.salesman_id = ${salesmanId}
       and (v.check_in_at ${IST_DAY})::date = ${day}::date
       and v.check_in_lat is not null
    order by at asc
    limit 60000
  `)) as unknown as TrackPoint[];
  /* drizzle disables postgres.js's own timestamp parsing on the shared client
     so it can apply schema-aware conversion itself — a conversion that only
     runs for typed queries, never for a raw `db.execute`. Every timestamp this
     file's raw queries return is therefore a string on the wire, whatever the
     return type says; `at` is named here rather than left for whoever reads
     `.getTime()` next to discover it. */
  return rows.map((r) => ({ ...r, at: new Date(r.at) }));
}

/**
 * Every salesman's day at once, for the map's second view.
 *
 * One query rather than one per person: eleven round trips to draw one picture
 * is eleven chances for the picture to be half-drawn. The cap is per PERSON —
 * `row_number()` inside the CTE — because a global limit would give whoever
 * synced first the whole budget and leave the rest of the team as dots.
 *
 * Positions are thinned to roughly `perPerson`, spread evenly across however
 * many the day actually holds — never the first `perPerson` in arrival order.
 * At the old five-minute sampling a cap this size was never reached, so a cap
 * that silently truncated instead of thinning went unnoticed; at the current
 * fifteen-second sampling a working day can carry several thousand fixes, and
 * truncating to the earliest `perPerson` would cut the trail off a couple of
 * hours in and lose the rest of the day. Visits are NEVER thinned or capped —
 * they are the points that mean something, and are unioned in after the
 * positions are already down to size.
 *
 * **THE CAP IS A SAFETY VALVE AND NOT A SAMPLING RATE, which is why it is
 * 2,000 rather than 400.** Four hundred points spread over a ten-hour day is
 * one every ninety seconds, and ninety seconds at riding speed is six hundred
 * metres — so the thinning drew exactly the straight lines across the map that
 * the five-minute storage cadence drew, and would have gone on drawing them
 * after the cadence was fixed. Two thousand leaves an ordinary day at the
 * fifteen-second spacing it was recorded at, and still bounds the worst case:
 * a day taken at the three-second floor thins to roughly fifteen seconds,
 * which is the density this map is designed around anyway.
 *
 * The SELECTED salesman is not drawn from this at all — `/api/sales/live/
 * snap-trail` reads `trackForDay`, uncapped and road-snapped, for the one name
 * a manager has picked. This is the overview behind it, and an overview whose
 * shape is wrong is not cheaper, it is misleading.
 */
export async function tracksForDay(
  day: string,
  perPerson = 2000,
): Promise<Map<string, TrackPoint[]>> {
  const scope = await managerScope();

  const rows = await db.execute<TrackPoint & { salesmanId: string }>(sql`
    with positions as (
      select p.user_id as "salesmanId", p.lat, p.lng, p.at,
             p.accuracy_m as "accuracyM"
        from mbos_positions p
       where (p.at ${IST_DAY})::date = ${day}::date
         ${onlyMine(scope, "p.user_id")}
    ),
    numbered as (
      select positions.*,
             row_number() over (partition by positions."salesmanId" order by positions.at asc) as rn,
             count(*) over (partition by positions."salesmanId") as total
        from positions
    ),
    positions_thinned as (
      select "salesmanId", lat, lng, at, "accuracyM", null::text as place
        from numbered
       where total <= ${perPerson}
          or rn % greatest(1, ceil(total::numeric / ${perPerson})::int) = 0
    ),
    visits as (
      select v.salesman_id as "salesmanId", v.check_in_lat as lat, v.check_in_lng as lng,
             v.check_in_at as at, v.check_in_accuracy_m as "accuracyM", ${shopNameSql("c")} as place
        from mbos_visits v
        join customers c on c.id = v.customer_id
       where (v.check_in_at ${IST_DAY})::date = ${day}::date
         and v.check_in_lat is not null
         ${onlyMine(scope, "v.salesman_id")}
    )
    select * from positions_thinned
    union all
    select * from visits
    order by "salesmanId", at asc
  `);

  const byPerson = new Map<string, TrackPoint[]>();
  for (const row of rows) {
    const list = byPerson.get(row.salesmanId);
    /* See the comment in `trackForDay`: a raw `db.execute` gets timestamps
       back as strings, whatever TrackPoint's own type says. */
    const point = {
      lat: row.lat,
      lng: row.lng,
      at: new Date(row.at),
      accuracyM: row.accuracyM,
      place: row.place,
    };
    if (list) list.push(point);
    else byPerson.set(row.salesmanId, [point]);
  }
  return byPerson;
}

export type ActivityPoint = {
  salesmanId: string;
  entityType: string;
  entityId: string;
  lat: number;
  lng: number;
  accuracyM: number | null;
  capturedAt: Date | null;
  ageSeconds: number | null;
  source: string | null;
  /**
   * THE SHOP BEHIND A VISIT, and null on every other kind of act.
   *
   * A mark on the map used to say "Visit" and nothing else, which is the one
   * question nobody was asking: a manager looking at a day already knows his
   * salesman made visits, and what he wants to know is WHICH shops and in what
   * order. The join is `mbos_visits.id = a.entity_id` — the handset's own visit
   * id is what the sync dispatcher writes into `entity_id`, so the two are the
   * same row — and the fields are flat and nullable rather than a nested
   * object, because these rows come back from a raw `db.execute` and go
   * straight down the live feed as JSON.
   *
   * It is NOT a second reading of the visit: `outcome` and the two timestamps
   * are the visit's own columns, read here so the card a pin opens and the
   * Visits screen cannot disagree about one call.
   */
  customerId: string | null;
  customerName: string | null;
  customerKind: string | null;
  thirdParty: boolean | null;
  visitStartAt: Date | null;
  visitEndAt: Date | null;
  durationSeconds: number | null;
  visitOutcome: string | null;
};

/**
 * The columns every activity read selects — one list, because there are two of
 * them and they feed the same screen.
 *
 * `activityPointsForDay` renders the first paint and `liveDeltaFor` pushes
 * everything after it, so a column added to one and not the other is a mark
 * that has a shop on it until the page is left open for a minute. They were
 * two hand-typed lists; this is one.
 */
const ACTIVITY_COLUMNS = sql`
  a.user_id as "salesmanId", a.entity_type as "entityType",
  a.entity_id as "entityId", a.lat, a.lng,
  a.accuracy_m as "accuracyM", a.captured_at as "capturedAt",
  a.age_seconds as "ageSeconds", a.source,
  v.customer_id as "customerId", ${shopNameSql("c")} as "customerName",
  c.kind::text as "customerKind", c.third_party as "thirdParty",
  v.check_in_at as "visitStartAt", v.check_out_at as "visitEndAt",
  v.duration_seconds as "durationSeconds", v.outcome::text as "visitOutcome"
`;

/**
 * And the join behind them. LEFT, and gated on the entity type: every other
 * kind of activity has no visit and must still come back as a row.
 */
const ACTIVITY_VISIT_JOIN = sql`
  left join mbos_visits v on a.entity_type = 'visit' and v.id = a.entity_id
  left join customers c on c.id = v.customer_id
`;

/**
 * Everything the team did today, and where.
 *
 * The point of recording a place on every activity is that somebody can see
 * it, and this is what they see it on: the day's trail with the work marked
 * along it. An order taken two kilometres off the beat is obvious on a line
 * and invisible in a list.
 *
 * Only rows that HAVE coordinates. A row saying "we asked and there was no
 * fix" is a real fact and belongs on the activity's own record, not as a pin
 * on a map — there is nowhere to put it.
 */
export async function activityPointsForDay(day: string): Promise<ActivityPoint[]> {
  const scope = await managerScope();
  return db.execute<ActivityPoint>(sql`
    select ${ACTIVITY_COLUMNS}
      from mbos_activity_locations a
      ${ACTIVITY_VISIT_JOIN}
     where a.lat is not null and a.lng is not null
       and (a.captured_at ${IST_DAY})::date = ${day}::date
       ${onlyMine(scope, "a.user_id")}
     order by a.captured_at asc
     limit 2000
  `) as unknown as ActivityPoint[];
}

/* ═══════════════════════════════════════════════════ the map is told, not asked */

/**
 * HOW FAR BACK A DELTA REACHES PAST THE CURSOR IT WAS GIVEN.
 *
 * The cursor is `now()` taken at the top of a tick, and rows are selected by
 * `created_at`, which is stamped when the INSERT began rather than when it
 * committed. So a batch that started before the cursor and committed after it
 * would fall in the gap and never be asked for again — the classic read-your-
 * own-writes race, and here it would cost a salesman a minute of his trail with
 * nothing anywhere looking wrong.
 *
 * Every window therefore starts a little BEFORE the cursor it was handed. The
 * overlap is paid for entirely by the two dedup keys in
 * `engines/live-feed.ts` — the same keys the database's own unique indexes use
 * — so the cost of a row arriving twice is that it is dropped, and the cost of
 * one arriving never is a hole in somebody's trail.
 *
 * It is two seconds and not more because the overlap is not free: Postgres is a
 * loopback away on the same droplet and commits there are measured in
 * milliseconds, while a lag approaching the push cadence would re-send most of
 * every batch to every watching manager, which on a box with one core is real
 * money for a margin nothing needs. It is not configuration — nobody in the
 * office has an opinion about commit skew — and the only number it has to be
 * balanced against is how long a transaction on this box can take.
 */
const CURSOR_LAG_MS = 2_000;

/** One fix on the wire, with whose it is. */
export type LivePositionRow = TrackPoint & { salesmanId: string };

/**
 * What arrived since the Live map was last told anything.
 *
 * @see `src/app/api/sales/live/stream/route.ts` for why this exists at all.
 *
 * **Small and frequent, rather than the day over and over.** The screen used to
 * be redrawn by re-running its Server Component every thirty seconds, which
 * answered "what does the whole day look like" — every salesman's whole trail,
 * every mark on it, the team panel, and a serialisation of all of it — whether
 * or not one fix had arrived. This answers "what has changed", which on a quiet
 * tick is two empty arrays and on a busy one is a few dozen rows.
 *
 * **The cursor is an ARRIVAL and not a READING.** `mbos_positions.at` is the
 * handset's own clock and a phone with no signal queues its morning and uploads
 * it at lunch — a cursor on `at` would step straight over every one of those
 * and never come back. `created_at` is when the row reached us, which is the
 * only ordering a delta can safely walk. It is also why `mergeTrack` sorts
 * rather than appends: a delta legitimately carries fixes older than the newest
 * point already on screen.
 *
 * **The day window is sargable, and that is the point.** Every other read in
 * this file writes `(p.at at time zone 'Asia/Kolkata')::date = $day`, which is
 * correct and cannot use `mbos_positions_user_at_idx` — fine at one query every
 * thirty seconds and not fine at one every six. A half-open range on `at` with
 * an explicit `+05:30` says the same thing and uses the index, which is what
 * keeps this affordable on a box with one core.
 *
 * **The team read is the expensive half and runs on its own cadence.** It is
 * asked for only where `withTeam` says so — see `mbos.location.liveTeamSeconds`
 * — because a fix moves a pin and nothing else on the row, and the browser can
 * do that arithmetic for itself from the fixes it was just handed.
 */
export async function liveDeltaFor(
  scope: ManagerScope,
  opts: {
    day: string;
    /** Where the client has been told up to. Null asks for the day so far. */
    sinceMs: number | null;
    /**
     * WHETHER THE WORK MARKED ALONG THE DAY IS WANTED — and it is the only
     * thing the view decides.
     *
     * The FIXES are always fetched, on both views. "Where they are now" draws
     * no trail, so it is tempting to skip them there, and skipping them is
     * exactly what would have left that view no more live than the poll it
     * replaced: a pin is moved by a fix, and moving it only on the team read
     * would put the morning view back at thirty seconds behind the handsets.
     * The points land in the trail either way and `street-map.tsx` simply does
     * not draw a trail on the `now` view.
     */
    withActivity: boolean;
    withTeam: boolean;
  },
): Promise<{
  cursorMs: number;
  rows: LastKnown[] | null;
  positions: LivePositionRow[];
  activity: ActivityPoint[];
}> {
  const { day, sinceMs, withActivity, withTeam } = opts;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`liveDeltaFor: ${day} is not a date`);
  }

  /* Read once, so the two queries below and the cursor that goes back to the
     browser all describe the same instant. */
  const cursorMs = Date.now();
  /* A null cursor is the first ask of a connection that has been told nothing,
     which is the whole day. It is bounded by the day window regardless. */
  const since = new Date((sinceMs ?? 0) - CURSOR_LAG_MS).toISOString();

  /* The day as a half-open range in Asia/Kolkata. `day` is checked against the
     date shape above before it is ever raw-interpolated. */
  const dayStart = sql.raw(`'${day} 00:00:00+05:30'::timestamptz`);
  const dayEnd = sql.raw(`'${day} 00:00:00+05:30'::timestamptz + interval '1 day'`);

  const [rows, positions, activity] = await Promise.all([
    withTeam ? lastKnownPositionsFor(scope, day) : Promise.resolve(null),

    (db.execute<LivePositionRow>(sql`
          select p.user_id as "salesmanId", p.lat, p.lng, p.at,
                 p.accuracy_m as "accuracyM", null::text as place
            from mbos_positions p
           where p.at >= ${dayStart} and p.at < ${dayEnd}
             and p.created_at > ${since}::timestamptz
             ${onlyMine(scope, "p.user_id")}
          union all
          -- A CHECK-IN IS A POINT ON THE TRAIL TOO, and a named one.
          -- tracksForDay unions these in, so a delta that carried only
          -- mbos_positions would leave every shop reached after the page was
          -- opened unmarked on the line — and on a handset whose background
          -- tracking is dead, a visit is the ONLY point the trail ever gets.
          -- server_created_at is the arrival mark here, for the same reason
          -- created_at is above: check_in_at is the handset's own clock.
          select v.salesman_id, v.check_in_lat, v.check_in_lng, v.check_in_at,
                 v.check_in_accuracy_m, ${shopNameSql("c")}
            from mbos_visits v
            join customers c on c.id = v.customer_id
           where v.check_in_at >= ${dayStart} and v.check_in_at < ${dayEnd}
             and v.check_in_lat is not null
             and v.server_created_at > ${since}::timestamptz
             ${onlyMine(scope, "v.salesman_id")}
           order by at asc
           limit 5000
        `) as unknown as Promise<LivePositionRow[]>),

    withActivity
      ? (db.execute<ActivityPoint>(sql`
          select ${ACTIVITY_COLUMNS}
            from mbos_activity_locations a
            ${ACTIVITY_VISIT_JOIN}
           where a.lat is not null and a.lng is not null
             and a.captured_at >= ${dayStart} and a.captured_at < ${dayEnd}
             and a.created_at > ${since}::timestamptz
             ${onlyMine(scope, "a.user_id")}
           order by a.captured_at asc
           limit 500
        `) as unknown as Promise<ActivityPoint[]>)
      : Promise.resolve([]),
  ]);

  /* A FIX THE HANDSET RATED AS IMPRECISE NEVER REACHES THE MAP, and it is
     dropped here rather than by whoever draws it. `page.tsx` already applies
     exactly this to the trail it renders at first paint — see
     `dropInaccurateFixes` — and a delta that did not would mean the same day
     was filtered for its first hour and unfiltered for the rest of it, with a
     phantom hop appearing on the line the moment the page stopped being
     re-rendered. `getConfig` caches for thirty seconds, so asking per tick
     costs a cached object read and not a query. */
  /* Imported here rather than at the top of the file, as every other reader of
     it in this service does — `config/store` reaches back into places that
     reach back here. */
  const { getConfig } = await import("../config/store");
  const threshold = (await getConfig())["mbos.location.gpsAccuracyThresholdM"];

  /* A raw `db.execute` hands timestamps back as strings whatever the type says
     — see `trackForDay`. `at` is the one the map reads `.getTime()` off, so it
     is revived here rather than left for whoever draws it to discover. */
  return {
    cursorMs,
    rows,
    positions: dropInaccurateFixes(positions, threshold).map((p) => ({
      ...p,
      at: new Date(p.at),
    })),
    activity,
  };
}

/**
 * Where one activity was done, for the record that shows it.
 *
 * Returns the row even when it has no coordinates, because "we asked and could
 * not get a fix" is the answer in a godown and a screen that showed nothing
 * would be claiming nobody asked.
 */
export async function locationOf(
  entityType: string,
  entityId: string,
): Promise<ActivityPoint & { reason: string | null } | null> {
  const rows = await db.execute<ActivityPoint & { reason: string | null }>(sql`
    select a.user_id as "salesmanId", a.entity_type as "entityType",
           a.entity_id as "entityId", a.lat, a.lng,
           a.accuracy_m as "accuracyM", a.captured_at as "capturedAt",
           a.age_seconds as "ageSeconds", a.source, a.reason
      from mbos_activity_locations a
     where a.entity_type = ${entityType} and a.entity_id = ${entityId}
     limit 1
  `);
  return rows[0] ?? null;
}

/* ════════════════════════════════════════════════ territory, by seat */

/**
 * The column a seat is read through. Field sales keeps the fall-through the
 * Territory screen always grouped by; the other three are their own columns.
 */
function seatColumn(seat: TerritorySeat): string {
  switch (seat) {
    case "field":
      return "coalesce(c.sales_am_id, c.owner_id)";
    case "sales_am":
      return "c.sales_am_id";
    case "back_office":
      return "c.back_office_am_id";
    case "sales_manager":
      return "c.sales_manager_id";
  }
}

/** Narrow to one person in a seat, to nobody in it, or not at all. */
function seatPersonClause(seat: TerritorySeat, person: string | null): SQL {
  if (!person) return sql``;
  const col = sql.raw(seatColumn(seat));
  return person === NOBODY ? sql`and ${col} is null` : sql`and ${col} = ${person}`;
}

/** The book Territory counts: live accounts, customers and leads both. */
const TERRITORY_BOOK = sql`c.deleted_at is null and c.status = 'active' and c.kind in ('customer', 'lead')`;

export type TerritoryPerson = {
  id: string;
  name: string;
  initials: string;
  customers: number;
  leads: number;
  /** No field GPS fix — an address-only geocode does not count. */
  unpinned: number;
  outstandingPaise: number;
  cityCount: number;
  /** The cities with the most of this person's book, biggest first. */
  topCities: string[];
};

/**
 * Everybody holding a seat, and the book they hold in it.
 *
 * Field sales lists every active Salesman App holder, a book of none
 * included — a salesman with nothing named against him opens his handset on
 * an empty book, and that has to be visible here rather than absent.
 */
export async function territorySeatPeople(seat: TerritorySeat): Promise<TerritoryPerson[]> {
  const scope = await placeScope();
  const team = await managerScope();
  const col = sql.raw(seatColumn(seat));
  const inScope = mineByPlace(scope, "coalesce(c.sales_am_id, c.owner_id)", "c");
  const city = placeNameSql("c", "city", "city");
  const joinBook =
    seat === "field"
      ? sql`join app_access a on a.user_id = u.id and a.app = 'field'
            left join book b on b.uid = u.id`
      : sql`join book b on b.uid = u.id`;
  const onlyTeam = seat === "field" ? sql`and u.active ${onlyMine(team, "u.id")}` : sql``;

  return db.execute<TerritoryPerson>(sql`
    with book as (
      select ${col} as uid,
             count(*) filter (where c.kind = 'customer')::int as customers,
             count(*) filter (where c.kind = 'lead')::int as leads,
             count(*) filter (where c.gps_lat is null or c.gps_lng is null)::int as unpinned,
             coalesce(sum(c.outstanding) filter (where c.kind = 'customer'), 0)::bigint as outstanding
        from customers c
       where ${TERRITORY_BOOK} and ${col} is not null ${inScope}
       group by 1
    ),
    by_city as (
      select uid, count(*)::int as city_count,
             (array_agg(city order by n desc, city))[1:6] as top_cities
        from (
          select ${col} as uid, ${city} as city, count(*) as n
            from customers c
           where ${TERRITORY_BOOK} and ${col} is not null ${inScope}
           group by 1, 2
        ) x
       where city is not null and city <> ''
       group by uid
    )
    select u.id, u.name, u.initials,
           coalesce(b.customers, 0) as customers,
           coalesce(b.leads, 0) as leads,
           coalesce(b.unpinned, 0) as unpinned,
           coalesce(b.outstanding, 0) as "outstandingPaise",
           coalesce(bc.city_count, 0) as "cityCount",
           coalesce(bc.top_cities, '{}') as "topCities"
      from users u
      ${joinBook}
      left join by_city bc on bc.uid = u.id
     where true ${onlyTeam}
     order by coalesce(b.customers, 0) + coalesce(b.leads, 0) desc, u.name asc
  `) as unknown as TerritoryPerson[];
}

export type TerritoryCity = {
  state: string | null;
  city: string | null;
  customers: number;
  leads: number;
  unpinned: number;
  outstandingPaise: number;
  /** Who holds this city's accounts in the chosen seat, most accounts first. */
  holders: string[];
  /** Accounts here nobody holds in the chosen seat. */
  unassigned: number;
};

/**
 * The same book as `territorySeatPeople`, cut by place instead of by person —
 * "who covers Nagpur" rather than "where does Priya work".
 */
export async function territoryCities(
  seat: TerritorySeat,
  person: string | null,
): Promise<TerritoryCity[]> {
  const scope = await placeScope();
  const col = sql.raw(seatColumn(seat));
  return db.execute<TerritoryCity>(sql`
    with rows as (
      select ${placeNameSql("c", "state", "region")} as state,
             ${placeNameSql("c", "city", "city")} as city,
             c.kind, c.outstanding,
             (c.gps_lat is null or c.gps_lng is null) as unpinned,
             ${col} as uid
        from customers c
       where ${TERRITORY_BOOK}
         ${seatPersonClause(seat, person)}
         ${mineByPlace(scope, "coalesce(c.sales_am_id, c.owner_id)", "c")}
    ),
    holders as (
      select state, city, array_agg(name order by n desc, name) as names
        from (
          select r.state, r.city, u.name, count(*) as n
            from rows r join users u on u.id = r.uid
           group by r.state, r.city, u.name
        ) x
       group by state, city
    )
    select r.state, r.city,
           count(*) filter (where r.kind = 'customer')::int as customers,
           count(*) filter (where r.kind = 'lead')::int as leads,
           count(*) filter (where r.unpinned)::int as unpinned,
           coalesce(sum(r.outstanding) filter (where r.kind = 'customer'), 0)::bigint as "outstandingPaise",
           count(*) filter (where r.uid is null)::int as unassigned,
           coalesce(h.names, '{}') as holders
      from rows r
      left join holders h on h.state is not distinct from r.state and h.city is not distinct from r.city
     group by r.state, r.city, h.names
     order by count(*) desc, r.city asc nulls last
     limit 1000
  `) as unknown as TerritoryCity[];
}

export type TerritoryTotals = {
  customers: number;
  leads: number;
  cities: number;
  unpinned: number;
  /** Accounts nobody holds in the chosen seat. */
  unassigned: number;
};

/** The figures above the map, for the whole book or one person's part of it. */
export async function territoryTotals(
  seat: TerritorySeat,
  person: string | null,
): Promise<TerritoryTotals> {
  const scope = await placeScope();
  const col = sql.raw(seatColumn(seat));
  const [row] = (await db.execute<TerritoryTotals>(sql`
    select count(*) filter (where c.kind = 'customer')::int as customers,
           count(*) filter (where c.kind = 'lead')::int as leads,
           count(distinct ${placeNameSql("c", "city", "city")})::int as cities,
           count(*) filter (where c.gps_lat is null or c.gps_lng is null)::int as unpinned,
           count(*) filter (where ${col} is null)::int as unassigned
      from customers c
     where ${TERRITORY_BOOK}
       ${seatPersonClause(seat, person)}
       ${mineByPlace(scope, "coalesce(c.sales_am_id, c.owner_id)", "c")}
  `)) as unknown as TerritoryTotals[];
  return row ?? { customers: 0, leads: 0, cities: 0, unpinned: 0, unassigned: 0 };
}

export type PerformanceRow = {
  salesmanId: string;
  salesmanName: string;
  initials: string;
  visits: number;
  verifiedVisits: number;
  orders: number;
  orderValuePaise: number;
  collectedPaise: number;
  newCustomers: number;
  plannedStops: number;
  walkedStops: number;
  daysWorked: number;
};

/**
 * A month, per salesman.
 *
 * There is no target column and that is deliberate. `monthly_targets` is the
 * CRM's, set per telecaller, and nothing sets one for a field salesman — a
 * percentage against a target nobody set would be a number invented on this
 * screen. Achievement is shown as what actually happened, and the screen says
 * what is missing rather than filling it in.
 *
 * Order value is CAPTURED value: an MBOS order sits at pending approval, so
 * this is what the team sold, not what the business booked.
 */
export async function performance(from: string, to: string): Promise<PerformanceRow[]> {
  const scope = await managerScope();
  return db.execute<PerformanceRow>(sql`
    select u.id as "salesmanId", u.name as "salesmanName", u.initials,

           (select count(*)::int from mbos_visits v
             where v.salesman_id = u.id
               and (v.check_in_at ${IST_DAY})::date between ${from}::date and ${to}::date) as "visits",
           (select count(*)::int from mbos_visits v
             where v.salesman_id = u.id and v.verified
               and (v.check_in_at ${IST_DAY})::date between ${from}::date and ${to}::date) as "verifiedVisits",

           (select count(*)::int from orders o
             where o.created_by_id = u.id and o.source = 'mbos'
               and (o.ordered_at ${IST_DAY})::date between ${from}::date and ${to}::date) as "orders",
           (select coalesce(sum(o.total_amount), 0)::bigint from orders o
             where o.created_by_id = u.id and o.source = 'mbos'
               and (o.ordered_at ${IST_DAY})::date between ${from}::date and ${to}::date) as "orderValuePaise",

           (select coalesce(sum(r.amount), 0)::bigint from payment_receipts r
             where r.reported_by_id = u.id and r.source = 'mbos'
               and r.received_at between ${from}::date and ${to}::date
               and r.status <> 'rejected') as "collectedPaise",

           (select count(*)::int from customers c
             where coalesce(c.sales_am_id, c.owner_id) = u.id
               and c.customer_since between ${from}::date and ${to}::date) as "newCustomers",

           (select count(*)::int from mbos_journey_stops s
              join mbos_journey_plans p on p.id = s.plan_id
             where p.user_id = u.id
               and p.plan_date between ${from}::date and ${to}::date) as "plannedStops",
           (select count(*)::int from mbos_journey_stops s
              join mbos_journey_plans p on p.id = s.plan_id
             where p.user_id = u.id and s.status = 'visited'
               and p.plan_date between ${from}::date and ${to}::date) as "walkedStops",

           (select count(*)::int from mbos_attendance_days d
             where d.user_id = u.id and d.check_in_at is not null
               and d.day between ${from}::date and ${to}::date) as "daysWorked"

      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
     where u.active ${onlyMine(scope, "u.id")}
     order by u.name asc
  `) as unknown as PerformanceRow[];
}

export type LoginRow = {
  salesmanId: string;
  salesmanName: string;
  initials: string;
  active: boolean;
  deviceId: string | null;
  model: string | null;
  platform: string | null;
  appVersion: string | null;
  boundAt: Date | null;
  lastSeenAt: Date | null;
  deviceActive: boolean | null;
  releasedAt: Date | null;
  releaseReason: string | null;
  hasPushToken: boolean | null;
  lastLoginAt: Date | null;
};

/**
 * Which handset each salesman signed in on.
 *
 * The design shows a login LOG — every attempt, its device, where from, and
 * what failed. MahekOne records none of that: there is no failed-attempt table
 * and no location on a sign-in, and the Admin Console deleted its own version
 * of this screen rather than render a fixture. What exists is the device
 * binding — one handset per person, when it was bound, when it last spoke —
 * and that is what this shows.
 */
export async function deviceBindings(): Promise<LoginRow[]> {
  const scope = await managerScope();
  return db.execute<LoginRow>(sql`
    select u.id as "salesmanId", u.name as "salesmanName", u.initials, u.active,
           d.device_id as "deviceId", d.model, d.platform, d.app_version as "appVersion",
           d.bound_at as "boundAt", d.last_seen_at as "lastSeenAt",
           d.active as "deviceActive",
           d.released_at as "releasedAt", d.release_reason as "releaseReason",
           (d.push_token is not null) as "hasPushToken",
           u.last_login_at as "lastLoginAt"
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join mbos_devices d on d.user_id = u.id
     where true ${onlyMine(scope, "u.id")}
     order by d.last_seen_at desc nulls last, u.name asc
     limit 200
  `) as unknown as LoginRow[];
}

export type SyncHealthRow = {
  salesmanId: string;
  salesmanName: string;
  initials: string;
  active: boolean;
  deviceId: string | null;
  model: string | null;
  platform: string | null;
  lastSeenAt: Date | null;
  rejected7d: number;
  conflicted7d: number;
  unresolvedConflicts: number;
  /** Records on the phone not yet with us, as its last report counted them. Null: this build does not say. */
  outboxUnsent: number | null;
  /** When the oldest of them was saved, on our clock. Null when nothing waits. */
  outboxOldestAt: Date | null;
  /** How many of them the phone has stopped trying on its own (older builds). */
  outboxStuck: number | null;
  /** When that count was true. */
  outboxAt: Date | null;
  /** The last batch the native courier delivered with the app shut. */
  outboxCourierAt: Date | null;
};

/**
 * Whose handset is actually reaching the office — and what is still on it.
 *
 * What the server SAW: when a handset last spoke, and what it refused or
 * found in conflict. And, since the handset reports it (Dec 2026), what it
 * has NOT seen: how many records are still in the phone's outbox and how old
 * the oldest is, as of the phone's last report. A count from a phone that has
 * since gone quiet is still drawn — with its age — because a pocket holding
 * an order is the one thing this screen most needs to say.
 */
export async function syncHealth(): Promise<SyncHealthRow[]> {
  const scope = await managerScope();
  const rows = (await db.execute<SyncHealthRow>(sql`
    select u.id as "salesmanId", u.name as "salesmanName", u.initials, u.active,
           d.device_id as "deviceId", d.model, d.platform, d.last_seen_at as "lastSeenAt",
           coalesce(r.rejected, 0)::int as "rejected7d",
           coalesce(r.conflicted, 0)::int as "conflicted7d",
           coalesce(c.unresolved, 0)::int as "unresolvedConflicts",
           d.outbox_unsent as "outboxUnsent", d.outbox_oldest_at as "outboxOldestAt",
           d.outbox_stuck as "outboxStuck", d.outbox_at as "outboxAt",
           d.outbox_courier_at as "outboxCourierAt"
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join mbos_devices d on d.user_id = u.id and d.active
      left join (
        select user_id,
               count(*) filter (where result_json ->> 'status' = 'rejected') as rejected,
               count(*) filter (where result_json ->> 'status' = 'conflict') as conflicted
          from mbos_sync_receipts
         where created_at > now() - interval '7 days'
         group by user_id
      ) r on r.user_id = u.id
      left join (
        select created_by_id, count(*) as unresolved
          from mbos_conflicts
         where flagged_for_review and reviewed_at is null
         group by created_by_id
      ) c on c.created_by_id = u.id
     where true ${onlyMine(scope, "u.id")}
     order by (case when d.last_seen_at is null then 0 else 1 end) asc,
              d.last_seen_at asc nulls first,
              (coalesce(r.rejected, 0) + coalesce(c.unresolved, 0)) desc,
              u.name asc
     limit 300
  `)) as unknown as SyncHealthRow[];
  /* See the comment in `trackForDay`: a raw `db.execute` returns a timestamp
     as a string, whatever this row type says. */
  const at = (v: Date | string | null) => (v ? new Date(v) : null);
  return rows.map((r) => ({
    ...r,
    lastSeenAt: at(r.lastSeenAt),
    outboxOldestAt: at(r.outboxOldestAt),
    outboxAt: at(r.outboxAt),
    outboxCourierAt: at(r.outboxCourierAt),
  }));
}

export type AuditRow = {
  id: string;
  at: Date;
  actorName: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  afterState: unknown;
};

/**
 * How many rows one read of the field audit may carry.
 *
 * Named so the screen can say what it is a slice of. The trail drew two hundred
 * rows with no count and no sentence anywhere on it, which on a console a year
 * old is a log that silently stops at whatever the cap happens to be — and an
 * audit trail that quietly ends is the one kind of screen where being wrong
 * costs the most.
 */
export const FIELD_AUDIT_LIMIT = 200;

/** Which rows this log is made of, said once, for the list and the count. */
const FIELD_AUDIT_WHERE = sql`l.action like 'mbos.%'
        or l.entity_type in ('mbos_approval', 'mbos_journey_plan')`;

/** Every decision made in this console, with a name against it. */
export async function fieldAudit(limit = FIELD_AUDIT_LIMIT): Promise<AuditRow[]> {
  return db.execute<AuditRow>(sql`
    select l.id, l.at, u.name as "actorName",
           l.action, l.entity_type as "entityType", l.entity_id as "entityId",
           l.after_state as "afterState"
      from audit_log l
      left join users u on u.id = l.actor_id
     where ${FIELD_AUDIT_WHERE}
     order by l.at desc
     limit ${limit}
  `) as unknown as AuditRow[];
}

/**
 * How many decisions there are, from SQL rather than from what arrived.
 *
 * `rows.length` can only ever report the cap back to itself, which is the whole
 * reason this is a second read: the sentence on the screen has to be able to
 * say two hundred of nine thousand, and a length cannot.
 */
export async function fieldAuditCount(): Promise<number> {
  const [row] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from audit_log l where ${FIELD_AUDIT_WHERE}
  `);
  return Number(row?.n ?? 0);
}

/* ═════════════════════════════════════════════════════════════ enablement */

export type DocumentRow = {
  id: string;
  title: string;
  category: string;
  attachmentId: string | null;
  filename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  visibleToRoles: string[];
  /** The people it is tagged to, as user ids. Empty is everybody in the field. */
  visibleToUserIds: string[];
  /**
   * The same people with their names, in name order — read here rather than
   * looked up in the picker's roster, because somebody tagged and since taken
   * off the field must still be NAMED on the screen that can untag them.
   */
  tagged: { id: string; name: string; initials: string; inField: boolean }[];
  customerName: string | null;
  /** True for a document HR published from HRMS; it lives in the same table. */
  fromHrms: boolean;
  active: boolean;
  createdByName: string | null;
  createdAt: Date;
  updatedByName: string | null;
  updatedAt: Date;
};

/** The library a handset can open, with who each document is for. */
export async function documents(): Promise<DocumentRow[]> {
  return db.execute<DocumentRow>(sql`
    select d.id, d.title, d.category::text as category,
           d.attachment_id as "attachmentId",
           a.filename, a.content_type as "contentType", a.size_bytes as "sizeBytes",
           d.visible_to_roles as "visibleToRoles",
           d.visible_to_user_ids as "visibleToUserIds",
           coalesce((
             select json_agg(json_build_object(
                      'id', u.id, 'name', u.name, 'initials', u.initials,
                      'inField', exists (select 1 from app_access x
                                          where x.user_id = u.id and x.app = 'field')
                    ) order by u.name)
               from users u
              where d.visible_to_user_ids ? u.id
           ), '[]'::json) as "tagged",
           c.name as "customerName",
           (d.audience is not null) as "fromHrms",
           d.active,
           cu.name as "createdByName", d.server_created_at as "createdAt",
           uu.name as "updatedByName", d.updated_at as "updatedAt"
      from mbos_documents d
      left join attachments a on a.id = d.attachment_id
      left join customers c on c.id = d.customer_id
      left join users cu on cu.id = d.created_by_id
      left join users uu on uu.id = d.updated_by_id
     order by d.active desc, d.updated_at desc
     limit 200
  `) as unknown as DocumentRow[];
}

export type DocumentPerson = {
  id: string;
  name: string;
  initials: string;
  /** Where he works — the cities and beats allocated to him — to tell two Rahuls apart. */
  places: string | null;
};

/**
 * Who a document can be tagged to: everybody holding the field app, signed-in
 * accounts only. The same definition `fieldTeam` uses — it is what MBOS sign-in
 * checks — and NOT narrowed by `managerScope`: the library is the company's,
 * publishing it is not narrowed either, and a regional manager editing a
 * document tagged to somebody outside his region must not silently drop him on
 * save because the picker could not show him.
 */
export async function documentPeople(): Promise<DocumentPerson[]> {
  return db.execute<DocumentPerson>(sql`
    select u.id, u.name, u.initials,
           (select string_agg(distinct t.region, ', ')
              from mbos_user_territories t
             where t.user_id = u.id and t.kind <> 'region') as places
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
     where u.active
     order by u.name asc
  `) as unknown as DocumentPerson[];
}

export type CourseRow = {
  id: string;
  title: string;
  category: string | null;
  durationMinutes: number | null;
  mandatory: boolean;
  dueDate: string | null;
  active: boolean;
  /** How many of the field team have finished it, out of how many there are. */
  completed: number;
  started: number;
  team: number;
};

/** Training a salesman is expected to have done, and who has done it. */
export async function courses(): Promise<CourseRow[]> {
  return db.execute<CourseRow>(sql`
    select k.id, k.title, k.category, k.duration_minutes as "durationMinutes",
           k.mandatory, k.due_date::text as "dueDate", k.active,
           (select count(*)::int from mbos_course_progress p
              join app_access a on a.user_id = p.user_id and a.app = 'field'
             where p.course_id = k.id and p.completed_at is not null) as "completed",
           (select count(*)::int from mbos_course_progress p
              join app_access a on a.user_id = p.user_id and a.app = 'field'
             where p.course_id = k.id and p.started_at is not null) as "started",
           (select count(*)::int from users u
              join app_access a on a.user_id = u.id and a.app = 'field'
             where u.active) as "team"
      from mbos_courses k
     order by k.active desc, k.mandatory desc, k.due_date asc nulls last
     limit 200
  `) as unknown as CourseRow[];
}

export type HolidayRow = {
  id: string;
  onDate: string;
  name: string;
  scope: string | null;
  createdAt: Date;
};

/** The days nobody is expected to work. */
export async function holidays(fromYear: number): Promise<HolidayRow[]> {
  return db.execute<HolidayRow>(sql`
    select h.id, h.on_date::text as "onDate", h.name, h.scope,
           h.created_at as "createdAt"
      from mbos_holidays h
     where extract(year from h.on_date) >= ${fromYear}
     order by h.on_date asc
     limit 200
  `) as unknown as HolidayRow[];
}

/* ════════════════════════════════════════════════════════════════ journeys */

export type PlanStop = {
  id: string;
  customerId: string;
  customerName: string;
  area: string | null;
  beat: string | null;
  sequence: number;
  plannedAt: Date | null;
  status: string;
  skipReason: string | null;
  hasGps: boolean;
  gpsLat: number | null;
  gpsLng: number | null;
  outstandingPaise: number;
  lastVisitDate: string | null;
  /** Where the shop is, for a day drawer listing a route. */
  city: string | null;
  kind: string;
  thirdParty: boolean;
  /**
   * THE VISIT THAT ANSWERED THIS STOP, where one did.
   *
   * `mbos_visits.journey_plan_stop_id` is the link, and the newest visit wins
   * where a shop was walked into twice. Null on a stop nobody visited — which
   * is the whole of "allocated against visited", read off one row.
   */
  visitId: string | null;
  visitCheckInAt: Date | null;
  visitOutcome: string | null;
  visitDurationSeconds: number | null;
  visitVerified: boolean | null;
  visitOrderValuePaise: number;
};

export type JourneyPlan = {
  id: string;
  userId: string;
  userName: string;
  planDate: string;
  beat: string | null;
  area: string | null;
  status: string;
  startedAt: Date | null;
  completedAt: Date | null;
  /* ---- the negotiation ---- */
  dayState: "proposed" | "refused" | "agreed" | "planned";
  /** The PRIMARY city — the one every handset filters its shop list by. */
  city: string | null;
  /**
   * EVERY city the day names, primary first: [city] for a day with one, [] for a
   * day with none. Derived on read from the primary city and the additive
   * cities column, so a row that predates it reads exactly as before.
   */
  cities: string[];
  refusalReason: string | null;
  counterCity: string | null;
  proposedAt: Date | null;
  respondedAt: Date | null;
  /** True where he started the day himself rather than answering the office. */
  selfPlanned: boolean;
  /** Who in the office proposed it. Null on a self-planned day. */
  proposedByName: string | null;
  notes: string | null;
  estimatedTravelMinutes: number | null;
  stops: PlanStop[];
  /** The office created every stop on it — see `arrangedByOffice`. */
  officeArranged: boolean;
  /** The stops' cities, most shops first — where a day with no agreed city is. */
  shopCities: string[];
};

/** Every plan for a day, with its stops. */
export async function journeyPlansFor(day: string): Promise<JourneyPlan[]> {
  return journeyPlansBetween(day, day);
}

/**
 * Every plan in a window, with its stops.
 *
 * A window rather than a day because a beat plan is a CYCLE — a manager lays
 * out a fortnight or a month at a time, Monday on one beat and Tuesday on the
 * next — and asking the database once per day for thirty days is thirty round
 * trips to draw one screen. Two queries, whatever the length.
 *
 * `userId` narrows it to one salesman; without it the window covers everybody,
 * which is what the "who has nothing planned" strip reads.
 */
export async function journeyPlansBetween(
  fromDay: string,
  toDay: string,
  userId?: string,
): Promise<JourneyPlan[]> {
  const scope = await managerScope();
  const who = userId ? sql`and p.user_id = ${userId}` : sql``;

  const plans = (await db.execute<Omit<JourneyPlan, "stops" | "shopCities" | "cities" | "officeArranged"> & { cities: string[] | null }>(sql`
    select p.id, p.user_id as "userId", u.name as "userName",
           p.plan_date::text as "planDate", p.beat, p.area,
           p.status::text as status,
           p.started_at as "startedAt", p.completed_at as "completedAt",
           p.day_state::text as "dayState", p.city, p.cities,
           p.refusal_reason as "refusalReason", p.counter_city as "counterCity",
           p.proposed_at as "proposedAt", p.responded_at as "respondedAt",
           p.self_planned as "selfPlanned", pb.name as "proposedByName",
           p.notes, p.estimated_travel_minutes as "estimatedTravelMinutes"
      from mbos_journey_plans p
      join users u on u.id = p.user_id
      left join users pb on pb.id = p.proposed_by_id
     where p.plan_date between ${fromDay}::date and ${toDay}::date ${who}
       ${onlyMine(scope, "p.user_id")}
     order by p.plan_date asc, u.name asc
  `)) as unknown as Array<Omit<JourneyPlan, "stops" | "shopCities" | "cities" | "officeArranged"> & { cities: string[] | null }>;

  if (!plans.length) return [];

  const stops = (await db.execute<PlanStop & { planId: string; createdById: string | null }>(sql`
    select s.id, s.plan_id as "planId", s.customer_id as "customerId",
           s.created_by_id as "createdById",
           c.name as "customerName", c.area, c.beat,
           s.sequence, s.planned_at as "plannedAt",
           s.status::text as status, s.skip_reason as "skipReason",
           (c.gps_lat is not null and c.gps_lng is not null) as "hasGps",
           c.gps_lat as "gpsLat", c.gps_lng as "gpsLng",
           coalesce(c.outstanding, 0) as "outstandingPaise",
           c.last_visit_date::text as "lastVisitDate",
           ${placeNameSql("c", "city", "city")} as city,
           c.kind::text as kind, c.third_party as "thirdParty",
           v.id as "visitId", v.check_in_at as "visitCheckInAt",
           v.outcome::text as "visitOutcome",
           v.duration_seconds as "visitDurationSeconds",
           v.verified as "visitVerified",
           coalesce((select o.total_amount from orders o where o.id = v.linked_order_id), 0)
             as "visitOrderValuePaise"
      from mbos_journey_stops s
      join mbos_journey_plans p on p.id = s.plan_id
      join customers c on c.id = s.customer_id
      left join lateral (
        select v.* from mbos_visits v
         where v.journey_plan_stop_id = s.id
         order by v.check_in_at desc nulls last
         limit 1
      ) v on true
     where p.plan_date between ${fromDay}::date and ${toDay}::date ${who}
       ${onlyMine(scope, "p.user_id")}
     order by p.plan_date asc, s.sequence asc
  `)) as unknown as Array<PlanStop & { planId: string; createdById: string | null }>;

  return plans.map((p) => {
    const own = stops.filter((s) => s.planId === p.id);
    return {
      ...p,
      cities: planCityList(p),
      stops: own,
      officeArranged: arrangedByOffice(own, p.userId),
      shopCities: rankShopCities(own.map((s) => s.city)),
    };
  });
}

/**
 * Active salesmen with nothing planned for a day.
 *
 * The badge that matters most on this app, and the one nobody would think to
 * look for: an empty plan is not an error anywhere, it is simply a salesman
 * who opens his handset tomorrow morning to a blank route and decides for
 * himself where to go. Counted for TOMORROW by default, because a plan made
 * on the day is a plan somebody has already worked around.
 */
export async function unplannedCount(day: string): Promise<number> {
  const scope = await managerScope();
  const rows = await db.execute<{ n: number }>(sql`
    select count(*)::int as n
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
     where u.active ${onlyMine(scope, "u.id")}
       and not exists (
         select 1 from mbos_journey_plans p
          where p.user_id = u.id and p.plan_date = ${day}::date
       )
  `);
  return Number(rows[0]?.n ?? 0);
}

/** One person's plan for one day, or null where none has been made. */
export async function planFor(
  userId: string,
  day: string,
): Promise<JourneyPlan | null> {
  const plans = await journeyPlansFor(day);
  return plans.find((p) => p.userId === userId) ?? null;
}

/* ════════════════════════════════════════════════════════════ the field book */

export type BookCustomer = {
  id: string;
  name: string;
  city: string;
  area: string | null;
  beat: string | null;
  phone: string;
  salesmanId: string | null;
  salesmanName: string | null;
  hasGps: boolean;
  /**
   * `customer` or `lead`, and `thirdParty` beside it.
   *
   * A salesman's day is a mix: shops we invoice, shops a distributor invoices,
   * and shops that have never bought anything. All three are doors he walks
   * through and all three belong on a journey — the picker used to offer only
   * `kind = 'customer'`, so a day could not include a lead he was working or a
   * third-party shop he services for a distributor. What the two fields are
   * FOR here is the label on the chip: three different calls to make, and a
   * manager arranging a day should be able to tell them apart.
   */
  kind: string;
  thirdParty: boolean;
  outstandingPaise: number;
  creditLimitPaise: number | null;
  creditBlocked: boolean;
  healthScore: number | null;
  /** The retention band. See `withHealthBand` — one definition, filled in JS. */
  healthBand: HealthBand | null;
  cycleDays: number | null;
  lastVisitDate: string | null;
  lastOrderDate: string | null;
};

/**
 * The book, by salesman.
 *
 * Whose book a customer is in is `ASSIGNED_TO_SQL` — the sales account manager,
 * falling back to the owner — and not the owner alone. Reading `owner_id` here
 * would drop every customer whose sales AM has been set, which is most of them
 * on any database that has been through a sheet sync.
 */
export async function fieldBook(filter?: {
  salesmanId?: string;
  beat?: string;
  /** Only shops with no coordinates — the gap that breaks route optimisation. */
  missingGpsOnly?: boolean;
  search?: string;
}): Promise<BookCustomer[]> {
  const salesman = filter?.salesmanId
    ? sql`and coalesce(c.sales_am_id, c.owner_id) = ${filter.salesmanId}`
    : sql``;
  const beat = filter?.beat ? sql`and c.beat = ${filter.beat}` : sql``;
  const gps = filter?.missingGpsOnly
    ? sql`and (c.gps_lat is null or c.gps_lng is null)`
    : sql``;
  const scope = await managerScope();
  const search = filter?.search
    ? sql`and (c.name ilike ${"%" + filter.search + "%"}
            or c.phone like ${"%" + filter.search + "%"}
            or c.city ilike ${"%" + filter.search + "%"}
            or coalesce(c.area, '') ilike ${"%" + filter.search + "%"})`
    : sql``;

  const rows = (await db.execute<BookCustomer>(sql`
    select c.id, c.name,
           ${placeNameSql("c", "city", "city")} as city,
           ${placeNameSql("c", "area", "area")} as area,
           c.beat, c.phone,
           coalesce(c.sales_am_id, c.owner_id) as "salesmanId",
           u.name as "salesmanName",
           (c.gps_lat is not null and c.gps_lng is not null) as "hasGps",
           c.kind, c.third_party as "thirdParty",
           coalesce(c.outstanding, 0) as "outstandingPaise",
           c.credit_limit_paise as "creditLimitPaise",
           c.credit_blocked as "creditBlocked",
           c.health_score as "healthScore",
           -- the two facts the band is derived from, so it can be filled in JS
           c.cycle_days as "cycleDays",
           c.last_visit_date::text as "lastVisitDate",
           c.last_order_date::text as "lastOrderDate"
      from customers c
      left join users u on u.id = coalesce(c.sales_am_id, c.owner_id)
     /* LEADS AND THIRD-PARTY SHOPS TOO. This read kind = 'customer', which
        is the account we invoice — so a salesman could not be sent to a lead
        he is working, nor to a shop he services on a distributor's behalf,
        which between them are most of what he actually walks to. Third party
        was never excluded by name; it is a MARK on a customer rather than a
        kind, and it came through already. The lead is what was missing. */
     where c.status = 'active' and c.kind in ('customer', 'lead') and c.deleted_at is null
       ${onlyMine(scope, "coalesce(c.sales_am_id, c.owner_id)")}
       ${salesman} ${beat} ${gps} ${search}
     order by c.name asc
     limit 500
  `)) as unknown as BookCustomer[];

  const { getConfig } = await import("../config/store");
  const [config, day] = await Promise.all([getConfig(), today()]);
  /* The same one definition the leads list and the handset payload use. A
     manager arranging somebody's day should be able to see which of these
     shops has gone quiet without opening each one. */
  return rows.map((r) => ({
    ...r,
    /* No buying cycle, score or band for a third-party shop. */
    ...(r.thirdParty ? { cycleDays: null, healthScore: null } : {}),
    healthBand:
      bandFor(
        {
          lastOrderDate: (r.lastOrderDate as BusinessDate | null) ?? null,
          cycleDays: Number(r.cycleDays ?? 0),
          thirdParty: r.thirdParty,
        },
        day,
        config,
      )?.band ?? null,
  }));
}

/** The beats somebody has actually written down, for the filter. */
export async function beats(): Promise<string[]> {
  const rows = await db.execute<{ beat: string }>(sql`
    select distinct c.beat from customers c
     where c.beat is not null and c.beat <> '' and c.status = 'active'
     order by c.beat asc
  `);
  return rows.map((r) => r.beat);
}

/* ═══════════════════════════════════════════════════════════ the shop map */

export type ShopPin = {
  id: string;
  /** The resolver's cached display word; null until computed. */
  statusWord?: string | null;
  name: string;
  city: string;
  area: string | null;
  beat: string | null;
  lat: number;
  lng: number;
  /**
   * The mark that a shop is delivered to and billed to somebody else.
   *
   * `kind` below and this are the two columns `lib/account-types.ts` decides
   * the WORD from — the mark wins over the kind — and they travel together
   * for that reason rather than a colour expression on a map re-deriving a
   * rule that lives in one place.
   */
  thirdParty: boolean;
  /**
   * True where the pin was looked up from an address rather than captured by
   * standing in the shop.
   *
   * It is on the row rather than derived on the map because the difference is
   * real and often large: an Indian address outside a metro geocodes to the
   * locality centre, which can be several hundred metres from the door.
   * Drawing it identically to a field fix would present a guess as a
   * measurement on the screen a territory is planned from.
   */
  approximate: boolean;
  /**
   * `customer` or `lead` — and it had to become a field the moment the map
   * stopped refusing leads.
   *
   * A lead here is a shop somebody has stood outside and pinned; it is simply
   * one that has never ordered. Drawing the two identically would tell a
   * manager he has coverage he does not have, and leaving leads off the map
   * entirely — which is what this did — hid 2,748 of the 4,115 pinned active
   * shops on the real book. Most field-collected pins ARE leads, so the map
   * was at its emptiest exactly where the team had done the most work.
   */
  kind: "customer" | "lead";
  /**
   * `active`, `inactive` or `deactivated`.
   *
   * The map used to draw only active shops, which is defensible on a planning
   * screen and indefensible as a silent omission: 815 pinned shops simply were
   * not there, and the screen said nothing. A closed shop is still a real
   * address the team has stood outside, and a manager working out whether a
   * town is covered needs to know one is there and shut — not to be shown a
   * blank. It is drawn differently rather than left out.
   */
  status: string;
  salesmanId: string | null;
  salesmanName: string | null;
};

/**
 * Every active account with a coordinate. Unpaged, unlike `fieldBook` —
 * this feeds one map layer rather than a table somebody scrolls, and the
 * whole book is a few thousand points, one GeoJSON payload rather than
 * something worth paginating.
 *
 * **LEADS ARE IN IT, and they were not.** `kind = 'customer'` was in the
 * where clause, so a lead carrying a perfectly good field-captured pin was
 * drawn on no map in MahekOne — not Territory's, not the Live map's. A
 * prospect the team has already been to and pinned is exactly the shop a
 * manager is looking for when he asks what else is near a beat, and it was
 * the one category the maps could not show him. Which kind each row is
 * rides on the row now (`kind`, `thirdParty`), so the map colours them
 * apart rather than a second query fetching the leads separately and the
 * two disagreeing about who is in scope.
 *
 * **A CATCHMENT IS OPTIONAL AND IS NOT A SCOPE.** Territory reads the whole
 * book — that screen's question is where the book sits. The Live map asks a
 * narrower one, which is what a salesman is standing next to, so it passes
 * the team's own positions and a radius and gets the shops around them. It
 * can only ever REMOVE rows from what `managerScope` already allows, the
 * same relationship a handset's territory clause has to its two seats, and
 * for the same reason: the two look alike from a distance and only one of
 * them is the security boundary.
 *
 * The box is done in SQL and the CIRCLE in JavaScript. A bounding box is an
 * index-friendly comparison on two columns and a circle is not, and the
 * corners of a ten-kilometre box are four kilometres further out than its
 * edges — near enough to matter on a map somebody reads distances off.
 * `metresBetween` is the same function the check-in gate and the On-your-way
 * screen measure with, so one distance is never phrased two ways.
 */
export async function shopPins(options?: {
  /** One person in one seat, or nobody in it — the Territory filter. */
  seat?: { seat: TerritorySeat; person: string | null };
  near?: {
    /** Where the team is. An EMPTY list is not "everywhere" — see below. */
    centres: Array<{ lat: number; lng: number }>;
    radiusKm: number;
  };
}): Promise<ShopPin[]> {
  const near = options?.near;
  const scope = await placeScope();

  /*
   * NO CENTRES MEANS NOTHING, never the whole book.
   *
   * A caller that asked for a catchment and has none to give has nobody in
   * the field — and answering that with every shop in the country is the
   * dangerous reading of an absence, the same trap `territoryClause` names:
   * an absent narrowing and an empty one look alike in a type signature and
   * are opposite answers. Territory asks for no catchment at all, which is a
   * different thing and is how it still gets the book.
   */
  if (near && !near.centres.length) return [];

  const box = near
    ? (() => {
        const latPad = near.radiusKm / 111;
        /* Longitude degrees shrink towards the poles. Taken at the widest
           latitude in the set so the box can never be narrower than the
           circle it has to contain. */
        const widest = Math.max(...near.centres.map((c) => Math.abs(c.lat)));
        const lngPad = near.radiusKm / (111 * Math.max(Math.cos((widest * Math.PI) / 180), 0.1));
        return sql`and (${sql.join(
          near.centres.map(
            (c) => sql`(
              coalesce(c.gps_lat, c.geocoded_lat) between ${c.lat - latPad} and ${c.lat + latPad}
              and coalesce(c.gps_lng, c.geocoded_lng) between ${c.lng - lngPad} and ${c.lng + lngPad}
            )`,
          ),
          sql` or `,
        )})`;
      })()
    : sql``;

  const rows = (await db.execute<ShopPin>(sql`
    select c.id, c.name,
           ${placeNameSql("c", "city", "city")} as city,
           ${placeNameSql("c", "area", "area")} as area,
           c.beat,
           /* Both columns, because the WORD for an account is decided from
              the pair and lib/account-types.ts is the one place that
              decision lives — the mark wins over the kind. */
           c.kind, c.third_party as "thirdParty", c.status, c.status_word as "statusWord",
           /* The field pin first, then the looked-up one. 503 shops carry an
              address and no pin, and they were absent from this map entirely
              — a shop nobody can see is a shop nobody plans a day around. */
           coalesce(c.gps_lat, c.geocoded_lat) as lat,
           coalesce(c.gps_lng, c.geocoded_lng) as lng,
           /* WHICH KIND OF PIN THIS IS. A geocode is a locality centre often
              enough that drawing it identically to a fix taken in the doorway
              would present a guess as a measurement. The map draws it hollow,
              the same way a stale activity fix is drawn. */
           (c.gps_lat is null) as "approximate",
           c.kind, c.status,
           coalesce(c.sales_am_id, c.owner_id) as "salesmanId",
           u.name as "salesmanName"
      from customers c
      left join users u on u.id = coalesce(c.sales_am_id, c.owner_id)
     /* EVERY PINNED SHOP, and the filtering is done on the map where it can
        be seen and switched off. Leads and closed shops were excluded here,
        in SQL, where a manager had no way to find out they existed — 3,563 of
        the 4,930 pinned shops on the real book, absent with nothing saying so.
        A map that quietly omits three quarters of the pins is one somebody
        plans a day from and is wrong. */
     where coalesce(c.gps_lat, c.geocoded_lat) is not null
       and c.deleted_at is null
       and coalesce(c.gps_lng, c.geocoded_lng) is not null
       ${box}
       ${options?.seat ? seatPersonClause(options.seat.seat, options.seat.person) : sql``}
       ${mineByPlace(scope, "coalesce(c.sales_am_id, c.owner_id)", "c")}
  `)) as unknown as ShopPin[];

  if (!near) return rows;
  const radiusM = near.radiusKm * 1000;
  return rows.filter((r) =>
    near.centres.some((c) => metresBetween(c.lat, c.lng, Number(r.lat), Number(r.lng)) <= radiusM),
  );
}

export type ProspectPin = {
  id: string;
  name: string;
  territory: string | null;
  industryLabel: string | null;
  lat: number;
  lng: number;
  sourceAddedByName: string | null;
  sourceAddedAt: Date | null;
};

/**
 * Field-collected pins that never matched an existing customer — a shop the
 * team has found, not one MahekOne has a record of. `customerMatchStatus`
 * covers both `unmatched` and `ambiguous`: a held-for-review candidate is not
 * yet a confirmed shop either, and both are worth a manager seeing on the
 * map. Scoped by who pinned it, the same way every other list here narrows
 * by whose work it is.
 */
export async function prospectPins(): Promise<ProspectPin[]> {
  const scope = await managerScope();
  return db.execute<ProspectPin>(sql`
    select p.id, p.name, p.territory, p.industry_label as "industryLabel",
           p.lat, p.lng,
           p.source_added_by_name as "sourceAddedByName",
           p.source_added_at as "sourceAddedAt"
      from field_customer_pins p
     where p.customer_match_status in ('unmatched', 'ambiguous')
       and p.lat is not null and p.lng is not null
       ${onlyMine(scope, "p.added_by_user_id")}
  `) as unknown as ProspectPin[];
}

/* ═════════════════════════════════════════════════════════ the settings */

export type FieldSetting = {
  key: string;
  type: string;
  category: string;
  label: string;
  description: string;
  value: unknown;
  isDefault: boolean;
  min?: number;
  max?: number;
  options?: readonly string[];
  /** Structured settings where an empty box is an answer rather than a typo. */
  nullable?: boolean;
};

/** The section headings, in the order somebody would work through them. */
const SETTING_GROUPS: Array<{ category: string; label: string; blurb: string }> = [
  {
    category: "mbos-location",
    label: "Where somebody is",
    blurb:
      "The geofence and the accuracy a fix has to reach. None of these ever block a salesman — they decide what is flagged.",
  },
  {
    category: "mbos-attendance",
    label: "The working day",
    blurb:
      "What counts as a full day, a half day, and how far a check-in may be from base — including WHERE base is, which was the one number on this screen that had no box. Leave the coordinates empty and no check-in is measured against anything, which is better than measuring every one of them against a guess.",
  },
  {
    category: "mbos-route",
    label: "The order a day is walked in",
    blurb:
      "How the handset sorts today's stops, and what it reckons the day will take. The two speeds price the day in minutes and never change the order; the two below them bound the tidy-up pass, which is work a phone has to do on the spot. Nothing here decides which shops are on the list.",
  },
  {
    category: "mbos-orders",
    label: "Orders",
    blurb:
      "Minimum quantities and the values above which an order needs somebody to say yes.",
  },
  {
    category: "mbos-credit",
    label: "Credit",
    blurb: "How much room a customer has before an order needs approving.",
  },
  {
    category: "mbos-payments",
    label: "Money collected",
    blurb:
      "Cash-in-hand limits and how long somebody has to bank it. A deposit SLA is a personal liability with a clock on it.",
  },
  {
    category: "mbos-expenses",
    label: "Expenses",
    blurb:
      "The bill-photo threshold, and how far back a claim may be dated. What a claim is WORTH is not here and must not come back here — that is the published expense policy, which has versions and effective dates so an old claim keeps the rules it was made under.",
  },
  {
    category: "mbos-leave",
    label: "Leave",
    blurb: "Entitlements and how far ahead leave has to be asked for.",
  },
  {
    category: "mbos-tasks",
    label: "Tasks",
    blurb: "When a task escalates, and whether closing one needs a note.",
  },
  {
    category: "mbos-leads",
    label: "Leads",
    blurb: "When a lead goes stale, when it is archived, and when it escalates.",
  },
  {
    category: "mbos-health",
    label: "Customer health",
    blurb:
      "The seven components and their weights. Unsigned-off — these are a guess at what the business believes and the easiest thing here to change.",
  },
  {
    category: "mbos-sync",
    label: "Sync and the handset",
    blurb:
      "Batch sizes, the offline login window, and what the handset holds. Changing these changes how a phone behaves in a market with no signal.",
  },
  {
    category: "mbos-maps",
    label: "Maps on the handset",
    blurb:
      "What a salesman may save so the map still draws in a market with no signal. The closest zoom is the setting that decides the size — every step in is four times the download.",
  },
  {
    category: "mbos-devices",
    label: "Handsets",
    blurb:
      "Whether a field account may be signed in on more than one phone at a time. Read the setting before changing it — a second live handset is convenient on the Tuesday somebody's phone breaks and permanent afterwards.",
  },
];

/**
 * Every field threshold, grouped, with what it is set to now.
 *
 * Read from the registry rather than listed here, so a setting added to
 * `lib/config/registry.ts` under an `mbos-*` category appears on this screen
 * without anybody remembering to add it — the failure direction that shows up
 * immediately rather than the one that quietly hides a control.
 */
export async function fieldSettings(): Promise<
  Array<{ category: string; label: string; blurb: string; settings: FieldSetting[] }>
> {
  const { SETTINGS } = await import("../config/registry");
  const { getConfig } = await import("../config/store");
  const values = await getConfig();

  const all = SETTINGS.filter((s) => s.key.startsWith("mbos."));

  const groups = SETTING_GROUPS.map((g) => ({
    ...g,
    settings: all
      .filter((s) => s.category === g.category)
      .map((s) => {
        const value = (values as Record<string, unknown>)[s.key];
        return {
          key: s.key,
          type: s.type,
          category: s.category,
          label: s.label,
          description: s.description,
          value,
          isDefault: JSON.stringify(value) === JSON.stringify(s.default),
          min: "min" in s ? (s.min as number) : undefined,
          max: "max" in s ? (s.max as number) : undefined,
          options: "options" in s ? (s.options as readonly string[]) : undefined,
          nullable: "nullable" in s ? (s.nullable as boolean) : undefined,
        };
      }),
  })).filter((g) => g.settings.length > 0);

  /* Anything the groups above have not claimed still gets a home. A setting
   * that exists and appears on no screen is a setting nobody can change. */
  const claimed = new Set(groups.flatMap((g) => g.settings.map((s) => s.key)));
  const rest = all.filter((s) => !claimed.has(s.key));
  if (rest.length) {
    groups.push({
      category: "mbos-other",
      label: "Everything else",
      blurb: "Field settings that have not been given a section yet.",
      settings: rest.map((s) => ({
        key: s.key,
        type: s.type,
        category: s.category,
        label: s.label,
        description: s.description,
        value: (values as Record<string, unknown>)[s.key],
        isDefault:
          JSON.stringify((values as Record<string, unknown>)[s.key]) ===
          JSON.stringify(s.default),
        min: "min" in s ? (s.min as number) : undefined,
        max: "max" in s ? (s.max as number) : undefined,
        options: "options" in s ? (s.options as readonly string[]) : undefined,
        nullable: "nullable" in s ? (s.nullable as boolean) : undefined,
      })),
    });
  }

  return groups;
}

/* ═══════════════════════════════════════════════════ who covers what */

export type ManagerRow = {
  id: string;
  name: string;
  email: string;
  role: string;
  active: boolean;
  regions: string[];
};

/**
 * Everybody who holds the Sales Dashboard, and the patch each covers.
 *
 * No regions means national, and the screen says so in words rather than
 * leaving an empty cell — an empty cell reads as "not set up yet" when it
 * actually means "sees everything".
 */
export async function managers(): Promise<ManagerRow[]> {
  return db.execute<ManagerRow>(sql`
    select u.id, u.name, u.email, u.role::text as role, u.active,
           coalesce(
             -- REGIONS ONLY, and from the renamed table. It also holds a
             -- salesman's working cities now, and listing one of those as a
             -- manager's patch would show "Nagpur" as somewhere they oversee.
             (select array_agg(t.region order by t.region)
                from mbos_user_territories t
               where t.user_id = u.id and t.kind = 'region'),
             '{}'
           ) as regions
      from users u
      join app_access a on a.user_id = u.id and a.app = 'sales'
     order by u.active desc, u.name asc
  `) as unknown as ManagerRow[];
}

/**
 * The regions the customer book actually names.
 *
 * Read from `customers.territory_region` rather than a list of its own: a
 * region is whatever the book says it is, and a second list would offer this
 * screen regions nobody's shops are in.
 */
export async function knownRegions(): Promise<string[]> {
  /* The SAME expression the filter matches on — see `TERRITORY_REGION_SQL`.
     Read straight off `territory_region` this came back EMPTY on the real book,
     so the patch dialog offered no chips and no manager's patch could ever be
     set; and a row inserted by hand would have matched nothing and blanked that
     manager's console. A chip list and a filter that read different columns is
     how a screen offers a place no book is in. */
  const rows = await db.execute<{ region: string }>(sql`
    select distinct ${sql.raw(qualify(TERRITORY_REGION_SQL, "c"))} as region
      from customers c
     where ${sql.raw(qualify(TERRITORY_REGION_SQL, "c"))} is not null
     order by 1
  `);

  /* ONE CHIP PER PLACE, however the sheet spelled it.
     
     The book holds 24 distinct strings for about 20 places — Gujrat 97 beside
     Gujarat 31, Chhattisgadh 14 beside Chhattisgarh 19, TAMIL NADU beside
     Tamilnadu. Offered raw, each spelling was its own chip and its own
     territory: allocating "Gujarat" gave somebody 31 customers and silently
     withheld 97, which is worse than an empty result because the screen looks
     like it worked.
     
     `canonicalState` is the same fold `territoryClause` matches on, so a chip
     and the filter behind it cannot disagree about which customers a place
     has. A spelling this file has not been taught is kept as typed rather than
     guessed into a neighbour — a state nobody listed is likelier than a typo,
     and folding it on a string edit would move customers between
     territories. */
  const seen = new Map<string, string>();
  for (const r of rows) {
    const name = canonicalState(r.region);
    if (name && !seen.has(stateKey(name))) seen.set(stateKey(name), name);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * THE PLACES A SALESMAN CAN BE GIVEN, as the tree they form — state, then
 * district, then town.
 *
 * Districts and towns come from the reviewed location tree (`places`, and the
 * `resolved_*_id` columns every shop carries), which is what every list of
 * shops in MahekOne already narrows by. They used to come from
 * `customers.city`, which is whatever the sheet typed: 1,165 spellings of a few
 * hundred places, a third of them whole postal addresses ("06, MAHADEV TOWERS
 * CO-OP HSG SOC, LTD, LBS MARG, HARINIWAS CIRCLE, Thane, Maharashtra, 400602")
 * offered as cities. Grouping them under a state made that list reachable; it
 * could never make it clean, and a district is how Mahek actually divides the
 * country.
 *
 * THE STATE'S OWN COUNT IS STILL THE TYPED STATE, because that is what a
 * whole-state pick matches (`territoryClause`) and has matched since the day
 * territories shipped — moving it onto the tree would quietly move shops in
 * and out of every allocation already made. So a state's figure and the sum of
 * its districts can differ by the handful of shops whose pin and sheet
 * disagree, and the dialog never adds the two together.
 *
 * Every node is built from shops that are placed in it, so the dialog cannot
 * offer a district no customer is in — the rule `knownRegions` keeps for the
 * same reason: a territory that matches nothing is a book that goes quietly
 * empty.
 */
export type TownNode = { town: string; shops: number };

export type DistrictNode = {
  district: string;
  towns: TownNode[];
  /** Shops the tree places in it — what a whole-district pick reaches. */
  shops: number;
  /** In the book, but named by nothing on the geography master — kept as its own entry, never merged. */
  bookOnly?: boolean;
  /** On the master from one source only and not yet confirmed. */
  provisional?: boolean;
};

export type StateNode = {
  state: string;
  districts: DistrictNode[];
  /** Shops whose typed state is this one — what a whole-state pick reaches. */
  shops: number;
  /**
   * SHOPS HERE THAT NO DISTRICT CAN REACH, counted and never hidden: placed
   * only as far as the state, because the town they typed matched two places
   * or none, or not placed on the tree at all. A whole-state pick still reaches
   * them; nothing finer does, and the dialog says so.
   */
  undistricted: number;
};

export type PlaceTree = {
  states: StateNode[];
  /**
   * SHOPS THAT NAME NO STATE, counted and never hidden.
   *
   * They cannot be allocated: every branch of the tree starts at a state, and a
   * row with no state, typed or placed, matches no row here. Under the old rule
   * they reached whoever held their book anyway; under the new one they reach
   * nobody, which is a real consequence of switching the default off and is
   * therefore said out loud on the screen rather than left to be discovered.
   */
  statelessShops: number;
};

/**
 * THE PLACES THE "WHERE THEY WORK" DIALOG OFFERS: every state, union territory
 * and district on the geography master, with this book's shop counts beside
 * them (zero where nothing is placed), plus the book's own districts that the
 * master does not name. See `territory-options.ts`. `knownPlaces` is untouched.
 */
export async function territoryPlaces(): Promise<PlaceTree> {
  return mergeMasterWithBook(await knownPlaces());
}

export async function knownPlaces(): Promise<PlaceTree> {
  const [typed, placed] = await Promise.all([
    db.execute<{ region: string | null; unplaced: boolean; shops: number }>(sql`
      select ${sql.raw(qualify(TERRITORY_REGION_SQL, "c"))} as region,
             (c.resolved_state_id is null) as unplaced,
             count(*)::int as shops
        from customers c
       where c.deleted_at is null
       group by 1, 2
    `),
    db.execute<{ state: string; district: string | null; town: string | null; shops: number }>(sql`
      select s.name as state, d.name as district, t.name as town, count(*)::int as shops
        from customers c
        join places s on s.id = c.resolved_state_id
        left join places d on d.id = c.resolved_district_id
        left join places t on t.id = c.resolved_city_id
       where c.deleted_at is null
       group by 1, 2, 3
    `),
  ]);

  /* Keyed on the fold, valued on the first spelling seen, so the tree carries
     one node per state however many ways the sheet spelled it. */
  const states = new Map<string, StateNode>();
  const stateNode = (name: string) => {
    const key = stateKey(name);
    let node = states.get(key);
    if (!node) {
      node = { state: name, districts: [], shops: 0, undistricted: 0 };
      states.set(key, node);
    }
    return node;
  };

  let statelessShops = 0;
  for (const r of typed) {
    const name = canonicalState(r.region);
    if (!name) {
      if (r.unplaced) statelessShops += r.shops;
      continue;
    }
    const node = stateNode(name);
    node.shops += r.shops;
    if (r.unplaced) node.undistricted += r.shops;
  }

  for (const r of placed) {
    const node = stateNode(canonicalState(r.state) || r.state);
    if (!r.district) {
      node.undistricted += r.shops;
      continue;
    }
    let district = node.districts.find((d) => d.district === r.district);
    if (!district) {
      district = { district: r.district, towns: [], shops: 0 };
      node.districts.push(district);
    }
    district.shops += r.shops;
    if (r.town) district.towns.push({ town: r.town, shops: r.shops });
  }

  /* Biggest first inside a parent: the district somebody means is almost
     always one of the few with real shop counts. */
  for (const node of states.values()) {
    node.districts.sort((a, b) => b.shops - a.shops || a.district.localeCompare(b.district));
    for (const d of node.districts) {
      d.towns.sort((a, b) => b.shops - a.shops || a.town.localeCompare(b.town));
    }
  }

  return {
    states: [...states.values()].sort((a, b) => a.state.localeCompare(b.state)),
    statelessShops,
  };
}

/**
 * THE FOUR PLACE FILTERS, COUNTED OVER THE LEADS LIST — because a count has to
 * describe what the filter will find.
 *
 * Narrowed by the same `where` the other dropdowns beside it are built from,
 * and by the place picks above each rung (the cascade) — deliberately NOT by
 * the other filters, for the reason `leadFilterOptions` gives: a place that
 * vanishes as you tick a box next to it is a place you cannot widen back out to.
 */
export async function leadPlaceOptions(
  archived = false,
  picks: PlaceFilterValues = {},
): Promise<PlaceFilterOptions> {
  const scope = await managerScope();
  return placeFilterOptions({
    from: sql`customers c`,
    alias: "c",
    where: sql`c.lead_stage is not null and c.lead_archived = ${archived} and ${notConverted()} ${leadsVisible(scope)}`,
    picks,
  });
}

/* ══════════════════════════════════════════════════ one salesman's record */

export type SalesmanRecord = {
  salesman: Salesman;
  visits: Array<{
    id: string;
    /* The account behind the name, so the tab can open it. Carried rather
       than looked up on a click: the join that produces the name is already
       being made. */
    customerId: string;
    customerName: string;
    checkInAt: Date | null;
    durationSeconds: number | null;
    outcome: string;
    notes: string | null;
    transcript: string | null;
    verified: boolean;
    locationMismatch: boolean;
    unverifiedReason: string | null;
  }>;
  orders: Array<{
    id: string;
    orderNo: string | null;
    customerId: string;
    customerName: string;
    orderedAt: Date;
    totalAmountPaise: number;
    status: string;
  }>;
  receipts: Array<{
    id: string;
    receiptNo: string | null;
    customerId: string;
    customerName: string;
    receivedAt: string;
    amountPaise: number;
    mode: string;
    status: string;
    depositedAt: Date | null;
  }>;
  attendance: Array<{
    day: string;
    checkInAt: Date | null;
    checkOutAt: Date | null;
    status: string;
    workedSeconds: number | null;
    withinGeofence: boolean | null;
    regularisationRequested: boolean;
  }>;
  leave: Array<{
    id: string;
    leaveType: string;
    fromDate: string;
    toDate: string;
    halfDay: boolean;
    days: number;
    reason: string | null;
    cancelledAt: Date | null;
    state: string | null;
  }>;
  expenses: Array<{
    id: string;
    category: string;
    amountPaise: number;
    expenseDate: string;
    remarks: string | null;
    state: string | null;
  }>;
  samples: Array<{
    id: string;
    customerId: string;
    customerName: string;
    productName: string | null;
    quantityCans: number | null;
    requestedDate: string | null;
    followUpDate: string | null;
    state: string | null;
  }>;
  leads: Array<{
    id: string;
    name: string;
    companyName: string | null;
    mobile: string;
    city: string | null;
    stage: string;
    nextFollowUpDate: string | null;
    lastActivityDate: string | null;
  }>;
  tasks: Array<{
    id: string;
    title: string;
    priority: string;
    dueDate: string | null;
    status: string;
    /* Left-joined, so a task that names no shop carries neither. */
    customerId: string | null;
    customerName: string | null;
  }>;
};

/**
 * Everything MBOS has recorded for one person.
 *
 * Nine lists in one function and one round trip's worth of parallel queries,
 * because the screen shows them as tabs of a single record. Each is capped:
 * this is a record to look through, not an export, and an unbounded select on a
 * salesman with four years of visits is a page nobody can open.
 */
export async function salesmanRecord(
  userId: string,
  limit = 60,
): Promise<SalesmanRecord | null> {
  /* `fieldTeam` is scoped, so somebody outside this manager's patch is simply
   * not in the list — and the screen answers 404 rather than confirming that
   * an id belongs to a real account somewhere else in the country. */
  const team = await fieldTeam();
  const salesman = team.find((s) => s.id === userId);
  if (!salesman) return null;

  const [visits, orders, receipts, attendance, leave, expenses, samples, leads, tasks] =
    await Promise.all([
      db.execute(sql`
        select v.id, c.id as "customerId", c.name as "customerName", v.check_in_at as "checkInAt",
               v.duration_seconds as "durationSeconds", v.outcome::text as outcome,
               v.notes, v.transcript,
               v.verified, v.location_mismatch as "locationMismatch",
               v.unverified_reason as "unverifiedReason"
          from mbos_visits v join customers c on c.id = v.customer_id
         where v.salesman_id = ${userId}
         order by v.check_in_at desc nulls last limit ${limit}
      `),
      db.execute(sql`
        select o.id, o.order_no as "orderNo", c.id as "customerId", c.name as "customerName",
               o.ordered_at as "orderedAt", o.total_amount as "totalAmountPaise",
               o.status::text as status
          from orders o join customers c on c.id = o.customer_id
         where o.created_by_id = ${userId} and o.source = 'mbos'
         order by o.ordered_at desc limit ${limit}
      `),
      db.execute(sql`
        select r.id, r.receipt_no as "receiptNo", c.id as "customerId", c.name as "customerName",
               r.received_at::text as "receivedAt", r.amount as "amountPaise",
               r.mode, r.status::text as status, r.deposited_at as "depositedAt"
          from payment_receipts r join customers c on c.id = r.customer_id
         where r.reported_by_id = ${userId} and r.source = 'mbos'
         order by r.received_at desc limit ${limit}
      `),
      db.execute(sql`
        select d.day::text as day, d.check_in_at as "checkInAt",
               d.check_out_at as "checkOutAt", d.status::text as status,
               /* The hours, because the verdict alone cannot say whether a day
                  was JUDGED: status is NOT NULL defaulting to absent, and a day
                  still open is left alone by the job that writes it. The pill
                  tells the two apart from this. (No backticks in here: this is
                  inside a sql template and one would end it.) */
               d.worked_seconds as "workedSeconds",
               d.within_geofence as "withinGeofence",
               d.regularisation_requested as "regularisationRequested"
          from mbos_attendance_days d
         where d.user_id = ${userId}
         order by d.day desc limit ${limit}
      `),
      db.execute(sql`
        select l.id, l.leave_type::text as "leaveType",
               l.from_date::text as "fromDate", l.to_date::text as "toDate",
               l.half_day as "halfDay", l.days, l.reason, l.cancelled_at as "cancelledAt",
               (select ap.state::text from mbos_approvals ap
                 where ap.subject_id = l.id and ap.type = 'leave'
                 order by ap.requested_at desc limit 1) as state
          from mbos_leave_requests l
         where l.user_id = ${userId}
         order by l.from_date desc limit ${limit}
      `),
      db.execute(sql`
        select e.id, e.category::text as category, e.amount_paise as "amountPaise",
               e.expense_date::text as "expenseDate", e.remarks,
               ${expenseStateSql("e")} as state
          from mbos_expenses e
         where e.user_id = ${userId}
           and e.superseded_by_id is null
         order by e.expense_date desc limit ${limit}
      `),
      db.execute(sql`
        select s.id, c.id as "customerId", c.name as "customerName", p.name as "productName",
               s.quantity_cans as "quantityCans",
               s.requested_date::text as "requestedDate",
               s.follow_up_date::text as "followUpDate",
               (select ap.state::text from mbos_approvals ap
                 where ap.subject_id = s.id and ap.type = 'sample'
                 order by ap.requested_at desc limit 1) as state
          from mbos_samples s
          join customers c on c.id = s.customer_id
          left join products p on p.id = s.product_id
         where s.salesman_id = ${userId}
         order by s.requested_date desc nulls last limit ${limit}
      `),
      db.execute(sql`
        select c.id, c.name, c.company_name as "companyName", c.phone as mobile, c.city,
               c.lead_stage::text as stage,
               c.lead_next_follow_up_date::text as "nextFollowUpDate",
               c.lead_last_activity_date::text as "lastActivityDate"
          from customers c
         where c.owner_id = ${userId} and c.lead_stage is not null
           and c.lead_archived = false
           and ${notConverted()}
         order by c.lead_last_activity_date desc nulls last limit ${limit}
      `),
      db.execute(sql`
        select t.id, t.title, t.priority::text as priority,
               t.due_date::text as "dueDate", t.status::text as status,
               c.id as "customerId", c.name as "customerName"
          from mbos_tasks t
          left join customers c on c.id = t.customer_id
         where t.assigned_to_user_id = ${userId}
           and t.status in ('open', 'in_progress')
         order by t.due_date asc nulls last limit ${limit}
      `),
    ]);

  return {
    salesman,
    visits: visits as never,
    orders: orders as never,
    receipts: receipts as never,
    attendance: attendance as never,
    leave: leave as never,
    expenses: expenses as never,
    samples: samples as never,
    leads: leads as never,
    tasks: tasks as never,
  };
}

/* ══════════════════════════════════════ leave, per person */

export type LeaveTakenRow = {
  userId: string;
  name: string;
  /** Approved days this year, by kind. Never a balance — see below. */
  taken: Record<string, number>;
  takenTotal: number;
  /** Requests still waiting on somebody's answer. */
  waiting: number;
  /** Every request this year, withdrawn ones excepted. */
  requested: number;
};

/**
 * Who on the team has taken leave this year, and who has asked.
 *
 * TAKEN, NEVER WHAT IS LEFT. Mahek holds leave allowances in HRMS and nowhere
 * else, so this screen used to draw a second copy of them — "12 of 12, company
 * default" — from a configuration figure nobody on the team had agreed to, with
 * a door to set per-person terms that HRMS never read. Two answers to "how many
 * days does he get" is one too many, and the handset already shows no balance.
 * So the figure here is what was approved, counted from the requests through
 * `leaveDebitDays` so a half day is half, and a salesman with no request at all
 * is listed rather than dropped — "who has not asked" is half the question.
 */
export async function leaveTakenByPerson(year: number): Promise<LeaveTakenRow[]> {
  const scope = await managerScope();

  const [people, requestRows] = await Promise.all([
    db.execute<{ userId: string; name: string }>(sql`
      select u.id as "userId", u.name
        from users u
        join app_access a on a.user_id = u.id and a.app = 'field'
       where u.active ${onlyMine(scope, "u.id")}
       order by u.name asc
    `),
    db.execute<{ userId: string; kind: string; days: number; halfDay: boolean; state: string | null; back: number }>(sql`
      select r.user_id as "userId", r.leave_type::text as kind, r.days,
             r.half_day as "halfDay", ap.state::text as state,
             (${leaveGivenBackSql(sql`'mbos:' || r.id`)}) as back
        from mbos_leave_requests r
        left join mbos_approvals ap on ap.subject_id = r.id and ap.type = 'leave'
       where r.cancelled_at is null
         and extract(year from r.from_date) = ${year}
         ${onlyMine(scope, "r.user_id")}
    `),
  ]);

  const by = new Map<string, Omit<LeaveTakenRow, "userId" | "name">>();
  for (const r of requestRows as unknown as {
    userId: string;
    kind: string;
    days: number;
    halfDay: boolean;
    state: string | null;
    back: number;
  }[]) {
    const row = by.get(r.userId) ?? { taken: {}, takenTotal: 0, waiting: 0, requested: 0 };
    row.requested += 1;
    if (!r.state || r.state === "pending") row.waiting += 1;
    if (r.state === "approved" || r.state === "partially_approved") {
      const d = Math.max(0, leaveDebitDays(Number(r.days), r.halfDay) - Number(r.back ?? 0));
      row.taken[r.kind] = (row.taken[r.kind] ?? 0) + d;
      row.takenTotal += d;
    }
    by.set(r.userId, row);
  }

  return (people as unknown as { userId: string; name: string }[]).map((p) => ({
    userId: p.userId,
    name: p.name,
    ...(by.get(p.userId) ?? { taken: {}, takenTotal: 0, waiting: 0, requested: 0 }),
  }));
}


/* ═══════════════════════════════════════════════════════════════ home pins */

export type HomePinRow = {
  salesmanId: string;
  salesmanName: string;
  nearHomeKm: number | null;
  approved: { id: string; lat: number; lng: number; landmark: string | null; source: string; decidedAt: Date; decidedByName: string | null } | null;
  pending: { id: string; lat: number; lng: number; landmark: string | null; accuracyM: number | null; proposedAt: Date; replacesApproved: boolean } | null;
  /** Of his punch-ins over the last 30 days, how many were inside the home circle of the pending pin, else of the approved one. */
  punchInsNear: number;
  punchInsTotal: number;
  /** His usual punch-in spot, for a man with no pin: the busiest ~110 m cell. */
  usualSpotDays: number | null;
};

/**
 * Every field salesman in the manager's scope with his pin, any proposal
 * waiting, and the one piece of evidence a decision needs: whether he actually
 * punches in from there. Pending first, then no pin, then the rest by name.
 */
export async function homePinsForTeam(): Promise<HomePinRow[]> {
  const scope = await managerScope();
  const { getConfig } = await import("../config/store");
  const radius = (await getConfig())["mbos.attendance.homeRadiusM"];
  const rows = (await db.execute<{
    salesmanId: string; salesmanName: string; nearHomeKm: number | null;
    aId: string | null; aLat: number | null; aLng: number | null; aLandmark: string | null; aSource: string | null; aDecidedAt: Date | null; aDecidedBy: string | null;
    pId: string | null; pLat: number | null; pLng: number | null; pLandmark: string | null; pAccuracy: number | null; pProposedAt: Date | null;
    insLat: number[] | null; insLng: number[] | null;
    usualDays: number | null;
  }>(sql`
    select u.id as "salesmanId", u.name as "salesmanName", u.mbos_near_home_km as "nearHomeKm",
           ap.id as "aId", ap.lat as "aLat", ap.lng as "aLng", ap.landmark as "aLandmark", ap.source as "aSource",
           ap.decided_at as "aDecidedAt", (select x.name from users x where x.id = ap.decided_by_id) as "aDecidedBy",
           pp.id as "pId", pp.lat as "pLat", pp.lng as "pLng", pp.landmark as "pLandmark", pp.accuracy_m as "pAccuracy", pp.proposed_at as "pProposedAt",
           ins.lats as "insLat", ins.lngs as "insLng",
           (select max(c.n) from (
              select count(*)::int as n
                from mbos_attendance_days w
               where w.user_id = u.id and w.check_in_lat is not null
                 and w.day >= (now() at time zone ${APP_TIMEZONE})::date - 30
               group by round(w.check_in_lat::numeric, 3), round(w.check_in_lng::numeric, 3)
            ) c) as "usualDays"
      from users u
      join app_access a on a.user_id = u.id and a.app = 'field'
      left join mbos_home_pins ap on ap.user_id = u.id and ap.status = 'approved'
      left join mbos_home_pins pp on pp.user_id = u.id and pp.status = 'pending'
      left join lateral (
        select array_agg(w.check_in_lat) as lats, array_agg(w.check_in_lng) as lngs
          from mbos_attendance_days w
         where w.user_id = u.id and w.check_in_lat is not null and w.check_in_lng is not null
           and w.day >= (now() at time zone ${APP_TIMEZONE})::date - 30
      ) ins on true
     where u.active ${onlyMine(scope, "u.id")}
     order by (pp.id is null), (ap.id is not null), u.name
  `)) as unknown as {
    salesmanId: string; salesmanName: string; nearHomeKm: number | null;
    aId: string | null; aLat: number | null; aLng: number | null; aLandmark: string | null; aSource: string | null; aDecidedAt: Date | null; aDecidedBy: string | null;
    pId: string | null; pLat: number | null; pLng: number | null; pLandmark: string | null; pAccuracy: number | null; pProposedAt: Date | null;
    insLat: number[] | null; insLng: number[] | null;
    usualDays: number | null;
  }[];

  return rows.map((r) => {
    const ref = r.pId ? { lat: r.pLat!, lng: r.pLng! } : r.aId ? { lat: r.aLat!, lng: r.aLng! } : null;
    const lats = r.insLat ?? [];
    const lngs = r.insLng ?? [];
    const near = ref ? lats.filter((lat, i) => metresBetween(ref.lat, ref.lng, lat, lngs[i]) <= radius).length : 0;
    return {
      salesmanId: r.salesmanId,
      salesmanName: r.salesmanName,
      nearHomeKm: r.nearHomeKm,
      approved: r.aId
        ? { id: r.aId, lat: r.aLat!, lng: r.aLng!, landmark: r.aLandmark, source: r.aSource!, decidedAt: r.aDecidedAt!, decidedByName: r.aDecidedBy }
        : null,
      pending: r.pId
        ? { id: r.pId, lat: r.pLat!, lng: r.pLng!, landmark: r.pLandmark, accuracyM: r.pAccuracy, proposedAt: r.pProposedAt!, replacesApproved: r.aId != null }
        : null,
      punchInsNear: near,
      punchInsTotal: lats.length,
      usualSpotDays: r.usualDays,
    };
  });
}
