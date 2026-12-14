/* ---------------------------------------------------------------------------
 * The few AI-connector rules the PROXY needs, with no imports at all — the
 * proxy runs on every request and should pull in nothing it does not use.
 * The rest of the OAuth rules live in `oauth-rules.ts`, which re-exports these.
 * ------------------------------------------------------------------------- */

/** The path the access token is good for, and nothing else. */
export const MCP_PATH = "/api/mcp";

/** Does this look like an access token we issue? The proxy believes nothing else. */
export function looksLikeAccessToken(value: string | null | undefined): value is string {
  return !!value && /^mcpa_[A-Za-z0-9_-]{40,60}$/.test(value);
}

/** `Authorization: Bearer <token>` → the token, or null. */
export function bearerToken(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : null;
}

/**
 * Where an MCP session counts: the MCP endpoint, and nowhere else. A leaked
 * access token opens no page, no server action and no other API. A path that
 * could not be read is not the endpoint: the safe direction.
 */
export function mcpSessionAllows(path: string | null | undefined): boolean {
  if (!path) return false;
  const bare = path.split("?")[0].split("#")[0];
  return bare === MCP_PATH;
}
