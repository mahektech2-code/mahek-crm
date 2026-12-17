"use server";

import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { leadNegotiations, users } from "@/db/schema";
import { requireCapability } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { markFastOrder, negotiationFields, saveNegotiation } from "@/lib/services/lead-short-funnel-service";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { assertLeadInScope } from "@/lib/services/lead-scope";
import { leadRow } from "@/lib/services/lead-service";

const schema = negotiationFields.extend({ customerId: z.string().min(1) });

/** The customer wants to order now: marks the Prospect for the Sales Manager. */
export async function requestFastOrder(customerId: string): Promise<Result<null>> {
  try {
    const ctx = await requireCapability("lead.work");
    const lead = await leadRow(customerId);
    if (!lead) return err("That lead is not on MahekOne.", "not_found");
    await assertLeadInScope(customerId, lead);
    const done = await markFastOrder(customerId, { sourceApp: "crm", userId: ctx.user.id, role: ctx.authorisedBy, app: ctx.authorisedIn });
    if (!done.ok) return err(done.message, "rule_violation");
    revalidatePath(`/crm/leads/${customerId}`);
    return ok(null, "Marked as a fast order. It still needs the Sales Manager's verification and Accounts' approval.");
  } catch (e) {
    return fromThrown(e);
  }
}

export type NegotiationRow = {
  id: string;
  product: string;
  offeredPricePaise: number;
  requestedCredit: string | null;
  deliveryDiscussion: string | null;
  objections: string | null;
  outcome: string;
  nextFollowUp: string | null;
  by: string | null;
  at: string;
};

export async function listLeadNegotiations(customerId: string): Promise<Result<NegotiationRow[]>> {
  try {
    await requireUser();
    const lead = await leadRow(customerId);
    if (!lead) return err("That lead is not on MahekOne.", "not_found");
    await assertLeadInScope(customerId, lead);
    const rows = await db
      .select({ n: leadNegotiations, by: users.name })
      .from(leadNegotiations)
      .leftJoin(users, eq(users.id, leadNegotiations.createdById))
      .where(eq(leadNegotiations.customerId, customerId))
      .orderBy(desc(leadNegotiations.createdAt))
      .limit(100);
    return ok(
      rows.map(({ n, by }) => ({
        id: n.id,
        product: n.product,
        offeredPricePaise: n.offeredPricePaise,
        requestedCredit: n.requestedCredit,
        deliveryDiscussion: n.deliveryDiscussion,
        objections: n.objections,
        outcome: n.outcome,
        nextFollowUp: n.nextFollowUp,
        by,
        at: n.createdAt.toISOString(),
      })),
    );
  } catch (e) {
    return fromThrown(e);
  }
}

export async function recordLeadNegotiation(input: z.input<typeof schema>): Promise<Result<null>> {
  try {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Check the form.", "validation");
    const d = parsed.data;

    const ctx = await requireCapability("lead.work");
    const lead = await leadRow(d.customerId);
    if (!lead || !lead.leadStage) return err("That lead is not on MahekOne.", "not_found");
    await assertLeadInScope(d.customerId, lead);

    const saved = await saveNegotiation(`lneg_${randomUUID().slice(0, 12)}`, d.customerId, d, {
      sourceApp: "crm",
      userId: ctx.user.id,
      role: ctx.authorisedBy,
      app: ctx.authorisedIn,
    });
    if (!saved.ok) return err(saved.message, "rule_violation");
    revalidatePath(`/crm/leads/${d.customerId}`);
    revalidatePath(`/sales/leads/${d.customerId}`);
    return ok(null, "Negotiation recorded.");
  } catch (e) {
    return fromThrown(e);
  }
}
