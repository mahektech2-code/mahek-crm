"use server";

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { customers, customerSalesNotes } from "@/db/schema";
import { assertCustomerInScope, requireCapability } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { addMonths } from "@/lib/business-date";
import { NOTE_DETAILS_MAX, NOTE_REASON_CODES } from "@/lib/customer-note-reasons";
import { today } from "@/lib/recompute";
import { err, fromThrown, ok, type Result } from "@/lib/result";

/* ---------------------------------------------------------------------------
 * Why a customer is not ordering, for one sales month.
 *
 * Every save is a new row, so changing a reason keeps the earlier one. Only the
 * current month and the one before can be written. Scope is asked before the
 * capability, as Focus customers does: a server action is a URL.
 *
 * It is NOT a call: it writes nothing to the Call Log and moves no cadence.
 * ------------------------------------------------------------------------- */

const schema = z.object({
  customerId: z.string().min(1),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  reason: z.enum(NOTE_REASON_CODES),
  details: z.string().trim().max(NOTE_DETAILS_MAX).optional(),
});

export async function saveCustomerSalesNote(input: z.input<typeof schema>): Promise<Result<null>> {
  try {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return err(`Pick a reason. Details can be up to ${NOTE_DETAILS_MAX} characters.`, "validation");
    const { customerId, month, reason } = parsed.data;
    const details = parsed.data.details || null;
    if (reason === "other" && !details) return err("Describe the reason when you choose Other.", "validation");

    const current = (await today()).slice(0, 7);
    if (month !== current && month !== addMonths(current, -1)) {
      return err("Only this month and last month can be written. Older notes are read-only.", "validation");
    }

    const user = await requireUser();
    const [row] = await db.select().from(customers).where(eq(customers.id, customerId));
    if (!row) return err("That customer is not here.", "not_found");
    await assertCustomerInScope(row);
    await requireCapability("customer.write");

    await db.insert(customerSalesNotes).values({
      id: `csn_${randomUUID().slice(0, 12)}`,
      customerId,
      month,
      reason,
      details,
      createdById: user.id,
      createdByName: user.name,
    });
    revalidatePath("/crm/targets");
    return ok(null);
  } catch (e) {
    return fromThrown(e);
  }
}
