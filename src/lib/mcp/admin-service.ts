import "server-only";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { mcpCalls, mcpClients, mcpGrants, users } from "@/db/schema";

/* What the Admin Console and a person's own page show about AI connections. */

const WEEK_MS = 7 * 86_400_000;

export type ConnectionRow = {
  id: string;
  userId: string;
  person: string;
  assistant: string;
  scopes: string;
  connectedAt: Date;
  lastUsedAt: Date | null;
  calls7d: number;
  changes7d: number;
  errors7d: number;
};

export async function connections(userId?: string): Promise<ConnectionRow[]> {
  /* Text, cast: a Date bound inside raw sql is refused by the driver. */
  const since = new Date(Date.now() - WEEK_MS).toISOString();
  const rows = await db
    .select({
      id: mcpGrants.id,
      userId: mcpGrants.userId,
      person: users.name,
      assistant: mcpClients.name,
      scopes: mcpGrants.scopes,
      connectedAt: mcpGrants.createdAt,
      lastUsedAt: mcpGrants.lastUsedAt,
      calls7d: sql<number>`(select count(*)::int from mcp_calls c where c.grant_id = ${mcpGrants.id} and c.at > ${since}::timestamptz)`,
      changes7d: sql<number>`(select count(*)::int from mcp_calls c where c.grant_id = ${mcpGrants.id} and c.at > ${since}::timestamptz and c.write and c.ok)`,
      errors7d: sql<number>`(select count(*)::int from mcp_calls c where c.grant_id = ${mcpGrants.id} and c.at > ${since}::timestamptz and not c.ok)`,
    })
    .from(mcpGrants)
    .innerJoin(users, eq(users.id, mcpGrants.userId))
    .innerJoin(mcpClients, eq(mcpClients.id, mcpGrants.clientId))
    .where(userId ? and(isNull(mcpGrants.revokedAt), eq(mcpGrants.userId, userId)) : isNull(mcpGrants.revokedAt))
    .orderBy(desc(sql`coalesce(${mcpGrants.lastUsedAt}, ${mcpGrants.createdAt})`));
  return rows.map((r) => ({ ...r, calls7d: Number(r.calls7d), changes7d: Number(r.changes7d), errors7d: Number(r.errors7d) }));
}

export type RecentCall = { at: Date; person: string; tool: string; write: boolean; ok: boolean; ms: number; error: string | null };

export async function recentCalls(limit = 60): Promise<RecentCall[]> {
  return db
    .select({ at: mcpCalls.at, person: users.name, tool: mcpCalls.tool, write: mcpCalls.write, ok: mcpCalls.ok, ms: mcpCalls.ms, error: mcpCalls.error })
    .from(mcpCalls)
    .innerJoin(users, eq(users.id, mcpCalls.userId))
    .where(gt(mcpCalls.at, new Date(Date.now() - WEEK_MS)))
    .orderBy(desc(mcpCalls.at))
    .limit(limit);
}

export type ToolUse = { tool: string; calls: number; errors: number; avgMs: number; slowestMs: number };

/** Which tools are used, and what they cost the server — the droplet is small. */
export async function toolUse(): Promise<ToolUse[]> {
  const since = new Date(Date.now() - WEEK_MS);
  const rows = await db
    .select({
      tool: mcpCalls.tool,
      calls: sql<number>`count(*)::int`,
      errors: sql<number>`count(*) filter (where not ${mcpCalls.ok})::int`,
      avgMs: sql<number>`coalesce(round(avg(${mcpCalls.ms})), 0)::int`,
      slowestMs: sql<number>`coalesce(max(${mcpCalls.ms}), 0)::int`,
    })
    .from(mcpCalls)
    .where(gt(mcpCalls.at, since))
    .groupBy(mcpCalls.tool)
    .orderBy(desc(sql`count(*)`));
  return rows.map((r) => ({ tool: r.tool, calls: Number(r.calls), errors: Number(r.errors), avgMs: Number(r.avgMs), slowestMs: Number(r.slowestMs) }));
}
