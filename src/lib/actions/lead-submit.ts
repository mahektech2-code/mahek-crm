"use server";

import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/access-control";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { assertLeadInScope } from "@/lib/services/lead-scope";
import { leadRow } from "@/lib/services/lead-service";
import { submitProspect } from "@/lib/services/lead-submit-service";

/** Submit (or resubmit) a shop Prospect for the manager's verification. */
export async function submitForVerification(customerId: string): Promise<Result<null>> {
  try {
    const ctx = await requireCapability("lead.work");
    const lead = await leadRow(customerId);
    if (!lead) return err("That lead is not on MahekOne.", "not_found");
    await assertLeadInScope(customerId, lead);
    const done = await submitProspect(customerId, {
      userId: ctx.user.id,
      name: ctx.user.name,
      hat: { app: ctx.authorisedIn, role: ctx.authorisedBy },
      sourceApp: "crm",
    });
    if (!done.ok) return err(done.message, "rule_violation");
    try {
      for (const p of [`/crm/leads/${customerId}`, `/sales/leads/${customerId}`, "/crm/leads/qualify/verification"]) {
        revalidatePath(p);
      }
    } catch {
      /* no request context - a test */
    }
    return ok(null, done.message);
  } catch (e) {
    return fromThrown(e);
  }
}
