import type { AppId } from "@/lib/apps";
import { hasScope } from "./oauth-rules";
import type { Tool } from "./tool";

/* Pure, so the rule is pinned by a test: which tools one connection may see. */

/**
 * The tools this person may see on this connection, each with the app it
 * would run in — the first of its apps they hold. A write needs the
 * connection's `write` scope AND `mcp.writesEnabled`; a tool needing an app
 * they do not hold is not offered at all.
 */
export function visibleTools(
  tools: readonly Tool[],
  held: readonly AppId[],
  scopes: string,
  writesOn: boolean,
): { tool: Tool; app: AppId | null }[] {
  const out: { tool: Tool; app: AppId | null }[] = [];
  for (const tool of tools) {
    if (tool.write && (!writesOn || !hasScope(scopes, "write"))) continue;
    if (!tool.apps.length) {
      out.push({ tool, app: null });
      continue;
    }
    const app = tool.apps.find((a) => held.includes(a));
    if (app) out.push({ tool, app });
  }
  return out;
}
