"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { fromThrown, type Result } from "@/lib/result";
import {
  mergeCustomers,
  previewMerge,
  type MergeInput,
} from "@/lib/services/customer-merge-service";
import type { MergePreview, MergeReport } from "@/lib/customer-merge-types";

/* A server action is a URL: the Admin check is made in the service on EVERY call,
   not by the screen that happens to draw the button. */

export async function previewCustomerMerge(aId: string, bId: string): Promise<Result<MergePreview>> {
  try {
    return await previewMerge(await requireUser(), String(aId), String(bId));
  } catch (e) {
    return fromThrown(e);
  }
}

export async function mergeCustomerRecords(input: MergeInput): Promise<Result<MergeReport>> {
  try {
    const r = await mergeCustomers(await requireUser(), {
      survivorId: String(input.survivorId),
      loserId: String(input.loserId),
      reason: String(input.reason ?? ""),
      confirmation: String(input.confirmation ?? ""),
      classification: input.classification === "direct" || input.classification === "third_party" ? input.classification : undefined,
      acknowledgeDead: input.acknowledgeDead === true,
    });
    if (r.ok) {
      try {
        revalidatePath("/crm/customers");
        revalidatePath("/crm/leads");
        revalidatePath(`/crm/customers/${r.data.survivorId}`);
      } catch {
        /* no request context */
      }
    }
    return r;
  } catch (e) {
    return fromThrown(e);
  }
}
