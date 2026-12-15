import "server-only";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "@/lib/config/store";
import type { BusinessDate, DateRange } from "@/lib/business-date";
import { monthKey } from "@/lib/business-date";
import { orderCountsSql } from "@/lib/order-status";
import { MBOS_EVENT } from "@/lib/timeline";
import { raisedAsLead } from "@/lib/lead-identity";
import { creditedToSql } from "@/lib/sales-attribution";
import { resolveScope, scopedUserIds } from "@/lib/access-control";
import {
  bandFor,
  type HealthBand,
} from "@/lib/engines/inactivity";
import {
  billSize,
  changeInCount,
  changeInRate,
  conversionFor,
  frequency,
  movement,
  ownerAlerts,
  retention,
  type BillSize,
  type Change,
  type Conversion,
  type Frequency,
  type LeadRow,
  type Movement,
  type OwnerAlert,
  type Retention,
} from "@/lib/engines/owner-kpis";
import { bandOf } from "@/lib/engines/lead-ladder";
import type { LeadStage } from "@/lib/lead-labels";

/* ---------------------------------------------------------------------------
 * The owner's five, read off the book.
 *
 * `lib/engines/owner-kpis.ts` decides what the five MEAN; this decides what the
 * numbers are. Every figure comes from the same places the rest of the product
 * reads — orders that count as purchases, receipts accounts have confirmed,
 * the buying cycle the Call Log already times its calls from — because the
 * point of putting this dashboard on the same database is that the owner and
 * the telecaller cannot be told two different things about one customer.
 *
 * Nothing here defines a threshold. The bands are `engines/inactivity.ts`, the
 * purchase statuses are `order-status.ts`, and whose customer it is is
 * `sales-attribution.ts`. A reporting layer that re-answers those questions is
 * how a dashboard comes to disagree with the app it reports on.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/* ------------------------------------------------------------------ filters */

export type OwnerFilters = {
  /** The person a customer's figures are credited to — see `sales-attribution`. */
  salesmanId?: string;
  salesManagerId?: string;
  /** `customers.region`. The nearest thing this book has to a state. */
  region?: string;
  city?: string;
  customerType?: string;
  /** An account that bills for others — `customer_distributors`. */
  distributorId?: string;
  customerId?: string;
};

/**
 * The filters, as a clause on a `customers` alias.
 *
 * SCOPE IS APPLIED TOO, and deliberately. The Reports app is the owner's, but
 * a manager granted it must not quietly see the whole company through it —
 * every other list in this product narrows the same way, and a reporting
 * screen that does not is a way around the narrowing rather than a report.
 *
 * `unscoped` is for the one caller that is not a signed-in request at all:
 * the nightly snapshot. `resolveScope()` reads the session cookie, which does
 * not exist in a cron context — calling it there does not narrow to "nobody
 * in particular", it THROWS, which used to abort the rest of the nightly job
 * silently, every night, with nothing after this step in the sequence (the
 * performance recompute, the target seeding) ever running. A cron job has no
 * "whoever happened to sign in" to narrow to, so it asks for the whole book
 * by name instead of discovering it has no session.
 */
export async function ownerFilterClause(
  filters: OwnerFilters,
  alias = "c",
  opts: { unscoped?: boolean } = {},
): Promise<SQL> {
  const parts: SQL[] = [sql`true`];

  const ids = opts.unscoped ? null : scopedUserIds((await resolveScope()).scope);

  /*
   * `scopedToUsers` is written against the literal table name `customers`, so
   * it is only usable where the alias IS that. Everything here aliases to `c`,
   * so the same rule is re-expressed rather than borrowed — and it is the ONE
   * place in this file that happens, kept in step with `scopedToUsers` by
   * hand rather than by hope.
   *
   * IT HAD FALLEN OUT OF STEP, in both directions. It read the sales seat and
   * the owner as two independent seats, so an account reassigned away from
   * somebody went on counting in their Reports through the owner column after
   * `am_decided_at` had said the sales seat is read exactly as it stands — the
   * very thing `ASSIGNED_TO_SQL` exists to stop. And it left out the lead
   * manager and the relationship owner, the two seats added to the canonical
   * clause since, so a manager's Reports and the CRM's own lists disagreed
   * about whose book an account is in. It now reads the same five-seat rule,
   * and — as `scopedToUsers` does for every reader — never counts a lead in the
   * trash.
   */
  const col = (name: string) => sql.raw(`${alias}.${name}`);
  parts.push(sql`${col("deleted_at")} is null`);
  if (ids) {
    const list = sql.join(
      ids.map((i: string) => sql`${i}`),
      sql`, `,
    );
    const assignedTo = sql`case when ${col("kind")} = 'lead'
           then ${col("owner_id")}
           when ${col("am_decided_at")} is not null
           then ${col("sales_am_id")}
           else coalesce(${col("sales_am_id")}, ${col("owner_id")})
      end`;
    parts.push(
      sql`(${assignedTo} in (${list})
           or ${col("back_office_am_id")} in (${list})
           or ${col("lead_manager_id")} in (${list})
           or ${col("relationship_owner_id")} in (${list}))`,
    );
  }

  if (filters.salesmanId) {
    parts.push(sql`${creditedToSql(alias)} = ${filters.salesmanId}`);
  }
  if (filters.salesManagerId) {
    parts.push(sql`${sql.raw(`${alias}.sales_manager_id`)} = ${filters.salesManagerId}`);
  }
  if (filters.region) {
    parts.push(sql`${sql.raw(`${alias}.region`)} = ${filters.region}`);
  }
  if (filters.city) {
    parts.push(sql`${sql.raw(`${alias}.city`)} = ${filters.city}`);
  }
  if (filters.customerType) {
    parts.push(sql`${sql.raw(`${alias}.customer_type`)} = ${filters.customerType}`);
  }
  if (filters.customerId) {
    parts.push(sql`${sql.raw(`${alias}.id`)} = ${filters.customerId}`);
  }
  if (filters.distributorId) {
    parts.push(sql`exists (
      select 1 from customer_distributors cd
       where cd.customer_id = ${sql.raw(`${alias}.id`)}
         and cd.distributor_customer_id = ${filters.distributorId}
    )`);
  }

  return sql.join(parts, sql` and `);
}

/**
 * A day window with its zone named.
 *
 * Without the `+05:30` Postgres reads the bounds in the SESSION's zone, and
 * the session is not a property of the row — an order at 9am on the 1st falls
 * outside the month on a connection left in UTC. Local Postgres runs in
 * Asia/Kolkata and agrees with itself, so this is invisible in development and
 * wrong in production, which is the trap the rule exists for.
 */
function windowOf(range: DateRange) {
  return {
    start: sql.raw(`'${range.from} 00:00:00+05:30'::timestamptz`),
    end: sql.raw(`'${range.to} 23:59:59.999+05:30'::timestamptz`),
    fromDate: sql.raw(`'${range.from}'::date`),
    toDate: sql.raw(`'${range.to}'::date`),
  };
}

/* ------------------------------------------------------ KPI 1 & 2: leads */

/**
 * Every lead created in a window.
 *
 * THERE USED TO BE TWO, and this function is where the cost of that showed
 * up worst. `customers.kind = 'lead'` was the CRM's — a party the book knows
 * has never ordered, with no ladder — and `mbos_leads` was the handset's, with
 * new → contacted → qualified → negotiation → won/lost. Both were real, both
 * counted, and this had to union them and then DEDUPLICATE: a converted field
 * lead wrote a customer row, and if that row was itself a lead created in the
 * same window it was one opportunity counted twice, inflating the very KPI
 * that measures lead generation.
 *
 * One row per lead now, so there is nothing to union and the double-count
 * cannot be expressed. What survives is the distinction that was always
 * worth keeping: a lead nobody has put on the ladder has a null `lead_stage`,
 * so the conversion rate is still measured over ALL leads with the qualified
 * figure reported beside it — a denominator restricted to qualified ones would
 * silently drop most of this book and report a flattering number.
 *
 * `origin` is kept in the shape because the screens read it. It is FIELD where
 * the handset raised the lead — its `lead_created` timeline event is written
 * under the `mbos` app, its `lead.captured` audit row under `field` — and CRM
 * otherwise (the desk, the website, an import). It used to be "has a stage",
 * which since 0338 is every lead.
 */
/**
 * A stored rung, said in the four words the KPI has always counted in.
 *
 * SEVENTEEN NEW ENUM VALUES MUST NOT SHRINK A DENOMINATOR NOBODY IS LOOKING
 * AT. `isQualified` in the engine reads three stage words — qualified,
 * negotiation, won — and a lead sitting on `sample_trial` or `first_order`
 * matches none of them, so the qualified figure would have fallen every time
 * the field team actually worked a lead up its ladder. A pipeline that
 * silently shrinks as the team works it is the worst direction that bug can
 * take, because it looks like the team.
 *
 * `bandOf` is the ONE place a rung is placed, read here rather than restated:
 * a second stage list in this file would drift from the console's funnel bar
 * inside a release, and the half that drifts is always the half somebody
 * reads. The four bands map onto the four legacy words they were named after,
 * and the closed end of a ladder — `customer`, `active_distributor`, `won` —
 * is `won`, which is what the cohort has always called a lead that made it.
 *
 * Every one of the original six answers with itself, so nothing moved on the
 * day this landed, and `owner-dashboard.test.ts` says so.
 */
function bandedStage(raw: string | null): string | null {
  if (raw === null) return null;
  const stage = raw as LeadStage;
  if (stage === "lost") return "lost";
  /* Parked is still open and its rung is not on the row: it counts as a lead
     created and nothing more, never as won (which also counted it qualified). */
  if (stage === "on_hold") return "on_hold";
  const band = bandOf(stage);
  if (band) return band;
  /* Out of the funnel and not lost: the ladder finished. */
  return "won";
}

export async function leadsCreatedIn(
  range: DateRange,
  filters: OwnerFilters,
): Promise<LeadRow[]> {
  const w = windowOf(range);
  const where = await ownerFilterClause(filters);

  /*
   * ONE LEAD, so this is ONE read.
   *
   * It used to be two queries against two tables, unioned and then
   * deduplicated — `customers.kind = 'lead'` had to exclude anything a
   * `mbos_leads` row pointed at, or a converted field lead was counted twice
   * and inflated the very KPI that measures lead generation. There is one row
   * per lead now, so there is nothing to union and nothing to deduplicate:
   * the double-count it was guarding against cannot be expressed.
   *
   * `lead_stage is not null` is what makes a row a lead here rather than
   * `kind = 'lead'` — a lead that has since been WON is a customer row now,
   * and dropping it would remove exactly the conversions the cohort exists to
   * measure.
   */
  /*
   * A SHOP IMPORTED IN BULK IS NOT A NEW LEAD.
   *
   * The EMP 2.0 shop master arrived on 7 September 2026 as 3,256 lead rows in
   * seven minutes, and the Sales Party sheet's non-buying parties as 518 more
   * on 9 August — and every one of them counted as a lead "created" that
   * month. New leads read 3,273 for a September in which people raised 16, and
   * cohort conversion read 0% over a denominator that was almost entirely a
   * spreadsheet. The KPI asks whether the company is GENERATING opportunities;
   * a book loaded from a file is not that.
   *
   * What marks an import is the shape of the write rather than a column
   * nothing else sets: rows written by NO person, twenty or more in the same
   * minute. A telecaller, the handset and the website each create leads one at
   * a time; only a projection writes hundreds at once. The rows stay leads and
   * stay on every list — they are only kept out of the "created in this
   * period" count and the cohort that follows it.
   */
  const rows = await db.execute<Record<string, unknown>>(sql`
    with first_order as (
      select o.customer_id, min(o.ordered_at) as first_at
        from orders o
       where ${orderCountsSql("o")}
       group by o.customer_id
    ),
    bulk_minute as (
      select date_trunc('minute', b.created_at) as m
        from customers b
       where b.created_by_id is null
         and b.created_at >= ${w.start} and b.created_at <= ${w.end}
       group by 1
      having count(*) >= 20
    )
    select c.id as lead_id,
           /* WHERE IT WAS RAISED, from the record of the raising. Since 0338
              every lead carries a stage, so "has a stage" read Field for the
              whole book. The handset writes its creation event under the
              mbos app and its capture audit under the field app; the desk,
              the website and every import write neither. Either is enough. */
           case when exists (
                  select 1 from timeline_events t
                   where t.customer_id = c.id
                     and t.event_type = ${MBOS_EVENT.leadCreated}
                     and t.source_app = 'mbos'
                ) or exists (
                  select 1 from audit_log a
                   where a.entity_type = 'customer' and a.entity_id = c.id
                     and a.action = 'lead.captured' and a.actor_app = 'field'
                )
                then 'field' else 'crm' end as origin,
           c.id as customer_id,
           c.lead_source as source,
           c.owner_id as owner_user_id,
           u.name as owner_name,
           c.region as state,
           c.city,
           c.customer_type,
           to_char(c.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as created_on,
           c.lead_stage::text as stage,
           to_char(f.first_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as first_order_on
      from customers c
      left join users u on u.id = c.owner_id
      left join first_order f on f.customer_id = c.id
     where ${raisedAsLead("c")}
       -- A lead in the trash is not one the business generated.
       and c.deleted_at is null
       and c.created_at >= ${w.start} and c.created_at <= ${w.end}
       and not (c.created_by_id is null
                and date_trunc('minute', c.created_at) in (select m from bulk_minute))
       and ${where}
  `);

  const map = (r: Record<string, unknown>): LeadRow => ({
    leadId: String(r.lead_id),
    origin: r.origin === "field" ? "field" : "crm",
    customerId: r.customer_id === null ? null : String(r.customer_id),
    source: r.source === null ? null : String(r.source),
    ownerUserId: r.owner_user_id === null ? null : String(r.owner_user_id),
    ownerName: r.owner_name === null ? null : String(r.owner_name),
    state: r.state === null ? null : String(r.state),
    city: r.city === null ? null : String(r.city),
    customerType: r.customer_type === null ? null : String(r.customer_type),
    createdOn: String(r.created_on),
    stage: bandedStage(r.stage === null ? null : String(r.stage)),
    firstOrderOn: r.first_order_on === null ? null : String(r.first_order_on),
  });

  return rows.map(map);
}

/* --------------------------------------------------- KPI 3 & 4: the sales */

export type SalesFigures = {
  grossValuePaise: number;
  creditNotePaise: number;
  transactions: number;
  /** Orders per customer who ordered at all in the window. */
  ordersPerCustomer: number[];
};

/**
 * What was sold in the window, and by how many separate transactions.
 *
 * A transaction is an ORDER that counts as a purchase — the same
 * `orderCountsSql` the buying cycle, the targets and the EOD value read, so
 * "did we sell anything" has one answer in this product rather than a
 * reporting one and an operational one.
 *
 * CREDIT NOTES ARE NETTED OFF. A credit note here is not a separate document:
 * `issueCreditNote` writes a confirmed receipt with `mode = 'Adjustment'` and
 * an idempotency key of `creditnote:<complaint>`, which is what makes it
 * datable at all. It reduces the VALUE and never the COUNT — a credit note is
 * not a sale that un-happened, it is money given back on one that did, and
 * removing the transaction would raise the average bill size every time
 * somebody allowed a claim.
 */
export async function salesFigures(
  range: DateRange,
  filters: OwnerFilters,
): Promise<SalesFigures> {
  const w = windowOf(range);
  const where = await ownerFilterClause(filters);

  const [totals, perCustomer, creditNotes] = await Promise.all([
    db.execute<{ value: string; n: number }>(sql`
      select coalesce(sum(o.total_amount), 0) as value, count(*)::int as n
        from orders o
        join customers c on c.id = o.customer_id
       where ${orderCountsSql("o")}
         and o.ordered_at >= ${w.start} and o.ordered_at <= ${w.end}
         and ${where}
    `),
    db.execute<{ n: number }>(sql`
      select count(*)::int as n
        from orders o
        join customers c on c.id = o.customer_id
       where ${orderCountsSql("o")}
         and o.ordered_at >= ${w.start} and o.ordered_at <= ${w.end}
         and ${where}
       group by o.customer_id
    `),
    db.execute<{ value: string }>(sql`
      select coalesce(sum(r.amount), 0) as value
        from payment_receipts r
        join customers c on c.id = r.customer_id
       where r.status = 'confirmed'
         and r.idempotency_key like 'creditnote:%'
         and r.received_at >= ${w.fromDate} and r.received_at <= ${w.toDate}
         and ${where}
    `),
  ]);

  return {
    grossValuePaise: Number(totals[0]?.value ?? 0),
    creditNotePaise: Number(creditNotes[0]?.value ?? 0),
    transactions: Number(totals[0]?.n ?? 0),
    ordersPerCustomer: perCustomer.map((r) => Number(r.n)),
  };
}

/* ------------------------------------------------------- KPI 5: retention */

export type BandedCustomer = {
  customerId: string;
  name: string;
  band: HealthBand;
  cycleDays: number;
  cycleIsMeasured: boolean;
  cyclesElapsed: number;
  daysOverdue: number;
  lastOrderDate: string | null;
  expectedOn: string | null;
  outstandingPaise: number;
  ownerName: string | null;
  lastCallOn: string | null;
  lastCallOutcome: string | null;
  nextCallOn: string | null;
};

/**
 * Every customer placed in a band, as of a day.
 *
 * Read live rather than from the snapshot table, because the snapshot is for
 * COMPARING two months and this is the present. A customer who ordered this
 * morning has moved band since last night, and a retention figure that told
 * the owner otherwise would be wrong in the direction that matters.
 *
 * A DEACTIVATED account is out entirely: somebody closed it deliberately, and
 * counting a closed account as lost would put a business decision into a
 * retention failure. A customer who has NEVER ordered gets no band at all —
 * they have not stopped buying, they have not started, and folding them into
 * `active` is exactly how a retention figure quietly flatters itself.
 */
export async function bandedCustomers(
  today: BusinessDate,
  filters: OwnerFilters,
  opts: { unscoped?: boolean } = {},
): Promise<{ banded: BandedCustomer[]; neverOrdered: number; defaultCycle: number }> {
  const config = await getConfig();
  const where = await ownerFilterClause(filters, "c", opts);

  const rows = await db.execute<{
    id: string;
    name: string;
    cycle_days: number;
    cycle_confidence: number | null;
    last_order_date: string | null;
    outstanding: string;
    owner_name: string | null;
    last_call_on: string | null;
    last_call_outcome: string | null;
    next_call_on: string | null;
  }>(sql`
    select c.id, c.name, c.cycle_days, c.cycle_confidence,
           to_char(c.last_order_date, 'YYYY-MM-DD') as last_order_date,
           c.outstanding,
           coalesce(u.name, c.sales_person_name) as owner_name,
           to_char(k.started_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as last_call_on,
           k.outcome::text as last_call_outcome,
           to_char(k.next_step_date, 'YYYY-MM-DD') as next_call_on
      from customers c
      left join users u on u.id = ${creditedToSql("c")}
      -- The most recent call, for the drill-down: chasing an at-risk customer
      -- starts with knowing whether anybody has already rung them.
      left join lateral (
        select k2.started_at, k2.outcome, k2.next_step_date
          from calls k2
         where k2.customer_id = c.id
         order by k2.started_at desc
         limit 1
      ) k on true
     where c.status <> 'deactivated'
       -- a third-party CUSTOMER is banded like any customer; the older
       -- third-party shops are kind = 'lead' and never reach here
       and c.kind = 'customer'
       and ${where}
  `);

  const banded: BandedCustomer[] = [];
  let neverOrdered = 0;
  let defaultCycle = 0;

  for (const r of rows) {
    const cycleDays = Number(r.cycle_days);
    const result = bandFor(
      { lastOrderDate: r.last_order_date as BusinessDate | null, cycleDays },
      today,
      config,
    );
    if (!result) {
      neverOrdered++;
      continue;
    }
    // A cycle nobody has measured is the configured default wearing a
    // customer's name. It still bands — the inactive flag has always worked
    // this way and two answers would be worse than one imprecise one — but the
    // screen is told how many, so the precision of the figure is visible.
    const measured = r.cycle_confidence !== null;
    if (!measured) defaultCycle++;

    banded.push({
      customerId: r.id,
      name: r.name,
      band: result.band,
      cycleDays,
      cycleIsMeasured: measured,
      cyclesElapsed: result.cyclesElapsed,
      daysOverdue: result.daysOverdue,
      lastOrderDate: r.last_order_date,
      expectedOn: r.last_order_date ? addDays(r.last_order_date, cycleDays) : null,
      outstandingPaise: Number(r.outstanding ?? 0),
      ownerName: r.owner_name,
      lastCallOn: r.last_call_on,
      lastCallOutcome: r.last_call_outcome,
      nextCallOn: r.next_call_on,
    });
  }

  return { banded, neverOrdered, defaultCycle };
}

/* -------------------------------------------------------------- movement */

/**
 * Who moved band between the end of one month and now.
 *
 * The earlier reading comes from `customer_health_snapshots`, which is the
 * only place it survives — a band is a statement about a day, and yesterday's
 * is unrecoverable once the customer has ordered. Where there is no snapshot
 * for the earlier month the answer is `null` rather than a movement of zero:
 * before the first night this ran there is nothing to compare against, and
 * "nobody moved" is a very different sentence to "we cannot say yet".
 */
export async function movementSince(
  earlierPeriod: string,
  today: BusinessDate,
  filters: OwnerFilters,
): Promise<{ movements: Movement[]; comparedWith: string } | null> {
  const rows = await db.execute<{ customer_id: string; band: string }>(sql`
    select s.customer_id, s.band
      from customer_health_snapshots s
      join customers c on c.id = s.customer_id
     where s.period = ${earlierPeriod}
       and ${await ownerFilterClause(filters)}
  `);
  if (!rows.length) return null;

  const before = new Map<string, HealthBand>(
    rows.map((r) => [r.customer_id, r.band as HealthBand]),
  );
  const { banded } = await bandedCustomers(today, filters);
  const after = new Map<string, HealthBand>(banded.map((b) => [b.customerId, b.band]));

  return { movements: movement(before, after), comparedWith: earlierPeriod };
}

/**
 * Write tonight's reading over this month's row.
 *
 * Idempotent, and that is what makes a closed month correct for free: the row
 * stops being overwritten on the last night of the month, so it holds the band
 * as it stood at month end without any job having to fire on the right day.
 * Nothing here touches a past month, and nothing may learn to.
 */
export async function snapshotCustomerHealth(
  today: BusinessDate,
): Promise<{ customers: number; period: string }> {
  const period = monthKey(today);
  // No filters, and unscoped: the snapshot is the whole book. Narrowing it
  // would make the history depend on who happened to run the job — and there
  // is no signed-in "who" at all, this runs from the nightly cron.
  const { banded } = await bandedCustomers(today, {}, { unscoped: true });

  for (const c of banded) {
    await db.execute(sql`
      insert into customer_health_snapshots
        (id, customer_id, period, band, cycle_days, cycles_elapsed_bp,
         days_overdue, last_order_date, computed_at)
      values (${newId("chs")}, ${c.customerId}, ${period}, ${c.band},
              ${c.cycleDays}, ${Math.round(c.cyclesElapsed * 100)},
              ${c.daysOverdue}, ${c.lastOrderDate}, now())
      on conflict (customer_id, period) do update set
        band = excluded.band,
        cycle_days = excluded.cycle_days,
        cycles_elapsed_bp = excluded.cycles_elapsed_bp,
        days_overdue = excluded.days_overdue,
        last_order_date = excluded.last_order_date,
        computed_at = now()
    `);
  }

  return { customers: banded.length, period };
}

/* ------------------------------------------------------------ the five */

export type KpiCard<T> = {
  current: T;
  previous: T | null;
  lastYear: T | null;
  change: Change;
  changeVsLastYear: Change;
};

export type OwnerDashboard = {
  range: DateRange;
  comparedWith: DateRange;
  lastYearRange: DateRange;
  newLeads: KpiCard<number>;
  conversion: KpiCard<Conversion>;
  billSize: KpiCard<BillSize>;
  frequency: KpiCard<Frequency>;
  retention: Retention;
  previousRetention: Retention | null;
  alerts: OwnerAlert[];
  neverOrdered: number;
  defaultCycle: number;
};

/**
 * All five, for a window and the two windows it is read against.
 *
 * Three passes over the same shapes rather than one clever query: the periods
 * are different lengths and different calendars, and a single query that tried
 * to bucket them would need the comparison rule written into SQL, where it
 * could not be tested. `comparableRange` is pure and has tests; this just
 * calls it three times.
 */
export async function ownerDashboard(
  range: DateRange,
  comparedWith: DateRange,
  lastYearRange: DateRange,
  today: BusinessDate,
  filters: OwnerFilters,
): Promise<OwnerDashboard> {
  const config = await getConfig();

  const [
    leadsNow,
    leadsBefore,
    leadsLastYear,
    salesNow,
    salesBefore,
    salesLastYear,
    health,
  ] = await Promise.all([
    leadsCreatedIn(range, filters),
    leadsCreatedIn(comparedWith, filters),
    leadsCreatedIn(lastYearRange, filters),
    salesFigures(range, filters),
    salesFigures(comparedWith, filters),
    salesFigures(lastYearRange, filters),
    bandedCustomers(today, filters),
  ]);

  const conversionNow = conversionFor(leadsNow, today, config);
  const conversionBefore = conversionFor(leadsBefore, today, config);
  const conversionLastYear = conversionFor(leadsLastYear, today, config);

  const sizeNow = billSize(
    salesNow.grossValuePaise,
    salesNow.creditNotePaise,
    salesNow.transactions,
  );
  const sizeBefore = billSize(
    salesBefore.grossValuePaise,
    salesBefore.creditNotePaise,
    salesBefore.transactions,
  );
  const sizeLastYear = billSize(
    salesLastYear.grossValuePaise,
    salesLastYear.creditNotePaise,
    salesLastYear.transactions,
  );

  const freqNow = frequency(salesNow.transactions, salesNow.ordersPerCustomer, config);
  const freqBefore = frequency(
    salesBefore.transactions,
    salesBefore.ordersPerCustomer,
    config,
  );
  const freqLastYear = frequency(
    salesLastYear.transactions,
    salesLastYear.ordersPerCustomer,
    config,
  );

  const retentionNow = retention(health.banded.map((b) => b.band));
  const previousRetention = await retentionAt(
    monthKey(comparedWith.to),
    filters,
  );

  return {
    range,
    comparedWith,
    lastYearRange,
    newLeads: {
      current: leadsNow.length,
      previous: leadsBefore.length,
      lastYear: leadsLastYear.length,
      change: changeInCount(leadsNow.length, leadsBefore.length),
      changeVsLastYear: changeInCount(leadsNow.length, leadsLastYear.length),
    },
    conversion: {
      current: conversionNow,
      previous: conversionBefore,
      lastYear: conversionLastYear,
      change: changeInRate(
        conversionNow.ratePercent ?? 0,
        conversionBefore.ratePercent ?? 0,
      ),
      changeVsLastYear: changeInRate(
        conversionNow.ratePercent ?? 0,
        conversionLastYear.ratePercent ?? 0,
      ),
    },
    billSize: {
      current: sizeNow,
      previous: sizeBefore,
      lastYear: sizeLastYear,
      change: changeInCount(sizeNow.averagePaise ?? 0, sizeBefore.averagePaise ?? 0),
      changeVsLastYear: changeInCount(
        sizeNow.averagePaise ?? 0,
        sizeLastYear.averagePaise ?? 0,
      ),
    },
    frequency: {
      current: freqNow,
      previous: freqBefore,
      lastYear: freqLastYear,
      change: changeInCount(
        freqNow.perActiveCustomer ?? 0,
        freqBefore.perActiveCustomer ?? 0,
      ),
      changeVsLastYear: changeInCount(
        freqNow.perActiveCustomer ?? 0,
        freqLastYear.perActiveCustomer ?? 0,
      ),
    },
    retention: retentionNow,
    previousRetention,
    alerts: ownerAlerts(
      {
        conversion: conversionNow,
        previousConversion: conversionBefore,
        billSize: sizeNow,
        previousBillSize: sizeBefore,
        retention: retentionNow,
        previousRetention,
        newLeads: leadsNow.length,
        previousNewLeads: leadsBefore.length,
      },
      config,
    ),
    neverOrdered: health.neverOrdered,
    defaultCycle: health.defaultCycle,
  };
}

/** The band counts as they stood at the end of a month, from the snapshot. */
async function retentionAt(
  period: string,
  filters: OwnerFilters,
): Promise<Retention | null> {
  const rows = await db.execute<{ band: string }>(sql`
    select s.band
      from customer_health_snapshots s
      join customers c on c.id = s.customer_id
     where s.period = ${period}
       and ${await ownerFilterClause(filters)}
  `);
  if (!rows.length) return null;
  return retention(rows.map((r) => r.band as HealthBand));
}

/* ------------------------------------------------------------ breakdowns */

export type Breakdown = {
  key: string;
  label: string;
  leads: number;
  qualified: number;
  converted: number;
  ratePercent: number | null;
};

/**
 * Leads and what became of them, cut by one dimension.
 *
 * §6 and §11 both ask for the same table under different headings, so it is
 * one function taking the dimension rather than eight nearly-identical
 * queries. The cut happens in TypeScript over the cohort the KPI already
 * loaded — re-querying per dimension would run the same cohort eight times and
 * risk the breakdown disagreeing with the total above it.
 */
export function breakdownBy(
  cohort: LeadRow[],
  dimension: "owner" | "source" | "state" | "city" | "customerType" | "origin",
  today: BusinessDate,
  config: Parameters<typeof conversionFor>[2],
): Breakdown[] {
  const keyOf = (l: LeadRow): { key: string; label: string } => {
    switch (dimension) {
      case "owner":
        return { key: l.ownerUserId ?? "none", label: l.ownerName ?? "Nobody assigned" };
      case "source":
        return { key: l.source ?? "none", label: l.source ?? "No source recorded" };
      case "state":
        return { key: l.state ?? "none", label: l.state ?? "No region recorded" };
      case "city":
        return { key: l.city ?? "none", label: l.city ?? "No city recorded" };
      case "customerType":
        return {
          key: l.customerType ?? "none",
          label: l.customerType ?? "Not classified",
        };
      case "origin":
        return {
          key: l.origin,
          label: l.origin === "field" ? "Field (salesman)" : "CRM (telecaller)",
        };
    }
  };

  const groups = new Map<string, { label: string; rows: LeadRow[] }>();
  for (const lead of cohort) {
    const { key, label } = keyOf(lead);
    const group = groups.get(key) ?? { label, rows: [] };
    group.rows.push(lead);
    groups.set(key, group);
  }

  return [...groups.entries()]
    .map(([key, group]) => {
      const c = conversionFor(group.rows, today, config);
      return {
        key,
        label: group.label,
        leads: c.leads,
        qualified: c.qualified,
        converted: c.converted,
        ratePercent: c.ratePercent,
      };
    })
    .sort((a, b) => b.leads - a.leads);
}

/** The distinct values behind each filter, for the pickers. */
export async function filterOptions(): Promise<{
  regions: string[];
  cities: string[];
  salesmen: { id: string; name: string }[];
  salesManagers: { id: string; name: string }[];
  customerTypes: string[];
}> {
  const [regions, cities, people, types] = await Promise.all([
    db.execute<{ v: string }>(
      sql`select distinct region as v from customers where region is not null order by 1`,
    ),
    db.execute<{ v: string }>(
      sql`select distinct city as v from customers where city is not null order by 1 limit 300`,
    ),
    db.execute<{ id: string; name: string; is_manager: boolean }>(sql`
      select u.id, u.name,
             exists (select 1 from customers c2 where c2.sales_manager_id = u.id) as is_manager
        from users u
       where u.active
         and (exists (select 1 from customers c where ${creditedToSql("c")} = u.id)
              or exists (select 1 from customers c3 where c3.sales_manager_id = u.id))
       order by u.name
    `),
    db.execute<{ v: string }>(
      sql`select distinct customer_type::text as v from customers where customer_type is not null order by 1`,
    ),
  ]);

  return {
    regions: regions.map((r) => r.v),
    cities: cities.map((r) => r.v),
    salesmen: people.map((p) => ({ id: p.id, name: p.name })),
    salesManagers: people.filter((p) => p.is_manager).map((p) => ({ id: p.id, name: p.name })),
    customerTypes: types.map((r) => r.v),
  };
}

/**
 * Add days to a `YYYY-MM-DD` in that calendar and no zone at all.
 *
 * `new Date(iso)` then `toISOString()` is the shape §11's grep test refuses —
 * a date-only value has no instant to lose, but it is indistinguishable on
 * sight from truncating a stored one in UTC.
 */
function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const at = new Date(Date.UTC(y, m - 1, d + days));
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}-${String(
    at.getUTCDate(),
  ).padStart(2, "0")}`;
}
