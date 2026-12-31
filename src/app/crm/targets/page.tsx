import { requireUser } from "@/lib/auth";
import { canFor } from "@/lib/access-control";
import { getScope, scopeLabel } from "@/lib/scope";
import { currentPeriod, listAmFilterOptions } from "@/lib/queries";
import { listTargetsPage, resolveTargetCustomerIds } from "@/lib/services/worklist-services";
import { brandLinesFor, brandSummaryFor } from "@/lib/services/brand-target-service";
import { MonthlyTargetsScreen } from "@/components/customers/monthly-targets-screen";
import { readTopCustomersAnalyticsTab } from "@/components/customers/top-customers-analytics-tab";
import { readTopCustomersTab } from "@/components/customers/top-customers-tab";

export const metadata = { title: "Monthly targets - MahekOne CRM" };

/**
 * Filters and the page live in the URL, the same as the customers list —
 * so the list is filtered and counted in Postgres, and a manager's whole
 * team is not sent over the wire to show twenty-five of it.
 */
export default async function TargetsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const one = (k: string) => {
    const v = params[k];
    const s = Array.isArray(v) ? v[0] : v;
    return s && s.trim() ? s.trim() : undefined;
  };

  const user = await requireUser();
  const scope = await getScope(user);
  // A malformed ?period= falls back to this month rather than reaching SQL.
  const typedPeriod = one("period");
  const activePeriod = typedPeriod && /^\d{4}-(0[1-9]|1[0-2])$/.test(typedPeriod) ? typedPeriod : await currentPeriod();

  const canSet = await canFor(user, "target.set");
  const perPage = Number(one("per") ?? 25);
  const [page, amOptions] = await Promise.all([
    listTargetsPage(activePeriod, {
      query: one("q"),
      status: one("status"),
      salesAm: one("sales"),
      salesManager: one("salesmanager"),
      backOfficeAm: one("backoffice"),
      source: one("source"),
      progress: one("progress"),
      sort: one("sort"),
      page: Number(one("page") ?? 1) || 1,
      perPage: [25, 50, 100].includes(perPage) ? perPage : 25,
    }),
    // The SAME names the Customers filter offers — read from the columns
    // the sheet actually fills, most of whom have no MahekOne account.
    listAmFilterOptions(),
  ]);
  const top =
    one("view") === "top"
      ? await readTopCustomersAnalyticsTab(one, "/crm/targets", "/crm/customers/{id}")
      : await readTopCustomersTab(one, "/crm/targets", "/crm/customers/{id}");
  // The page's rows are already narrowed to this reader, and the summary
  // runs over the same filters the list did.
  const [brandLines, brandSummary] =
    top.view === "targets"
      ? await Promise.all([
          brandLinesFor(page.rows.map((r) => r.customerId), activePeriod),
          resolveTargetCustomerIds(
            activePeriod,
            {
              query: one("q"),
              status: one("status"),
              salesAm: one("sales"),
              salesManager: one("salesmanager"),
              backOfficeAm: one("backoffice"),
              source: one("source"),
              progress: one("progress"),
            },
            "listed",
          ).then((ids) => brandSummaryFor(ids, activePeriod)),
        ])
      : [{}, []];
  return (
    <MonthlyTargetsScreen
      brandLines={brandLines}
      brandSummary={brandSummary}
      view={top.view}
      topContent={top.topContent}
      app="crm"
      basePath="/crm/targets"
      customerHrefTemplate="/crm/customers/{id}"
      scopeLabel={scopeLabel(scope, user)}
      canSet={canSet}
      period={activePeriod}
      rows={page.rows}
      filters={{
        query: one("q") ?? "",
        status: one("status") ?? "",
        salesAm: one("sales") ?? "",
        salesManager: one("salesmanager") ?? "",
        backOfficeAm: one("backoffice") ?? "",
        source: one("source") ?? "",
        progress: one("progress") ?? "",
        sort: one("sort") ?? "",
        perPage: [25, 50, 100].includes(perPage) ? perPage : 25,
      }}
      pageInfo={{
        page: page.page,
        pageCount: page.pageCount,
        total: page.total,
        bookTotal: page.bookTotal,
      }}
      totals={page.totals}
      allocation={page.allocation}
      amOptions={amOptions}
    />
  );
}
