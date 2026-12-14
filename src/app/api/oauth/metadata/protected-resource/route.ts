import { json, preflight } from "@/lib/mcp/http";
import { protectedResourceMetadata } from "@/lib/mcp/metadata";

/* Served at /.well-known/oauth-protected-resource (and /…/api/mcp) by next.config.ts. */
export const dynamic = "force-dynamic";
export async function GET() {
  return json(await protectedResourceMetadata());
}
export const OPTIONS = preflight;
