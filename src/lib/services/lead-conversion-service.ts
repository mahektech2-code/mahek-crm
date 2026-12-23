import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { auditLog, customers, leadStageTransitions, mbosDeletions } from "@/db/schema";
import type { LeadSalesType, LeadStage } from "@/lib/lead-labels";
import { assignedUserId } from "@/lib/access-control";
import { countInvoicedOrders, firstInvoicedOrderDate, invoicedOrderCountSql } from "@/lib/services/invoiced-orders";
import { calendarDate } from "@/lib/business-date";
import { gateTo, isShortFunnel } from "@/lib/engines/lead-gates";
import { MBOS_EVENT, writeTimelineEvent } from "@/lib/timeline";
import type { db } from "@/db";

/* ---------------------------------------------------------------------------
 * A LEAD BECOMES A CUSTOMER ON ITS FIRST INVOICED ORDER, and it is decided here
 * for every door.
 *
 * WHAT COUNTS is `lib/services/invoiced-orders.ts` and nothing else: distinct
 * successful orders that have a bill, less cancelled, declined, uninvoiced,
 * duplicate and fully returned ones. An order is not a sale until it is
 * invoiced, so approval, capture and "a row exists in the sheet" no longer
 * convert anybody. (This file used to say "second order", then "first approved
 * order"; both are gone.)
 *
 * THE DOORS that ask — the CRM's interaction save, the handset's order handler,
 * Accounts' approval, the ERP book, the sheet projection (which adopts leads by
 * name and sweeps them after the bills land) and the manager's verification —
 * all call `meetsConversionRule` / `convertIfNowQualified`, so they cannot
 * disagree. The Accounts bypass (`lead-bypass.ts`) is a person's explicit
 * decision with a recorded reason, not a counted one; it still converts, and the
 * customer it makes simply has no relationship stage until its first invoice.
 *
 * THIRD-PARTY shops are activity only and never convert on an order.
 * ------------------------------------------------------------------------- */

/** Anything that can write: `db` itself, or a transaction handle. */
type Writer = Pick<typeof db, "update" | "insert">;

/** Anything that can read, for the count behind the rule. */
type Reader = Pick<typeof db, "select">;

/**
 * MAY THIS LEAD BECOME A CUSTOMER NOW — the whole of the conversion rule.
 *
 * Every lead except a distributor converts on its FIRST invoiced order, once the
 * manager's verification (the §28 gate) has been given where the ladder asks
 * for it. A distributor keeps its older exception: it converts on its SECOND
 * invoiced order (it used to be "has ordered before", counted on the order being
 * placed; it is now counted on invoices, like everything else).
 */
export async function meetsConversionRule(
  reader: Reader,
  customerId: string,
): Promise<boolean> {
  const [lead] = await reader
    .select({
      salesType: customers.leadSalesType,
      stage: customers.leadStage,
      verifiedAt: customers.leadVerifiedAt,
      thirdParty: customers.thirdParty,
    })
    .from(customers)
    .where(eq(customers.id, customerId));

  /* A third-party shop's orders are activity, never a company sale. */
  if (lead?.thirdParty) return false;

  if (isShortFunnel(lead?.salesType)) {
    /* The verification is compulsory on this path too. An order can reach
       Accounts from a door that never asked (the handset takes one at any
       stage), and an invoice is not the manager's verification. A lead with no
       stage waits for a verification. */
    const verified = !lead?.stage
      ? Boolean(lead?.verifiedAt)
      : !gateTo({ salesType: lead.salesType, stage: lead.stage, verifiedAt: lead.verifiedAt }, "first_order")
          .missing.some((c) => c.id === "manager_verified");
    if (!verified) return false;
    return (await countInvoicedOrders(reader, customerId)) >= 1;
  }

  return (await countInvoicedOrders(reader, customerId)) >= 2;
}

export type ConvertibleLead = {
  id: string;
  kind: "lead" | "customer";
  ownerId: string | null;
  salesAmId: string | null;
  leadSource: string | null;
  /** The rung it is converting from, for the history row. */
  leadStage?: LeadStage | null;
  salesType?: LeadSalesType | null;
};

/**
 * The columns a conversion sets, for a caller that is already building an
 * update — the CRM's interaction save writes twenty other fields in the same
 * statement and must not issue a second one. PURE: whether to convert is
 * `meetsConversionRule`, asked separately, because this is spread into an update
 * that is being assembled synchronously.
 *
 * Empty where the record is already a customer, so a caller can spread it
 * unconditionally.
 */
export function conversionColumns(
  lead: ConvertibleLead,
  orderedOn: string,
): Partial<typeof customers.$inferInsert> {
  if (lead.kind !== "lead") return {};
  return {
    kind: "customer",
    /*
     * Through the ONE definition of whose book a record is in. A lead answers
     * to its owner, and a reassignment moves a lead by writing that column — so
     * this carries the CURRENT holder across rather than re-deriving a fallback
     * that could disagree with it.
     */
    salesAmId: assignedUserId({
      kind: "lead",
      ownerId: lead.ownerId,
      salesAmId: lead.salesAmId,
    }),
    customerSince: orderedOn,
    /*
     * The ladder ends at `won`, and the stage is KEPT rather than cleared. It
     * is where the account came from, and the funnel reports read it — a lead
     * that converts and then reads as having no stage is one that vanishes from
     * every count of how leads were won.
     *
     * Back office is deliberately left unassigned: who handles the dispatch and
     * the billing is a decision, not something to guess at on a first order.
     */
    leadStage: "won",
    /*
     * ...and DATED, because the stage changed. `customerSince` above is the
     * same day: the order's own date, which is when the account began and what
     * the conversion is reported against. Left unset, the lead would go on
     * reading as however long it had stood on its previous rung.
     */
    leadStageSince: orderedOn,
    leadConvertedAt: new Date(),
  };
}

/**
 * The record of it: the audit line and the timeline entry.
 *
 * Separate from the columns because the CRM writes those inside an update it is
 * already building, and MBOS writes its own — but both owe the same two rows
 * afterwards. Called INSIDE the caller's transaction: a conversion that was
 * recorded and then rolled back is a customer who does not exist, on a screen
 * somebody believes.
 */
export async function recordConversion(
  tx: Writer,
  lead: ConvertibleLead,
  actorId: string | null,
  salesAmId: string | null,
  how: string,
  /** False where the caller has already written its own transition row. */
  { history = true }: { history?: boolean } = {},
): Promise<void> {
  /* Every move of stage is a row, the last one included. */
  if (history) {
    await tx.insert(leadStageTransitions).values({
      id: `lst_${randomUUID().slice(0, 12)}`,
      customerId: lead.id,
      fromStage: lead.leadStage ?? null,
      toStage: "won",
      salesType: lead.salesType ?? null,
      kind: "passed",
      note: `Became a customer — ${how}`,
      actorId,
    });
  }

  await tx.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId,
    action: "customer.convertedFromLead",
    entityType: "customer",
    entityId: lead.id,
    beforeState: { kind: "lead", leadSource: lead.leadSource } as never,
    afterState: { kind: "customer", salesAmId, how } as never,
  });

  await writeTimelineEvent(tx, {
    customerId: lead.id,
    eventType: MBOS_EVENT.leadConverted,
    sourceApp: "mbos",
    sourceRecordId: `${lead.id}:converted`,
    occurredAt: new Date(),
    actorUserId: actorId,
    summary: `Became a customer — ${how}`,
  });

  /*
   * AND EVERY HANDSET HOLDING THE LEAD IS TOLD IT STOPPED BEING ONE.
   *
   * The handset keeps a lead in two tables — the shop in `customers`, the
   * funnel in `leads` — and asks "is this a lead" of the second. The leads
   * channel stops sending a lead the moment it is `won`, and a pull only says
   * what exists: so the lead row stayed on the phone at its last rung for the
   * life of the installation, listed under Leads and opening the funnel for a
   * shop the office was already billing. Only a tombstone says what stopped.
   *
   * `leads` alone, never `customers`: the shop is still his, and its customer
   * row arrives on the same pull with `kind` moved. The handset ARCHIVES a
   * tombstoned lead rather than deleting it (see `applyDeletionChunk`), so
   * anything he still has queued against it reaches the office. `user_id` null
   * because the owner and the lead manager may both hold it, and a phone that
   * never did archives nothing.
   */
  await tx.insert(mbosDeletions).values({
    id: `del_${randomUUID().slice(0, 12)}`,
    entity: "leads",
    entityId: lead.id,
    userId: null,
    reason: "lead_converted",
  });
}

/**
 * Convert, for a caller with nothing else to write.
 *
 * The MBOS order handler's case: it has already written the order and needs
 * the account to be a customer if this was the second one.
 *
 * The update is guarded on `kind = 'lead'` so two orders arriving together
 * convert once — the second finds nothing to change, and `recordConversion`'s
 * timeline write is idempotent on its natural key besides.
 */
/**
 * THE OTHER MOMENT AN ACCOUNT CAN CROSS THE THRESHOLD: an order being APPROVED.
 *
 * Conversion is asked when an order is SAVED, and what counts as an order is
 * `lib/order-status.ts` — an approved one. Those two facts together leave a hole
 * the second-order rule opened and the first-order rule never had: a lead whose
 * first order is still `pending_approval` when its second arrives has nothing to
 * have "ordered before", so neither order converts it — and nothing looked
 * again when accounts approved the first. The shop then sat as a lead until a
 * THIRD order, on a book where the telecaller's list and the owner's funnel both
 * read `kind`.
 *
 * So approval asks the same question the save does. It is cheap — one count on
 * an indexed column, only where the row is still a lead — and it is idempotent:
 * `convertLeadOnInvoicedOrder` refuses a row that is already a customer, so a
 * re-approval or a double-click converts nothing twice.
 *
 * `orderedOn` is the day the ORDER is for, not today, for the same reason the
 * save path passes it: a salesman may state a past date, and the account began
 * when it began.
 */
export async function convertIfNowQualified(
  tx: Writer & Reader,
  customerId: string,
  orderedOn: string,
  /* Null where no person is behind the order — an ERP line carried over from
     the sheet at the cut-over has no creator. The audit row then says so. */
  actorId: string | null,
  how: string,
): Promise<boolean> {
  const [lead] = await tx
    .select({
      id: customers.id,
      kind: customers.kind,
      ownerId: customers.ownerId,
      salesAmId: customers.salesAmId,
      leadSource: customers.leadSource,
    })
    .from(customers)
    .where(eq(customers.id, customerId));

  /* Not a lead any more, or never on a funnel — nothing to promote. */
  if (!lead || lead.kind !== "lead") return false;

  return convertLeadOnInvoicedOrder(
    tx,
    {
      id: lead.id,
      kind: "lead",
      ownerId: lead.ownerId ?? null,
      salesAmId: lead.salesAmId ?? null,
      leadSource: lead.leadSource ?? null,
    },
    (await firstInvoicedOrderDate(tx, lead.id)) ?? orderedOn,
    actorId,
    how,
  );
}

/**
 * THE THIRD MOMENT: the Sales Manager verifying a shop lead whose order Accounts
 * had ALREADY invoiced. The invoice asked, was told "not verified yet", and
 * nothing else would ever ask again — so the verification asks. Does nothing for
 * an unverified lead, a distributor, a lead with no invoiced order, or a customer.
 */
export async function convertIfInvoicedBeforeVerification(
  tx: Writer & Reader,
  customerId: string,
  actorId: string | null,
): Promise<boolean> {
  const [lead] = await tx
    .select({
      kind: customers.kind,
      salesType: customers.leadSalesType,
      verifiedAt: customers.leadVerifiedAt,
    })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!lead || lead.kind !== "lead" || !lead.verifiedAt || !isShortFunnel(lead.salesType)) return false;

  const first = await firstInvoicedOrderDate(tx, customerId);
  if (!first) return false;

  return convertIfNowQualified(tx, customerId, first, actorId, "verified_after_order_invoiced");
}

/**
 * THE SWEEP: every lead that now has the invoiced orders the rule asks for.
 *
 * What the sheet projection runs after bills land, because a bill is raised by
 * a projection with no person and no call behind it, and the moment a lead
 * gains its first invoice is the moment it converts. Idempotent — a lead already
 * converted is not selected — and one lead failing never stops the rest. Pass
 * `customerIds` to limit it to the shops a pass touched.
 */
export async function convertLeadsWithInvoicedOrders(
  tx: Writer & Reader,
  { customerIds, actorId, how }: { customerIds?: string[]; actorId: string | null; how: string },
): Promise<number> {
  if (customerIds && !customerIds.length) return 0;
  const leads = await tx
    .select({ id: customers.id })
    .from(customers)
    .where(
      and(
        eq(customers.kind, "lead"),
        eq(customers.thirdParty, false),
        isNull(customers.deletedAt),
        customerIds ? inArray(customers.id, customerIds) : undefined,
        sql`${invoicedOrderCountSql("customers.id")} >= 1`,
      ),
    );
  let converted = 0;
  for (const l of leads) {
    try {
      if (await convertIfNowQualified(tx, l.id, calendarDate(new Date()), actorId, how)) converted++;
    } catch {
      /* One shop that cannot be converted must not hold up the rest. */
    }
  }
  return converted;
}

export async function convertLeadOnInvoicedOrder(
  tx: Writer & Reader,
  lead: ConvertibleLead,
  orderedOn: string,
  actorId: string | null,
  how: string,
): Promise<boolean> {
  if (lead.kind !== "lead") return false;
  /* Whether it converts is `meetsConversionRule`'s to say: the first invoiced
     order for every lead but a distributor, whose second does. */
  if (!(await meetsConversionRule(tx, lead.id))) return false;

  /* Read before the update below overwrites it. */
  const [at] = await tx
    .select({ stage: customers.leadStage, salesType: customers.leadSalesType })
    .from(customers)
    .where(eq(customers.id, lead.id));

  const columns = conversionColumns(lead, orderedOn);
  /* The kind in the WHERE is what stops two approvals at once converting twice. */
  const converted = await tx
    .update(customers)
    .set({ ...columns, updatedAt: new Date() })
    .where(and(eq(customers.id, lead.id), eq(customers.kind, "lead")))
    .returning({ id: customers.id });
  if (!converted.length) return false;

  await recordConversion(
    tx,
    { ...lead, leadStage: at?.stage, salesType: at?.salesType },
    actorId,
    columns.salesAmId ?? null,
    how,
  );
  return true;
}
