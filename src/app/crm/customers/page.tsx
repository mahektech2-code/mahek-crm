import { requireUser } from "@/lib/auth";
import { decidableStatusRequests } from "@/lib/services/status-approval";
import { canFor } from "@/lib/access-control";
import { getConfig } from "@/lib/config/store";
import { getScope, scopeLabel, managesHere } from "@/lib/scope";
import {
  listAmFilterOptions,
  listPlaceFilterOptions,
  listAssignableUsers,
  listBackOfficeCandidates,
  listCustomersPage,
  salesManagerSuggestions,
  today,
} from "@/lib/queries";
import { customerStatusLabel } from "@/lib/format";
import { accountTypeParam } from "@/lib/account-types";
import { relationshipParam } from "@/lib/relationship-stage";
import { placeFilterParams } from "@/lib/place-filters";
import { CustomersScreen } from "@/components/customers/customers-screen";

export const metadata = { title: "Customers - MahekOne CRM" };

/**
 * Filters and the page live in the URL rather than in component state.
 *
 * The list is filtered and counted in Postgres now, so the server has to be
 * told what to fetch — and once it is in the address, a telecaller can send
 * somebody "the slow payers in Nashik" as a link, and the back button walks
 * back through what they were looking at instead of dropping them at the top
 * of an unfiltered book.
 */
export default async function CustomersPage({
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
  /* A manager OF THE CRM — `isManager` was the widest level held in any app. */
  const managerHere = await managesHere(user, "crm");
  const scope = await getScope(user);
  // The SERVER's working day, for the Next call column — a client component
  // may not read the clock in render, and a laptop set to the wrong date must
  // not change which dates read as past.
  const day = await today();

  const perPage = Number(one("per") ?? 25);
  const decidable = await decidableStatusRequests(user);
  const [page, team, config, backOfficePeople, amOptions, placeOptions, salesManagerSuggested] =
    await Promise.all([
      listCustomersPage({
        query: one("q"),
        status: one("status"),
        salesAm: one("sales"),
        salesManager: one("salesmanager"),
        backOfficeAm: one("backoffice"),
        places: placeFilterParams(one),
        // "yes" / "no" / "delivered" — the third is the evidence filter, and
        // the one the conversion work is actually done from. Validated rather
        // than cast: `?party=nonsense` is a typed value the query would carry
        // into a clause that matches nothing, and an empty list reads as a
        // lost book.
        thirdParty: accountTypeParam(one("party")),
        relationship: relationshipParam(one("rel")),
        sort: one("sort"),
        page: Number(one("page") ?? 1) || 1,
        perPage: [25, 50, 100].includes(perPage) ? perPage : 25,
      }),
      // The staff list, NOT the reader's scope — see `listAssignableUsers`.
      // Built from `listTeam()` this offered an admin on My book exactly one
      // person: themselves.
      listAssignableUsers(),
      getConfig(),
      listBackOfficeCandidates(),
      listAmFilterOptions(),
      // Read here rather than cached anywhere: shops arrive from the sheet
      // with new spellings constantly, so the list has to be as fresh as the
      // page it is drawn on.
      listPlaceFilterOptions(placeFilterParams(one)),
      salesManagerSuggestions(),
    ]);

  return (
    <CustomersScreen
      app="crm"
      scopeLabel={scopeLabel(scope, user)}
      isManager={managerHere}
      // Asked of the same function the action asks, so a visible button and a
      // permitted action can never disagree. The action checks again anyway —
      // a disabled control is not a permission.
      canClassify={await canFor(user, "customer.classify")}
      canReassign={await canFor(user, "customer.reassign")}
      // A different question, and a more generous answer: the sales manager
      // seat drives no queue, no scope and no target, so a manager may set it
      // while the two beside it stay accounts' and admin's.
      canAssignSalesManager={await canFor(user, "customer.assignSalesManager")}
      amReasons={config["people.amChangeReasons"]}
      amSearchThreshold={config["people.pickerSearchThreshold"]}
      amOptions={amOptions}
      placeOptions={placeOptions}
      team={team.map((t) => ({ id: t.id, name: t.name, role: t.role }))}
      backOfficePeople={backOfficePeople}
      // The same list — this seat needs no login either, and several of the
      // people running a sales line here have never signed in.
      salesManagerPeople={backOfficePeople}
      salesManagerSuggestions={salesManagerSuggested}
      filters={{
        query: one("q") ?? "",
        status: one("status") ?? "",
        salesAm: one("sales") ?? "",
        salesManager: one("salesmanager") ?? "",
        backOfficeAm: one("backoffice") ?? "",
        places: placeFilterParams(one),
        // The validated codes straight through — `,`-separated for more than
        // one. The screen turns codes back into the control's own words.
        accountType: accountTypeParam(one("party")) ?? "",
        relationship: relationshipParam(one("rel")) ?? "",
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
      todayIso={day}
      rows={page.rows.map((c) => ({
        id: c.id,
        name: c.name,
        contactPerson: c.contactPerson,
        phone: c.phone,
        city: c.city,
        place: c.place ?? null,
        ownerId: c.ownerId,
        salesAmId: c.salesAmId,
        salesManagerId: c.salesManagerId,
        amDecidedAt: c.amDecidedAt,
        ownerName: c.ownerName,
        kind: c.kind,
        leadSource: c.leadSource,
        salesAmName: c.salesAmName,
        salesManagerName: c.salesManagerName,
        backOfficeAmId: c.backOfficeAmId,
        backOfficeAmName: c.backOfficeAmName,
        status: customerStatusLabel(c),
        lastOrderDate: c.lastOrderDate,
        lastContactAt: c.lastContactDate,
        outstanding: c.outstanding,
        slowPayer: c.slowPayer,
        openComplaints: c.openComplaints,
        gstin: c.gstin,
        creditTermDays: c.creditTermDays,
        cycleDays: c.cycleDays,
        route: c.route,
        deactivationRequested: c.deactivationRequested,
        mayDecideDeactivation: decidable.deactivate.has(c.id),
        thirdParty: c.thirdParty,
        relationshipStage: c.relationshipStage ?? null,
        deliveredOrders: c.deliveredOrders,
        servedShops: c.servedShops,
        nextStep: c.nextStep,
        reactivationRequested: c.reactivationRequested,
        reactivationReason: c.reactivationReason,
        birthdays: c.birthdays ?? [],
      }))}
    />
  );
}
