import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, count, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { twoFactorChallenges, twoFactorRecoveryCodes, twoFactorSecrets } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { openValue, sealValue, vaultReady } from "@/lib/locker/crypto";
import { hashPassword, verifyPassword } from "@/lib/password";
import { matchingStep, newRecoveryCodes, newSecret, readTyped } from "@/lib/totp";

/* ---------------------------------------------------------------------------
 * TWO-FACTOR SIGN-IN, web only and each person's own choice.
 *
 * A row in `two_factor_secrets` with `enabled_at` is 2FA switched on; one
 * without is a setup nobody has finished, which changes nothing about signing
 * in. So somebody who closes the QR code half way is not locked out, and a
 * person changing phones keeps the old one working until the new one answers.
 *
 * WRONG CODES ARE COUNTED HERE, NOT IN `sign_in_failures`. That table is wrong
 * PASSWORDS, and the console draws it as such. The try is counted BEFORE the
 * code is checked, in one UPDATE, so a hundred guesses posted together still
 * get only the number allowed. The limits are the password's own settings.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const live = (userId: string) => and(eq(twoFactorSecrets.userId, userId), isNotNull(twoFactorSecrets.enabledAt));
const pending = (userId: string) => and(eq(twoFactorSecrets.userId, userId), isNull(twoFactorSecrets.enabledAt));

/** Whether this deployment has a key to keep secrets under. */
export const twoFactorReady = () => vaultReady();

export async function twoFactorOn(userId: string): Promise<boolean> {
  const [row] = await db.select({ id: twoFactorSecrets.id }).from(twoFactorSecrets).where(live(userId)).limit(1);
  return !!row;
}

export type TwoFactorStatus = { on: false } | { on: true; since: Date; lastUsedAt: Date | null; codesLeft: number };

export async function twoFactorStatus(userId: string): Promise<TwoFactorStatus> {
  const [row] = await db
    .select({ since: twoFactorSecrets.enabledAt, lastUsedAt: twoFactorSecrets.lastUsedAt })
    .from(twoFactorSecrets)
    .where(live(userId))
    .limit(1);
  if (!row?.since) return { on: false };
  const [left] = await db
    .select({ n: count() })
    .from(twoFactorRecoveryCodes)
    .where(and(eq(twoFactorRecoveryCodes.userId, userId), isNull(twoFactorRecoveryCodes.usedAt)));
  return { on: true, since: row.since, lastUsedAt: row.lastUsedAt, codesLeft: left.n };
}

type Checked = { ok: true; recovery: boolean } | { ok: false; error: string };

/** Uses up one try, or says how long to wait. */
async function takeTry(rowId: string): Promise<string | null> {
  const config = await getConfig();
  const max = Number(config["auth.password.maxFailures"]);
  const minutes = Number(config["auth.password.failureWindowMinutes"]);
  const cutoff = new Date(Date.now() - minutes * 60_000);
  const stale = sql`(${twoFactorSecrets.triesSince} is null or ${twoFactorSecrets.triesSince} < ${cutoff.toISOString()}::timestamptz)`;
  const [took] = await db
    .update(twoFactorSecrets)
    .set({
      tries: sql`case when ${stale} then 1 else ${twoFactorSecrets.tries} + 1 end`,
      triesSince: sql`case when ${stale} then now() else ${twoFactorSecrets.triesSince} end`,
    })
    .where(and(eq(twoFactorSecrets.id, rowId), or(stale, lt(twoFactorSecrets.tries, max))))
    .returning({ id: twoFactorSecrets.id });
  if (took) return null;
  const [row] = await db.select({ since: twoFactorSecrets.triesSince }).from(twoFactorSecrets).where(eq(twoFactorSecrets.id, rowId));
  const wait = row?.since ? Math.max(1, Math.ceil((row.since.getTime() + minutes * 60_000 - Date.now()) / 60_000)) : 1;
  return `Too many wrong codes. Try again in ${wait === 1 ? "a minute" : `${wait} minutes`}.`;
}

const WRONG_APP = "That code did not match. Each code works once and changes every 30 seconds, so type the one showing now.";
const WRONG_RECOVERY = "That recovery code did not match, or it has already been used.";

/**
 * The second factor for an account that has it on: the app's code, or a
 * recovery code, which is spent. Both are claimed in the UPDATE's own WHERE,
 * so the same code posted twice at once gets in once.
 */
export async function checkSecondFactor(userId: string, typed: string): Promise<Checked> {
  const read = readTyped(typed);
  if (!read) return { ok: false, error: "Type the 6-digit code from your authenticator app, or a recovery code." };
  const [row] = await db.select().from(twoFactorSecrets).where(live(userId)).limit(1);
  if (!row) return { ok: false, error: "2FA is not on for this account. Sign in again." };
  const refused = await takeTry(row.id);
  if (refused) return { ok: false, error: refused };

  if (read.kind === "app") {
    const step = matchingStep(openValue(row), read.code, Date.now(), row.lastStep);
    if (step === null) return { ok: false, error: WRONG_APP };
    const [claimed] = await db
      .update(twoFactorSecrets)
      .set({ lastStep: step, lastUsedAt: new Date(), tries: 0, triesSince: null })
      .where(and(eq(twoFactorSecrets.id, row.id), or(isNull(twoFactorSecrets.lastStep), lt(twoFactorSecrets.lastStep, step))))
      .returning({ id: twoFactorSecrets.id });
    return claimed ? { ok: true, recovery: false } : { ok: false, error: WRONG_APP };
  }

  const codes = await db
    .select()
    .from(twoFactorRecoveryCodes)
    .where(and(eq(twoFactorRecoveryCodes.userId, userId), isNull(twoFactorRecoveryCodes.usedAt)));
  for (const c of codes) {
    if (!(await verifyPassword(read.code, c.codeHash))) continue;
    const [spent] = await db
      .update(twoFactorRecoveryCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(twoFactorRecoveryCodes.id, c.id), isNull(twoFactorRecoveryCodes.usedAt)))
      .returning({ id: twoFactorRecoveryCodes.id });
    if (!spent) break;
    await db.update(twoFactorSecrets).set({ tries: 0, triesSince: null }).where(eq(twoFactorSecrets.id, row.id));
    return { ok: true, recovery: true };
  }
  return { ok: false, error: WRONG_RECOVERY };
}

/* ----------------------------------------------------------------- setup */

/** A fresh secret waiting for its first code. Replaces any setup left half done. */
export async function beginTwoFactorSetup(userId: string): Promise<string> {
  const secret = newSecret();
  const sealed = sealValue(secret);
  await db
    .insert(twoFactorSecrets)
    .values({ id: newId("tfs"), userId, ...sealed })
    .onConflictDoUpdate({
      target: twoFactorSecrets.userId,
      targetWhere: isNull(twoFactorSecrets.enabledAt),
      set: { ...sealed, tries: 0, triesSince: null, createdAt: new Date() },
    });
  return secret;
}

async function hashedCodes(userId: string) {
  const codes = newRecoveryCodes();
  const rows = await Promise.all(codes.map(async (c) => ({ id: newId("tfr"), userId, codeHash: await hashPassword(c) })));
  return { codes, rows };
}

/** A setup is good for this long, so a QR code left on a screen goes stale. */
const SETUP_MINUTES = 30;

/** The first code from the app switches 2FA on. The recovery codes come back once, here. */
export async function finishTwoFactorSetup(
  userId: string,
  typed: string,
): Promise<{ ok: true; codes: string[] } | { ok: false; error: string }> {
  const [row] = await db
    .select()
    .from(twoFactorSecrets)
    .where(and(pending(userId), gt(twoFactorSecrets.createdAt, new Date(Date.now() - SETUP_MINUTES * 60_000))))
    .limit(1);
  if (!row) return { ok: false, error: "This setup has expired. Close it and start again." };
  const refused = await takeTry(row.id);
  if (refused) return { ok: false, error: refused };
  const step = matchingStep(openValue(row), typed.replace(/\s/g, ""), Date.now(), null);
  if (step === null) return { ok: false, error: WRONG_APP };

  const { codes, rows } = await hashedCodes(userId);
  const done = await db.transaction(async (tx) => {
    // The old phone goes first: one live row per person is the index's rule.
    await tx.delete(twoFactorSecrets).where(live(userId));
    const [on] = await tx
      .update(twoFactorSecrets)
      .set({ enabledAt: new Date(), lastStep: step, lastUsedAt: null, tries: 0, triesSince: null })
      .where(and(eq(twoFactorSecrets.id, row.id), eq(twoFactorSecrets.ciphertext, row.ciphertext), isNull(twoFactorSecrets.enabledAt)))
      .returning({ id: twoFactorSecrets.id });
    if (!on) return tx.rollback();
    await tx.delete(twoFactorRecoveryCodes).where(eq(twoFactorRecoveryCodes.userId, userId));
    await tx.insert(twoFactorRecoveryCodes).values(rows);
    return true;
  }).catch((e: unknown) => {
    if (e instanceof Error && e.name === "TransactionRollbackError") return false;
    throw e;
  });
  return done ? { ok: true, codes } : { ok: false, error: "This setup was started again somewhere else. Close it and start again." };
}

/** New recovery codes; every earlier one stops working. */
export async function replaceRecoveryCodes(userId: string): Promise<string[]> {
  const { codes, rows } = await hashedCodes(userId);
  await db.transaction(async (tx) => {
    await tx.delete(twoFactorRecoveryCodes).where(eq(twoFactorRecoveryCodes.userId, userId));
    await tx.insert(twoFactorRecoveryCodes).values(rows);
  });
  return codes;
}

/** Off, for the person themselves or an administrator. Says whether it was on. */
export async function removeTwoFactor(userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const gone = await tx.delete(twoFactorSecrets).where(eq(twoFactorSecrets.userId, userId)).returning({ at: twoFactorSecrets.enabledAt });
    await tx.delete(twoFactorRecoveryCodes).where(eq(twoFactorRecoveryCodes.userId, userId));
    await tx.delete(twoFactorChallenges).where(eq(twoFactorChallenges.userId, userId));
    return gone.some((g) => g.at);
  });
}

/* ------------------------------------------------- between the two steps */

export const CHALLENGE_COOKIE = "mahekone_2fa";
export const CHALLENGE_MINUTES = 10;
export type SignInMethod = "sign-in" | "sign-in-code";
const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

/**
 * The password (or OTP) was right and the code is still to come. This is NOT a
 * session: it opens nothing, and `getCurrentUser` has never heard of it. The
 * token goes in a cookie; only its hash is kept.
 */
export async function startChallenge(userId: string, remember: boolean, method: SignInMethod): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.delete(twoFactorChallenges).where(lt(twoFactorChallenges.expiresAt, new Date()));
  await db.insert(twoFactorChallenges).values({
    id: newId("tfc"),
    userId,
    tokenHash: hashToken(token),
    remember,
    method,
    expiresAt: new Date(Date.now() + CHALLENGE_MINUTES * 60_000),
  });
  return token;
}

const liveChallenge = (token: string) =>
  and(
    eq(twoFactorChallenges.tokenHash, hashToken(token)),
    isNull(twoFactorChallenges.usedAt),
    gt(twoFactorChallenges.expiresAt, new Date()),
  );

export async function findChallenge(token: string | null | undefined) {
  if (!token) return null;
  const [row] = await db.select().from(twoFactorChallenges).where(liveChallenge(token)).limit(1);
  return row ?? null;
}

/** Spends it. False when another request got there first. */
export async function consumeChallenge(token: string): Promise<boolean> {
  const [row] = await db
    .update(twoFactorChallenges)
    .set({ usedAt: new Date() })
    .where(liveChallenge(token))
    .returning({ id: twoFactorChallenges.id });
  return !!row;
}
