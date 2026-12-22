import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE, addDays, addMonths, type BusinessDate } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import {
  MIN_BILLS_TO_PROJECT,
  MIN_DAYS_TO_PROJECT,
  averages,
  changePercent,
  monthFigure,
  trend,
  type BillDay,
  type MonthFigure,
} from "@/lib/engines/top-customer-analytics";
import { confidenceBand } from "@/lib/engines/buying-cycle";
import { bandFor } from "@/lib/engines/inactivity";
import { customerStatusLabel } from "@/lib/format";
import { forecast } from "@/lib/engines/performance";
import { orderCountsSql } from "@/lib/order-status";
import { today } from "@/lib/recompute";
import { workingDaysIn } from "@/lib/services/performance-service";
import { topCustomersReport, type TopCustomerMetric, type TopCustomersReport } from "@/lib/services/top-customers-service";
import type { TopCustomerSpan } from "@/lib/top-customers-period";

/* ---------------------------------------------------------------------------
 * The CRM Top customers tab.
 *
 * WHO is on the list, their company rank and share are the stored monthly
 * report's — `topCustomersReport`, untouched, scope included. This only reads
 * what to show BESIDE those rows, for the customers that report already let
 * this person see, so nothing here can widen anybody's view.
 *
 * Sales are bills by bill date, excluding GST, exactly as `billedValueSql`
 * values them: the order's net, else its total, else the bill's amount, and a
 * bill whose order does not count is left out.
 * ------------------------------------------------------------------------- */

export type SalesNote = {
  month: string;
  reason: string;
  details: string | null;
  by: string;
  at: string;
};

export type AnalyticsRow = {
  id: string;
  rank: number;
  name: string;
  location: string;
  thirdParty: boolean;
  salesAmName: string | null;
  backOfficeAmName: string | null;
  /** This row's value and share in the ranking period, as the report holds them. */
  rankedValuePaise: number;
  sales: number;
  bills: number;
  previous: number;
  lastYear: number;
  vsPrevious: number | null;
  vsLastYear: number | null;
  average: number | null;
  trend: MonthFigure[];
  lastOrder: string | null;
  usualGap: number | null;
  nextOrder: string | null;
  nextNote: string;
  status: string;
  avgBill: number | null;
  historyBills: number;
  historyMonths: number;
  avgMonth: number | null;
  billsPerMonth: number | null;
  monthToDate: number;
  monthBills: number;
  expected: number | null;
  notes: SalesNote[];
};

export type TopAnalytics = {
  report: TopCustomersReport;
  month: string;
  currentMonth: string;
  /** The day of the month the selected month runs to; 31 for a whole month. */
  uptoDay: number;
  today: string;
  monthOptions: string[];
  workingDays: { elapsed: number; total: number };
  expectedTotal: number | null;
  editable: boolean;
  rows: AnalyticsRow[];
};

export async function topCustomersAnalytics(
  span: TopCustomerSpan,
  metric: TopCustomerMetric,
  askedMonth: string | undefined,
): Promise<TopAnalytics> {
  const [report, day, config] = await Promise.all([topCustomersReport(span, metric), today(), getConfig()]);
  const currentMonth = day.slice(0, 7);
  const monthOptions = Array.from({ length: 13 }, (_, i) => addMonths(currentMonth, -i));
  const month = askedMonth && monthOptions.includes(askedMonth) ? askedMonth : currentMonth;
  const isCurrent = month === currentMonth;
  const uptoDay = isCurrent ? Number(day.slice(8, 10)) : 31;

  const ids = report.rows.map((r) => r.id);
  const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const from = `${addMonths(currentMonth, -24)}-01`;

  const [billRows, customerRows, orderRows, noteRows, workingDays] = await Promise.all([
    ids.length
      ? db.execute<{ customer_id: string; d: string; v: string; n: number }>(sql`
          select b.customer_id, to_char(b.bill_date, 'YYYY-MM-DD') as d,
                 sum(coalesce(o.net_amount_paise, o.total_amount, b.amount))::text as v,
                 count(*)::int as n
            from bills b left join orders o on o.id = b.order_id
           where b.customer_id in (${idList})
             and b.bill_date >= ${from}::date and b.bill_date <= ${day}::date
             and (o.id is null or ${orderCountsSql("o")})
           group by 1, 2
        `)
      : [],
    ids.length
      ? db.execute<{ id: string; status: string; status_word: string | null; cycle_days: number; cycle_is_default: boolean; cycle_confidence: number | null }>(sql`
          select id, status::text as status, status_word, cycle_days, cycle_is_default, cycle_confidence
            from customers where id in (${idList})
        `)
      : [],
    /* Orders this customer was billed for — never goods delivered to a shop
       somebody else is invoiced for, and never an unapproved order. */
    ids.length
      ? db.execute<{ customer_id: string; d: string }>(sql`
          select o.customer_id, to_char(max(o.ordered_at) at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD') as d
            from orders o
           where o.customer_id in (${idList}) and ${orderCountsSql("o")}
           group by 1
        `)
      : [],
    ids.length
      ? db.execute<{ customer_id: string; month: string; reason: string; details: string | null; by: string; at: string }>(sql`
          select customer_id, month, reason, details, created_by_name as by,
                 to_char(created_at at time zone ${APP_TIMEZONE}, 'DD Mon YYYY') as at
            from customer_sales_notes
           where customer_id in (${idList})
           order by month desc, created_at desc
        `)
      : [],
    workingDaysIn(currentMonth, day),
  ]);

  const billsBy = new Map<string, BillDay[]>();
  for (const b of billRows) {
    const list = billsBy.get(b.customer_id) ?? [];
    list.push({ date: b.d, value: Number(b.v), bills: Number(b.n) });
    billsBy.set(b.customer_id, list);
  }
  const customerBy = new Map(customerRows.map((c) => [c.id, c]));
  const orderBy = new Map(orderRows.map((o) => [o.customer_id, o.d]));

  const project = (actual: number, todays: number, bills: number): number | null =>
    bills >= MIN_BILLS_TO_PROJECT && workingDays.elapsed >= MIN_DAYS_TO_PROJECT
      ? forecast({
          actual,
          target: 0,
          workingDaysElapsed: workingDays.elapsed,
          workingDaysTotal: workingDays.total,
          actualToday: todays,
        }).projected
      : null;

  let total = 0;
  let totalToday = 0;
  let totalBills = 0;

  const rows: AnalyticsRow[] = report.rows.map((r) => {
    const days = billsBy.get(r.id) ?? [];
    const now = monthFigure(days, month, uptoDay);
    const prev = monthFigure(days, addMonths(month, -1), uptoDay);
    const ly = monthFigure(days, addMonths(month, -12), uptoDay);
    const mtd = monthFigure(days, currentMonth, Number(day.slice(8, 10)));
    const todays = days.find((d) => d.date === day)?.value ?? 0;
    total += mtd.value;
    totalToday += todays;
    totalBills += mtd.bills;

    const history = averages(days, addMonths(currentMonth, -1));
    /* The 12-month comparison: completed months only for the part month. */
    const comparisonAverage = averages(days, isCurrent ? addMonths(month, -1) : month).avgMonth;

    const c = customerBy.get(r.id);
    const lastOrder = orderBy.get(r.id) ?? null;
    const gap = c && !c.cycle_is_default && !r.thirdParty ? c.cycle_days : null;
    const band = lastOrder && gap ? bandFor({ lastOrderDate: lastOrder as BusinessDate, cycleDays: gap }, day, config) : null;
    /* THE SAME WORD EVERY OTHER SCREEN SHOWS (requirement 13): the closed
       statuses, then the resolver's cached Active / At Risk / Inactive. A shop
       without a measured cycle or an invoiced order keeps "Not enough history". */
    const word = c ? customerStatusLabel({ status: c.status, statusWord: c.status_word, thirdParty: r.thirdParty }) : null;
    const status =
      word === "Deactivated" || word === "Dead" || word === "Lost" ? word : r.thirdParty ? "Third party" : band && word ? word : "Not enough history";

    let nextOrder: string | null = null;
    let nextNote = "Insufficient history";
    if (c?.status === "deactivated" || c?.status === "dead" || c?.status === "lost" || (band !== null && word === "Inactive")) {
      nextNote = `No estimate: ${status.toLowerCase()}`;
    } else if (lastOrder && gap) {
      if (confidenceBand(c?.cycle_confidence ?? null) === "very-low") {
        nextNote = "No estimate: orders are irregular";
      } else {
        nextOrder = addDays(lastOrder as BusinessDate, gap);
        nextNote = nextOrder < day ? "Overdue" : nextOrder === day ? "Due today" : "Estimate";
      }
    }

    return {
      id: r.id,
      rank: r.rank,
      name: r.name,
      location: r.location,
      thirdParty: r.thirdParty,
      salesAmName: r.salesAmName,
      backOfficeAmName: r.backOfficeAmName,
      rankedValuePaise: r.valuePaise,
      sales: now.value,
      bills: now.bills,
      previous: prev.value,
      lastYear: ly.value,
      vsPrevious: changePercent(now.value, prev.value),
      vsLastYear: changePercent(now.value, ly.value),
      average: comparisonAverage,
      trend: trend(days, month, uptoDay),
      lastOrder,
      usualGap: gap,
      nextOrder,
      nextNote,
      status,
      avgBill: history.avgBill,
      historyBills: history.bills,
      historyMonths: history.months,
      avgMonth: history.avgMonth,
      billsPerMonth: history.billsPerMonth,
      monthToDate: mtd.value,
      monthBills: mtd.bills,
      expected: project(mtd.value, todays, mtd.bills),
      notes: noteRows
        .filter((n) => n.customer_id === r.id)
        .map((n) => ({ month: n.month, reason: n.reason, details: n.details, by: n.by, at: n.at })),
    };
  });

  return {
    report,
    month,
    currentMonth,
    uptoDay,
    today: day,
    monthOptions,
    workingDays,
    expectedTotal: project(total, totalToday, totalBills),
    editable: month === currentMonth || month === addMonths(currentMonth, -1),
    rows,
  };
}
