import { AsyncLocalStorage } from "node:async_hooks";

/* ---------------------------------------------------------------------------
 * WHICH APP AN AI-CONNECTOR TOOL RUNS IN.
 *
 * A browser request names its app on the URL and the proxy writes it as
 * `x-mahek-app`; `requestAppId()` reads it, and scope and capabilities follow
 * the level held IN that app. One `/api/mcp` request has no such URL, and
 * different tools belong to different apps — the CRM's log a call, Accounts'
 * contact edit — so each tool runs inside this store, and `requestAppId()`
 * asks it first.
 *
 * Safe for the same reason the header is: naming an app grants nothing.
 * `requestHat` still needs a real grant in that app and reads its level from
 * `app_access`, so a tool can only ever select a hat the person wears. Only
 * the MCP route sets it (`lib/mcp/server.ts`), and only on the server.
 * ------------------------------------------------------------------------- */

export const mcpAppContext = new AsyncLocalStorage<{ app: string; accessVersion: number }>();

export function mcpApp(): string | null {
  return mcpAppContext.getStore()?.app ?? null;
}

/**
 * The person's access version on this call — what the connector's caches
 * key themselves by, so a changed grant is never answered from an old one.
 */
export function mcpAccessVersion(): number | null {
  return mcpAppContext.getStore()?.accessVersion ?? null;
}
