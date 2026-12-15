"use server";

import { revalidatePath } from "next/cache";
import { ADMIN } from "@/lib/admin-routes";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { randomUUID } from "node:crypto";
import { auditLog, mcpGrants, mcpPeople, users } from "@/db/schema";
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

/**
 * One person's rule on the AI connector, set by a platform administrator:
 * blocked or not, and changes allowed / refused / as the organisation says.
 * In force on that person's very next call (the row moves their access
 * version). A block also ends their live connections.
 */
export async function setConnectorRule(input: {
  userId: string;
  blocked?: boolean;
  writes?: "default" | "allowed" | "denied";
  reason?: string;
}): Promise<Result> {
  let actor;
  try {
    actor = await requirePlatformAdminUser();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Only a platform administrator can do that.", "not_permitted");
  }
  const [person] = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, input.userId)).limit(1);
  if (!person) return fail("That person is not in MahekOne.");
  if (input.writes && !["default", "allowed", "denied"].includes(input.writes)) return fail("Not a choice for changes.");
  const now = new Date();
  const set: Partial<typeof mcpPeople.$inferInsert> = { updatedAt: now };
  if (input.blocked !== undefined) {
    set.blockedAt = input.blocked ? now : null;
    set.blockedById = input.blocked ? actor.id : null;
    set.blockedReason = input.blocked ? (input.reason?.trim() || null) : null;
  }
  if (input.writes) set.writes = input.writes;
  const [before] = await db.select().from(mcpPeople).where(eq(mcpPeople.userId, person.id)).limit(1);
  await db
    .insert(mcpPeople)
    .values({ userId: person.id, ...set })
    .onConflictDoUpdate({ target: mcpPeople.userId, set });
  if (input.blocked) {
    const live = await db.select({ id: mcpGrants.id }).from(mcpGrants).where(and(eq(mcpGrants.userId, person.id), isNull(mcpGrants.revokedAt)));
    for (const g of live) await revokeGrant(g.id, actor.id, "blocked by an administrator");
  }
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: actor.id,
    action: "mcp.rule",
    entityType: "user",
    entityId: person.id,
    beforeState: before ? { blocked: !!before.blockedAt, writes: before.writes } : null,
    afterState: { person: person.name, blocked: input.blocked ?? (before ? !!before.blockedAt : false), writes: input.writes ?? before?.writes ?? "default", reason: input.reason ?? null },
  });
  revalidatePath(ADMIN.connector);
  return okVoid(
    input.blocked === true
      ? `${person.name} can no longer use an AI assistant with MahekOne.`
      : input.blocked === false
        ? `${person.name} may use an AI assistant again.`
        : `Saved for ${person.name}.`,
  );
}
