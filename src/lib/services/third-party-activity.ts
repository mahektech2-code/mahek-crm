import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { bills, customerDistributors, customers, thirdPartyActivities } from "@/db/schema";
import { CRM_EVENT, MBOS_EVENT, writeTimelineEvents } from "@/lib/timeline";

/**
 * THIRD-PARTY SHOPS: ORDERS AND PAYMENTS ARE ACTIVITY ONLY.
 *
 * The mark `customers.third_party` means the shop is billed by its distributor,
 * so what it orders from us or pays is not Mahek's: no order, bill, receivable,
 * receipt, ERP order or company sale. Every door that used to write one asks
 * `isThirdPartyShop` of the account that would be BILLED and records it here
 * instead. A delivery to a third-party shop billed to its distributor is a real
 * sale to the distributor and is untouched.
 *
 * Bills raised to a shop before this stay, and money against them is still a
 * real receipt - see `mayTakeReceipt`.
 */

/** The one reading of "this account is never billed". */
export function isThirdPartyShop(account: { thirdParty: boolean | null | undefined }): boolean {
  return Boolean(account.thirdParty);
}

export const THIRD_PARTY_NOT_BILLED =
  "is a third-party shop, so Mahek does not bill it. Bill its distributor and name this shop as where the goods go.";

export async function thirdPartyShopIds(ids?: string[]): Promise<Set<string>> {
  if (ids && !ids.length) return new Set();
  const rows = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.thirdParty, true), ids ? inArray(customers.id, ids) : undefined));
  return new Set(rows.map((r) => r.id));
}

/**
 * MAY MONEY FROM THIS SHOP BE A RECEIPT - only where it pays something Mahek
 * already billed: an open balance on one of its bills, or a bill the payment
 * names (settled meanwhile, and accounts must still see the money).
 */
export async function mayTakeReceipt(customerId: string, namedBillIds: string[] = []): Promise<boolean> {
  const rows = await db
    .select({ id: bills.id, open: sql<boolean>`${bills.amount} > ${bills.paidAmount}` })
    .from(bills)
    .where(eq(bills.customerId, customerId));
  return rows.some((b) => b.open || namedBillIds.includes(b.id));
}

export async function activityById(id: string) {
  const [row] = await db.select().from(thirdPartyActivities).where(eq(thirdPartyActivities.id, id));
  return row ?? null;
}

type Writer = Parameters<typeof writeTimelineEvents>[0] & Pick<typeof db, "insert" | "select">;

export type ActivityInput = {
  id: string;
  customerId: string;
  kind: "order" | "payment";
  source: "crm" | "mbos" | "sheet";
  userId: string | null;
  occurredAt: Date;
  amountPaise?: number | null;
  lineItems?: unknown[] | null;
  mode?: string | null;
  reference?: string | null;
  note?: string | null;
  visitId?: string | null;
};

/** The sentence on the customer's history. It says what it is NOT, every time. */
export function activitySummary(input: Pick<ActivityInput, "kind" | "amountPaise" | "lineItems">): string {
  const amount = input.amountPaise ? ` ₹${Math.round(input.amountPaise / 100).toLocaleString("en-IN")}` : "";
  const lines = input.lineItems?.length ?? 0;
  return input.kind === "order"
    ? `Third-party activity order${amount}${lines ? `, ${lines} line${lines === 1 ? "" : "s"}` : ""} — not a Mahek sale: no order, bill or ERP entry`
    : `Third-party activity payment${amount} — not Mahek money: no receipt or balance change`;
}

/** Writes the activity and its history line once; a resend of the same id does nothing. */
export async function recordThirdPartyActivity(tx: Writer, input: ActivityInput): Promise<boolean> {
  const [distributor] = await tx
    .select({ id: customerDistributors.distributorCustomerId })
    .from(customerDistributors)
    .where(and(eq(customerDistributors.customerId, input.customerId), eq(customerDistributors.isPrimary, true)))
    .limit(1);
  const written = await tx
    .insert(thirdPartyActivities)
    .values({
      id: input.id,
      customerId: input.customerId,
      distributorCustomerId: distributor?.id ?? null,
      kind: input.kind,
      source: input.source,
      userId: input.userId,
      occurredAt: input.occurredAt,
      amountPaise: input.amountPaise ?? null,
      lineItems: input.lineItems ?? null,
      mode: input.mode ?? null,
      reference: input.reference ?? null,
      note: input.note ?? null,
      visitId: input.visitId ?? null,
    })
    .onConflictDoNothing({ target: thirdPartyActivities.id })
    .returning({ id: thirdPartyActivities.id });
  if (!written.length) return false;
  const events = input.source === "mbos" ? MBOS_EVENT : CRM_EVENT;
  await writeTimelineEvents(tx, [
    {
      customerId: input.customerId,
      eventType: input.kind === "order" ? events.order : events.payment,
      sourceApp: input.source === "mbos" ? "mbos" : "crm",
      sourceRecordId: input.id,
      occurredAt: input.occurredAt,
      actorUserId: input.userId,
      summary: activitySummary(input),
    },
  ]);
  return true;
}
