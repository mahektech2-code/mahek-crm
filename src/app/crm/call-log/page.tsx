import { requireUser } from "@/lib/auth";
import { levelInApp } from "@/lib/access-control";
import { categoryValue } from "@/lib/complaint-labels";
import { cached } from "@/lib/reference-cache";
import { getScope, scopeLabel } from "@/lib/scope";
import { dayActivity, today } from "@/lib/queries";
import { getConfig } from "@/lib/config/store";
import { popularProducts } from "@/lib/services/product-service";
import { db } from "@/db";
import { helpArticles, quickNotes as quickNotesTable } from "@/db/schema";
import { eq } from "drizzle-orm";
import { adHocCallTarget, getQueue } from "@/lib/services/queue-service";
import { QueueScreen } from "./queue-screen";
import type { CallTarget } from "@/components/crm/call-panel";

export const metadata = { title: "Call Log - MahekOne CRM" };

export default async function QueuePage({
  searchParams,
}: {
  searchParams: Promise<{ customer?: string }>;
}) {
  const { customer: requestedCustomerId } = await searchParams;
  const user = await requireUser();
  const scope = await getScope(user);

  const day = await today();
  const [queue, activity, config] = await Promise.all([
    getQueue(),
    dayActivity(scope === "team" ? null : user.id, day),
    getConfig(),
  ]);

  // Quick notes come up front — there are a few dozen and a telecaller
  // mid-call should never wait on a round trip for a chip.
  //
  // Products do NOT. The catalogue runs to two hundred SKUs, so shipping it
  // would be a payload on every page load and a list nobody can read. What
  // comes up front is the handful worth offering unprompted; everything else
  // is the search box, which reaches the formulation and the brand as well as
  // the name.
  /*
   * THE SAME THREE LISTS FOR EVERYBODY, EVERY TIME.
   *
   * 63 quick notes, 198 products and a handful of call scripts — none of it
   * scoped, none of it changing except when an admin edits it, and all of it
   * re-read from Postgres on every open of the screen a telecaller lives in
   * all day. Three round trips and three lots of row parsing, on one shared
   * core, to produce bytes identical to the ones produced a second earlier.
   *
   * `cached` holds them for thirty seconds — the same window and the same
   * reasoning `getConfig` has used since it was written. See
   * `lib/reference-cache.ts` for what may and may not go in there; the queue
   * below is deliberately NOT cached, because a telecaller who logs a call has
   * to see the list change.
   */
  const [quickNoteRows, productRows, scriptRows] = await Promise.all([
    cached("crm.quickNotes", () =>
      db.select().from(quickNotesTable).where(eq(quickNotesTable.active, true)),
    ),
    cached("crm.popularProducts", () => popularProducts()),
    // Call scripts live in the help centre, so there is one place they are
    // written and the panel simply shows the relevant one.
    cached("crm.callScripts", () =>
      db
        .select()
        .from(helpArticles)
        .where(eq(helpArticles.type, "call_script"))
        // Ordered, or which script greets the telecaller is whatever the
        // planner happened to return first.
        .orderBy(helpArticles.title),
    ),
  ]);
  const quickNoteOptions = quickNoteRows.map((n) => ({
    id: n.id,
    interactionType: n.interactionType,
    outcome: n.outcome,
    label: n.label,
  }));
  const productOptions = productRows.map((p) => ({
    id: p.productId,
    name: p.name,
    packSize: p.packSize,
    subtitle: p.subtitle,
    millilitresPerCan: p.millilitresPerCan,
    cansPerBox: p.cansPerBox,
  }));

  // Everything the call panel needs except the timeline, which it fetches when
  // it opens. Prefetching one timeline per row cost a round trip per customer
  // for panels that mostly never get opened.
  const callTargets: Record<string, CallTarget> = Object.fromEntries(
    queue.entries.map((r) => [
      r.customerId,
      {
        customerId: r.customerId,
        sourceModule: "call_queue",
        name: r.name,
        contactPerson: r.contactPerson,
        phone: r.phone,
        city: r.city,
        ownerName: r.ownerName,
        reason: r.reasons[0]?.label,
        reasonKind: r.reasons[0]?.kind,
        // EVERY reason, not the strongest one. A customer can be due a
        // promised callback AND due to reorder, and the panel used to be
        // handed `reasons[0]` alone — so a telecaller working the Reminder
        // filter saw only the promise, talked about it, saved, and
        // `queue.excludeCalledToday` took the customer off the list for the
        // rest of the day with the order never mentioned. The list row has
        // always drawn all of them; the screen somebody is actually looking
        // at while they speak is the one that had to be told.
        reasons: r.reasons.map((x) => ({ kind: x.kind, label: x.label })),
        kind: r.kind,
        outstanding: r.outstanding,
        lastOrderDate: r.lastOrderDate,
        lastOrderValue: r.lastOrderValue,
        creditTermDays: r.creditTermDays,
        targetGap: r.targetGap,
        openComplaint: r.openComplaint,
        /* The queue's own ladder count, so the panel can say which attempt a
           No Answer is without counting it a second time. */
        noAnswerCount: r.noAnswerCount,
      } satisfies CallTarget,
    ]),
  );

  /*
   * A CUSTOMER NAMED IN THE URL IS CALLABLE EVEN WHEN THE QUEUE DID NOT RANK
   * THEM.
   *
   * The Reminders screen sends people here to keep a promise, and a promise is
   * owed whether or not today's list happened to include the customer — they
   * may have been called this morning, held back by a cooldown, or sat past
   * the size cap. Landing on a screen where the button does nothing is how
   * somebody concludes the Call button is broken and goes back to ticking
   * things off.
   *
   * No reason is attached, because there is none: the queue did not put them
   * here, a promise did, and the panel says what the record says rather than
   * inventing a sentence.
   */
  if (requestedCustomerId && !callTargets[requestedCustomerId]) {
    const c = await adHocCallTarget(requestedCustomerId);
    if (c) {
      callTargets[requestedCustomerId] = {
        customerId: c.id,
        sourceModule: "ad_hoc",
        name: c.name,
        contactPerson: c.contactPerson,
        phone: c.phone,
        city: c.city,
        ownerName: c.ownerName,
        kind: c.kind,
        outstanding: Number(c.outstanding),
        lastOrderDate: c.lastOrderDate,
        lastOrderValue: Number(c.lastOrderValue),
        creditTermDays: c.creditTermDays,
        targetGap: 0,
        openComplaint: null,
      } satisfies CallTarget;
    }
  }

  return (
    <QueueScreen
      day={day}
      scopeLabel={scopeLabel(scope, user)}
      // On a team list a row is somebody else's call, and a manager reading it
      // has to know whose. On their own book every row is theirs, so naming a
      // person on each one is a column of the same word repeated.
      showAssignee={scope === "team"}
      rows={queue.entries.map((r) => ({
        customerId: r.customerId,
        name: r.name,
        assignedToName: r.assignedToName,
        contactPerson: r.contactPerson,
        phone: r.phone,
        score: r.score,
        reasons: r.reasons,
        daysSinceContact: r.daysSinceContact,
        outstanding: r.outstanding,
        kind: r.kind,
        status: r.status,
        deactivationRequested: r.deactivationRequested,
        statusWord: r.statusWord,
        slowPayer: r.slowPayer,
        lastOrderDate: r.lastOrderDate,
        lastNote: r.lastNote,
        hasComplaint: Boolean(r.openComplaint),
      }))}
      // Suppression is shown, never silently applied — a telecaller has to be
      // able to see why somebody they expected is not on the list.
      suppressed={queue.suppressed}
      progress={queue.progress}
      carriedOver={queue.carriedOver}
      snapshotHour={queue.snapshotHour}
      callTargets={callTargets}
      categories={config["complaints.categories"].map((c) => ({
        // NOT a slug. "Packaging" slugified to `packaging`, which is not a
        // member of the enum, so the save refused it — see `categoryValue`.
        value: categoryValue(c),
        label: c,
      }))}
      quickNotes={quickNoteOptions}
      singleSelectOutcomes={config["interactions.singleSelectOutcomes"]}
      maxComplaintImages={config["attachments.maxPerComplaint"]}
      searchEnabled={config["products.searchOnOrderForms"]}
      searchMinChars={config["products.searchMinChars"]}
      /* Pricing, resolved on the server. The level is the caller's own — an
         admin holds everything, a manager holds the manager ceiling, and
         everybody else holds whatever an associate may give, which ships as
         nothing at all. */
      discountAuthority={{
        /* The CRM level, the same function the save asks — not the widest
           level held anywhere. See `interaction-service.ts`. */
        level: (await levelInApp(user, "crm")) ?? "associate",
        associateMaxBp: config["pricing.associateMaxDiscountBp"],
        managerMaxBp: config["pricing.managerMaxDiscountBp"],
      }}
      gstBp={config["pricing.gstBp"]}
      useListForOrderValue={config["pricing.useListForOrderValue"]}
      userName={user.name}
      products={productOptions}
      scripts={scriptRows.map((a) => ({
        id: a.id,
        title: a.title,
        body: a.scriptBody ?? a.body,
        guidance: a.scriptBody ? a.body : "",
        outcome: null,
      }))}
      activity={{
        connected: activity.callsConnected,
        attempted: activity.callsAttempted,
        missed: activity.callsMissed,
        // What the telecaller took today, whatever accounts have decided.
        orders: activity.ordersCaptured,
        orderValue: activity.ordersValue,
        connectRate: activity.connectRate,
      }}
    />
  );
}
