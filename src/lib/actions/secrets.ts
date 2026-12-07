"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { appSecrets, auditLog } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { isSecretName, SECRET_NAMES, type SecretName } from "@/lib/secrets";
import { err as fail, okVoid, type Result } from "@/lib/result";
import { isPlatformAdmin } from "@/lib/access-control";
import { ADMIN } from "@/lib/admin-routes";
import { ConsoleNotConfirmedError, isConsoleConfirmed } from "@/lib/console-confirm";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";

/* ---------------------------------------------------------------------------
 * Setting and clearing the credentials MahekOne calls outside services with.
 *
 * Platform admin only, checked HERE and not by hiding the form: a key is the
 * one setting whose misuse costs money on somebody else's bill, and a screen
 * that merely does not draw the control is not an access rule.
 *
 * THE AUDIT ROW NEVER CARRIES THE KEY. Every other setting writes its before
 * and after values to `audit_log`, which is right for a threshold and exactly
 * wrong here — the log is the one table nobody prunes and everybody can read.
 * What is recorded is that somebody set or cleared a named credential, when,
 * and which one by its last four characters. That is what an audit of a
 * credential is actually for: knowing who changed it and when, so a leak has
 * a timeline. Knowing the value is not part of it.
 * ------------------------------------------------------------------------- */

async function requirePlatformAdmin() {
  const user = await requireUser();
  if (!(await isPlatformAdmin(user))) {
    return { user: null, error: fail("Only a platform admin can change credentials.", "not_permitted") };
  }
  if (!(await isConsoleConfirmed())) {
    return { user: null, error: fail(new ConsoleNotConfirmedError().message, "not_permitted") };
  }
  return { user, error: null };
}

/**
 * A key is trimmed and then checked for being obviously not a key. The point
 * is not validation — only the provider can say whether a key works — but to
 * catch the paste that took the surrounding quotes, a label, or a whole
 * `NAME=value` line with it, which otherwise fails much later as an
 * unauthorised call that reads like the feature is broken.
 */
function tidy(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
  /* A pasted `.env` line — keep what is after the first `=`. */
  const envLine = value.match(/^[A-Z0-9_]+\s*=\s*(.+)$/);
  if (envLine) value = envLine[1].trim();
  /* Quotes that came along with the paste. */
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (value.length < 12 || /\s/.test(value)) return null;
  return value;
}

export async function setSecretAction(name: string, raw: string): Promise<Result> {
  const { user, error } = await requirePlatformAdmin();
  if (error) return error;

  if (!isSecretName(name)) return fail("That is not a credential MahekOne holds.");

  const value = tidy(raw);
  if (!value) {
    return fail(
      "That does not look like a key — it is too short, or it has a space in it. Paste the value on its own, without quotes.",
    );
  }

  const last4 = value.slice(-4);

  await db.transaction(async (tx) => {
    await tx
      .insert(appSecrets)
      .values({ name, value, last4, updatedById: user.id, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: appSecrets.name,
        set: { value, last4, updatedById: user.id, updatedAt: new Date() },
      });

    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: user.id,
      action: "secret.set",
      entityType: "app_secret",
      entityId: name,
      /* Never the key. Which one, and its tail — nothing that can be spent. */
      afterState: { name, last4 },
    });
  });

  revalidatePath(ADMIN.home, "layout");
  return okVoid(`${LABELS[name]} saved. ${USED_FROM[name]}`);
}

export async function clearSecretAction(name: string, confirmation?: ImpactConfirmation): Promise<Result> {
  const { user, error } = await requirePlatformAdmin();
  if (error) return error;
  if (!isSecretName(name)) return fail("That is not a credential MahekOne holds.");
  /* Which feature stops, or which deployment key takes over — the person
     read it, and it is still true. */
  const refusal = await confirmImpact("admin-secret", name, confirmation);
  if (refusal) return refusal;

  await db.transaction(async (tx) => {
    await tx.delete(appSecrets).where(eq(appSecrets.name, name));
    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: user.id,
      action: "secret.clear",
      entityType: "app_secret",
      entityId: name,
      afterState: { name },
    });
  });

  revalidatePath(ADMIN.home, "layout");
  /*
   * Clearing removes what the console holds. Where the deploy also sets the
   * matching environment variable, that one takes over rather than the
   * feature switching off — say so, because a manager who clears a key and
   * watches dictation keep working is entitled to know why.
   */
  return okVoid(
    `${LABELS[name]} cleared. If ${SECRET_NAMES[name]} is set on this deployment, that value applies again.`,
  );
}

const LABELS: Record<SecretName, string> = {
  "sarvam.apiKey": "The Sarvam key",
  "openai.apiKey": "The OpenAI key",
  "anthropic.apiKey": "The Anthropic key",
  "msg91.authKey": "The MSG91 key",
  "wati.apiToken": "The Wati key",
  "minimoth.apiKey": "The MiniMoth key",
  "olamaps.apiKey": "The Ola Maps key",
  "olamaps.apiKey2": "The second Ola Maps key",
  "olamaps.apiKey3": "The third Ola Maps key",
  "olamaps.apiKey4": "The fourth Ola Maps key",
  "olamaps.apiKey5": "The fifth Ola Maps key",
  "enquiries.ingestSecret": "The website enquiry ingest secret",
  "website.cmsReadSecret": "The website content read secret",
  "website.cmsPublishSecret": "The website publish secret",
  "github.token": "The GitHub token",
  "kapso.apiKey": "The Kapso key",
  "kapso.webhookSecret": "The Kapso webhook secret",
};

/**
 * What starts using a saved key, said in words specific enough that the
 * sentence is still true for whichever credential was just set. "Dictation
 * uses it from the next recording" was hardcoded here before any credential
 * but the two dictation ones existed — accurate for those, and silently wrong
 * the moment a key with nothing to do with dictation was added.
 */
const USED_FROM: Record<SecretName, string> = {
  "sarvam.apiKey": "Dictation uses it from the next recording.",
  "openai.apiKey": "Dictation uses it from the next recording.",
  "anthropic.apiKey": "Claude answers every AI assistant from the next request (Settings → AI → Which AI), reads meetings, and reviews prices on the Price Desk beside OpenAI.",
  "msg91.authKey": "Nothing uses it — WhatsApp goes through Wati.",
  "wati.apiToken":
    "WhatsApp sending uses it from the next message — but only while the founder has the service switched on. The webhook address changes with it, so paste the new one into Wati.",
  "minimoth.apiKey":
    "Sign-in codes are offered on the web and on the handset within a minute. A test key (mm_test_…) is ignored in production.",
  "olamaps.apiKey":
    "The Live map and Territory's shop map draw their streets from the next time either is opened.",
  /* A spare is INSURANCE and the sentence has to say so, or somebody reads it
     as capacity they have just bought. Nothing is spread across the pool: this
     key sits at zero usage until Ola refuses the one in front of it. */
  "olamaps.apiKey2":
    "Nothing changes today. It is spent only once Ola refuses the first key for quota.",
  "olamaps.apiKey3":
    "Nothing changes today. It is spent only once Ola refuses both keys before it for quota.",
  "olamaps.apiKey4":
    "Nothing changes today. It is spent only once Ola refuses all three keys before it for quota.",
  "olamaps.apiKey5":
    "Nothing changes today. It is the last of the pool, spent only once Ola refuses all four keys before it for quota.",
  "enquiries.ingestSecret":
    "The website's next enquiry submission is accepted or refused based on this value — it must match what the website itself is configured with.",
  "website.cmsReadSecret":
    "The public site's next read of published content or an uploaded image is accepted or refused based on this value — it must match CMS_READ_SECRET on the website.",
  "website.cmsPublishSecret":
    "The next publish tells the live site to refresh with this value, and preview links are signed with it — it must match CMS_PUBLISH_SECRET on the website.",
  "github.token":
    "Feedback can be sent to GitHub from the next report opened in the console, and the hourly check starts closing reports whose fix is live.",
  "kapso.apiKey": "The Studio's WhatsApp Inbox checks the Kapso connection and loads conversations from the next time it is opened.",
  "kapso.webhookSecret":
    "The next webhook Kapso sends is accepted or refused based on this value — it must match the secret set on the Kapso webhook for the number.",
};
