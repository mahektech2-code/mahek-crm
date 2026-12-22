"use server";

import { redirect } from "next/navigation";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { passwordResets, sessions, users } from "@/db/schema";
import {
  createSession,
  destroySession,
  getCurrentUser,
  hashPassword,
  verifyPassword,
} from "@/lib/auth";
import { listUserApps, recordSignIn, recordSignOut } from "@/lib/access";
import { webApps } from "@/lib/apps";
import { cookies } from "next/headers";
import { AFTER_SIGN_IN_COOKIE, safeAfterSignIn } from "@/lib/mcp/oauth-rules";
import { randomUUID } from "node:crypto";
import { auditLog } from "@/db/schema";
import {
  err as fail,
  ok as ok2,
  okVoid as ok,
  type Result as ActionResult,
} from "@/lib/result";
import { mailConfigured, sendMail } from "@/lib/mailer";
import {
  findAccount,
  findAccountForCode,
  otpAvailability,
  resetPasswordWithOtp,
  sendOtp,
  verifyOtp,
} from "@/lib/services/otp-service";
import {
  CHALLENGE_COOKIE,
  CHALLENGE_MINUTES,
  checkSecondFactor,
  consumeChallenge,
  findChallenge,
  startChallenge,
  twoFactorOn,
  type SignInMethod,
} from "@/lib/services/two-factor-service";
import {
  accountKey,
  clearSignInFailures,
  clientAddress,
  recordSignInFailure,
  signInRefusal,
} from "@/lib/services/sign-in-throttle";
import {
  appOrigin,
  findLiveReset,
  hashResetToken,
  newResetToken,
  RESET_TTL_MINUTES,
} from "@/lib/password-reset";

const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function audit(
  user: { id: string } | null,
  action: string,
  entityType: string,
  entityId?: string | null,
  detail?: string | null,
) {
  await db.insert(auditLog).values({
    id: newId("aud"),
    actorId: user?.id ?? null,
    action,
    entityType,
    entityId: entityId ?? null,
    afterState: detail ? ({ detail } as never) : null,
  });
}

/* ---------------------------------------------------------------------------
 * One sign-in for all of MahekOne. Where it lands you depends on what you can
 * open: one app goes straight in, several go to the launcher.
 * ------------------------------------------------------------------------- */

const credentials = z.object({
  identifier: z
    .string()
    .trim()
    .min(1, "Enter your mobile number or email address."),
  password: z.string().min(1, "Enter your password."),
  remember: z.boolean().default(true),
});

export async function signIn(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = credentials.safeParse({
    identifier: formData.get("identifier"),
    password: formData.get("password"),
    remember: formData.get("remember") === "on",
  });
  if (!parsed.success) {
    return fail(parsed.error.issues[0].message);
  }

  /* The one lookup every sign-in uses — email, work number, or the personal
     mobile in HRMS. A second copy here is how the web and the handset came
     to accept different numbers for the same person. */
  const user = await findAccount(parsed.data.identifier);

  // Counted before the password is checked, so a paused account answers the
  // same whether or not this guess was right. See `services/sign-in-throttle`.
  const account = accountKey(user?.id ?? null, parsed.data.identifier);
  const address = await clientAddress();
  const refused = await signInRefusal(account, address);
  if (refused) return fail(refused);

  // Same message either way — never reveal which half was wrong.
  const wrong =
    "That did not match an account. Check the spelling, or ask your manager to reset it.";
  if (!user || !user.active || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
    await recordSignInFailure(account, address);
    return fail(wrong);
  }
  await clearSignInFailures(account);

  return firstStepDone(user, parsed.data.remember, "sign-in");
}

/**
 * The password or the OTP was right. With 2FA off that is the whole of it;
 * with it on nothing opens yet — no session, no sign-in row — until the code
 * from the person's app is right too.
 */
async function firstStepDone(
  user: typeof users.$inferSelect,
  remember: boolean,
  method: SignInMethod,
): Promise<ActionResult> {
  if (!(await twoFactorOn(user.id))) return completeSignIn(user, remember, method);
  (await cookies()).set(CHALLENGE_COOKIE, await startChallenge(user.id, remember, method), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/login",
    maxAge: CHALLENGE_MINUTES * 60,
  });
  redirect("/login/code");
}

/** The second step: the app's code, or a recovery code. */
export async function signInSecondStep(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const jar = await cookies();
  const token = jar.get(CHALLENGE_COOKIE)?.value;
  const challenge = await findChallenge(token);
  if (!token || !challenge) return fail("This took too long. Go back and sign in again.");
  const [user] = await db.select().from(users).where(eq(users.id, challenge.userId)).limit(1);
  if (!user || !user.active) return fail("That account can no longer be signed in to.");

  const checked = await checkSecondFactor(user.id, String(formData.get("code") ?? ""));
  if (!checked.ok) return fail(checked.error);
  if (!(await consumeChallenge(token))) return fail("This took too long. Go back and sign in again.");
  jar.delete({ name: CHALLENGE_COOKIE, path: "/login" });
  if (checked.recovery) await audit(user, "two-factor.recovery-used", "user", user.id);
  return completeSignIn(user, challenge.remember, challenge.method);
}

/**
 * Everything after the person is known to be who they say — whether that was
 * proven by a password or by a WhatsApp code. One path, so the two ways in
 * cannot drift into opening different things.
 */
async function completeSignIn(
  user: typeof users.$inferSelect,
  remember: boolean,
  action: SignInMethod,
): Promise<ActionResult> {
  await createSession(user.id, remember, true);
  await recordSignIn(user.id, newId("att"));
  // Nothing wrote this column, so every screen that asked when somebody last
  // signed in answered "never" — including the console's list of accounts
  // nobody has ever used, which therefore accused the whole company.
  await db
    .update(users)
    .set({ lastLoginAt: new Date() })
    .where(eq(users.id, user.id));
  await audit(user, action, "user", user.id);

  /* Arrived from Claude or ChatGPT to connect the AI connector: back to the
     consent step, and only there (`safeAfterSignIn`). */
  const jar = await cookies();
  const resume = safeAfterSignIn(jar.get(AFTER_SIGN_IN_COOKIE)?.value);
  if (jar.get(AFTER_SIGN_IN_COOKIE)) jar.delete(AFTER_SIGN_IN_COOKIE);
  if (resume) redirect(resume);

  const apps = await listUserApps(user.id);
  if (!apps.length) {
    // Signed in, but nobody has given them an app yet. Say so rather than
    // dropping them on an empty screen.
    redirect("/apps");
  }
  // One WEB app is not a choice — go straight there. A mobile-only app
  // (`field`) never counts: see `page.tsx`'s own version of this rule.
  const web = webApps(apps);
  if (web.length === 1) {
    redirect(web[0].href);
  }
  redirect("/apps");
}

export async function signOut() {
  const user = await getCurrentUser();
  if (user) {
    await recordSignOut(user.id);
    await audit(user, "sign-out", "user", user.id);
  }
  await destroySession();
  redirect("/login");
}

/* ------------------------------------------------------- password resets */

const resetRequest = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Enter the work email your account was created with.")
    .email("That does not look like an email address."),
});

/**
 * Nobody can be told whether an address has an account here — that would turn
 * this form into a staff directory — so the answer is the same either way and
 * the work happens only when there is somebody to send it to.
 */
export async function requestPasswordReset(
  _prev: ActionResult<string> | null,
  formData: FormData,
): Promise<ActionResult<string>> {
  const parsed = resetRequest.safeParse({ email: formData.get("email") });
  if (!parsed.success) return fail(parsed.error.issues[0].message);
  const { email } = parsed.data;

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  if (user && user.active) {
    const token = newResetToken();
    const expiresAt = new Date(Date.now() + RESET_TTL_MINUTES * 60_000);

    await db.transaction(async (tx) => {
      // Sending a new link kills the old one, which is what the screen says.
      await tx
        .update(passwordResets)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(passwordResets.userId, user.id),
            isNull(passwordResets.usedAt),
          ),
        );
      await tx.insert(passwordResets).values({
        id: newId("rst"),
        userId: user.id,
        tokenHash: hashResetToken(token),
        expiresAt,
      });
    });

    const link = `${await appOrigin()}/login/reset?token=${token}`;
    await sendMail({
      /* The address this row was FOUND BY, rather than the column — which is
         nullable now, and cannot be null on a row an email lookup returned.
         Using `email` keeps that obvious instead of leaning on a `!`. */
      to: email,
      subject: "Set a new MahekOne password",
      text: [
        `Hello ${user.name.split(" ")[0]},`,
        "",
        "Somebody asked to reset the password on your MahekOne account.",
        `Open this link to set a new one - it works once and expires in ${RESET_TTL_MINUTES} minutes:`,
        "",
        link,
        "",
        "If that was not you, ignore this email. Your password has not changed.",
      ].join("\n"),
    });

    await audit(user, "request-password-reset", "user", user.id);
  }

  // Said regardless of whether an account was found, so the notice cannot be
  // read as an answer to "does this address have an account?".
  return ok2(
    email,
    "If that account exists, a reset link is on its way.",
    mailConfigured()
      ? undefined
      : [
          "No mail provider is configured, so the link was written to the server log instead of sent. Set RESEND_API_KEY and MAIL_FROM to send it for real.",
        ],
  );
}

const resetSubmission = z
  .object({
    token: z.string().trim().min(1),
    password: z.string().min(8, "Passwords must be at least 8 characters."),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, {
    message: "The two passwords do not match.",
    path: ["confirm"],
  });

/**
 * Consuming the link is one transaction: the new password, the link marked
 * spent and every session that account had. A password changed because it may
 * have leaked has to end the sessions opened with the old one, or the change
 * bought nothing.
 */
export async function resetPassword(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = resetSubmission.safeParse({
    token: formData.get("token"),
    password: formData.get("password"),
    confirm: formData.get("confirm"),
  });
  if (!parsed.success) return fail(parsed.error.issues[0].message);

  const row = await findLiveReset(parsed.data.token);
  if (!row) {
    return fail(
      "That link has expired or has already been used. Ask for a new one.",
    );
  }

  const passwordHash = await hashPassword(parsed.data.password);
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, row.userId));
    await tx
      .update(passwordResets)
      .set({ usedAt: new Date() })
      .where(eq(passwordResets.id, row.id));
    await tx.delete(sessions).where(eq(sessions.userId, row.userId));
  });

  await audit({ id: row.userId }, "reset-password", "user", row.userId);
  redirect("/login?reset=1");
}

/* ------------------------------------------------ WhatsApp one-time codes */

/* Codes are asked for by the personal mobile in HRMS and nothing else — see
   `findAccountForCode`. The refusal says so, because somebody typing their
   work number has no other way to find out which number the screen wants. */
const WRONG_CODE_NUMBER = "No account has that personal mobile in HRMS. OTPs work only with the personal number HR holds for you — or sign in with your password.";

/** Whether the login and reset screens should offer a WhatsApp code at all. */
export async function codesOffered(): Promise<boolean> {
  return (await otpAvailability()).available;
}

/**
 * Step one of signing in with a code: send it to the personal mobile in HRMS. The screen shows the masked number so the person knows where to look.
 */
export async function requestSignInCode(
  identifier: string,
  purpose: "login" | "password_reset" = "login",
): Promise<ActionResult<{ sentTo: string; expiresInMinutes: number }>> {
  /* The refusal says plainly that no account has this number — see above —
     so the lookup is throttled like a password sign-in: a number that
     matches nobody counts as a failure against the address, and enough of
     them shut the door. Otherwise the screen answers "who works here" for
     any list of mobiles. */
  const typedKey = accountKey(null, `code:${identifier}`);
  const address = await clientAddress();
  const refused = await signInRefusal(typedKey, address);
  if (refused) return fail(refused);
  const user = identifier.trim() ? await findAccountForCode(identifier) : null;
  if (!user || !user.active) {
    await recordSignInFailure(typedKey, address);
    return fail(WRONG_CODE_NUMBER);
  }
  const sent = await sendOtp(user.id, purpose, { surface: "web", requestedWith: identifier });
  if (!sent.ok) return fail(sent.error);
  await audit(user, purpose === "login" ? "sign-in-code-sent" : "reset-code-sent", "user", user.id);
  return ok2({ sentTo: sent.sentTo, expiresInMinutes: sent.expiresInMinutes }, `Code sent to ${sent.sentTo} on WhatsApp`);
}

const codeSignIn = z.object({
  identifier: z.string().trim().min(1, "Enter your personal mobile number."),
  code: z.string().trim().min(4, "Enter the OTP."),
  remember: z.boolean().default(true),
});

/** Step two: the code instead of a password. Everything after is `completeSignIn`. */
export async function signInWithCode(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = codeSignIn.safeParse({
    identifier: formData.get("identifier"),
    code: formData.get("code"),
    remember: formData.get("remember") === "on",
  });
  if (!parsed.success) return fail(parsed.error.issues[0].message);
  const typedKey = accountKey(null, `code:${parsed.data.identifier}`);
  const address = await clientAddress();
  const refused = await signInRefusal(typedKey, address);
  if (refused) return fail(refused);
  const user = await findAccountForCode(parsed.data.identifier);
  if (!user || !user.active) {
    await recordSignInFailure(typedKey, address);
    return fail(WRONG_CODE_NUMBER);
  }
  const verified = await verifyOtp(user.id, "login", parsed.data.code);
  if (!verified.ok) return fail(verified.error);
  return firstStepDone(user, parsed.data.remember, "sign-in-code");
}

const codeReset = z
  .object({
    identifier: z.string().trim().min(1, "Enter your personal mobile number."),
    code: z.string().trim().min(4, "Enter the OTP."),
    password: z.string().min(8, "Passwords must be at least 8 characters."),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, { message: "The two passwords do not match.", path: ["confirm"] });

/**
 * A forgotten password, reset with a WhatsApp code instead of an email link.
 * Same consequences as the link: every session on the account ends, and any
 * reset link still waiting stops working.
 */
export async function resetPasswordWithCode(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = codeReset.safeParse({
    identifier: formData.get("identifier"),
    code: formData.get("code"),
    password: formData.get("password"),
    confirm: formData.get("confirm"),
  });
  if (!parsed.success) return fail(parsed.error.issues[0].message);
  const user = await findAccountForCode(parsed.data.identifier);
  if (!user || !user.active) return fail(WRONG_CODE_NUMBER);
  const done = await resetPasswordWithOtp(user.id, parsed.data.code, parsed.data.password);
  if (!done.ok) return fail(done.error);
  await audit(user, "reset-password-code", "user", user.id);
  return ok("Password changed. Sign in with the new one.");
}
