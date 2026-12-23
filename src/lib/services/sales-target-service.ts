import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { addMonths } from "@/lib/business-date";
import { creditedToSql } from "@/lib/sales-attribution";
import { orderCountsSql } from "@/lib/order-status";
import { moneyArrivingSql } from "@/lib/money-arriving";

/* ---------------------------------------------------------------------------
 * Reads behind the target-setting screen.
 *
 * The screen's job is not to collect five numbers — anybody can type five
 * numbers. It is to put the numbers somebody is about to ASK FOR beside what
 * that person has actually done, because a target set with no history in front
 * of it is a guess, and a guess is what makes a whole team's targets either
 * unreachable or free.
 * ------------------------------------------------------------------------- */

export type TargetRow = {
  userId: string;
  userName: string;
  targetId: string | null;
  status: "draft" | "published" | null;
  revenueTargetPaise: number | null;
  volumeTargetMl: number | null;
  newCustomerTarget: number | null;
  /** Basis points of what was already overdue at the start of the month. */
  collectionTargetBp: number | null;
  activityTargetBp: number | null;
  publishedAt: Date | null;
  bands: {
    categoryId: string;
    name: string;
    minimumBp: number;
    targetBp: number;
    stretchBp: number;
  }[];
  /** How many months of this target have been revised since publishing. */
  revisions: number;
  /**
   * True where this row was written by `copyForwardSalesTargets` and nobody
   * has touched it since — last month's commitment, continuing rather than
   * chosen for this month. A real save, of even one figure, clears it.
   */
  carriedForward: boolean;
};

/**
 * Everybody who could carry a target, and what they are carrying.
 *
 * "Could carry" used to mean anybody an account is credited to — every field
 * salesman with a book AND every back office person working accounts that
 * have no salesman. That fall-through reads `sales_am_id` and
 * `back_office_am_id`, which an account manager or an accounts clerk can end
 * up holding too, and a target screen with the whole company on it is not one
 * a manager can read at a glance. The default list is now the people who
 * actually sell: an ASSOCIATE who holds a book — the CRM, the Salesman App or
 * the Sales Dashboard — and is credited with a live account.
 *
 * It used to say `users.role = 'telecaller'`, which was the same set by
 * accident: `telecaller` was the base level rather than a job, so every
 * telecaller AND every field salesman was seeded as one. With roles reduced to
 * levels that literal is not merely stale, it is a runtime error — Postgres
 * refuses an enum label that no longer exists, and this query took
 * `/accounts/targets` down with a 500 rather than showing an empty list.
 *
 * The app is named as well as the level because `associate` alone is now wider
 * than the old `telecaller` was: a junior at the ledger desk is one too, and
 * the whole point of this list is that it is not the whole company. Anybody
 * who already HAS a target for the period is kept regardless: a target given
 * to somebody is a decision, and a filter must not make it disappear from
 * under them.
 */
export async function targetableCandidates(period: string): Promise<TargetRow[]> {
  const rows = await db.execute<{
    user_id: string;
    user_name: string;
    target_id: string | null;
    status: "draft" | "published" | null;
    revenue_target_paise: string | null;
    volume_target_ml: string | null;
    new_customer_target: number | null;
    collection_target_bp: number | null;
    activity_target_bp: number | null;
    published_at: Date | null;
    revisions: number;
    carried_forward: boolean | null;
  }>(sql`
    with credited as (
      select distinct ${creditedToSql("c")} as user_id
        from customers c
       where c.status = 'active'
    )
    select u.id as user_id, u.name as user_name,
           t.id as target_id, t.status,
           t.revenue_target_paise, t.volume_target_ml, t.new_customer_target,
           t.collection_target_bp, t.activity_target_bp, t.published_at,
           t.carried_forward,
           (select count(*)::int from sales_target_revisions r
             where r.target_id = t.id) as revisions
      from users u
      left join sales_targets t on t.user_id = u.id and t.period = ${period}
     where u.active
       and (
         (u.role = 'associate'
          and exists (
            select 1 from app_access a
             where a.user_id = u.id and a.app in ('crm', 'field', 'sales')
          )
          and u.id in (select user_id from credited where user_id is not null))
         or t.id is not null
       )
     order by u.name
  `);

  const bands = await bandsByTarget(
    rows.map((r) => r.target_id).filter((x): x is string => Boolean(x)),
  );

  return rows.map((r) => ({
    userId: r.user_id,
    userName: r.user_name,
    targetId: r.target_id,
    status: r.status,
    revenueTargetPaise: r.revenue_target_paise === null ? null : Number(r.revenue_target_paise),
    volumeTargetMl: r.volume_target_ml === null ? null : Number(r.volume_target_ml),
    newCustomerTarget: r.new_customer_target,
    collectionTargetBp: r.collection_target_bp,
    activityTargetBp: r.activity_target_bp,
    publishedAt: r.published_at,
    bands: r.target_id ? (bands.get(r.target_id) ?? []) : [],
    revisions: Number(r.revisions ?? 0),
    carriedForward: Boolean(r.carried_forward),
  }));
}

/**
 * What each person's existing customers already carry, one at a time, on
 * Monthly Targets — summed by who each customer is credited to, the SAME
 * rule `targetableCandidates` above and `sales_performance` are both scored
 * by. This is the number a person's own revenue target here is meant to
 * roughly agree with: a manager typing ₹30,00,000 for someone whose
 * customers already total ₹40,00,000 has set a target the customer-level
 * numbers already contradict, and until now there was nowhere on this screen
 * that said so.
 *
 * Deactivated customers are left out, matching what Monthly Targets itself
 * shows — a deactivated account never reaches that table, so its target
 * cannot be the one somebody forgot to update.
 */
export async function existingCustomerTargetTotals(
  period: string,
): Promise<Record<string, number>> {
  const [year, month] = period.split("-").map(Number);
  const rows = await db.execute<{ user_id: string | null; total: string }>(sql`
    select ${creditedToSql("c")} as user_id, coalesce(sum(mt.target_amount), 0) as total
      from monthly_targets mt
      join customers c on c.id = mt.customer_id
     where mt.year = ${year} and mt.month = ${month}
       and c.status not in ('deactivated','lost','dead')
     group by 1
  `);
  const out: Record<string, number> = {};
  for (const r of rows) {
    if (!r.user_id) continue;
    out[r.user_id] = Number(r.total);
  }
  return out;
}

async function bandsByTarget(ids: string[]) {
  const out = new Map<string, TargetRow["bands"]>();
  if (!ids.length) return out;
  const rows = await db.execute<{
    target_id: string;
    category_id: string;
    name: string;
    minimum_bp: number;
    target_bp: number;
    stretch_bp: number;
  }>(sql`
    /*
     * A band is about a FORMULATION now, or about a category where somebody
     * set it before that changed. Both are read, coalesced onto one id and one
     * name, because the screen draws a row either way and re-typing an old
     * band as a new one is the user's decision rather than a migration's.
     */
    select tc.target_id,
           coalesce(tc.formulation_id, tc.category_id) as category_id,
           coalesce(pf.name, pc.name) as name,
           tc.minimum_bp, tc.target_bp, tc.stretch_bp
      from sales_target_categories tc
      left join product_categories pc on pc.id = tc.category_id
      left join product_formulations pf on pf.id = tc.formulation_id
     where tc.target_id in ${sql`(${sql.join(
       ids.map((i) => sql`${i}`),
       sql`, `,
     )})`}
     order by coalesce(pf.name, pc.name)
  `);
  for (const r of rows) {
    const list = out.get(r.target_id) ?? [];
    list.push({
      categoryId: r.category_id,
      name: r.name,
      minimumBp: r.minimum_bp,
      targetBp: r.target_bp,
      stretchBp: r.stretch_bp,
    });
    out.set(r.target_id, list);
  }
  return out;
}

/* --------------------------------------------------------- the history */

export type Baseline = {
  /** Averages over the trailing months, per month. */
  revenuePaise: number;
  millilitres: number;
  newCustomers: number;
  collectionPaise: number;
  monthsCounted: number;
  /** The same months a year earlier, where there are any. */
  lastYearRevenuePaise: number | null;
};

/**
 * What this person has actually been doing, per month.
 *
 * §21 of the brief: the target-setting decision stays with management, and the
 * system's job is to put the trailing average in front of them so the growth
 * they are asking for is a number they chose rather than one they discovered
 * in March. The screen shows the implied growth beside the figure being typed.
 *
 * It reads ORDERS rather than `sales_performance`, deliberately: the cache
 * only holds months somebody has been scored in, and the first target ever set
 * is set before anybody has been scored at all.
 *
 * AND IT READS THE SAME UNIT THE TARGET IS TYPED IN — net of GST, after the
 * discount — which is `coalesce(net_amount_paise, total_amount)`, exactly as
 * `performance-service` scores it. A baseline is a sentence that says "you did
 * this much, so do this much": read GST-inclusive while the figure beside it is
 * typed exclusive, it quietly asks for 18% more than the manager thinks they
 * are asking for, and the growth percentage on the screen is wrong by the same
 * amount in the same breath. The two have to move together or neither is worth
 * showing.
 */
export async function baselineFor(
  userId: string,
  period: string,
  months: number,
): Promise<Baseline> {
  const from = `${addMonths(period, -months)}-01`;
  const to = `${period}-01`;
  const lastYearFrom = `${addMonths(period, -12 - months)}-01`;
  const lastYearTo = `${addMonths(period, -12)}-01`;

  const window = (a: string, b: string) => ({
    start: sql.raw(`'${a} 00:00:00+05:30'::timestamptz`),
    end: sql.raw(`'${b} 00:00:00+05:30'::timestamptz`),
  });
  const w = window(from, to);
  const ly = window(lastYearFrom, lastYearTo);

  const [sales, lastYear, collected, won] = await Promise.all([
    db.execute<{ total: string; n: number }>(sql`
      select coalesce(sum(coalesce(o.net_amount_paise, o.total_amount)), 0) as total,
             count(distinct to_char(o.ordered_at at time zone 'Asia/Kolkata', 'YYYY-MM'))::int as n
        from orders o
        join customers c on c.id = o.customer_id
       where ${orderCountsSql("o")}
         and ${creditedToSql("c")} = ${userId}
         and o.ordered_at >= ${w.start} and o.ordered_at < ${w.end}
    `),
    db.execute<{ total: string }>(sql`
      select coalesce(sum(coalesce(o.net_amount_paise, o.total_amount)), 0) as total
        from orders o
        join customers c on c.id = o.customer_id
       where ${orderCountsSql("o")}
         and ${creditedToSql("c")} = ${userId}
         and o.ordered_at >= ${ly.start} and o.ordered_at < ${ly.end}
    `),
    db.execute<{ total: string }>(sql`
      select coalesce(sum(r.amount), 0) as total
        from payment_receipts r
        join customers c on c.id = r.customer_id
       where ${moneyArrivingSql("r")}
         and ${creditedToSql("c")} = ${userId}
         and r.received_at >= ${sql.raw(`'${from}'::date`)}
         and r.received_at < ${sql.raw(`'${to}'::date`)}
    `),
    db.execute<{ n: number }>(sql`
      with first_order as (
        select o.customer_id, min(o.ordered_at) as first_at
          from orders o
         where ${orderCountsSql("o")}
         group by o.customer_id
      )
      select count(*)::int as n
        from first_order f
        join customers c on c.id = f.customer_id
       where ${creditedToSql("c")} = ${userId}
         and f.first_at >= ${w.start} and f.first_at < ${w.end}
    `),
  ]);

  /*
   * Divide by the months that HAPPENED, not by the months asked for.
   *
   * Somebody who joined two months ago has two months of history, and dividing
   * their total by six would show a third of what they sell — then a target
   * built on it would be a third of what they can do, on their first month.
   * Falling back to the window only where there is nothing at all.
   */
  const monthsCounted = Math.max(1, Number(sales[0]?.n ?? 0));
  const lastYearTotal = Number(lastYear[0]?.total ?? 0);

  // Litres are read from the cache, which is the only place they are resolved
  // — the name-to-SKU matching lives in the performance service and is not
  // worth doing twice.
  const volume = await db.execute<{ total: string; n: number }>(sql`
    select coalesce(sum(volume_actual_ml), 0) as total, count(*)::int as n
      from sales_performance
     where user_id = ${userId}
       and period >= ${addMonths(period, -months)}
       and period < ${period}
  `);
  const volumeMonths = Math.max(1, Number(volume[0]?.n ?? 0));

  return {
    revenuePaise: Math.round(Number(sales[0]?.total ?? 0) / monthsCounted),
    millilitres: Math.round(Number(volume[0]?.total ?? 0) / volumeMonths),
    newCustomers: Math.round(Number(won[0]?.n ?? 0) / monthsCounted),
    collectionPaise: Math.round(Number(collected[0]?.total ?? 0) / monthsCounted),
    monthsCounted,
    lastYearRevenuePaise: lastYearTotal > 0 ? Math.round(lastYearTotal / months) : null,
  };
}

/**
 * THE FORMULATIONS A MIX CAN BE SET ON.
 *
 * Formulations, not the three categories above them: Universal / PU / Nano is
 * too broad to aim a salesman at, and the liquid is the thing he actually
 * sells. The residual — "Other" — sorts last, because it is where value goes
 * rather than something anybody is asked to sell.
 *
 * Still called `mixCategories` by both screens and both pages; renaming it
 * would be a change to five files that alters nothing a user sees, and the
 * word on the SCREEN is what matters here — that reads "formulation" now.
 */
export async function mixCategories(): Promise<
  { id: string; name: string; isResidual: boolean }[]
> {
  /*
   * ACTIVE ONLY, because this is the OFFER — a formulation an admin has
   * retired is one nobody should be aimed at next month. A band already set on
   * one is untouched and goes on scoring: `bandsForTargets` reads it by id and
   * does not ask, since a target somebody typed is a decision and deactivating
   * a liquid mid-month must not silently drop a share out of their score.
   *
   * AND OFFERED ONLY, which is a SECOND question this list used to conflate with
   * the first. `active` says the liquid is in the catalogue; `offer_for_mix` says
   * it is something to aim a month at, and on this book most of the nineteen are
   * not — so a manager picked three bands out of a long alphabetical list every
   * month with nothing marking the three that matter. The residual is offered by
   * a check constraint, so it cannot fall out of here and leave the shares
   * unable to add up.
   *
   * `display_order` HAS BEEN ON THIS TABLE SINCE IT WAS CREATED AND WAS READ BY
   * NOTHING. This was the one list that needed it and it ordered by name, so the
   * column was a promise nothing kept — and an admin who put the three liquids
   * that matter at the top watched them stay in the alphabet. Name is the
   * tiebreaker rather than the sort, so an untouched book still reads
   * alphabetically exactly as before: every row defaults to 0.
   */
  const rows = await db.execute<{ id: string; name: string; is_residual: boolean }>(sql`
    select id, name, is_residual from product_formulations
     where active and offer_for_mix
     order by is_residual, display_order, name
  `);
  return rows.map((r) => ({ id: r.id, name: r.name, isResidual: r.is_residual }));
}

/** Every change made to a published target, newest first. */
export async function revisionsFor(targetId: string) {
  return db.execute<{
    field: string;
    old_value: string | null;
    new_value: string | null;
    reason: string;
    reason_note: string | null;
    changed_by_name: string | null;
    changed_at: Date;
  }>(sql`
    select field, old_value, new_value, reason, reason_note,
           changed_by_name, changed_at
      from sales_target_revisions
     where target_id = ${targetId}
     order by changed_at desc
     limit 100
  `);
}
