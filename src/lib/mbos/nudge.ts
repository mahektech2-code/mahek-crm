import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "../config/store";
import { looksLikeExpoPushToken } from "./push-rules";

/* ---------------------------------------------------------------------------
 * TELLING A PHONE THE OFFICE CHANGED SOMETHING IT HOLDS.
 *
 * The handset only pulled once a minute while open, and as rarely as Android
 * allowed with the app closed, so a manager's approval, a reassigned shop or
 * an approved home pin reached the salesman whenever his phone next happened
 * to ask. `nudgeHandsets` is the one function an office write calls instead:
 *
 *   1. It bumps `mbos_sync_marks.changed_at` for those people (or `*` for
 *      everybody). A phone with the app open asks `/api/mbos/ping` every few
 *      seconds — one row read — and pulls only when the mark is newer than its
 *      last pull. That is what makes "every few seconds" affordable.
 *   2. It sends a SILENT push (data only, no title, no sound) so a phone with
 *      the app closed wakes its sync task. Throttled per person by
 *      `nudged_at`, claimed by the update itself, so ten writes in one second
 *      are one push and two overlapping writes cannot both send.
 *
 * It never throws and never fails the write it rides on: a nudge is a
 * courtesy on top of a completed write, and the pull it hurries along would
 * have come anyway. docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

export const EVERYBODY = "*";
const EXPO_SEND_URL = "https://exp.host/--/api/v2/push/send";

export async function nudgeHandsets(
  userIds: readonly (string | null | undefined)[] | typeof EVERYBODY,
  reason: string,
  opts: { push?: boolean } = {},
): Promise<void> {
  try {
    const ids =
      userIds === EVERYBODY ? [EVERYBODY] : [...new Set(userIds.filter((x): x is string => !!x))];
    if (!ids.length) return;

    const tuples = ids.map((id) => sql`(${id}::text, ${reason.slice(0, 120)}::text)`);
    await db.execute(sql`
      insert into mbos_sync_marks (user_id, reason)
      values ${sql.join(tuples, sql`, `)}
      on conflict (user_id) do update set changed_at = now(), reason = excluded.reason
    `);

    if (opts.push === false) return;
    const config = await getConfig();
    if (!config["mbos.push.enabled"]) return;
    const throttle = Math.max(1, config["mbos.sync.nudgeThrottleSeconds"]);

    /* Who may be pushed now — claimed in the same statement, so a second
       nudge a moment later finds the throttle already taken. For `*` the
       claim is on the `*` row and the push goes to every field handset. */
    const claimed = (await db.execute<{ userId: string }>(sql`
      update mbos_sync_marks set nudged_at = now()
       where user_id in (${sql.join(ids.map((i) => sql`${i}::text`), sql`, `)})
         and (nudged_at is null or nudged_at < now() - make_interval(secs => ${throttle}::int))
      returning user_id as "userId"
    `)) as unknown as { userId: string }[];
    if (!claimed.length) return;

    const everybody = claimed.some((c) => c.userId === EVERYBODY);
    const tokens = (await db.execute<{ pushToken: string }>(sql`
      select d.push_token as "pushToken"
        from mbos_devices d
        join app_access a on a.user_id = d.user_id and a.app = 'field'
       where d.active and d.push_token is not null
         ${everybody ? sql`` : sql`and d.user_id in (${sql.join(claimed.map((c) => sql`${c.userId}::text`), sql`, `)})`}
    `)) as unknown as { pushToken: string }[];

    const messages = tokens
      .map((t) => t.pushToken)
      .filter(looksLikeExpoPushToken)
      .map((to) => ({
        to,
        /* Data only: no title, no body, no sound. Android hands it to the
           app's background notification task without drawing anything. */
        data: { kind: "sync", reason },
        priority: "high" as const,
        _contentAvailable: true,
      }));
    for (let i = 0; i < messages.length; i += 100) {
      await fetch(EXPO_SEND_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(messages.slice(i, i + 100)),
      }).catch(() => undefined);
    }
  } catch (e) {
    console.warn("[mbos] nudge not sent", e);
  }
}

/** The newer of this person's mark and everybody's, in epoch ms, or 0. */
export async function changedAtFor(userId: string): Promise<number> {
  const rows = (await db.execute<{ at: string | null }>(sql`
    select max(changed_at) as at from mbos_sync_marks where user_id in (${userId}::text, ${EVERYBODY}::text)
  `)) as unknown as { at: string | null }[];
  return rows[0]?.at ? new Date(rows[0].at).getTime() : 0;
}
