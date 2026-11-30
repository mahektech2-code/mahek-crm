import "server-only";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { studioForwardRecipients, studioForwards, studioWaMessages } from "@/db/schema";
import { SEND_CONFIRMED, sendStatusOf, tally, type ForwardStatus, type SendStatus } from "./domain/forward";

/* Reads for Upload & Bulk Forward. A forward belongs to whoever uploaded it:
   somebody else's id answers exactly as an id that does not exist. */

export const imageUrlOf = (id: string) => `/api/studio/forwards/${encodeURIComponent(id)}/image`;

export async function getForward(userId: string, id: string) {
  const [row] = await db
    .select()
    .from(studioForwards)
    .where(and(eq(studioForwards.id, id), eq(studioForwards.createdById, userId)))
    .limit(1);
  return row ?? null;
}

export async function myForwards(userId: string, limit = 30) {
  const rows = await db.select().from(studioForwards).where(eq(studioForwards.createdById, userId)).orderBy(desc(studioForwards.createdAt)).limit(limit);
  if (!rows.length) return [];
  const recipients = await db
    .select({ forwardId: studioForwardRecipients.forwardId, status: studioForwardRecipients.status })
    .from(studioForwardRecipients)
    .where(
      inArray(
        studioForwardRecipients.forwardId,
        rows.map((r) => r.id),
      ),
    );
  return rows.map((r) => ({ ...r, tally: tally(recipients.filter((x) => x.forwardId === r.id).map((x) => x.status as ForwardStatus)) }));
}

export async function forwardRecipients(forwardId: string) {
  return db.select().from(studioForwardRecipients).where(eq(studioForwardRecipients.forwardId, forwardId)).orderBy(asc(studioForwardRecipients.company), asc(studioForwardRecipients.id));
}

/** Customers this person has already forwarded this very picture (same bytes) to, in a forward they actually started (cancelled since or not). */
export async function alreadySentTo(userId: string, sha256: string, exceptForwardId: string, customerIds: readonly string[]): Promise<Set<string>> {
  if (!customerIds.length) return new Set();
  const rows = await db
    .select({ customerId: studioForwardRecipients.customerId })
    .from(studioForwardRecipients)
    .innerJoin(studioForwards, eq(studioForwards.id, studioForwardRecipients.forwardId))
    .where(
      and(
        eq(studioForwards.createdById, userId),
        eq(studioForwards.sha256, sha256),
        /* A cancelled forward stopped the list; what it sent stays sent, and counts. */
        inArray(studioForwards.status, ["started", "cancelled"]),
        inArray(studioForwardRecipients.customerId, [...customerIds]),
        or(
          inArray(studioForwardRecipients.status, ["opened", "sent"]),
          /* Sent from the company number counts too, and so does a send nobody could confirm: the picture may be in their chat. */
          sql`exists (select 1 from studio_wa_messages m where m.client_key like 'fwd-%' and split_part(m.client_key, '-', 2) = studio_forward_recipients.id and (m.status in ('sent','delivered','read') or m.error_code in ('unreachable','no_id','server_error')))`,
        ),
      ),
    );
  void exceptForwardId;
  return new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x));
}

/* ------------------------------------------------------------------ the company-number sends */

/* Each bulk send is reserved under `fwd-<recipient>` (and `fwd-<recipient>-<n>` for the n-th retry after a refusal), so
   what happened to each person is read from the Inbox's own messages and nothing extra is stored. */
const KEY_PREFIX = "fwd-";
/** A send still "pending" after this long was interrupted, so nobody knows what happened to it. */
const STALE_MS = 2 * 60 * 1000;

export type ForwardSendView = { messageId: string; status: SendStatus; error: string | null; attempts: number };

/** The latest send to each recipient that has one. A confirmed send wins over any later refusal. */
export async function forwardSends(recipientIds: readonly string[]): Promise<Map<string, ForwardSendView>> {
  const out = new Map<string, ForwardSendView>();
  if (!recipientIds.length) return out;
  const ids = new Set(recipientIds);
  const rows = await db
    .select({ id: studioWaMessages.id, key: studioWaMessages.clientKey, status: studioWaMessages.status, errorCode: studioWaMessages.errorCode, errorText: studioWaMessages.errorText, createdAt: studioWaMessages.createdAt })
    .from(studioWaMessages)
    .where(and(sql`${studioWaMessages.clientKey} like ${KEY_PREFIX + "%"}`, inArray(sql`split_part(${studioWaMessages.clientKey}, '-', 2)`, [...ids])))
    .orderBy(desc(studioWaMessages.createdAt));
  for (const r of rows) {
    const rid = r.key!.split("-")[1]!;
    const held = out.get(rid);
    const status = sendStatusOf(r.status, r.errorCode, Date.now() - r.createdAt.getTime() > STALE_MS);
    if (!held) out.set(rid, { messageId: r.id, status, error: r.errorText, attempts: 1 });
    else {
      held.attempts += 1;
      if (SEND_CONFIRMED.includes(status) && !SEND_CONFIRMED.includes(held.status)) Object.assign(held, { messageId: r.id, status, error: r.errorText });
    }
  }
  return out;
}

/** The key the next send to this person is reserved under: two presses at once get the same one, so one message goes. */
export const forwardSendKey = (recipientId: string, attempts: number) => `${KEY_PREFIX}${recipientId}${attempts ? `-${attempts}` : ""}`;

/** A person checked and the message did NOT arrive: the unconfirmed send is closed, which is what allows another. Only its sender. */
export async function closeUnsureSend(userId: string, messageId: string, userName: string): Promise<boolean> {
  const stale = new Date(Date.now() - STALE_MS).toISOString();
  const done = await db
    .update(studioWaMessages)
    .set({ status: "failed", errorCode: "checked_not_arrived", errorText: `${userName} checked: it did not arrive.`, updatedAt: new Date() })
    .where(
      and(
        eq(studioWaMessages.id, messageId),
        eq(studioWaMessages.sentById, userId),
        sql`((studio_wa_messages.status = 'failed' and studio_wa_messages.error_code in ('unreachable','no_id','server_error')) or (studio_wa_messages.status = 'pending' and studio_wa_messages.created_at < ${stale}))`,
      ),
    )
    .returning({ id: studioWaMessages.id });
  return done.length > 0;
}
