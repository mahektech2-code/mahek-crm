"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, notificationRules, users } from "@/db/schema";
import { requirePlatformAdminUser } from "@/lib/access-control";
import { ADMIN } from "@/lib/admin-routes";
import { eventByKey } from "@/lib/notification-events";
import { effectiveRule, isDefaultRule } from "@/lib/notification-events/rules";
import type { ExtraAudience } from "@/lib/notification-events/types";
import { extraAudienceIds, invalidateNotificationRules } from "@/lib/notify-event";
import { err, fromThrown, ok, okVoid, type Result } from "@/lib/result";

/* ---------------------------------------------------------------------------
 * WHO IS TOLD ABOUT WHAT — the Admin Console's writes.
 *
 * Platform administrators only, checked here and not just by the screen: an
 * action is a URL. A rule that says exactly what the catalogue says is not
 * stored at all, so "Reset" and "changed it back by hand" leave the same
 * table, and the screen's "Changed" mark cannot lie.
 * ------------------------------------------------------------------------- */

const audit = (actorId: string, action: string, key: string, label: string, before: unknown, after: unknown) =>
  db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId,
    action,
    entityType: "notification_rule",
    entityId: key,
    beforeState: before as never,
    afterState: { label, rule: after } as never,
  });

const refresh = () => {
  invalidateNotificationRules();
  try {
    revalidatePath(ADMIN.notifications);
  } catch {
    /* no request context */
  }
};

export async function saveNotificationRule(
  key: string,
  input: { slots: Record<string, boolean>; extras: ExtraAudience[] },
): Promise<Result> {
  try {
    const user = await requirePlatformAdminUser();
    const def = eventByKey(key);
    if (!def) return err("That notification is no longer in the list.", "not_found");
    const rule = effectiveRule(def, { slots: input?.slots ?? {}, extras: input?.extras ?? [] });

    /* A named person must be a real, active account — never an id typed into a request. */
    const named = rule.extras.filter((e): e is Extract<ExtraAudience, { kind: "user" }> => e.kind === "user").map((e) => e.userId);
    if (named.length) {
      const found = await db.select({ id: users.id }).from(users).where(inArray(users.id, named));
      const real = new Set(found.map((f) => f.id));
      if (named.some((n) => !real.has(n))) return err("One of the people picked no longer has an account.", "validation");
    }

    const [before] = await db.select().from(notificationRules).where(eq(notificationRules.eventKey, key));
    if (isDefaultRule(def, rule)) {
      await db.delete(notificationRules).where(eq(notificationRules.eventKey, key));
    } else {
      await db
        .insert(notificationRules)
        .values({ eventKey: key, slots: rule.slots, extras: rule.extras as unknown[], updatedById: user.id, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: notificationRules.eventKey,
          set: { slots: rule.slots, extras: rule.extras as unknown[], updatedById: user.id, updatedAt: new Date() },
        });
    }
    await audit(user.id, "notification_rule.save", key, def.label, before ? { slots: before.slots, extras: before.extras } : null, rule);
    refresh();
    return okVoid(`Saved. ${def.label} now goes to the people shown.`);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function resetNotificationRule(key: string): Promise<Result> {
  try {
    const user = await requirePlatformAdminUser();
    const def = eventByKey(key);
    if (!def) return err("That notification is no longer in the list.", "not_found");
    const [before] = await db.select().from(notificationRules).where(eq(notificationRules.eventKey, key));
    if (!before) return okVoid("It already goes to the people it was built to tell.");
    await db.delete(notificationRules).where(eq(notificationRules.eventKey, key));
    await audit(user.id, "notification_rule.reset", key, def.label, { slots: before.slots, extras: before.extras }, null);
    refresh();
    return okVoid(`${def.label} is back to the people it was built to tell.`);
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * The people the ADDED audiences name today, by name. The record's own slots
 * (who took this order) cannot be previewed without a record; the screen says so.
 * "Manager of" is answered for whoever did it only when there is somebody to ask
 * about, so it is described rather than resolved.
 */
export async function previewNotificationAudience(
  key: string,
  extras: ExtraAudience[],
): Promise<Result<{ names: string[]; total: number }>> {
  try {
    await requirePlatformAdminUser();
    const def = eventByKey(key);
    if (!def) return err("That notification is no longer in the list.", "not_found");
    const clean = effectiveRule(def, { slots: {}, extras }).extras.filter((e) => e.kind !== "managerOf");
    const ids = await extraAudienceIds(clean, () => [], null);
    if (!ids.length) return ok({ names: [], total: 0 });
    const rows = await db.select({ name: users.name, active: users.active }).from(users).where(inArray(users.id, ids));
    const names = rows.filter((r) => r.active).map((r) => r.name).sort((a, b) => a.localeCompare(b));
    return ok({ names: names.slice(0, 60), total: names.length });
  } catch (e) {
    return fromThrown(e);
  }
}
