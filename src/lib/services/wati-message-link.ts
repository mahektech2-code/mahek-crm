import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";

/* ---------------------------------------------------------------------------
 * WHICH OF OUR MESSAGES A WATI TICK IS ABOUT, when it does not say.
 *
 * A template goes to Wati with our id as `local_message_id`, and the webhook
 * was written to match on it — but Wati's events for a template (sent,
 * delivered, read) carry only WhatsApp's id, `wamid…`. On production every
 * one of them was dropped as "no message": 65 delivered and 45 read on
 * 14 December alone, five of them for that morning's order confirmations.
 *
 * So the first event for a WhatsApp id is matched to the send it belongs to —
 * the same number, sent through the API in the last few minutes, not yet
 * linked — oldest first, because Wati reports sends in the order it made them.
 * The pair is kept in `wati_message_links`; every later tick (a read can come
 * days later) is then an exact lookup. The time window is what keeps a guess
 * honest: outside it, nothing is linked and the event is dropped as before.
 *
 * Covers the CRM's messages (`wa_messages`) and the ERP's customer messages
 * (`erp_transport_messages`: order tracking and logistics).
 * ------------------------------------------------------------------------- */

/** How long after our send its first event may arrive and still be linked to it. */
export const LINK_WINDOW_MINUTES = 10;

/** What order tracking and logistics write on a row while Wati is being called. */
const ERP_SENDING = "Sending through Wati%";

/** Our message id for WhatsApp's id, linking it to a fresh send if it is new. */
export async function linkedLocalId(whatsappMessageId: string | null, waId: string | null): Promise<string | null> {
  if (!whatsappMessageId) return null;
  const known = await lookup(whatsappMessageId);
  if (known) return known;

  const ten = (waId ?? "").replace(/\D/g, "").slice(-10);
  if (!/^[6-9]\d{9}$/.test(ten)) return null;

  const candidates = await db.execute<{ id: string }>(sql`
    select c.id from (
      select m.id, coalesce(m.sent_at, m.updated_at) as at
        from wa_messages m
       where m.dest_kind = 'personal'
         and m.status::text in ('queued', 'sent')
         and coalesce(m.provider_ref, '') not like 'wamid.%'
         and right(regexp_replace(m.resolved_destination, '[^0-9]', '', 'g'), 10) = ${ten}
         and coalesce(m.sent_at, m.updated_at) > now() - make_interval(mins => ${LINK_WINDOW_MINUTES}::int)
      union all
      select t.id, coalesce(t.sent_at, t.created_at) as at
        from erp_transport_messages t
       where ((t.status = 'sent' and t.provider_ref is not null) or (t.status = 'to_send' and t.why like ${ERP_SENDING}))
         and right(regexp_replace(coalesce(t.phone, ''), '[^0-9]', '', 'g'), 10) = ${ten}
         and coalesce(t.sent_at, t.created_at) > now() - make_interval(mins => ${LINK_WINDOW_MINUTES}::int)
    ) c
     where not exists (select 1 from wati_message_links l where l.local_message_id = c.id)
     order by c.at asc
     limit 5
  `);

  for (const { id } of candidates) {
    // Either key may already be taken by a webhook call running beside this
    // one: the WhatsApp id (the same event twice) or our message (another id
    // claimed it first). The first means it is linked — read it back; the
    // second means try the next candidate.
    const inserted = await db.execute<{ id: string }>(sql`
      insert into wati_message_links (whatsapp_message_id, local_message_id)
      values (${whatsappMessageId}, ${id})
      on conflict do nothing
      returning local_message_id as id
    `);
    if (inserted.length) return inserted[0].id;
    const raced = await lookup(whatsappMessageId);
    if (raced) return raced;
  }
  return null;
}

async function lookup(whatsappMessageId: string): Promise<string | null> {
  const [row] = await db.execute<{ id: string }>(sql`
    select local_message_id as id from wati_message_links where whatsapp_message_id = ${whatsappMessageId}
  `);
  return row?.id ?? null;
}
