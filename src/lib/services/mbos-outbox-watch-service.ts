import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "@/lib/config/store";
import { nudgeHandsets } from "@/lib/mbos/nudge";
import { notifyEvent } from "@/lib/notify-event";

/**
 * WORK STILL IN A POCKET, chased from this end.
 *
 * A handset now says, with every sync and every trail report, how many
 * records it is still holding and how old the oldest is (`mbos_devices.
 * outbox_*`). This reads that every half hour and does the two things the
 * office can do about a phone it cannot reach into:
 *
 *  1. WAKE IT. A phone that last said "I am holding work" and has been silent
 *     for `mbos.sync.outboxWakeMinutes` gets a silent push — the same one
 *     `nudgeHandsets` sends when the office changes something — which wakes
 *     its sync task with the app shut. Android's own schedule for that task is
 *     "every fifteen minutes at best", and on a vivo it is hours.
 *  2. TELL THE MANAGER. Once the oldest record has waited
 *     `mbos.sync.outboxAlertHours`, the salesman's line manager is told which
 *     phone it is, at most once per that many hours per phone
 *     (`outbox_alerted_at`). The SALESMAN is told by his own phone — a local
 *     notification it schedules for the same hour (`sync/outbox-reminder.ts`),
 *     which fires with no signal at all, the case a push cannot reach.
 *
 * Idempotent and cheap: two indexed-by-nothing reads over the active devices,
 * which number in the dozens.
 */
export async function watchOutboxes(): Promise<{ recordsAffected: number; detail: string }> {
  const config = await getConfig();
  const wakeMinutes = config["mbos.sync.outboxWakeMinutes"];
  const alertHours = config["mbos.sync.outboxAlertHours"];

  /* Claimed in the update itself, so two overlapping runs cannot both push. */
  const woken = (await db.execute(sql`
    update mbos_devices d
       set outbox_woken_at = now()
     where d.active
       and coalesce(d.outbox_unsent, 0) > 0
       and (d.last_seen_at is null or d.last_seen_at < now() - (${wakeMinutes}::int * interval '1 minute'))
       and (d.outbox_woken_at is null or d.outbox_woken_at < now() - (${wakeMinutes}::int * interval '1 minute'))
    returning d.user_id as "userId"`)) as unknown as { userId: string }[];
  if (woken.length) {
    await nudgeHandsets(
      woken.map((w) => w.userId),
      "outbox",
      { push: true },
    );
  }

  const overdue = (await db.execute(sql`
    update mbos_devices d
       set outbox_alerted_at = now()
      from users u
     where u.id = d.user_id
       and u.active
       and d.active
       and coalesce(d.outbox_unsent, 0) > 0
       and d.outbox_oldest_at < now() - (${alertHours}::int * interval '1 hour')
       and (d.outbox_alerted_at is null or d.outbox_alerted_at < now() - (${alertHours}::int * interval '1 hour'))
    returning d.user_id as "userId", u.name, d.outbox_unsent as "unsent",
              extract(epoch from now() - d.outbox_oldest_at)::int as "waitedSeconds"`)) as unknown as {
    userId: string;
    name: string;
    unsent: number;
    waitedSeconds: number;
  }[];

  if (overdue.length) {
    const { managerOf, NO_MANAGER } = await import("./notification-recipients");
    for (const o of overdue) {
      const hours = Math.max(1, Math.floor(o.waitedSeconds / 3600));
      const records = `${o.unsent} record${o.unsent === 1 ? "" : "s"}`;
      const manager = await managerOf(o.userId).catch(() => null);
      if (!manager?.ids.length) continue;
      await notifyEvent("field.outbox.stuck", {
        message: {
          title: `${o.name}'s phone is holding ${records}`,
          body: `The oldest was saved ${hours} hours ago and has not reached the office. Their phone has reminded them to open MBOS where there is signal.${manager.missing ? ` ${NO_MANAGER}.` : ""}`,
          kind: "warn",
          href: "/sales/sync-health",
        },
        to: { manager: manager.ids },
      }).catch(() => []);
    }
  }

  return {
    recordsAffected: woken.length + overdue.length,
    detail: `${woken.length} quiet phones holding work woken · ${overdue.length} managers told a phone has held work ${alertHours}h+`,
  };
}
