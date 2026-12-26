import { priceListDoorCanManage } from "@/lib/price-list-door";
import { notFound, redirect } from "next/navigation";
import { resolveCustomerId } from "@/lib/services/customer-alias-service";
import { customerRecordDetail } from "@/lib/services/customer-record-service";
import { orderCountsSql } from "@/lib/order-status";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders, payments } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import {
  assertCustomerInScope,
  NotPermittedError,
} from "@/lib/access-control";
import {
  currentPeriod,
  customerMessages,
  customerTimeline,
  customerTimelineCounts,
  getCustomer,
  listAmChanges,
  listBackOfficeCandidates,
  today,
} from "@/lib/queries";
import { getFollowUpDetail } from "@/lib/services/payment-service";
import {
  deliveryAddressesFor,
  distributorsFor,
  suggestedDistributors,
} from "@/lib/services/distributor-service";
import { canFor, levelInApp } from "@/lib/access-control";
import { getConfig } from "@/lib/config/store";
import { popularProducts } from "@/lib/services/product-service";
import { cached } from "@/lib/reference-cache";
import {
  customerPricing,
  pricingOptions,
} from "@/lib/services/price-list-service";
import { quickNotes as quickNotesTable } from "@/db/schema";
import { customerAchievedFor, targetFor } from "@/lib/services/worklist-services";
import { customerStatusLabel, daysBetween } from "@/lib/format";
import { categoryLabel, categoryValue } from "@/lib/complaint-labels";
// How much of the timeline the page arrives with — see `TIMELINE_PAGE`. The
// number that matters is not the ten, it is that it IS a number: the page used
// to carry the account's whole history, so the oldest customers took the
// longest to open and were the hardest to read.
import { TIMELINE_PAGE } from "@/lib/timeline-kinds";
import { addDays, calendarDate } from "@/lib/business-date";
import { RecordScreen } from "./record-screen";
import { pendingStatusRequestsFor, statusRequestAuthority } from "@/lib/services/customer-status-request-service";
import { customerOrderThreads } from "@/lib/services/order-journey-service";
import { countInvoicedOrders } from "@/lib/services/invoiced-orders";
import { relationshipStageFor } from "@/lib/relationship-stage";
import { listCustomerContacts } from "@/lib/services/customer-contact-service";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const customer = await getCustomer(id);
  return { title: `${customer?.name ?? "Customer"} - MahekOne CRM` };
}

export default async function CustomerRecordPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const user = await requireUser();

  /* An id merged into another customer opens the survivor, wherever it was bookmarked. */
  const survivor = await resolveCustomerId(id);
  if (survivor !== id) redirect(`/crm/customers/${survivor}`);

  const customer = await getCustomer(id);
  if (!customer) notFound();

  /* New / Regular Customer, derived from the invoiced-order count — not stored. */
  const invoicedOrders = customer.thirdParty ? 0 : await countInvoicedOrders(db, id);
  const relationshipStage = relationshipStageFor({ kind: customer.kind, thirdParty: customer.thirdParty, invoicedOrders });

  /*
   * A record this person may not read is ABSENT to them, never a crash.
   *
   * The check is made here rather than left to fire from inside one of the
   * parallel queries below, where a refusal is an uncaught throw in a server
   * component — which renders as "This page couldn't load. A server error
   * occurred." Every link into this page, from the queue, the reminders, the
   * bills and global search, produced that instead of a 404, so a permission
   * boundary working exactly as designed read as a broken application.
   */
  try {
    await assertCustomerInScope(customer);
  } catch (e) {
    if (e instanceof NotPermittedError) notFound();
    throw e;
  }

  const day = await today();
  const period = await currentPeriod();

  const [
    config,
    timeline,
    timelineCounts,
    messages,
    target,
    followUp,
    stats,
    /*
     * WHAT THIS SHOP PAYS, and what there is to put them on.
     *
     * Read here rather than inside the panel because the resolution is as of a
     * BUSINESS DATE and a browser's idea of today is its own — and because a
     * price the telecaller reads while preparing the call has to arrive with
     * the rest of the record rather than after it.
     */
    pricing,
    pricingLists,
    achievedThisMonth,
  ] = await Promise.all([
    getConfig(),
    // The FIRST PAGE of it, not the history. See `customerTimeline`.
    customerTimeline(id, { limit: TIMELINE_PAGE }),
    customerTimelineCounts(id),
    customerMessages(id),
    // This account's own figure and the share of the book it is — not the
    // whole targets list read to `.find` one row out of it. See `targetFor`.
    targetFor(id, period),
    getFollowUpDetail(id),
    // Order count and how long they actually take to pay,
    // in one round trip.
    db
      .select({
        /*
         * DID THE BUSINESS SELL ANYTHING — `orderCountsSql`, the one place
         * that question is answered.
         *
         * These two said `status <> 'cancelled'`, which is the spelling
         * `lib/order-status.ts` was written to replace: it counts an order
         * accounts have not approved yet and one they refused outright. This
         * page was the last place in `src/` still using it, so a customer's
         * six-month count and their month-to-date included orders the business
         * declined — on the screen a telecaller opens to decide how to talk to
         * them.
         */
        orders6m: sql<number>`(
          select count(*)::int from ${orders} o
           where o.customer_id = ${id} and ${orderCountsSql("o")}
             and o.ordered_at >= now() - interval '6 months'
        )`,
        /*
         * HOW LONG THEY ACTUALLY TAKE TO PAY, over money that actually arrived.
         *
         * `payments` rows exist for every receipt whatever its status, so this
         * average was taken over reported claims nobody had checked, receipts
         * accounts rejected, and — overwhelmingly — reversed ones: 9,421 of
         * the reversed lines are the assume-everything-settled sheet imports,
         * spread across 513 of the 561 customers. For almost the whole book
         * this figure was computed mostly from money the business decided had
         * never arrived.
         *
         * `r.status = 'confirmed'` is the same join `recomputeBillPaid` uses,
         * and for the same reason: confirmed is the only status that is money.
         */
        paysInDays: sql<number>`coalesce((
          select round(avg(p.paid_at - b.bill_date))::int
            from ${payments} p
            join bills b on b.id = p.bill_id
            join payment_receipts r on r.id = p.receipt_id
           where p.customer_id = ${id} and r.status = 'confirmed'
        ), 0)`,
      })
      .from(orders)
      .where(and(eq(orders.customerId, id)))
      .limit(1)
      .then((r) => r[0]),
    customerPricing(id, day),
    pricingOptions(),
    // What the target card measures, by bill date — the same figure the
    // Monthly Targets list prints for this shop. See `customerAchievedFor`.
    customerAchievedFor(id, period),
  ]);

  const [quickNoteRows, productRows, amChanges, backOfficePeople] = await Promise.all([
    // The same two reference reads the call log makes, under the same keys, so
    // opening a record does not re-aggregate every order line ever taken —
    // popularProducts is a whole-history sum and is identical for everybody.
    cached("crm.quickNotes", () =>
      db.select().from(quickNotesTable).where(eq(quickNotesTable.active, true)),
    ),
    cached("crm.popularProducts", () => popularProducts()),
    listAmChanges(id),
    // The same candidate list the customers list offers for all three seats —
    // accounts and current employees both, since none of the three needs a
    // login. See `listBackOfficeCandidates`.
    listBackOfficeCandidates(),
  ]);

  /*
   * THE DELIVERY CHAIN, from whichever end this record sits at.
   *
   * `distributors` is who bills this shop; `servedShops` is which shops are
   * billed through it. Both are read for every record rather than branched on
   * here, because an account can be at both ends at once — a direct customer
   * that distributes for us and is also delivered to on somebody else's bill
   * is unusual and real — and asking for the empty one costs an index lookup.
   *
   * The suggestions are only worth fetching where they could be acted on: a
   * lead nobody has converted yet, whose order history already shows goods
   * arriving on somebody's bill.
   */
  const [contacts, distributors, deliveryAddresses, suggestions] = await Promise.all([
    listCustomerContacts(id),
    distributorsFor(id),
    deliveryAddressesFor(id),
    customer.kind === "lead" && !customer.thirdParty
      ? suggestedDistributors(id)
      : Promise.resolve([]),
  ]);

  // Everything the record itself is made of. Its own round trip rather than a
  // join onto the customer read: these are six independent lists and one of
  // them being slow should not hold the others up.
  const [detail, orderThreads] = await Promise.all([customerRecordDetail(id, day), customerOrderThreads(id, 8)]);

  /*
   * The open complaint the banner shouts about, read from the COMPLAINTS
   * rather than from the timeline.
   *
   * It used to scan the timeline, which was every entry this customer had.
   * Now that the timeline is a page, the same scan would look at the newest
   * fifty — so on any busy account the complaint would fall off the bottom and
   * the banner telling a telecaller to mention it before anything else would
   * quietly stop appearing. The complaints list is the right place to ask, it
   * is already fetched, and it answers the same question directly.
   */
  const openComplaint = detail.complaints.find((c) => c.status !== "resolved");

  // The latest dated promise from the follow-up attempt log.
  const promise = followUp?.attempts.find((a) => a.promisedDate);

  const bills = followUp?.bills ?? [];
  const overdue = bills.filter((b) => b.balance > 0 && b.overdueDays > 0);

  const lostDeadAuthority = await statusRequestAuthority(user, customer);
  const lostDeadPending = await pendingStatusRequestsFor(customer.id);

  return (
    <RecordScreen
      lostDead={{
        status: customer.status,
        outstanding: Number(customer.outstanding ?? 0),
        can: {
          requestLost: lostDeadAuthority.requestLost,
          requestReactivateLost: lostDeadAuthority.requestReactivateLost,
          requestDead: lostDeadAuthority.requestDead,
        },
        pending: lostDeadPending,
      }}
      detail={detail}
      amChanges={amChanges}
      customer={{
        id: customer.id,
        name: customer.name,
        contactPerson: customer.contactPerson,
        phone: customer.phone,
        // What the contacts list does not hold: where the shop is, the
        // WhatsApp group its staff read, and on a lead who signs.
        address: customer.address,
        whatsappGroupName: customer.whatsappGroupName,
        decisionMaker: customer.leadDecisionMaker,
        city: customer.city,
        place: customer.place ?? null,
        ownerName: customer.ownerName,
        kind: customer.kind,
        leadSource: customer.leadSource,
        createdAt: calendarDate(customer.createdAt),
        // The raw ids, alongside the names already read here — the account
        // manager dialog needs both, the same way the customers list's edit
        // form does: an id decides while there is one, a name decides where
        // both sides are name-only.
        ownerId: customer.ownerId,
        salesAmId: customer.salesAmId,
        amDecidedAt: customer.amDecidedAt,
        salesAmName: customer.salesAmName,
        salesManagerId: customer.salesManagerId,
        salesManagerName: customer.salesManagerName,
        backOfficeAmId: customer.backOfficeAmId,
        backOfficeAmName: customer.backOfficeAmName,
        // §Q — the fourth seat. The name for the screen, and the timestamp
        // because "not handed over" is a real state the screen says in words.
        relationshipOwnerName: customer.relationshipOwnerName,
        handedOverAt: customer.handedOverAt,
        status: customerStatusLabel(customer),
        slowPayer: customer.slowPayer,
        outstanding: customer.outstanding,
        lastOrderDate: customer.lastOrderDate,
        lastOrderValue: customer.lastOrderValue,
        cycleDays: customer.cycleDays,
        cycleIsDefault: customer.cycleIsDefault,
        cycleConfidence: customer.cycleConfidence,
        cyclePredictability: customer.cyclePredictability,
        cycleVariationPct: customer.cycleVariationPct,
        // The stored answer from the last call logged against them — see
        // `NextCallCell` for why this is read rather than derived live.
        nextStep: customer.nextStep,
        /*
         * Last order + the cycle. Computed here rather than stored: it is two
         * columns and an addition, and a stored copy would be one more thing
         * to keep in step every time either half moves.
         */
        expectedOrderDate:
          customer.lastOrderDate && !customer.cycleIsDefault && !customer.thirdParty
            ? addDays(customer.lastOrderDate, customer.cycleDays)
            : null,
        avgOrderValue: customer.avgOrderValue,
        orders6m: Number(stats?.orders6m ?? 0),
        paysInDays: Number(stats?.paysInDays ?? 0),
        creditTermDays: customer.creditTermDays,
        gstin: customer.gstin,
        grade: customer.grade,
        route: customer.route,
        area: customer.area,
        territoryRegion: customer.territoryRegion,
        dealerCode: customer.dealerCode,
        thirdParty: customer.thirdParty,
        relationshipStage,
        invoicedOrders,
        doNotContact: customer.doNotContact,
        dncRequested: customer.dncRequested,
        whatsappDnd: customer.whatsappDnd,
        whatsappDndReason: customer.whatsappDndReason,
        customerSince: customer.customerSince,
        deactivationRequested: customer.deactivationRequested,
        reactivationRequested: customer.reactivationRequested,
        reactivationReason: customer.reactivationReason,
        deactivationReason: customer.deactivationReason,
      }}
      contacts={contacts}
      businessDay={day}
      birthdayHeadsUpDays={config["customers.birthdayHeadsUpDays"]}
      distributors={distributors}
      deliveryAddresses={deliveryAddresses}
      distributorSuggestions={suggestions}
      // The same question the action asks, so a drawn control and a permitted
      // action cannot disagree. The action checks again regardless.
      canClassify={await canFor(user, "customer.classify")}
      isAdmin={user.role === "admin"}
      canReassign={await canFor(user, "customer.reassign")}
      // A different question, and a more generous answer: the sales manager
      // seat drives no queue, no scope and no target, so a manager may set it
      // while the two beside it stay accounts' and admin's.
      canAssignSalesManager={await canFor(user, "customer.assignSalesManager")}
      canHandOver={await canFor(user, "customer.handOver")}
      /* The prices panel: what this shop pays, why, and the two things a
         telecaller can do about it. Null where the customer read is out of
         scope for pricing — the panel is then simply not drawn. */
      pricing={pricing}
      pricingLists={pricingLists.lists}
      gstBp={config["pricing.gstBp"]}
      canManagePrices={await priceListDoorCanManage(user, "crm")}
      /* What this caller may take off a price on their own. Resolved here
         because a ceiling that only exists in a browser is not a ceiling; the
         save re-checks it against the same two settings. */
      discountAuthority={{
        /* The CRM level, the same function the save asks — not the widest
           level held anywhere. See `interaction-service.ts`. */
        level: (await levelInApp(user, "crm")) ?? "associate",
        associateMaxBp: config["pricing.associateMaxDiscountBp"],
        managerMaxBp: config["pricing.managerMaxDiscountBp"],
      }}
      useListForOrderValue={config["pricing.useListForOrderValue"]}
      backOfficePeople={backOfficePeople}
      amReasons={config["people.amChangeReasons"]}
      amSearchThreshold={config["people.pickerSearchThreshold"]}
      daysSinceOrder={
        customer.lastOrderDate ? daysBetween(customer.lastOrderDate, day) : null
      }
      // The escalation state, shown where the customer is looked at rather than
      // only on the collections worklist.
      followUpStage={
        followUp?.state
          ? {
              stage: followUp.state.stage,
              daysOverdue: followUp.state.daysOverdue,
              nextChannel: followUp.state.nextChannel,
              held: followUp.state.held,
              heldReason: followUp.state.heldReason,
            }
          : null
      }
      target={{
        /*
         * NULL WHERE THERE IS NO ROW, never 0. `listTargets` carries direct
         * customers only — a lead has never bought from us and a third-party
         * shop is billed by its distributor — so an account absent from it
         * has no target rather than a target of nothing, and the card says
         * which. Coalescing to 0 here would put "of ₹0" and a 0% bar on a
         * delivery shop with a month of real orders behind it.
         */
        amount: target?.amount ?? null,
        achieved: achievedThisMonth,
        isDefault: target?.isDefault ?? true,
        shareOfBook: target?.shareOfBookPercent ?? null,
        billTarget: target?.billTarget ?? null,
        billsAchieved: target?.billsAchieved ?? 0,
      }}
      openComplaint={
        openComplaint
          ? {
              description: openComplaint.description,
              // The stored enum is not a label — `packaging_damage` was what
              // the timeline's meta carried, and it reached the sentence.
              category: categoryLabel(openComplaint.category),
            }
          : null
      }
      openPromise={
        promise?.promisedDate
          ? {
              amount: promise.promisedAmount ?? 0,
              promisedBy: promise.promisedDate,
            }
          : null
      }
      billStats={{
        total: bills.length,
        overdue: overdue.length,
        oldestDueDate: overdue[0]?.effectiveDueDate ?? null,
      }}
      categories={config["complaints.categories"]}
      period={period}
      complaintCategories={config["complaints.categories"].map((c) => ({
        // NOT a slug. "Packaging" slugified to `packaging`, which is not a
        // member of the enum, so the save refused it — see `categoryValue`.
        value: categoryValue(c),
        label: c,
      }))}
      quickNotes={quickNoteRows.map((n) => ({
        id: n.id,
        interactionType: n.interactionType,
        outcome: n.outcome,
        label: n.label,
      }))}
      singleSelectOutcomes={config["interactions.singleSelectOutcomes"]}
      maxComplaintImages={config["attachments.maxPerComplaint"]}
      searchEnabled={config["products.searchOnOrderForms"]}
      searchMinChars={config["products.searchMinChars"]}
      userName={user.name}
      orderThreads={orderThreads}
      viewerId={user.id}
      products={productRows.map((p) => ({
        id: p.productId,
        name: p.name,
        packSize: p.packSize,
        subtitle: p.subtitle,
        millilitresPerCan: p.millilitresPerCan,
        cansPerBox: p.cansPerBox,
      }))}
      timeline={timeline.entries.map((t) => ({
        id: t.id,
        kind: t.kind,
        at: t.at.toISOString(),
        actor: t.actor,
        content: t.content,
        meta: t.meta ?? null,
        detail: t.detail ?? null,
        products: t.products,
      }))}
      timelineCursor={timeline.cursor}
      timelineMore={timeline.more}
      timelineCounts={timelineCounts}
      messageTotal={messages.total}
      messages={messages.messages.map((m) => ({
        id: m.id,
        at: m.at.toISOString(),
        by: m.by,
        status: m.status,
        channelLabel: m.channelLabel,
        destination: m.destination,
        destKind: m.destKind,
        templateName: m.templateName,
        body: m.body,
        edited: m.edited,
        receipts: m.receipts,
        viaRule: m.viaRule,
      }))}
    />
  );
}
