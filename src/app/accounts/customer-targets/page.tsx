import { canFor, requireCapability } from "@/lib/access-control";
import { getScope, scopeLabel } from "@/lib/scope";
import { requireUser } from "@/lib/auth";
import { requireAppForPage } from "@/lib/access";
import { currentPeriod, listAmFilterOptions } from "@/lib/queries";
import { listTargetsPage, resolveTargetCustomerIds } from "@/lib/services/worklist-services";
import { brandLinesFor, brandSummaryFor } from "@/lib/services/brand-target-service";
import { MonthlyTargetsScreen } from "@/components/customers/monthly-targets-screen";
import { readTopCustomersTab } from "@/components/customers/top-customers-tab";

export const metadata = { title: "Customer targets — Accounts — MahekOne" };

/**
 * Monthly targets, on the Accounts side.
 *
 * The SAME reads and the SAME actions the CRM's own targets screen uses —
 * `listTargets`, `setTarget` and `setTargetsBulk` — because
 * this is not a second target system, it is `/crm/targets` reached from a
 * second door. Accounts hold `apps: ["accounts"]` and are redirected out of
 * the CRM before they reach it, the same way `src/app/crm/layout.tsx`
 * redirects them out before they reach a customer record — without this page
 * the capability granted in `lib/access-control.ts` would belong to people
 * who had nowhere to use it.
 *
 * Kept as its OWN module and route rather than a third tab on the Accounts
 * "Sales targets" screen: that screen is the five-figure KPI target set on a
 * PERSON; this one is a rupee quota set on a CUSTOMER. Folding a customer
 * grain and a person grain into one screen with tabs would answer "what is
 * this person's target" and "what is this customer's target" from the same
 * page without ever saying which question a given tab was answering.
 *
 * `target.set` is checked HERE as well as in every action it guards. The
 * action is the rule — a server action is a URL and a hidden button is not a
 * permission — but a screen that renders and then refuses every save is worse
 * than one that is simply not there.
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  /* The layout's gate first, so a refused visit ends in its redirect rather than a thrown refusal. */
  await requireAppForPage((await requireUser()).id, "accounts");
  await requireCapability("target.set");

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
    listAmFilterOptions(),
  ]);
  const top = await readTopCustomersTab(one, "/accounts/customer-targets", "/accounts/ledger?customer={id}");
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
      app="accounts"
      basePath="/accounts/customer-targets"
      customerHrefTemplate="/accounts/ledger?customer={id}"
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
