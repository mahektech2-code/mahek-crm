import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { notificationRules } from "@/db/schema";
import { notificationAppOf } from "./notification-apps";
import { eventByKey, type EventKey, type SlotOf } from "./notification-events";
import { effectiveRule, type EffectiveRule } from "./notification-events/rules";
import type { ExtraAudience, NotificationEventDef, StoredRule } from "./notification-events/types";
import { notifyUsers, writeNotificationsIn, type NotifyEntry, type NotifyMessage } from "./notify";

/**
 * TELLING PEOPLE THAT SOMETHING HAPPENED — the one door every notification
 * goes through.
 *
 * The caller says WHAT happened (an event in `lib/notification-events`) and
 * who the record names in each of its slots. Who is actually told is the Admin
 * Console's decision: a slot can be switched off, and people the record does
 * not name — platform admins, an app's managers, a named person, somebody's
 * manager — can be added. Until somebody changes an event it tells exactly
 * whom its code always told.
 *
 * Added people are held to two things the slots are not, because the code
 * chose the slots and an admin chose these: they must be active, and they must
 * hold the app the notification's link opens. A bell entry that opens a screen
 * somebody cannot reach is noise with a refusal at the end of it.
 *
 * It cannot fail the act it reports: a rule that cannot be read falls back to
 * the catalogue's defaults, and a manager that cannot be found is skipped.
 */

/** Somebody in a slot: an id (told `message`), or an entry with their own wording. */
export type Recipient = string | NotifyEntry;
type SlotValue = Recipient | null | undefined | false | readonly (Recipient | null | undefined | false)[];

export type EventInput<K extends EventKey> = {
  /**
   * The wording for anybody told without their own: a bare id in a slot, and
   * everyone a rule adds. Write it so it reads right to an onlooker.
   */
  message: NotifyMessage;
  /** Who the record names, slot by slot. */
  to: Partial<Record<SlotOf<K>, SlotValue>>;
  /**
   * Whoever did it. Never among the people a rule ADDS (they know), and the
   * person "their manager" is asked about for a `managerOf: actor` rule.
   */
  actorId?: string | null;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/* ---------------------------------------------------------------- rules */

const TTL_MS = 30_000;
let cache: { at: number; rules: Map<string, StoredRule> } | null = null;

/** After a save in this process; other processes catch up within the TTL. */
export function invalidateNotificationRules(): void {
  cache = null;
}

async function storedRules(): Promise<Map<string, StoredRule>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.rules;
  const rows = await db.select().from(notificationRules);
  const rules = new Map<string, StoredRule>(
    rows.map((r) => [r.eventKey, { slots: r.slots ?? {}, extras: (r.extras ?? []) as StoredRule["extras"] }]),
  );
  cache = { at: Date.now(), rules };
  return rules;
}

export async function ruleFor(def: NotificationEventDef): Promise<EffectiveRule> {
  try {
    return effectiveRule(def, (await storedRules()).get(def.key));
  } catch (err) {
    /* A database without the table yet, or one bad read: the catalogue's own
       answer, which is what every event did before the console existed. */
    console.error("[notify-event] rules unreadable, using defaults", err);
    return effectiveRule(def, null);
  }
}

/* ---------------------------------------------------------- audiences */

const LEVEL_SQL = sql`case coalesce(aa.role::text, 'associate') when 'admin' then 2 when 'manager' then 1 else 0 end`;
const RANK = { associate: 0, manager: 1, admin: 2 } as const;

async function idsOf(q: ReturnType<typeof sql>): Promise<string[]> {
  const rows = (await db.execute<{ id: string }>(q)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/** Everyone a list of added audiences names, before the destination check. */
export async function extraAudienceIds(
  extras: readonly ExtraAudience[],
  slotIds: (slot: string) => string[],
  actorId: string | null | undefined,
): Promise<string[]> {
  const out = new Set<string>();
  for (const e of extras) {
    if (e.kind === "admins") {
      for (const id of await idsOf(sql`
        select u.id from app_access aa join users u on u.id = aa.user_id
        where aa.app = 'admin' and aa.role = 'admin' and u.active`))
        out.add(id);
    } else if (e.kind === "app") {
      for (const id of await idsOf(sql`
        select u.id from app_access aa join users u on u.id = aa.user_id
        where aa.app::text = ${e.app} and u.active and ${LEVEL_SQL} >= ${RANK[e.minLevel]}`))
        out.add(id);
    } else if (e.kind === "user") {
      out.add(e.userId);
    } else if (e.kind === "managerOf") {
      const people = e.slot === "actor" ? (actorId ? [actorId] : []) : slotIds(e.slot);
      if (!people.length) continue;
      const { lineManagerFor } = await import("./services/lead-qualification-service");
      for (const p of new Set(people)) {
        try {
          const m = await lineManagerFor(p);
          if (m) out.add(m);
        } catch (err) {
          console.error("[notify-event] manager lookup failed", err);
        }
      }
    }
  }
  return [...out];
}

/** Of these, the active people who hold `app` — or, for no app, every active one. */
async function reachable(ids: readonly string[], app: string | null): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const list = sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );
  const rows =
    app === null
      ? await idsOf(sql`select u.id from users u where u.active and u.id in (${list})`)
      : await idsOf(sql`
          select u.id from users u join app_access aa on aa.user_id = u.id and aa.app::text = ${app}
          where u.active and u.id in (${list})`);
  return new Set(rows);
}

/* ------------------------------------------------------------ resolve */

const asList = (v: SlotValue): Recipient[] => {
  if (!v) return [];
  const arr = (Array.isArray(v) ? v : [v]) as (Recipient | null | undefined | false)[];
  return arr.filter((r): r is Recipient => Boolean(r));
};

const idOf = (r: Recipient) => (typeof r === "string" ? r : r.userId);

/** Who an event reaches, with what wording — the sender's whole decision, readable on its own. */
export async function resolveEvent<K extends EventKey>(key: K, input: EventInput<K>): Promise<NotifyEntry[]> {
  const def = eventByKey(key);
  if (!def) throw new Error(`notifyEvent: no event "${key}" in the catalogue`);
  const rule = await ruleFor(def);
  const to = input.to as Record<string, SlotValue>;

  const entries: NotifyEntry[] = [];
  const told = new Set<string>();
  for (const slot of def.slots) {
    if (!rule.slots[slot.key]) continue;
    for (const r of asList(to[slot.key])) {
      const userId = idOf(r);
      if (!userId || told.has(userId)) continue;
      told.add(userId);
      entries.push(typeof r === "string" ? ({ userId, ...input.message } as NotifyEntry) : r);
    }
  }

  if (rule.extras.length) {
    try {
      const added = (await extraAudienceIds(rule.extras, (s) => asList(to[s]).map(idOf), input.actorId)).filter(
        (id) => id && id !== input.actorId && !told.has(id),
      );
      const app = notificationAppOf(input.message.href, input.message.mbosHref);
      const ok = await reachable(added, app);
      for (const userId of added) {
        if (!ok.has(userId) || told.has(userId)) continue;
        told.add(userId);
        entries.push({ userId, ...input.message } as NotifyEntry);
      }
    } catch (err) {
      console.error(`[notify-event] added audiences for ${key} failed`, err);
    }
  }
  return entries;
}

/**
 * Tell the people an event reaches. Answers the notification ids written.
 *
 * With `tx`, the rows are written inside the caller's transaction and nothing is
 * pushed — they stand or fall with the write they describe.
 */
export async function notifyEvent<K extends EventKey>(key: K, input: EventInput<K>, opts?: { tx?: Tx }): Promise<string[]> {
  const entries = await resolveEvent(key, input);
  if (!entries.length) return [];
  return opts?.tx ? writeNotificationsIn(opts.tx, entries) : notifyUsers(entries);
}
