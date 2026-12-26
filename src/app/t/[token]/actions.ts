"use server";

import { revalidatePath } from "next/cache";
import { submitRating } from "@/lib/erp/order-rating";

/* ---------------------------------------------------------------------------
 * THE ONE WRITE A CUSTOMER CAN MAKE: rating their delivered order. No sign-in —
 * the tracking token is the key, and `submitRating` asks again what it may do.
 * ------------------------------------------------------------------------- */

export async function rateOrder(token: string, input: { stars: number; reasons: string[]; comment: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await submitRating(String(token), input);
    if (!res.ok) return { ok: false, error: res.error };
    revalidatePath(`/t/${token}`);
    return { ok: true };
  } catch (e) {
    console.error("[order-rating] save failed", e);
    return { ok: false, error: "We could not save your rating. Please try again." };
  }
}
