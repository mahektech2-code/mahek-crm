import "server-only";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, customers, leadNegotiations } from "@/db/schema";
import { gateTo, isShortFunnel } from "@/lib/engines/lead-gates";
import type { LeadSalesType, LeadStage } from "@/lib/lead-labels";
import { leadRow } from "@/lib/services/lead-service";
import { MBOS_EVENT, writeTimelineEvent } from "@/lib/timeline";

/*
 * A negotiation and a fast-order mark, written ONCE for both doors: the web
 * action and the handset's sync handler. The caller has already decided who is
 * asking and whether this lead is theirs; the rules about the lead are here.
 */

export const negotiationFields = z.object({
  product: z.string().trim().min(1, "Say which product.").max(200),
  offeredPricePaise: z.number().int().positive("Enter the price you offered.").max(1_000_000_000_000),
  requestedCredit: z.string().trim().max(200).nullish(),
  deliveryDiscussion: z.string().trim().max(1000).nullish(),
  objections: z.string().trim().max(1000).nullish(),
  outcome: z.string().trim().min(1, "Choose the outcome.").max(100),
  nextFollowUp: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Give the follow-up day as a date.")
    .nullish(),
});

export type ShortFunnelOutcome = { ok: true } | { ok: false; message: string };

type By = { userId: string; sourceApp: "crm" | "mbos"; role?: typeof auditLog.$inferInsert.actorRole; app?: typeof auditLog.$inferInsert.actorApp };

export async function saveNegotiation(
  id: string,
  customerId: string,
  d: z.infer<typeof negotiationFields>,
  by: By,
): Promise<ShortFunnelOutcome> {
  const lead = await leadRow(customerId);
  if (!lead || !lead.leadStage) return { ok: false, message: "That lead is not on MahekOne." };
  const unverified = gateTo(
    {
      salesType: lead.leadSalesType as LeadSalesType | null,
      stage: lead.leadStage as LeadStage,
      verifiedAt: lead.leadVerifiedAt,
    },
    "negotiation",
  ).missing.find((c) => c.id === "manager_verified");
  if (unverified) return { ok: false, message: unverified.says };

  await db.transaction(async (tx) => {
    /* The id is the caller's, so a handset retry writes one row. */
    const inserted = await tx
      .insert(leadNegotiations)
      .values({
        id,
        customerId,
        product: d.product,
        offeredPricePaise: d.offeredPricePaise,
        requestedCredit: d.requestedCredit || null,
        deliveryDiscussion: d.deliveryDiscussion || null,
        objections: d.objections || null,
        outcome: d.outcome,
        nextFollowUp: d.nextFollowUp || null,
        createdById: by.userId,
      })
      .onConflictDoNothing()
      .returning({ id: leadNegotiations.id });
    if (!inserted.length) return;
    await writeTimelineEvent(tx, {
      customerId,
      eventType: MBOS_EVENT.leadNegotiation,
      sourceApp: by.sourceApp,
      sourceRecordId: id,
      occurredAt: new Date(),
      actorUserId: by.userId,
      summary: negotiationSummary(d),
    });
    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: by.userId,
      actorRole: by.role ?? null,
      actorApp: by.app ?? null,
      action: "lead.negotiation.record",
      entityType: "customer",
      entityId: customerId,
      afterState: { negotiationId: id, outcome: d.outcome },
    });
  });
  return { ok: true };
}

/**
 * One line for the lead's history. The handset is sent the timeline and not the
 * negotiations table, so this sentence is the whole of what the other app shows.
 */
function negotiationSummary(d: z.infer<typeof negotiationFields>): string {
  const rupees = (d.offeredPricePaise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return [
    `Negotiation: ${d.product} at ₹${rupees}`,
    d.outcome,
    d.requestedCredit ? `Credit: ${d.requestedCredit}` : null,
    d.deliveryDiscussion ? `Delivery: ${d.deliveryDiscussion}` : null,
    d.objections ? `Objections: ${d.objections}` : null,
    d.nextFollowUp ? `Follow up: ${d.nextFollowUp}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The customer wants to order now. It marks the lead and nothing else: the
 * Sales Manager's verification and Accounts' approval are still required.
 */
export async function markFastOrder(customerId: string, by: By): Promise<ShortFunnelOutcome> {
  const lead = await leadRow(customerId);
  if (!lead || !lead.leadStage) return { ok: false, message: "That lead is not on MahekOne." };
  if (!isShortFunnel(lead.leadSalesType as LeadSalesType | null) || lead.kind !== "lead") {
    return { ok: false, message: "A fast order request is for a direct or third-party lead." };
  }
  if (lead.leadStage !== "prospect") return { ok: false, message: "A fast order request is made while the lead is a Prospect." };
  await db.transaction(async (tx) => {
    await tx.update(customers).set({ leadFastTrack: true, updatedAt: new Date() }).where(eq(customers.id, customerId));
    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: by.userId,
      actorRole: by.role ?? null,
      actorApp: by.app ?? null,
      action: "lead.fastOrder.request",
      entityType: "customer",
      entityId: customerId,
      afterState: { fastTrack: true },
    });
  });
  return { ok: true };
}
