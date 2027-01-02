import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE } from "@/lib/business-date";
import {
  settlementRows,
  tourBalance,
  type SettlementRow,
  type TourBalance,
  type TourMoney,
} from "@/lib/engines/tour-settlement";
import { expenseStateSql, paidPaiseSql } from "@/lib/expense-money-sql";
import { tourApprovedSql } from "./tour-service";

/* ---------------------------------------------------------------------------
 * THE OUTSTATION TOUR'S MONEY, read.
 *
 * HRMS, Accounts, the summary and the handset all read these, so a tour cannot
 * come to two different figures. Nothing is stored: every total is read off the
 * tour's expense lines (`settlement_tour_id`) and its payments.
 *
 * A tour appears here once it has a line or a payment, or is under the tour
 * rules. Who may ask is the caller's to check.
 * ------------------------------------------------------------------------- */

type Executor = Pick<typeof db, "execute">;

export type TourMoneyRow = TourMoney & {
  userId: string;
  userName: string;
  to: string;
  cities: string[];
  ended: boolean;
  claimedPaise: number;
  foodPaise: number;
  hotelPaise: number;
  freshUpPaise: number;
  travelPaise: number;
  otherPaise: number;
  /** Lines waiting for HR. */
  pendingCount: number;
  pendingPaise: number;
  claimApprovedPaise: number | null;
  /** The total moved after HR approved the claim. */
  changedAfterApproval: boolean;
  advanceRequestedCount: number;
  /** Approved advances not yet paid in full. */
  advanceToPayPaise: number;
};

type Raw = Record<string, unknown>;
const n = (v: unknown) => Number(v ?? 0);

export async function tourMoneyRows(
  filter: { userId?: string; tourId?: string } = {},
  ex: Executor = db,
): Promise<TourMoneyRow[]> {
  const where: SQL[] = [sql`true`];
  if (filter.userId) where.push(sql`t.user_id = ${filter.userId}`);
  if (filter.tourId) where.push(sql`t.id = ${filter.tourId}`);
  const rows = await ex.execute<Raw>(sql`
    with lines as (
      select e.settlement_tour_id as tour_id,
             coalesce(e.kind, e.category::text) as kind,
             e.amount_paise as claimed,
             ${paidPaiseSql("e")} as worth,
             ${expenseStateSql("e")} as state
        from mbos_expenses e
       where e.settlement_tour_id is not null and e.superseded_by_id is null
    )
    select t.id as "tourId", t.user_id as "userId", u.name as "userName",
           t.start_date::text as "from", coalesce(t.ended_on, t.end_date)::text as "to",
           t.cities, t.ended_at is not null as ended,
           t.claim_approved_at is not null as "claimApproved",
           t.claim_approved_paise as "claimApprovedPaise",
           l.*, p.paid as "paidPaise", a.requested as "advanceRequestedCount", a.to_pay as "advanceToPayPaise"
      from mbos_tours t
      join users u on u.id = t.user_id
      cross join lateral (
        select coalesce(sum(claimed), 0) as "claimedPaise",
               coalesce(sum(worth), 0) as "expensePaise",
               coalesce(sum(worth) filter (where kind = 'food'), 0) as "foodPaise",
               coalesce(sum(worth) filter (where kind = 'lodging'), 0) as "hotelPaise",
               coalesce(sum(worth) filter (where kind = 'fresh_up'), 0) as "freshUpPaise",
               coalesce(sum(worth) filter (where kind in ('travel', 'local_transport')), 0) as "travelPaise",
               coalesce(sum(worth) filter (where kind not in ('food', 'lodging', 'fresh_up', 'travel', 'local_transport')), 0) as "otherPaise",
               count(*) filter (where state = 'pending') as "pendingCount",
               coalesce(sum(claimed) filter (where state = 'pending'), 0) as "pendingPaise",
               count(*) as lines
          from lines where lines.tour_id = t.id
      ) l
      cross join lateral (
        select coalesce(sum(amount_paise), 0) as paid, count(*) as n
          from mbos_tour_payments p where p.tour_id = t.id and p.voided_at is null
      ) p
      cross join lateral (
        select count(*) filter (where a.status = 'requested') as requested,
               coalesce(sum(greatest(a.approved_paise - coalesce(
                 (select sum(x.amount_paise) from mbos_tour_payments x
                   where x.advance_id = a.id and x.voided_at is null), 0), 0))
                 filter (where a.status = 'approved'), 0) as to_pay,
               count(*) as n
          from mbos_tour_advances a where a.tour_id = t.id
      ) a
     where ${sql.join(where, sql` and `)}
       and (l.lines > 0 or p.n > 0 or a.n > 0)
     order by t.start_date desc, t.id
  `);

  return (rows as unknown as Raw[]).map((r) => {
    const expensePaise = n(r.expensePaise);
    const claimApprovedPaise = r.claimApprovedPaise == null ? null : n(r.claimApprovedPaise);
    const claimApproved = r.claimApproved === true;
    return {
      tourId: String(r.tourId),
      userId: String(r.userId),
      userName: String(r.userName),
      from: String(r.from),
      to: String(r.to),
      cities: (r.cities as string[] | null) ?? [],
      ended: r.ended === true,
      claimApproved,
      claimApprovedPaise,
      changedAfterApproval: claimApproved && claimApprovedPaise !== expensePaise,
      expensePaise,
      paidPaise: n(r.paidPaise),
      claimedPaise: n(r.claimedPaise),
      foodPaise: n(r.foodPaise),
      hotelPaise: n(r.hotelPaise),
      freshUpPaise: n(r.freshUpPaise),
      travelPaise: n(r.travelPaise),
      otherPaise: n(r.otherPaise),
      pendingCount: n(r.pendingCount),
      pendingPaise: n(r.pendingPaise),
      advanceRequestedCount: n(r.advanceRequestedCount),
      advanceToPayPaise: n(r.advanceToPayPaise),
    };
  });
}

export type TourAdvanceRow = {
  id: string;
  tourId: string;
  userId: string;
  requestedPaise: number;
  approvedPaise: number | null;
  paidPaise: number;
  status: "requested" | "approved" | "rejected";
  reason: string | null;
  decisionNote: string | null;
  requestedAt: string;
};

export async function tourAdvances(
  filter: { userId?: string; tourId?: string } = {},
): Promise<TourAdvanceRow[]> {
  const rows = await db.execute<Raw>(sql`
    select a.id, a.tour_id as "tourId", a.user_id as "userId", a.requested_paise as "requestedPaise",
           a.approved_paise as "approvedPaise", a.status::text as status, a.reason,
           a.decision_note as "decisionNote",
           to_char(a.requested_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD') as "requestedAt",
           coalesce((select sum(p.amount_paise) from mbos_tour_payments p
                      where p.advance_id = a.id and p.voided_at is null), 0) as "paidPaise"
      from mbos_tour_advances a
     where true
       ${filter.userId ? sql`and a.user_id = ${filter.userId}` : sql``}
       ${filter.tourId ? sql`and a.tour_id = ${filter.tourId}` : sql``}
     order by a.requested_at desc, a.id
  `);
  return (rows as unknown as Raw[]).map((r) => ({
    ...(r as unknown as TourAdvanceRow),
    requestedPaise: n(r.requestedPaise),
    approvedPaise: r.approvedPaise == null ? null : n(r.approvedPaise),
    paidPaise: n(r.paidPaise),
  }));
}

export type TourPaymentRow = {
  id: string;
  tourId: string;
  userId: string;
  userName: string;
  advanceId: string | null;
  kind: "advance" | "settlement";
  amountPaise: number;
  paidOn: string;
  mode: "gpay" | "bank";
  reference: string;
  note: string | null;
  recordedByName: string | null;
  voided: boolean;
  voidReason: string | null;
};

export async function tourPayments(
  filter: { userId?: string; tourId?: string } = {},
): Promise<TourPaymentRow[]> {
  const rows = await db.execute<Raw>(sql`
    select p.id, p.tour_id as "tourId", p.user_id as "userId", u.name as "userName",
           p.advance_id as "advanceId", p.kind::text as kind, p.amount_paise as "amountPaise",
           p.paid_on::text as "paidOn", p.mode::text as mode, p.reference, p.note,
           rb.name as "recordedByName", p.voided_at is not null as voided, p.void_reason as "voidReason"
      from mbos_tour_payments p
      join users u on u.id = p.user_id
      left join users rb on rb.id = p.recorded_by_id
     where true
       ${filter.userId ? sql`and p.user_id = ${filter.userId}` : sql``}
       ${filter.tourId ? sql`and p.tour_id = ${filter.tourId}` : sql``}
     order by p.paid_on desc, p.recorded_at desc
  `);
  return (rows as unknown as Raw[]).map((r) => ({
    ...(r as unknown as TourPaymentRow),
    amountPaise: n(r.amountPaise),
    voided: r.voided === true,
  }));
}

export type SalesmanTourLedger = {
  userId: string;
  userName: string;
  balance: TourBalance;
  tours: TourMoneyRow[];
  settlement: SettlementRow[];
};

/** One ledger a salesman, everybody with anything on a tour. */
export async function tourLedgers(userId?: string): Promise<SalesmanTourLedger[]> {
  const rows = await tourMoneyRows({ userId });
  const by = new Map<string, TourMoneyRow[]>();
  for (const r of rows) by.set(r.userId, [...(by.get(r.userId) ?? []), r]);
  return [...by.entries()]
    .map(([id, tours]) => ({
      userId: id,
      userName: tours[0]!.userName,
      balance: tourBalance(tours),
      tours,
      settlement: settlementRows(tours),
    }))
    .sort((a, b) => a.userName.localeCompare(b.userName));
}

export type TourMonthRow = {
  /** `YYYY-MM` of the day the money was spent. */
  month: string;
  foodPaise: number;
  hotelPaise: number;
  freshUpPaise: number;
  travelPaise: number;
  otherPaise: number;
  totalPaise: number;
};

/** Approved tour expense by month, for the management summary. */
export async function tourExpenseByMonth(months = 12): Promise<TourMonthRow[]> {
  const rows = await db.execute<Raw>(sql`
    with lines as (
      select to_char(e.expense_date, 'YYYY-MM') as month,
             coalesce(e.kind, e.category::text) as kind,
             ${paidPaiseSql("e")} as worth
        from mbos_expenses e
       where e.settlement_tour_id is not null and e.superseded_by_id is null
    )
    select month,
           coalesce(sum(worth) filter (where kind = 'food'), 0) as "foodPaise",
           coalesce(sum(worth) filter (where kind = 'lodging'), 0) as "hotelPaise",
           coalesce(sum(worth) filter (where kind = 'fresh_up'), 0) as "freshUpPaise",
           coalesce(sum(worth) filter (where kind in ('travel', 'local_transport')), 0) as "travelPaise",
           coalesce(sum(worth) filter (where kind not in ('food', 'lodging', 'fresh_up', 'travel', 'local_transport')), 0) as "otherPaise",
           coalesce(sum(worth), 0) as "totalPaise"
      from lines
     group by month
     order by month desc
     limit ${months}
  `);
  return (rows as unknown as Raw[]).map((r) => ({
    month: String(r.month),
    foodPaise: n(r.foodPaise),
    hotelPaise: n(r.hotelPaise),
    freshUpPaise: n(r.freshUpPaise),
    travelPaise: n(r.travelPaise),
    otherPaise: n(r.otherPaise),
    totalPaise: n(r.totalPaise),
  }));
}

export type TourHead = {
  id: string;
  userId: string;
  userName: string;
  from: string;
  to: string;
  cities: string[];
  /** `YYYY-MM-DDTHH:mm` in India, for the time boxes. */
  startedAt: string | null;
  endedAt: string | null;
  cancelled: boolean;
  underRules: boolean;
};

export async function tourHead(tourId: string, rulesFrom: string | null): Promise<TourHead | null> {
  const [r] = await db.execute<Raw>(sql`
    select t.id, t.user_id as "userId", u.name as "userName",
           t.start_date::text as "from", coalesce(t.ended_on, t.end_date)::text as "to", t.cities,
           to_char(t.started_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD"T"HH24:MI') as "startedAt",
           to_char(t.ended_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD"T"HH24:MI') as "endedAt",
           t.cancelled_at is not null as cancelled
      from mbos_tours t
      join users u on u.id = t.user_id
     where t.id = ${tourId}
  `);
  if (!r) return null;
  const head = r as unknown as Omit<TourHead, "underRules">;
  return { ...head, cities: head.cities ?? [], underRules: !!rulesFrom && head.from >= rulesFrom };
}

/**
 * A salesman's own tour money, for the handset: tours under the rules from the
 * last two months and ahead, his nights, his advances and his balance.
 */
export async function myTourMoney(userId: string, rulesFrom: string | null) {
  if (!rulesFrom) return { on: false as const, tours: [], balance: tourBalance([]) };
  const rows = await db.execute<Raw>(sql`
    select t.id, t.start_date::text as "from", coalesce(t.ended_on, t.end_date)::text as "to",
           t.cities, t.ended_at is not null as ended, t.claim_approved_at is not null as settled
      from mbos_tours t
     where t.user_id = ${userId}
       and t.cancelled_at is null
       and t.start_date >= ${rulesFrom}::date
       and t.end_date >= (now() at time zone ${APP_TIMEZONE})::date - 60
       and ${tourApprovedSql(sql`t.id`)}
     order by t.start_date desc
     limit 20
  `);
  const [money, advances, payments, nights] = await Promise.all([
    tourMoneyRows({ userId }),
    tourAdvances({ userId }),
    tourPayments({ userId }),
    db.execute<Raw>(sql`
      select n.tour_id as "tourId", n.night::text as night, n.type, n.hotel_name as "hotelName", n.city
        from mbos_tour_nights n join mbos_tours t on t.id = n.tour_id
       where t.user_id = ${userId}
    `),
  ]);
  const due = new Map(settlementRows(money).map((s) => [s.tourId, s.duePaise]));
  return {
    on: true as const,
    balance: tourBalance(money),
    tours: (rows as unknown as Raw[]).map((r) => {
      const id = String(r.id);
      const m = money.find((x) => x.tourId === id);
      return {
        id,
        from: String(r.from),
        to: String(r.to),
        cities: (r.cities as string[] | null) ?? [],
        ended: r.ended === true,
        approved: r.settled === true,
        foodPaise: m?.foodPaise ?? 0,
        expensePaise: m?.expensePaise ?? 0,
        pendingPaise: m?.pendingPaise ?? 0,
        paidPaise: m?.paidPaise ?? 0,
        duePaise: due.get(id) ?? 0,
        nights: (nights as unknown as Raw[])
          .filter((x) => x.tourId === id)
          .map((x) => ({ night: String(x.night), type: String(x.type), hotelName: (x.hotelName as string | null) ?? null, city: (x.city as string | null) ?? null })),
        advances: advances
          .filter((a) => a.tourId === id)
          .map((a) => ({
            id: a.id,
            requestedPaise: a.requestedPaise,
            approvedPaise: a.approvedPaise,
            paidPaise: a.paidPaise,
            status: a.status,
            note: a.decisionNote,
          })),
        payments: payments
          .filter((p) => p.tourId === id && !p.voided)
          .map((p) => ({ paidOn: p.paidOn, amountPaise: p.amountPaise, kind: p.kind, reference: p.reference })),
      };
    }),
  };
}
