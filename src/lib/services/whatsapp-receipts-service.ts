import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { asDate } from "../business-date";
import { getConfig } from "../config/store";
import { watiHistoryPage } from "../wati";
import { advancedStatus } from "../whatsapp-delivery";
import { matchReceipts, watiWaId } from "../wati-receipts";
import { announceWa } from "../wa-live";

/* ---------------------------------------------------------------------------
 * Bring delivered and read up to date from Wati's history — see
 * `lib/wati-receipts.ts` for why this exists beside the webhook.
 *
 * Only messages still short of READ, sent through the API in the last few
 * days, are looked at, grouped by number so each number costs one call. A
 * timestamp is written as the moment we LEARNED of the tick: Wati's history
 * says that a message was delivered, not when, and inventing a time would be
 * worse than saying when we found out.
 *
 * Each read is one call against Wati's monthly quota. The hourly pass is a
 * SAFETY NET for the webhook: it asks only about messages still at one grey
 * tick after `whatsapp.receiptsCheckAfterHours`, and asks ONCE per message
 * (`receipt_checked_at`). Read every hour for every recent number, it spent
 * November 2026's whole quota by the 17th. An open chat reads at most every
 * `whatsapp.chatTicksEveryMinutes`.
 * ------------------------------------------------------------------------- */

type Pending = {
  id: string;
  customer_id: string;
  resolved_destination: string;
  provider_ref: string | null;
  sent_at: unknown;
  body: string;
  status: string;
};

/** A chat opened over and over must not mean a Wati call every time. */
const lastChecked = new Map<string, number>();

export async function refreshReceipts(opts: {
  customerId?: string;
  days?: number;
  /** Most numbers to ask Wati about in one pass. */
  maxNumbers?: number;
  /**
   * The hourly safety net: only messages left at one grey tick for this many
   * hours, never asked about before. Without it (an open chat) every message
   * short of READ is looked at.
   */
  safetyNetAfterHours?: number;
}): Promise<{ numbers: number; updated: number; errors: number; stopped: string | null }> {
  const days = opts.days ?? 7;
  const net = opts.safetyNetAfterHours;
  const rows = await db.execute<Pending>(sql`
    select m.id, m.customer_id, m.resolved_destination, m.provider_ref,
           coalesce(m.sent_at, m.prepared_at) as sent_at, m.body, m.status::text as status
      from wa_messages m
     where m.dest_kind = 'personal'
       and coalesce(m.sent_at, m.prepared_at) > now() - make_interval(days => ${days}::int)
       ${
         net === undefined
           ? sql`and m.status::text in ('queued', 'sent', 'delivered')`
           : sql`and m.status::text in ('queued', 'sent')
                 and m.receipt_checked_at is null
                 and coalesce(m.sent_at, m.prepared_at) < now() - make_interval(hours => ${net}::int)`
       }
       ${opts.customerId ? sql`and m.customer_id = ${opts.customerId}` : sql``}
     order by coalesce(m.sent_at, m.prepared_at) desc
  `);

  const byNumber = new Map<string, Pending[]>();
  for (const r of rows) {
    const waId = watiWaId(r.resolved_destination ?? "");
    if (!waId) continue;
    byNumber.set(waId, [...(byNumber.get(waId) ?? []), r]);
  }

  const numbers = [...byNumber.keys()].slice(0, opts.maxNumbers ?? 300);
  let updated = 0;
  let errors = 0;
  let stopped: string | null = null;
  const touched = new Set<string>();
  const purpose = net === undefined ? "chat" : "ticks";

  // One at a time: the quota gate spaces reads under Wati's speed anyway, and
  // a refusal (the month's background cap, or Wati asking us to slow down)
  // must stop the pass at once rather than after four more calls.
  const queue = [...numbers];
  const worker = async () => {
    for (let waId = queue.shift(); waId && !stopped; waId = queue.shift()) {
      const page = await watiHistoryPage(waId, 1, 100, purpose);
      if (!page.ok) {
        errors++;
        if (page.error.startsWith("Not asked of Wati") || /rate-limiting/.test(page.error)) stopped = page.error;
        continue;
      }
      const ours = byNumber.get(waId)!;
      if (net !== undefined) {
        // Asked once: whatever Wati said, the safety net does not ask about these again.
        await db.execute(sql`
          update wa_messages set receipt_checked_at = now()
           where id in (${sql.join(
             ours.map((m) => sql`${m.id}`),
             sql`, `,
           )})`);
      }
      const matched = matchReceipts(
        ours.map((m) => ({ id: m.id, providerRef: m.provider_ref, sentAt: asDate(m.sent_at) ?? new Date(0), body: m.body })),
        page.items,
      );
      for (const { messageId, status } of matched) {
        const row = ours.find((m) => m.id === messageId)!;
        const next = advancedStatus(row.status, status);
        if (!next) continue;
        const now = new Date().toISOString();
        await db.execute(sql`
          update wa_messages
             set status = ${next}::message_status,
                 sent_at = coalesce(sent_at, ${now}::timestamptz),
                 delivered_at = case when ${next} in ('delivered', 'read') then coalesce(delivered_at, ${now}::timestamptz) else delivered_at end,
                 read_at = case when ${next} = 'read' then coalesce(read_at, ${now}::timestamptz) else read_at end,
                 updated_at = ${now}::timestamptz
           where id = ${messageId} and status::text = ${row.status}
        `);
        updated++;
        touched.add(row.customer_id);
      }
    }
  };
  await worker();

  // Only when something moved — the open chat reloads on this, and a reload
  // asks again, so announcing "nothing changed" would never stop.
  for (const customerId of touched) await announceWa({ customerId, number: null });
  return { numbers: numbers.length, updated, errors, stopped };
}

/** For the chat that was just opened: its customer's ticks, at most every few minutes. */
export async function refreshReceiptsForThread(key: string): Promise<void> {
  if (!key || key.startsWith("n:")) return;
  const last = lastChecked.get(key) ?? 0;
  const every = (await getConfig())["whatsapp.chatTicksEveryMinutes"] * 60_000;
  if (Date.now() - last < every) return;
  lastChecked.set(key, Date.now());
  if (lastChecked.size > 5_000) lastChecked.clear();
  try {
    await refreshReceipts({ customerId: key, days: 30, maxNumbers: 3 });
  } catch (e) {
    console.error("[wati receipts] refresh for a chat failed", e instanceof Error ? e.message : e);
  }
}
