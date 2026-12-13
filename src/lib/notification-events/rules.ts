/* ---------------------------------------------------------------------------
 * A RULE, RESOLVED — pure and client-safe.
 *
 * What the console stored is never trusted as it stands: the catalogue may have
 * dropped a slot since, a person may have been named twice, and a locked slot
 * is told whatever a stored row says. Everything that reads a rule — the sender
 * and the console — goes through `effectiveRule`, so the screen cannot show a
 * rule the sender does not apply.
 * ------------------------------------------------------------------------- */

import { APPS } from "../apps";
import type { AccessLevel, ExtraAudience, NotificationEventDef, StoredRule } from "./types";

export type EffectiveRule = {
  /** Every slot of the event, told or not. */
  slots: Record<string, boolean>;
  extras: ExtraAudience[];
};

const LEVELS: readonly AccessLevel[] = ["associate", "manager", "admin"];

/** Apps a rule may add holders of. The retired People app grants nothing. */
export const RULE_APPS = APPS.filter((a) => a.id !== "people").map((a) => ({ id: a.id, name: a.name }));

const extraId = (e: ExtraAudience): string => {
  switch (e.kind) {
    case "admins":
      return "admins";
    case "app":
      return `app:${e.app}:${e.minLevel}`;
    case "user":
      return `user:${e.userId}`;
    case "managerOf":
      return `managerOf:${e.slot}`;
  }
};

/** Only what the event can mean: known kinds, known apps, known slots, each once. */
export function cleanExtras(def: NotificationEventDef, raw: unknown): ExtraAudience[] {
  if (!Array.isArray(raw)) return [];
  const slotKeys = new Set(def.slots.map((s) => s.key));
  const seen = new Set<string>();
  const out: ExtraAudience[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const x = r as Record<string, unknown>;
    let e: ExtraAudience | null = null;
    if (x.kind === "admins") e = { kind: "admins" };
    else if (x.kind === "app" && typeof x.app === "string" && RULE_APPS.some((a) => a.id === x.app) && LEVELS.includes(x.minLevel as AccessLevel))
      e = { kind: "app", app: x.app, minLevel: x.minLevel as AccessLevel };
    else if (x.kind === "user" && typeof x.userId === "string" && x.userId) e = { kind: "user", userId: x.userId };
    else if (x.kind === "managerOf" && typeof x.slot === "string" && (x.slot === "actor" || slotKeys.has(x.slot)))
      e = { kind: "managerOf", slot: x.slot };
    if (!e) continue;
    const k = extraId(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

/** The catalogue's defaults: what the event did before anybody changed it. */
export function defaultRule(def: NotificationEventDef): EffectiveRule {
  return { slots: Object.fromEntries(def.slots.map((s) => [s.key, !s.off])), extras: [] };
}

export function effectiveRule(def: NotificationEventDef, stored: StoredRule | null | undefined): EffectiveRule {
  const base = defaultRule(def);
  if (!stored) return base;
  const slots: Record<string, boolean> = {};
  for (const s of def.slots) {
    const v = stored.slots?.[s.key];
    slots[s.key] = s.locked ? true : typeof v === "boolean" ? v : base.slots[s.key];
  }
  return { slots, extras: cleanExtras(def, stored.extras) };
}

/** Whether a rule says exactly what the catalogue does — so nothing need be stored. */
export function isDefaultRule(def: NotificationEventDef, rule: EffectiveRule): boolean {
  const base = defaultRule(def);
  return rule.extras.length === 0 && def.slots.every((s) => rule.slots[s.key] === base.slots[s.key]);
}

/** A rule that tells nobody at all — refused on save, because it silences the event. */
export function tellsNobody(def: NotificationEventDef, rule: EffectiveRule): boolean {
  return rule.extras.length === 0 && def.slots.every((s) => !rule.slots[s.key]);
}

export { extraId };
