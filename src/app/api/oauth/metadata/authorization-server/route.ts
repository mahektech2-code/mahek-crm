import { json, preflight } from "@/lib/mcp/http";
import { authorizationServerMetadata } from "@/lib/mcp/metadata";

/* Served at /.well-known/oauth-authorization-server (and openid-configuration) by next.config.ts. */
export const dynamic = "force-dynamic";
export async function GET() {
  return json(await authorizationServerMetadata());
}
export const OPTIONS = preflight;
