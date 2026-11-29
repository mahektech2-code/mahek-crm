import "server-only";
import { createSign, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { mbosDevices } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { allowedCerts, MBOS_PACKAGE, verdictOf, type IntegrityVerdict } from "@/lib/play-integrity-verdict";

/* ---------------------------------------------------------------------------
 * GOOGLE PLAY INTEGRITY, verified by the office and never by the phone.
 *
 * The handset asks Google for a token bound to a nonce the office issued, and
 * sends it here; the office asks Google to decode it with a service account
 * and stores the verdict on the device row. A tampered app can send anything,
 * which is why nothing on the phone reads the token.
 *
 *   strong   — genuine app, a real phone meeting the strong integrity bar
 *   device   — genuine app on a real, unrooted phone
 *   basic    — genuine app, but the phone only passes the basic check
 *              (rooted, custom ROM, or an emulator often lands here)
 *   failed   — not our package, not signed with our release key
 *              (`mbos.integrity.signingCertSha256`), or no device verdict
 *              at all. MBOS is private, so "recognised by Play" is never
 *              asked for — see `lib/play-integrity-verdict.ts`
 *   unverified — the office could not ask Google (no key), or the nonce did
 *              not match the one it issued
 *   error    — the phone could not get a token, with Google's error kept
 *
 * Off where `mbos.integrity.playIntegrityProject` is blank. The service
 * account JSON is PLAY_INTEGRITY_SERVICE_ACCOUNT in the server's environment.
 * docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

const NONCE_TTL_MS = 10 * 60_000;

export async function issueNonce(deviceId: string): Promise<{ nonce: string; cloudProject: number } | null> {
  const project = Number((await getConfig())["mbos.integrity.playIntegrityProject"].trim());
  if (!Number.isFinite(project) || project <= 0) return null;
  /* Base64url, at least 16 bytes, as Google asks of a nonce. */
  const nonce = randomBytes(24).toString("base64url");
  await db
    .update(mbosDevices)
    .set({ integrityDetail: { pendingNonce: nonce, issuedAt: Date.now() } })
    .where(eq(mbosDevices.deviceId, deviceId));
  return { nonce, cloudProject: project };
}

export async function recordIntegrity(
  deviceId: string,
  input: { nonce: string; token: string | null; error: string | null },
): Promise<IntegrityVerdict> {
  const [device] = await db
    .select({ detail: mbosDevices.integrityDetail })
    .from(mbosDevices)
    .where(eq(mbosDevices.deviceId, deviceId))
    .limit(1);
  const pending = device?.detail as { pendingNonce?: string; issuedAt?: number } | null | undefined;
  const fresh = pending?.pendingNonce === input.nonce && Date.now() - (pending?.issuedAt ?? 0) < NONCE_TTL_MS;

  let verdict: IntegrityVerdict;
  let detail: Record<string, unknown>;
  if (!fresh) {
    verdict = "unverified";
    detail = { reason: "nonce not issued, already used, or expired" };
  } else if (!input.token) {
    verdict = "error";
    detail = { error: (input.error ?? "no token").slice(0, 300) };
  } else {
    const decoded = await decode(input.token);
    if (!decoded.ok) {
      verdict = "unverified";
      detail = { reason: decoded.reason };
    } else {
      const certs = allowedCerts((await getConfig())["mbos.integrity.signingCertSha256"]);
      verdict = verdictOf(decoded.payload, input.nonce, certs);
      const p = decoded.payload as { deviceIntegrity?: unknown; appIntegrity?: unknown; accountDetails?: unknown };
      detail = { deviceIntegrity: p.deviceIntegrity, appIntegrity: p.appIntegrity, accountDetails: p.accountDetails };
    }
  }
  await db
    .update(mbosDevices)
    .set({ integrityVerdict: verdict, integrityDetail: detail, integrityAt: new Date() })
    .where(eq(mbosDevices.deviceId, deviceId));
  return verdict;
}

async function decode(token: string): Promise<{ ok: true; payload: unknown } | { ok: false; reason: string }> {
  const raw = process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT;
  if (!raw?.trim()) return { ok: false, reason: "PLAY_INTEGRITY_SERVICE_ACCOUNT is not set on the server" };
  let account: { client_email?: string; private_key?: string };
  try {
    account = JSON.parse(raw) as { client_email?: string; private_key?: string };
  } catch {
    return { ok: false, reason: "PLAY_INTEGRITY_SERVICE_ACCOUNT is not readable JSON" };
  }
  if (!account.client_email || !account.private_key) return { ok: false, reason: "the service account has no email or key" };
  try {
    const access = await accessToken(account.client_email, account.private_key);
    const res = await fetch(`https://playintegrity.googleapis.com/v1/${MBOS_PACKAGE}:decodeIntegrityToken`, {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify({ integrity_token: token }),
    });
    if (!res.ok) return { ok: false, reason: `Google answered ${res.status}` };
    const json = (await res.json()) as { tokenPayloadExternal?: unknown };
    return { ok: true, payload: json.tokenPayloadExternal };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message.slice(0, 200) : "decode failed" };
  }
}

/** A Google OAuth access token from a service account, by the JWT-bearer grant. */
async function accessToken(email: string, privateKey: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({
    iss: email,
    scope: "https://www.googleapis.com/auth/playintegrity",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  if (!res.ok) throw new Error(`Google sign-in answered ${res.status}`);
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error("Google sign-in gave no token");
  return json.access_token;
}
