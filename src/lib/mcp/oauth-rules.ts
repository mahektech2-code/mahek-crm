import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
export { LEGACY_MCP_PATH, MCP_PATH, MCP_PATHS, bearerToken, looksLikeAccessToken, mcpPathOf, mcpSessionAllows, resourcePathFor } from "./paths";

/* ---------------------------------------------------------------------------
 * THE AI CONNECTOR'S OAUTH RULES, pure so every one of them is pinned by a test.
 *
 * MahekOne is its own authorization server for one resource, `/mcp` (and its old address `/api/mcp`). A
 * person connects Claude or ChatGPT to it the way MCP clients expect: dynamic
 * client registration, the authorization-code flow with PKCE (S256 only), and
 * a rotating refresh token. Nothing in a token says what the person may do —
 * that is read from the database on every call, so a grant taken away on the
 * Access screen stops the assistant on its next call, not when a token expires.
 * ------------------------------------------------------------------------- */

/** The two things a person can agree to on the consent screen. */
export type McpScope = "read" | "write";


/** Access tokens and refresh tokens carry a prefix so a log line says what leaked. */
export const ACCESS_PREFIX = "mcpa_";
export const REFRESH_PREFIX = "mcpr_";
export const CODE_PREFIX = "mcpc_";

/** 32 random bytes, base64url, behind a prefix. */
export function newToken(prefix: string): string {
  return prefix + randomBytes(32).toString("base64url");
}

/** Codes and refresh tokens are kept hashed: a copy of the table opens nothing. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}


/**
 * PKCE, S256 only. `plain` is refused because it protects nothing the code
 * itself does not, and every MCP client sends S256.
 */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A challenge as RFC 7636 writes one: 43 base64url characters for S256. */
export function validChallenge(challenge: string | null | undefined, method: string | null | undefined): boolean {
  return method === "S256" && !!challenge && /^[A-Za-z0-9_-]{43}$/.test(challenge);
}

/** `mcp.redirectHosts` → the hosts, lower-cased. */
export function redirectHosts(setting: string): string[] {
  return setting
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * May an assistant send the person back here?
 *
 * The host must be on the list, exactly — `claude.ai` does not let in
 * `claude.ai.example.com`. HTTPS, except a loopback address on the person's
 * own computer (Claude Code, the MCP Inspector), which is http by nature and
 * whose host has to be listed too. No fragment, no credentials in the URL.
 */
export function redirectAllowed(uri: string, allowed: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const loopback = LOOPBACK.has(host) || LOOPBACK.has(`[${host}]`);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return false;
  return allowed.includes(host) || (loopback && allowed.some((h) => LOOPBACK.has(h)));
}

/**
 * The scopes asked for, as we will grant them. Unknown words are dropped
 * rather than refused — clients send `openid`, `profile` and the like out of
 * habit. Asking for nothing is asking to read. `write` always brings `read`.
 */
export function parseScopes(raw: string | null | undefined): McpScope[] {
  const words = new Set((raw ?? "").split(/[\s,]+/).filter(Boolean));
  return words.has("write") ? ["read", "write"] : ["read"];
}

export function scopeString(scopes: readonly McpScope[]): string {
  return scopes.includes("write") ? "read write" : "read";
}

export function hasScope(granted: string, scope: McpScope): boolean {
  return granted.split(" ").includes(scope);
}


/**
 * Where sign-in may send somebody after they arrive from an assistant. Only
 * back to the consent step — a cookie that could name any address would be
 * an open redirect on the sign-in page.
 */
export const AFTER_SIGN_IN_COOKIE = "mahekone_after_sign_in";
export function safeAfterSignIn(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.startsWith("/oauth/consent?") && !value.includes("//") && !/[\r\n]/.test(value) ? value : null;
}

/** A client's name as registration gave it, cut to something a screen can show. */
export function clientName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(/[\u0000-\u001f]/g, "").trim() : "";
  return s ? s.slice(0, 80) : "An AI assistant";
}
