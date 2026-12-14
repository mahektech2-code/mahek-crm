import { json, preflight } from "@/lib/mcp/http";
import { protectedResourceMetadata } from "@/lib/mcp/metadata";
import { resourcePathFor } from "@/lib/mcp/paths";

/* Served at /.well-known/oauth-protected-resource, and /…/mcp and /…/api/mcp,
   by next.config.ts — which passes the part after it as `for`, so each
   connector address is described as its own resource. */
export const dynamic = "force-dynamic";
const WELL_KNOWN = "/.well-known/oauth-protected-resource";

export async function GET(request: Request) {
  /* Which address is asked about: `for` when the rewrite carried it, else the
     path itself — a rewritten request can still report the URL the client
     asked for, and both spellings must answer the same. */
  const url = new URL(request.url);
  const suffix = url.searchParams.get("for") ?? (url.pathname.startsWith(WELL_KNOWN) ? url.pathname.slice(WELL_KNOWN.length) : "");
  return json(await protectedResourceMetadata(resourcePathFor(suffix)));
}
export const OPTIONS = preflight;
