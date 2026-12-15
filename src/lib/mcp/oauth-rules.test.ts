import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ACCESS_PREFIX,
  bearerToken,
  hashToken,
  hasScope,
  looksLikeAccessToken,
  MCP_PATH,
  mcpPathOf,
  mcpSessionAllows,
  resourcePathFor,
  newToken,
  parseScopes,
  redirectAllowed,
  redirectHosts,
  safeAfterSignIn,
  scopeString,
  validChallenge,
  verifyPkce,
} from "./oauth-rules";

const HOSTS = redirectHosts("claude.ai, claude.com, chatgpt.com, localhost, 127.0.0.1");

test("PKCE: S256 only, and the verifier must hash to the challenge", () => {
  const verifier = "a".repeat(43) + "-._~" + "Z".repeat(10);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(verifyPkce(verifier, challenge), true);
  assert.equal(verifyPkce(verifier + "x", challenge), false);
  assert.equal(verifyPkce("short", challenge), false);
  assert.equal(validChallenge(challenge, "S256"), true);
  assert.equal(validChallenge(challenge, "plain"), false);
  assert.equal(validChallenge(challenge, null), false);
  assert.equal(validChallenge("too-short", "S256"), false);
});

test("an assistant may send people back only to a listed host, over https", () => {
  assert.equal(redirectAllowed("https://claude.ai/api/mcp/auth_callback", HOSTS), true);
  assert.equal(redirectAllowed("https://chatgpt.com/connector_platform_oauth_redirect", HOSTS), true);
  assert.equal(redirectAllowed("http://claude.ai/api/mcp/auth_callback", HOSTS), false, "plain http off loopback");
  assert.equal(redirectAllowed("https://claude.ai.evil.example/cb", HOSTS), false, "a look-alike host");
  assert.equal(redirectAllowed("https://evil.example/cb?x=https://claude.ai", HOSTS), false);
  assert.equal(redirectAllowed("https://user:pw@claude.ai/cb", HOSTS), false, "credentials in the URL");
  assert.equal(redirectAllowed("https://claude.ai/cb#frag", HOSTS), false, "a fragment");
  assert.equal(redirectAllowed("javascript:alert(1)", HOSTS), false);
  assert.equal(redirectAllowed("not a url", HOSTS), false);
});

test("Claude Code on the person's own computer may use http on a loopback address — only while listed", () => {
  assert.equal(redirectAllowed("http://localhost:53682/callback", HOSTS), true);
  assert.equal(redirectAllowed("http://127.0.0.1:6274/oauth/callback", HOSTS), true);
  assert.equal(redirectAllowed("http://localhost:53682/callback", redirectHosts("claude.ai")), false);
});

test("scopes: write always brings read; anything else is reading", () => {
  assert.deepEqual(parseScopes("read write"), ["read", "write"]);
  assert.deepEqual(parseScopes("write"), ["read", "write"]);
  assert.deepEqual(parseScopes("openid profile"), ["read"]);
  assert.deepEqual(parseScopes(null), ["read"]);
  assert.equal(scopeString(["read", "write"]), "read write");
  assert.equal(hasScope("read write", "write"), true);
  assert.equal(hasScope("read", "write"), false);
  assert.equal(hasScope("readwrite", "write"), false);
});

test("an AI connector session counts on /mcp and the old /api/mcp, and nowhere else", () => {
  assert.equal(MCP_PATH, "/mcp", "the address people are given");
  for (const p of ["/mcp", "/mcp?x=1", "/mcp#a", "/api/mcp", "/api/mcp?x=1"]) assert.equal(mcpSessionAllows(p), true, p);
  assert.equal(mcpPathOf("/mcp?x=1"), "/mcp");
  assert.equal(mcpPathOf("/api/mcp"), "/api/mcp");
  for (const p of ["/mcpx", "/mcp/", "/mcp/other", "/MCP", "/x/mcp", "/api/mcpx", "/api/mcp/other", "/crm", "/admin", "/api/crm/search", "/", "", null, undefined]) {
    assert.equal(mcpSessionAllows(p), false, String(p));
  }
});

test("the proxy believes only a token shaped like ours", () => {
  const t = newToken(ACCESS_PREFIX);
  assert.equal(looksLikeAccessToken(t), true);
  assert.equal(looksLikeAccessToken("mcpr_" + t.slice(5)), false, "a refresh token is not an access token");
  assert.equal(looksLikeAccessToken("6f1c-uuid-session-id"), false, "a browser session id is refused");
  assert.equal(looksLikeAccessToken(t + "; other=1"), false);
  assert.equal(bearerToken(`Bearer ${t}`), t);
  assert.equal(bearerToken(`bearer ${t}`), t);
  assert.equal(bearerToken(`Basic abc`), null);
  assert.equal(bearerToken(null), null);
});

test("tokens are stored only as hashes", () => {
  const t = newToken("mcpr_");
  assert.notEqual(hashToken(t), t);
  assert.equal(hashToken(t), hashToken(t));
  assert.equal(hashToken(t).length, 64);
});

test("sign-in sends somebody back to the consent step and nowhere else", () => {
  assert.equal(safeAfterSignIn("/oauth/consent?client_id=x&state=y"), "/oauth/consent?client_id=x&state=y");
  for (const v of ["https://evil.example/", "//evil.example", "/oauth/consent", "/apps", "/oauth/consent?x=1\r\nSet-Cookie: a", "/oauth/consent?next=//evil", null, undefined, ""]) {
    assert.equal(safeAfterSignIn(v), null, String(v));
  }
});

test("each connector address is described as its own resource", () => {
  assert.equal(resourcePathFor("mcp"), "/mcp");
  assert.equal(resourcePathFor("api/mcp"), "/api/mcp");
  assert.equal(resourcePathFor("/api/mcp/"), "/api/mcp");
  for (const other of [null, undefined, "", "crm", "api/mcp/x", "../admin"]) assert.equal(resourcePathFor(other), "/mcp", String(other));
});
