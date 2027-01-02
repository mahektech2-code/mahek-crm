"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { canFor } from "@/lib/access-control";
import { listUserModules } from "@/lib/access";
import { requireUser } from "@/lib/auth";
import { err, fromThrown, type Result } from "@/lib/result";
import { recordTourPayment, voidTourPayment } from "@/lib/services/tour-claim-service";

/* Accounts → Tour payments. Money leaving the company: the screen AND the
   ledger desk's deciding capability are both asked, on every call. */

const payment = z.object({
  tourId: z.string().min(1),
  kind: z.enum(["advance", "settlement"]),
  advanceId: z.string().nullable().optional(),
  amountPaise: z.number().int().positive().max(1_000_000_000),
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date."),
  mode: z.enum(["gpay", "bank"]),
  reference: z.string().trim().max(80),
  note: z.string().max(500).nullable().optional(),
});

async function desk(): Promise<string | null> {
  const user = await requireUser();
  const modules = await listUserModules(user.id, "accounts");
  if (!modules.some((m) => m.key === "accounts.tour-payments")) return null;
  return (await canFor(user, "payment.confirm")) ? user.id : null;
}

async function write(fn: (actorId: string) => Promise<Result<null>>): Promise<Result<null>> {
  try {
    const actorId = await desk();
    if (!actorId) return err("Only the Accounts desk can pay a tour.", "not_permitted");
    const result = await fn(actorId);
    if (result.ok) revalidatePath("/accounts/tour-payments");
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function recordTourPaymentAction(input: unknown) {
  return write(async (actor) => {
    const parsed = payment.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Check the form.", "validation");
    return recordTourPayment(actor, parsed.data);
  });
}

export async function voidTourPaymentAction(paymentId: string, reason: string) {
  return write((actor) => voidTourPayment(actor, String(paymentId), String(reason).slice(0, 500)));
}
