import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, customers, mbosLeadValidations } from "@/db/schema";
import { addDays } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import type { Hat } from "@/lib/access-control";
import { isShortFunnel } from "@/lib/engines/lead-gates";
import type { LeadSalesType } from "@/lib/lead-labels";
import { notifyEvent } from "@/lib/notify-event";
import { PROSPECT_REVIEW_NEXT } from "@/lib/prospect-review";
import { QUAL_NEXT } from "@/lib/qualification-next";
import { today } from "@/lib/recompute";
import { MBOS_EVENT, writeTimelineEvent } from "@/lib/timeline";
import { leadRow } from "./lead-service";
import { resolveProspectVerifier } from "./prospect-verifier-route";

/* ---------------------------------------------------------------------------
 * SUBMIT FOR VERIFICATION, and the return that leads to RESUBMIT.
 *
 * A shop Prospect converted on the web or a current phone is held
 * (`lead_submit_held_at`) until its owner presses Submit; Submit does the
 * routing and the telling that a conversion used to do by itself. Older phones
 * never hold anything, so their Prospects go to the manager at once.
 *
 * A return holds the lead again only where it had been submitted, because only
 * then is there a Submit button at the other end. Otherwise it is marked
 * returned and stays where the manager can still verify it.
 * ------------------------------------------------------------------------- */

export type SubmitActor = {
  userId: string;
  name: string;
  hat: Hat | null;
  sourceApp: "crm" | "mbos";
};

export type SubmitOutcome = { ok: true; message: string } | { ok: false; message: string };

/** The manager's last call sent it back and nothing has been submitted since. */
async function returnOutstanding(customerId: string, since: Date | null): Promise<boolean> {
  const [call] = await db
    .select({ verdict: mbosLeadValidations.verdict, reason: mbosLeadValidations.verdictReason, at: mbosLeadValidations.calledAt })
    .from(mbosLeadValidations)
    .where(eq(mbosLeadValidations.customerId, customerId))
    .orderBy(desc(mbosLeadValidations.calledAt))
    .limit(1);
  return Boolean(call && call.verdict === "pending" && call.reason?.trim() && (!since || call.at > since));
}

/**
 * Send a held or returned Prospect to the person who verifies it. A lead that is
 * already with them answers ok and changes nothing, so a retried sync or a
 * second press tells nobody twice. The caller has checked scope and capability.
 */
export async function submitProspect(customerId: string, actor: SubmitActor): Promise<SubmitOutcome> {
  const lead = await leadRow(customerId);
  if (!lead || !lead.leadStage) return { ok: false, message: "That lead is not on MahekOne." };
  if (lead.leadVerifiedAt) return { ok: true, message: "The manager has already verified this lead." };
  if (lead.kind !== "lead" || lead.leadStage !== "prospect" || !isShortFunnel(lead.leadSalesType as LeadSalesType | null)) {
    return { ok: false, message: `${lead.name} is not a Prospect waiting to be submitted.` };
  }
  const returned = Boolean(lead.leadReturnedAt) || (await returnOutstanding(customerId, lead.leadSubmittedAt));
  if (!lead.leadSubmitHeldAt && !returned) return { ok: true, message: "It is already with the manager." };

  const route = await resolveProspectVerifier(lead, actor.userId);
  if (!route.ok) return { ok: false, message: route.message };

  const config = await getConfig();
  const day = await today();
  const now = new Date();
  const words = returned ? "resubmitted" : "submitted";
  await db.transaction(async (tx) => {
    await tx
      .update(customers)
      .set({
        leadSubmitHeldAt: null,
        leadReturnedAt: null,
        leadSubmittedAt: now,
        leadNextAction: QUAL_NEXT.verify,
        leadNextActionDate: addDays(day, config["leads.verificationDueDays"]),
        leadNextActionOwnerId: route.managerId,
        leadNextActionOutcome:
          "Verify the visit and what was collected, then the lead is Qualified" +
          (route.fallbackNote ? ` — ${route.fallbackNote}` : ""),
        /* The seat is filled or followed, never moved off a person's choice. */
        ...(route.managerId !== lead.leadManagerId && !lead.leadManagerDecidedAt ? { leadManagerId: route.managerId } : {}),
        leadLastActivityDate: day,
        updatedAt: now,
      })
      .where(eq(customers.id, customerId));
    await writeTimelineEvent(tx, {
      customerId,
      eventType: MBOS_EVENT.prospectRequested,
      sourceApp: actor.sourceApp,
      sourceRecordId: `${customerId}:submitted:${now.toISOString()}`,
      occurredAt: now,
      actorUserId: actor.userId,
      summary: `${actor.name} ${words} ${lead.name} for Manager Verification.`,
    });
    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: actor.userId,
      action: "lead.submitForVerification",
      entityType: "customer",
      entityId: customerId,
      actorRole: actor.hat?.role ?? null,
      actorApp: actor.hat?.app ?? null,
      afterState: { [words]: true },
    });
  });

  await notifyEvent("leads.prospect.created", {
    message: {
      title: `${lead.name} is ready to verify`,
      body: `${actor.name} ${words} ${lead.name}. It is Qualified once you approve it.`,
      kind: "info",
      href: `/crm/leads/${customerId}/verify`,
      mbosHref: `/lead?id=${encodeURIComponent(customerId)}`,
    },
    to: { verifier: route.managerId !== actor.userId ? route.managerId : null },
    actorId: actor.userId,
  }).catch(() => {});

  return { ok: true, message: returned ? "Resubmitted for Verification." : "Submitted for Verification." };
}

/**
 * The manager sent a shop Prospect back with `note`. Nothing else is touched:
 * every answer stays, and the owner's next action says what is owed.
 */
export async function markProspectReturned(customerId: string, note: string | null): Promise<void> {
  const day = await today();
  const now = new Date();
  await db
    .update(customers)
    .set({
      leadReturnedAt: now,
      leadSubmitHeldAt: sql`case when ${customers.leadSubmittedAt} is null then ${customers.leadSubmitHeldAt} else ${now.toISOString()}::timestamptz end`,
      leadNextAction: PROSPECT_REVIEW_NEXT.returned,
      leadNextActionDate: day,
      leadNextActionOwnerId: sql`coalesce(${customers.ownerId}, ${customers.salesAmId}, ${customers.leadNextActionOwnerId})`,
      leadNextActionOutcome: note,
      updatedAt: now,
    })
    .where(
      and(
        eq(customers.id, customerId),
        eq(customers.kind, "lead"),
        eq(customers.leadStage, "prospect"),
        isNull(customers.leadVerifiedAt),
        sql`${customers.leadSalesType} is distinct from 'distributor' and ${customers.leadSalesType} is not null`,
      ),
    );
}
