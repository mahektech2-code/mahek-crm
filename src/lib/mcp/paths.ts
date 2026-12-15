/* ---------------------------------------------------------------------------
 * The few AI-connector rules the PROXY needs, with no imports at all — the
 * proxy runs on every request and should pull in nothing it does not use.
 * The rest of the OAuth rules live in `oauth-rules.ts`, which re-exports these.
 * ------------------------------------------------------------------------- */

/** The path the access token is good for, and nothing else. */
/** The address people give their assistant: https://<host>/mcp. */
export const MCP_PATH = "/mcp";
/**
 * Where the connector first lived. Kept answering — the same server, the
 * same tokens — so an assistant connected before the move keeps working
 * without reconnecting. Each address is its own OAuth resource in the
 * metadata (`resourcePathFor`), because a client checks that the resource
 * it is told about is the address it connected to.
 */
export const LEGACY_MCP_PATH = "/api/mcp";
export const MCP_PATHS: readonly string[] = [MCP_PATH, LEGACY_MCP_PATH];

/** The connector address a request path is, or null. Query and fragment ignored. */
export function mcpPathOf(path: string | null | undefined): string | null {
  if (!path) return null;
  const bare = path.split("?")[0].split("#")[0];
  return MCP_PATHS.includes(bare) ? bare : null;
}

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
  return mcpPathOf(path) !== null;
}

/**
 * The resource a metadata request is about, from the path after
 * `/.well-known/oauth-protected-resource` ("mcp", "api/mcp", or nothing).
 * Anything that is not a connector address answers for the current one.
 */
export function resourcePathFor(suffix: string | null | undefined): string {
  const path = "/" + String(suffix ?? "").replace(/^\/+|\/+$/g, "");
  return mcpPathOf(path) ?? MCP_PATH;
}
