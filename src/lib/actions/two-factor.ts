"use server";

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import QRCode from "qrcode";
import { db } from "@/db";
import { auditLog, sessions, type User } from "@/db/schema";
import { currentSessionId, requireUser } from "@/lib/auth";
import { err as fail, ok, type Result } from "@/lib/result";
import {
  beginTwoFactorSetup,
  checkSecondFactor,
  finishTwoFactorSetup,
  removeTwoFactor,
  replaceRecoveryCodes,
  twoFactorOn,
  twoFactorReady,
} from "@/lib/services/two-factor-service";
import { otpauthUri } from "@/lib/totp";

/* ---------------------------------------------------------------------------
 * 2FA on your OWN account, from Settings. The administrator's reset is in
 * `actions/people.ts`; the sign-in step is in `actions/auth.ts`.
 *
 * ONCE IT IS ON, EVERY CHANGE ASKS FOR A CODE FIRST — turning it off, moving
 * to a new phone, new recovery codes. Otherwise a tab left open on a shared
 * machine is enough to take the second factor away, which is what it is for.
 * ------------------------------------------------------------------------- */

async function audit(user: User, action: string) {
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: user.id,
    action,
    entityType: "user",
    entityId: user.id,
  });
}

/**
 * An administrator signed in as somebody through a link has proved nothing
 * about being them, and connecting their own phone would lock the person out.
 * `confirmed_at` is what tells the two sessions apart.
 */
async function linkSessionRefusal(): Promise<string | null> {
  const id = await currentSessionId();
  if (!id) return null;
  const [row] = await db.select({ at: sessions.confirmedAt }).from(sessions).where(eq(sessions.id, id)).limit(1);
  return row?.at ? null : "Sign out and sign in with your password or OTP first, then change 2FA.";
}

/** Null when this person may change their 2FA now. */
async function refusal(user: User, proof: string): Promise<string | null> {
  const link = await linkSessionRefusal();
  if (link) return link;
  if (!(await twoFactorOn(user.id))) return null;
  const checked = await checkSecondFactor(user.id, proof);
  if (!checked.ok) return checked.error;
  if (checked.recovery) await audit(user, "two-factor.recovery-used");
  return null;
}

export type SetupStart = { qr: { size: number; path: string }; key: string };

/** The QR code, and the same secret to type. `proof` is needed only when 2FA is already on. */
export async function startTwoFactorSetup(proof = ""): Promise<Result<SetupStart>> {
  const user = await requireUser();
  if (!twoFactorReady()) return fail("2FA cannot be set up yet: this server has no key to keep it under. Tell your administrator.");
  const refused = await refusal(user, String(proof));
  if (refused) return fail(refused);

  const secret = await beginTwoFactorSetup(user.id);
  const { modules } = QRCode.create(otpauthUri(user.email ?? user.phone ?? user.name, secret), { errorCorrectionLevel: "M" });
  let path = "";
  for (let y = 0; y < modules.size; y++) {
    for (let x = 0; x < modules.size; x++) if (modules.get(y, x)) path += `M${x} ${y}h1v1h-1z`;
  }
  return ok({ qr: { size: modules.size, path }, key: secret.replace(/(.{4})(?=.)/g, "$1 ") });
}

/** The first code from the app. Answers with the recovery codes, shown this once. */
export async function confirmTwoFactorSetup(code: string): Promise<Result<{ codes: string[] }>> {
  const user = await requireUser();
  const link = await linkSessionRefusal();
  if (link) return fail(link);
  const done = await finishTwoFactorSetup(user.id, String(code));
  if (!done.ok) return fail(done.error);
  await audit(user, "two-factor.on");
  return ok({ codes: done.codes });
}

export async function newTwoFactorCodes(proof: string): Promise<Result<{ codes: string[] }>> {
  const user = await requireUser();
  if (!(await twoFactorOn(user.id))) return fail("2FA is not on.");
  const refused = await refusal(user, String(proof));
  if (refused) return fail(refused);
  const codes = await replaceRecoveryCodes(user.id);
  await audit(user, "two-factor.codes");
  return ok({ codes });
}

export async function turnOffTwoFactor(proof: string): Promise<Result<null>> {
  const user = await requireUser();
  const refused = await refusal(user, String(proof));
  if (refused) return fail(refused);
  if (await removeTwoFactor(user.id)) await audit(user, "two-factor.off");
  return ok(null, "2FA is off.");
}
