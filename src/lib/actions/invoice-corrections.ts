"use server";

import { revalidatePath } from "next/cache";
import { NotPermittedError, requireCapability, requirePlatformAdminUser } from "@/lib/access-control";
import { ConsoleNotConfirmedError } from "@/lib/console-confirm";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";
import { err, ok, type Result } from "@/lib/result";
import { applyCorrection } from "@/lib/services/invoice-correction-service";
import { findParties, type PartyHit } from "@/lib/services/invoice-corrections-read";

/* ---------------------------------------------------------------------------
 * CORRECTING AND CANCELLING SALES INVOICES — the platform administrator's
 * alone, with the console's password proved. `invoice.correct` is refused to
 * every level of Accounts and of the ERP.
 * ------------------------------------------------------------------------- */

async function admin() {
  const hat = await requireCapability("invoice.correct");
  await requirePlatformAdminUser();
  return hat;
}

const refusal = (e: unknown): Result<never> => {
  if (e instanceof ConsoleNotConfirmedError) return err("Confirm your password for the Admin Console again, then retry.", "not_permitted");
  if (e instanceof NotPermittedError) return err("Only an administrator may correct or cancel an invoice.", "not_permitted");
  throw e;
};

/** Every app shows an invoice somewhere, so every app is read again. */
function refresh() {
  try {
    revalidatePath("/", "layout");
  } catch {
    // No request scope, so nothing is cached to drop.
  }
}

export async function applyInvoiceCorrectionAction(draft: string, confirmation: ImpactConfirmation): Promise<Result> {
  try {
    const hat = await admin();
    const refused = await confirmImpact("invoice-correction", draft, confirmation);
    if (refused) return refused;
    const res = await applyCorrection(hat.user, draft, { role: hat.authorisedBy, app: hat.authorisedIn });
    if (res.ok) refresh();
    return res;
  } catch (e) {
    return refusal(e);
  }
}

/** Customers by name, for the billed party and where the goods went. */
export async function findInvoicePartiesAction(q: string): Promise<Result<PartyHit[]>> {
  try {
    await admin();
    return ok(await findParties(q));
  } catch (e) {
    return refusal(e);
  }
}
