import { json, preflight } from "@/lib/mcp/http";
import { registerClient } from "@/lib/mcp/oauth-service";

/* RFC 7591 dynamic client registration for the AI connector. Grants nothing. */
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const out = await registerClient(body);
  return "error" in out ? json(out, 400) : json(out, 201);
}
export const OPTIONS = preflight;
