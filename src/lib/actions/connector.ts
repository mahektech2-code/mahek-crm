"use server";

import { revalidatePath } from "next/cache";
import { ADMIN } from "@/lib/admin-routes";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { mcpGrants } from "@/db/schema";
import { requirePlatformAdminUser } from "@/lib/access-control";
import { requireReader } from "@/lib/auth";
import { revokeGrant } from "@/lib/mcp/oauth-service";
import { err as fail, okVoid, type Result } from "@/lib/result";

/* ---------------------------------------------------------------------------
 * Ending an AI connection — your own from /connector, anybody's from the
 * Admin Console. The assistant's access token stops at once and it cannot
 * refresh; connecting again means signing in again from the assistant.
 *
 * `requireReader`, not `requireUser`: disconnecting an assistant is taking
 * access away, and the workday lock is not meant to stop that.
 * ------------------------------------------------------------------------- */

export async function disconnectMine(grantId: string): Promise<Result> {
  const user = await requireReader();
  const [g] = await db
    .select({ id: mcpGrants.id })
    .from(mcpGrants)
    .where(and(eq(mcpGrants.id, grantId), eq(mcpGrants.userId, user.id), isNull(mcpGrants.revokedAt)))
    .limit(1);
  if (!g) return fail("That connection has already ended.");
  await revokeGrant(g.id, user.id, "disconnected by the person");
  revalidatePath("/connector");
  return okVoid("Disconnected. The assistant can no longer reach your account.");
}

export async function disconnectAny(grantId: string): Promise<Result> {
  let actor;
  try {
    actor = await requirePlatformAdminUser();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Only a platform administrator can do that.", "not_permitted");
  }
  const ended = await revokeGrant(grantId, actor.id, "disconnected by an administrator");
  revalidatePath(ADMIN.connector);
  return ended ? okVoid("Disconnected.") : fail("That connection has already ended.");
}
