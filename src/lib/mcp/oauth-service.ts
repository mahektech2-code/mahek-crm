import "server-only";
import { accessSnapshot, mcpSettings } from "./access-snapshot";
import { refusal } from "./policy";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, mcpAuthCodes, mcpClients, mcpGrants, mcpPeople, sessions, users } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import {
  ACCESS_PREFIX,
  CODE_PREFIX,
  REFRESH_PREFIX,
  clientName,
  hashToken,
  newToken,
  redirectAllowed,
  redirectHosts,
  scopeString,
  validChallenge,
  verifyPkce,
  type McpScope,
} from "./oauth-rules";

/* ---------------------------------------------------------------------------
 * The AI connector's authorization server: registration, codes, tokens.
 *
 * The ACCESS token is a `sessions` row pointing at its grant, so the rest of
 * MahekOne resolves the person through `getCurrentUser` and every check stays
 * where it is. The REFRESH token lives on the grant, hashed, and rotates on
 * every use. A refresh also needs the previous access token's session row to
 * still exist: every place that ends somebody's sessions — a password change,
 * "end sessions", offboarding, a leaver in HRMS — therefore ends their
 * connections too, without any of them knowing the connector exists.
 * ------------------------------------------------------------------------- */

const CODE_MINUTES = 5;
const id = (p: string) => `${p}_${randomUUID().replaceAll("-", "").slice(0, 20)}`;

export type OAuthError = { error: string; error_description: string };
const oauthError = (error: string, error_description: string): OAuthError => ({ error, error_description });

async function allowedHosts(): Promise<string[]> {
  return redirectHosts((await getConfig())["mcp.redirectHosts"]);
}

/* ------------------------------------------------------------ registration */

export type RegisteredClient = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
  client_id_issued_at: number;
};

/** RFC 7591 dynamic registration. Grants nothing; refuses an address not on `mcp.redirectHosts`. */
export async function registerClient(body: unknown): Promise<RegisteredClient | OAuthError> {
  const b = (body ?? {}) as Record<string, unknown>;
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === "string") : [];
  if (!uris.length || uris.length > 10) return oauthError("invalid_redirect_uri", "Give between one and ten redirect_uris.");
  const hosts = await allowedHosts();
  const refused = uris.find((u) => !redirectAllowed(u, hosts));
  if (refused) {
    return oauthError("invalid_redirect_uri", `${refused} is not an assistant this MahekOne accepts. An administrator can add its host to the AI connector settings.`);
  }
  const row = { id: id("mcpcl"), name: clientName(b.client_name), redirectUris: uris };
  await db.insert(mcpClients).values(row);
  return {
    client_id: row.id,
    client_name: row.name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    client_id_issued_at: Math.floor(Date.now() / 1000),
  };
}

export async function getClient(clientId: string) {
  const [row] = await db.select().from(mcpClients).where(eq(mcpClients.id, clientId)).limit(1);
  return row ?? null;
}

/* ----------------------------------------------------------- authorization */

export type AuthorizeParams = {
  response_type: string | null;
  client_id: string | null;
  redirect_uri: string | null;
  code_challenge: string | null;
  code_challenge_method: string | null;
  scope: string | null;
  state: string | null;
};

export function authorizeParams(sp: URLSearchParams): AuthorizeParams {
  return {
    response_type: sp.get("response_type"),
    client_id: sp.get("client_id"),
    redirect_uri: sp.get("redirect_uri"),
    code_challenge: sp.get("code_challenge"),
    code_challenge_method: sp.get("code_challenge_method"),
    scope: sp.get("scope"),
    state: sp.get("state"),
  };
}

/**
 * Is this a request we can answer at all?
 *
 * `fatal` means the client or its redirect address cannot be trusted, so the
 * person is shown the problem and never sent anywhere. `redirect` means the
 * request is ours to refuse to the client, at an address we have checked.
 */
export type AuthorizeCheck =
  | { ok: true; client: { id: string; name: string }; redirectUri: string }
  | { ok: false; fatal: true; message: string }
  | { ok: false; fatal: false; redirectUri: string; error: string; description: string };

export async function checkAuthorize(p: AuthorizeParams): Promise<AuthorizeCheck> {
  if (!p.client_id) return { ok: false, fatal: true, message: "The assistant did not say who it is." };
  const client = await getClient(p.client_id);
  if (!client) return { ok: false, fatal: true, message: "This assistant is not registered here. Remove the connector and add it again." };
  const uri = p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : null);
  if (!uri || !client.redirectUris.includes(uri) || !redirectAllowed(uri, await allowedHosts())) {
    return { ok: false, fatal: true, message: "The assistant asked to send you somewhere MahekOne does not recognise, so nothing was done." };
  }
  if (p.response_type !== "code") {
    return { ok: false, fatal: false, redirectUri: uri, error: "unsupported_response_type", description: "Only response_type=code is supported." };
  }
  if (!validChallenge(p.code_challenge, p.code_challenge_method)) {
    return { ok: false, fatal: false, redirectUri: uri, error: "invalid_request", description: "PKCE with S256 is required." };
  }
  return { ok: true, client: { id: client.id, name: client.name }, redirectUri: uri };
}

/** Somebody may connect an assistant only while the connector is on and they hold it. */
export async function mayConnect(userId: string): Promise<string | null> {
  /* The same rule every tool call runs, read the same fresh way. */
  const [snapshot, { settings }] = await Promise.all([accessSnapshot(userId), mcpSettings()]);
  if (!snapshot) return "This account is not active.";
  return refusal(snapshot, settings);
}

/** The person agreed: a five-minute, one-use code bound to this client, address and challenge. */
export async function issueCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: McpScope[];
}): Promise<string> {
  const code = newToken(CODE_PREFIX);
  await db.insert(mcpAuthCodes).values({
    codeHash: hashToken(code),
    clientId: input.clientId,
    userId: input.userId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    scopes: scopeString(input.scopes),
    expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000),
  });
  return code;
}

/* ------------------------------------------------------------------ tokens */

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

/** A fresh access session and refresh token for a grant; the old access session goes. */
async function mint(grant: { id: string; userId: string; scopes: string; accessSessionId: string | null }): Promise<TokenResponse> {
  const config = await getConfig();
  const minutes = config["mcp.accessTokenMinutes"];
  const access = newToken(ACCESS_PREFIX);
  const refresh = newToken(REFRESH_PREFIX);
  await db.transaction(async (tx) => {
    await tx.insert(sessions).values({
      id: access,
      userId: grant.userId,
      expiresAt: new Date(Date.now() + minutes * 60_000),
      mcpGrantId: grant.id,
    });
    if (grant.accessSessionId) await tx.delete(sessions).where(eq(sessions.id, grant.accessSessionId));
    /* The refresh token rotates in the same statement, and the one it
       replaces is kept as `prev_refresh_hash` so a replay of it is known. */
    await tx
      .update(mcpGrants)
      .set({ accessSessionId: access, lastUsedAt: new Date(), prevRefreshHash: sql`${mcpGrants.refreshHash}`, refreshHash: hashToken(refresh) })
      .where(eq(mcpGrants.id, grant.id));
  });
  return { access_token: access, token_type: "Bearer", expires_in: minutes * 60, refresh_token: refresh, scope: grant.scopes };
}

/** `grant_type=authorization_code`. */
export async function exchangeCode(input: {
  code: string | null;
  verifier: string | null;
  clientId: string | null;
  redirectUri: string | null;
}): Promise<TokenResponse | OAuthError> {
  if (!input.code || !input.verifier || !input.clientId) return oauthError("invalid_request", "code, code_verifier and client_id are required.");
  /* One use: the row is claimed by the update, so two exchanges of one code
     cannot both get a token. */
  const [row] = await db
    .update(mcpAuthCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(mcpAuthCodes.codeHash, hashToken(input.code)), isNull(mcpAuthCodes.usedAt), gt(mcpAuthCodes.expiresAt, new Date())))
    .returning();
  if (!row) return oauthError("invalid_grant", "That code is unknown, used or expired. Connect again.");
  if (row.clientId !== input.clientId) return oauthError("invalid_grant", "That code was issued to another client.");
  if (input.redirectUri && input.redirectUri !== row.redirectUri) return oauthError("invalid_grant", "redirect_uri does not match the one authorised.");
  if (!verifyPkce(input.verifier, row.codeChallenge)) return oauthError("invalid_grant", "code_verifier does not match.");
  const refused = await mayConnect(row.userId);
  if (refused) return oauthError("access_denied", refused);

  const grant = { id: id("mcpg"), userId: row.userId, clientId: row.clientId, scopes: row.scopes, refreshHash: hashToken(newToken(REFRESH_PREFIX)), accessSessionId: null };
  await db.insert(mcpGrants).values(grant);
  const client = await getClient(row.clientId);
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: row.userId,
    action: "mcp.connect",
    entityType: "mcp_grant",
    entityId: grant.id,
    actorApp: "connector",
    afterState: { client: client?.name ?? null, scopes: row.scopes },
  });
  return mint(grant);
}

/** `grant_type=refresh_token`. A replayed old token ends the whole grant. */
export async function refreshTokens(input: { refreshToken: string | null; clientId: string | null }): Promise<TokenResponse | OAuthError> {
  if (!input.refreshToken) return oauthError("invalid_request", "refresh_token is required.");
  const hash = hashToken(input.refreshToken);
  const [grant] = await db
    .select()
    .from(mcpGrants)
    .where(or(eq(mcpGrants.refreshHash, hash), eq(mcpGrants.prevRefreshHash, hash)))
    .limit(1);
  if (!grant || grant.revokedAt) return oauthError("invalid_grant", "This connection has ended. Connect again.");
  if (grant.refreshHash !== hash) {
    await revokeGrant(grant.id, null, "refresh token replayed");
    return oauthError("invalid_grant", "This connection was ended because an old token was used again. Connect again.");
  }
  if (input.clientId && input.clientId !== grant.clientId) return oauthError("invalid_grant", "That token was issued to another client.");

  const config = await getConfig();
  const lastUse = (grant.lastUsedAt ?? grant.createdAt).getTime();
  if (Date.now() - lastUse > config["mcp.refreshTokenDays"] * 86_400_000) {
    await revokeGrant(grant.id, null, "unused too long");
    return oauthError("invalid_grant", "This connection was not used for too long. Connect again.");
  }
  /* Somebody ended this person's sessions (a password change, offboarding):
     the access session went with them, and so does the connection. */
  const alive = grant.accessSessionId
    ? (await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, grant.accessSessionId)).limit(1)).length > 0
    : false;
  if (!alive) {
    await revokeGrant(grant.id, null, "sessions ended");
    return oauthError("invalid_grant", "Your MahekOne sessions were ended, so this connection was too. Connect again.");
  }
  const refused = await mayConnect(grant.userId);
  if (refused) return oauthError("access_denied", refused);
  return mint(grant);
}

/* ----------------------------------------------------------- revoking */

/** End a connection: no more refreshes, and its access token stops now. */
export async function revokeGrant(grantId: string, actorId: string | null, reason: string): Promise<boolean> {
  const [row] = await db
    .update(mcpGrants)
    .set({ revokedAt: new Date(), accessSessionId: null })
    .where(and(eq(mcpGrants.id, grantId), isNull(mcpGrants.revokedAt)))
    .returning({ id: mcpGrants.id, userId: mcpGrants.userId });
  await db.delete(sessions).where(eq(sessions.mcpGrantId, grantId));
  if (row) {
    await db.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: actorId ?? row.userId,
      action: "mcp.disconnect",
      entityType: "mcp_grant",
      entityId: grantId,
      actorApp: "connector",
      afterState: { reason, by: actorId ? "person" : "system" },
    });
  }
  return !!row;
}

/** RFC 7009: either kind of token. Always succeeds from the client's side. */
export async function revokeToken(token: string | null): Promise<void> {
  if (!token) return;
  if (token.startsWith(ACCESS_PREFIX)) {
    const [s] = await db.select({ grantId: sessions.mcpGrantId }).from(sessions).where(eq(sessions.id, token)).limit(1);
    if (s?.grantId) await revokeGrant(s.grantId, null, "revoked by the assistant");
    return;
  }
  const hash = hashToken(token);
  const [g] = await db.select({ id: mcpGrants.id }).from(mcpGrants).where(eq(mcpGrants.refreshHash, hash)).limit(1);
  if (g) await revokeGrant(g.id, null, "revoked by the assistant");
}

/* ----------------------------------------------------------- the endpoint */

export type McpPrincipal = { grantId: string; userId: string; scopes: string; clientName: string };

/** Who an access token belongs to, or null — expired, revoked, or not ours. */
export async function principalFor(token: string): Promise<McpPrincipal | null> {
  const [row] = await db
    .select({ grantId: mcpGrants.id, userId: mcpGrants.userId, scopes: mcpGrants.scopes, revokedAt: mcpGrants.revokedAt, clientName: mcpClients.name, active: users.active })
    .from(sessions)
    .innerJoin(mcpGrants, eq(mcpGrants.id, sessions.mcpGrantId))
    .innerJoin(mcpClients, eq(mcpClients.id, mcpGrants.clientId))
    .innerJoin(users, eq(users.id, mcpGrants.userId))
    .where(and(eq(sessions.id, token), gt(sessions.expiresAt, new Date())))
    .limit(1);
  if (!row || row.revokedAt || !row.active) return null;
  return { grantId: row.grantId, userId: row.userId, scopes: row.scopes, clientName: row.clientName };
}

/** Every live connection, newest first — one person's, or everybody's for the console. */
export async function listGrants(userId?: string) {
  return db
    .select({
      id: mcpGrants.id,
      userId: mcpGrants.userId,
      userName: users.name,
      client: mcpClients.name,
      scopes: mcpGrants.scopes,
      createdAt: mcpGrants.createdAt,
      lastUsedAt: mcpGrants.lastUsedAt,
    })
    .from(mcpGrants)
    .innerJoin(mcpClients, eq(mcpClients.id, mcpGrants.clientId))
    .innerJoin(users, eq(users.id, mcpGrants.userId))
    .where(userId ? and(eq(mcpGrants.userId, userId), isNull(mcpGrants.revokedAt)) : isNull(mcpGrants.revokedAt))
    .orderBy(desc(mcpGrants.lastUsedAt));
}

/** The notice the consent page shows; raise it when the wording changes in substance. */
export const CONSENT_VERSION = 1;

/** They read the notice and pressed Allow — kept with when, for the console. */
export async function recordConsent(userId: string): Promise<void> {
  const now = new Date();
  await db
    .insert(mcpPeople)
    .values({ userId, consentedAt: now, consentVersion: CONSENT_VERSION, updatedAt: now })
    .onConflictDoUpdate({ target: mcpPeople.userId, set: { consentedAt: now, consentVersion: CONSENT_VERSION, updatedAt: now } });
}
