import "server-only";
import { eq, like } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, appModuleAccess, appSettings, mcpPeople, users } from "@/db/schema";
import { APPS, type AppId } from "@/lib/apps";
import { getConfig } from "@/lib/config/store";
import { modulesForApp, moduleAllowed } from "@/lib/modules";
import { parseList, type AccessSnapshot, type Level, type McpSettings } from "./policy";

/* ---------------------------------------------------------------------------
 * A PERSON'S ACCESS, READ FRESH — four indexed reads, run together, on every
 * request. Nothing here is cached past the request: that is what makes an
 * access change take effect on the very next call. `accessVersion` comes back
 * too, for the caches further down (the SQL views) to key themselves by.
 * ------------------------------------------------------------------------- */

const APP_SET: ReadonlySet<string> = new Set(APPS.map((a) => a.id));

export async function accessSnapshot(userId: string): Promise<AccessSnapshot | null> {
  const [[user], grants, moduleRows, [person]] = await Promise.all([
    db.select({ active: users.active, accessVersion: users.accessVersion }).from(users).where(eq(users.id, userId)).limit(1),
    db.select({ app: appAccess.app, role: appAccess.role }).from(appAccess).where(eq(appAccess.userId, userId)),
    db.select({ module: appModuleAccess.module }).from(appModuleAccess).where(eq(appModuleAccess.userId, userId)),
    db.select({ blockedAt: mcpPeople.blockedAt, writes: mcpPeople.writes }).from(mcpPeople).where(eq(mcpPeople.userId, userId)).limit(1),
  ]);
  if (!user || !user.active) return null;

  const byApp = new Map(grants.map((g) => [g.app as string, (g.role ?? "associate") as Level]));
  /* The registry's order, as `listUserApps` gives it. */
  const held = APPS.filter((a) => byApp.has(a.id)).map((a) => a.id);
  const granted = moduleRows.map((r) => r.module);
  const levels: Partial<Record<AppId, Level>> = {};
  const open: Partial<Record<AppId, ReadonlySet<string>>> = {};
  for (const app of held) {
    const level = byApp.get(app)!;
    levels[app] = level;
    open[app] = new Set(modulesForApp(app).filter((m) => moduleAllowed(m.key, granted, app, level === "admin")).map((m) => m.key));
  }
  const writes = person?.writes === "allowed" || person?.writes === "denied" ? person.writes : "default";
  return {
    userId,
    accessVersion: user.accessVersion,
    held: held.filter((a) => APP_SET.has(a)),
    levels,
    open,
    blocked: !!person?.blockedAt,
    writes,
  };
}

/**
 * The connector's settings, with the switches read straight from the table
 * rather than through `getConfig`'s 30-second cache — so turning it off, or
 * narrowing who may use it, holds on the next call in every process.
 */
export async function mcpSettings(): Promise<{ settings: McpSettings; config: Awaited<ReturnType<typeof getConfig>> }> {
  const [config, rows] = await Promise.all([getConfig(), db.select({ key: appSettings.key, value: appSettings.value }).from(appSettings).where(like(appSettings.key, "mcp.%"))]);
  const live: Record<string, unknown> = { ...config };
  for (const r of rows) live[r.key] = r.value;
  const merged = live as typeof config;
  const audience = merged["mcp.audience"] === "everyone" ? "everyone" : "granted";
  const writesAudience = merged["mcp.writesAudience"] === "everyone" ? "everyone" : merged["mcp.writesAudience"] === "nobody" ? "nobody" : "managers";
  return {
    config: merged,
    settings: {
      enabled: merged["mcp.enabled"] === true,
      writesEnabled: merged["mcp.writesEnabled"] === true,
      audience,
      writesAudience,
      writeTools: parseList(String(merged["mcp.writeTools"] ?? "")),
    },
  };
}
