import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { hrmsNotifications, mbosDeletions, notifications } from "@/db/schema";
import { notifyEvent } from "@/lib/notify-event";

/* ---------------------------------------------------------------------------
 * AN ANNOUNCEMENT — a message somebody in the office sends to one person, a
 * few, or everybody — sent ONE way, from either screen that sends one.
 *
 * There were two senders and two read states. The Sales Dashboard's "Send a
 * notification" rang the bell and kept no record of what it said; HRMS's
 * Announcements kept a record and its own "seen" beside the bell's "read", so
 * a person could read a message in the bell and still show as unseen. Editing
 * a sent message changed HRMS's copy while the bell went on showing the old
 * words, and deleting one left it in everybody's bell.
 *
 * Now both senders write the same log (`hrms_notifications`), it remembers
 * the bell rows it wrote, and those rows are the only read state: seen is the
 * recipient's bell row read, an edit rewrites the bell rows' body, a delete
 * takes them out of the bell.
 * ------------------------------------------------------------------------- */

export type Announcement = {
  senderUserId: string;
  fromEmployeeId?: string | null;
  fromName: string;
  /** One employee it was addressed to, where it was. */
  toEmployeeId?: string | null;
  /** Who it is to, in words: a name, "All employees", "6 people in the field team". */
  toLabel: string;
  /** The bell's title; HRMS's announcements are titled with the sender. */
  title?: string | null;
  text: string;
  /** The HRMS list the bell opens, by key. */
  landing?: string | null;
  /** The web route the bell opens. */
  href?: string | null;
  recipients: string[];
  source: "hrms" | "sales";
};

/* Each screen's sending is its own event, so an admin can add people to one
   without the other; a restore sends again under the event it was first sent as. */
const EVENT = { hrms: "hrms.announcement.sent", sales: "sales.announcement.sent" } as const;

export async function announce(a: Announcement): Promise<{ id: string; reached: number }> {
  const to = [...new Set(a.recipients)].filter((u) => u !== a.senderUserId);
  const title = a.title?.trim() || a.fromName;
  const bellIds = await notifyEvent(EVENT[a.source], {
    message: { title, body: a.text, general: true, href: a.href ?? null },
    to: { audience: to },
    actorId: a.senderUserId,
  });
  const id = `hntf_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(hrmsNotifications).values({
    id,
    fromEmployeeId: a.fromEmployeeId ?? null,
    fromName: a.fromName,
    toEmployeeId: a.toEmployeeId ?? null,
    toLabel: a.toLabel,
    title: a.title?.trim() || null,
    text: a.text,
    landing: a.landing ?? null,
    bellIds,
    recipientUserIds: to,
    source: a.source,
    createdById: a.senderUserId,
  });
  return { id, reached: to.length };
}

/** The bell rows an announcement wrote, with whether each has been read. */
export async function bellsOf(bellIds: string[]): Promise<{ id: string; userId: string; read: boolean }[]> {
  if (!bellIds.length) return [];
  return db.select({ id: notifications.id, userId: notifications.userId, read: notifications.read }).from(notifications).where(inArray(notifications.id, bellIds));
}

/** A changed message changes what people were sent. */
export async function rewordAnnouncement(bellIds: string[], text: string): Promise<void> {
  if (bellIds.length) await db.update(notifications).set({ body: text }).where(inArray(notifications.id, bellIds));
}

/**
 * A deleted message leaves the bell too — and the handsets. A phone pulls its
 * unread bell rows and keeps them, so deleting the row alone left a message
 * the office had taken back sitting in a salesman's bell; only a tombstone,
 * one per person it reached, takes it off the phone.
 */
export async function withdrawAnnouncement(bellIds: string[]): Promise<void> {
  if (!bellIds.length) return;
  await db.transaction(async (tx) => {
    const gone = await tx
      .delete(notifications)
      .where(inArray(notifications.id, bellIds))
      .returning({ id: notifications.id, userId: notifications.userId });
    if (gone.length)
      await tx.insert(mbosDeletions).values(
        gone.map((b) => ({ id: `del_${randomUUID().replace(/-/g, "").slice(0, 16)}`, entity: "notifications", entityId: b.id, userId: b.userId, reason: "withdrawn" })),
      );
  });
}

/** "Seen" is the recipient's own bell row marked read. */
export async function markAnnouncementSeen(bellIds: string[], userId: string): Promise<boolean> {
  if (!bellIds.length) return false;
  const r = await db.update(notifications).set({ read: true }).where(and(inArray(notifications.id, bellIds), eq(notifications.userId, userId))).returning({ id: notifications.id });
  return r.length > 0;
}

/**
 * Brings a deleted announcement back: the bells it withdrew are sent again,
 * to exactly the people it reached, and it is on HRMS's list once more.
 * `href` is where its bells open — the caller knows the screen.
 */
export async function restoreAnnouncement(id: string, href: string | null): Promise<{ reached: number } | null> {
  const [n] = await db.select().from(hrmsNotifications).where(eq(hrmsNotifications.id, id));
  if (!n || !n.deletedAt) return null;
  const bellIds = await notifyEvent(EVENT[n.source === "sales" ? "sales" : "hrms"], {
    message: { title: n.title?.trim() || n.fromName, body: n.text, general: true, href },
    to: { audience: n.recipientUserIds },
    actorId: n.createdById,
  });
  await db
    .update(hrmsNotifications)
    .set({ deletedAt: null, deletedById: null, bellIds, updatedAt: new Date() })
    .where(eq(hrmsNotifications.id, id));
  return { reached: bellIds.length };
}
