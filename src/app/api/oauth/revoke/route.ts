import { json, preflight, readBody } from "@/lib/mcp/http";
import { revokeToken } from "@/lib/mcp/oauth-service";

/* RFC 7009. Always 200: whether a token existed is not the caller's business. */
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  const b = await readBody(request);
  await revokeToken(b.token ?? null);
  return json({});
}
export const OPTIONS = preflight;
