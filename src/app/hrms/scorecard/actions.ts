"use server";

import { revalidatePath } from "next/cache";
import { HrmsNotPermitted, requireHrmsWrite } from "@/lib/hrms/access";
import { err, type Result } from "@/lib/result";
import { raiseAppeal } from "@/lib/hrms/services/scorecard";

/*
 * The scorecard page's one door. It asks for the HRMS app and the screen, then
 * acts for the SIGNED-IN person's own scorecard — the service refuses a card
 * that is not theirs. Only async functions are exported.
 */

export async function appealAction(cardId: string, input: { component: string; body: string }): Promise<Result> {
  try {
    const ctx = await requireHrmsWrite("scorecard");
    const r = await raiseAppeal(ctx, cardId, input);
    if (r.ok) revalidatePath("/hrms/scorecard");
    return r;
  } catch (e) {
    if (e instanceof HrmsNotPermitted) return err(e.message, "not_permitted");
    throw e;
  }
}
