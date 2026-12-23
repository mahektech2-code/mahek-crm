"use server";

import { getCurrentUser } from "@/lib/auth";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { lookalikesOf, type PartyLookalike } from "@/lib/services/party-lookalike-service";

/**
 * The parties a pick could be mistaken for. Read-only, and scoped inside the
 * service to what this person may see — a server action is a URL, so the check
 * is made here and not trusted to the picker that called it.
 */
export async function findPartyLookalikes(
  partyId: string,
  opts: { billedDirectly?: boolean } = {},
): Promise<Result<{ parties: PartyLookalike[]; total: number }>> {
  try {
    const user = await getCurrentUser();
    if (!user) return err("Sign in again to continue.");
    if (typeof partyId !== "string" || !partyId) return err("No party was given.");
    return ok(await lookalikesOf(partyId, { billedDirectly: opts.billedDirectly === true }));
  } catch (e) {
    return fromThrown(e);
  }
}
