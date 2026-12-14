import { json, preflight, readBody } from "@/lib/mcp/http";
import { exchangeCode, refreshTokens } from "@/lib/mcp/oauth-service";

/* The AI connector's token endpoint: a code for tokens, or a refresh for new ones. */
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  const b = await readBody(request);
  const out =
    b.grant_type === "authorization_code"
      ? await exchangeCode({ code: b.code ?? null, verifier: b.code_verifier ?? null, clientId: b.client_id ?? null, redirectUri: b.redirect_uri ?? null })
      : b.grant_type === "refresh_token"
        ? await refreshTokens({ refreshToken: b.refresh_token ?? null, clientId: b.client_id ?? null })
        : { error: "unsupported_grant_type", error_description: "Use authorization_code or refresh_token." };
  return "error" in out ? json(out, 400) : json(out);
}
export const OPTIONS = preflight;
