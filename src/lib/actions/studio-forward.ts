"use server";

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, studioForwardRecipients, studioForwards } from "@/db/schema";
import { canOpenModule } from "@/lib/access";
import { resolveScope } from "@/lib/access-control";
import { requireUser } from "@/lib/auth";
import { recordActivity } from "@/lib/studio/timeline-service";
import { waLink } from "@/lib/erp/engines/logistics";
import { conversationForNumber, hasStopped } from "@/lib/studio/inbox-service";
import { resolveStudioScope } from "@/lib/studio/scope";
import { err, ok, type Result } from "@/lib/result";
import { alreadyForwarded, canMove, captionProblem, checkRecipientIds, FORWARD_STATUSES, SEND_CONFIRMED, SEND_LIVE, type ForwardStatus } from "@/lib/studio/domain/forward";
import { alreadySentTo, forwardSends, getForward } from "@/lib/studio/forward-service";
import { sendableNumber } from "@/lib/studio/domain/inbox";
import { DEACTIVATED_REASON, getRecipient, numberKeys, recipientsByIds, type RecipientRow } from "@/lib/studio/recipients";

/* ---------------------------------------------------------------------------
 * Upload & Bulk Forward — the writes. A server action is a URL: every one
 * re-checks the grant, the ownership and the scope, and never trusts the page.
 * MahekOne SENDS NOTHING. A status is what the person working the list said.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

async function guard() {
  const user = await requireUser();
  if (!(await canOpenModule(user.id, "studio.forward"))) return null;
  return user;
}

const NOT_IN_BOOK = "Some of those people are not in your book. Choose from your own list and try again.";
type LeftOut = { id: string; name: string; reason: string };

/**
 * Who of those chosen a forward can go to, and why not for the rest: closed or Do Not Contact, asked not to be
 * messaged on WhatsApp, no usable number, or the same number as somebody chosen before them (one phone gets one
 * picture). Null where any of them is not in the asker's book: out of scope is simply absent, so a request naming
 * one is refused whole and a tampered request cannot half-run.
 */
async function whoCanBeSent(ids: string[]): Promise<{ usable: string[]; skipped: LeftOut[]; byId: Map<string, RecipientRow> } | null> {
  const { scope } = await resolveScope();
  const found = await recipientsByIds(scope.userIds, ids);
  if (found.length !== ids.length) return null;
  const byId = new Map(found.map((r) => [r.id, r]));
  const numbers = await numberKeys(ids);
  const taken = new Map<string, string>();
  const usable: string[] = [];
  const skipped: LeftOut[] = [];
  for (const id of ids) {
    const r = byId.get(id)!;
    const number = numbers.get(id);
    const reason = r.deactivated
      ? "Deactivated"
      : r.doNotContact
        ? "Marked Do Not Contact"
        : r.whatsappDnd
          ? "Asked not to be messaged on WhatsApp"
          : !number
            ? "No usable phone number"
            : taken.has(number)
              ? `Same number as ${taken.get(number)}`
              : null;
    if (reason) {
      skipped.push({ id, name: r.company, reason });
      continue;
    }
    taken.set(number!, r.company);
    usable.push(id);
  }
  return { usable, skipped, byId };
}

/** Who would be left out if a forward to these people were started now, for the confirmation. Writes nothing. */
export async function previewForward(customerIds: string[]): Promise<Result<{ leftOut: LeftOut[] }>> {
  const user = await guard();
  if (!user) return err("You do not have this part of the Studio.", "not_permitted");
  const checked = checkRecipientIds(customerIds ?? []);
  if (!checked.ok) return err(checked.error);
  const sorted = await whoCanBeSent(checked.ids);
  if (!sorted) return err(NOT_IN_BOOK, "not_permitted");
  return ok({ leftOut: sorted.skipped });
}

export type StartInput = { forwardId: string; customerIds: string[]; caption: string; includeRepeats?: boolean };
export type StartResult = { started: number; skipped: { name: string; reason: string }[]; repeats?: { id: string; name: string }[] };

export async function startForward(input: StartInput): Promise<Result<StartResult>> {
  const user = await guard();
  if (!user) return err("You do not have this part of the Studio.", "not_permitted");
  const forward = await getForward(user.id, input.forwardId);
  if (!forward) return err("That poster was not found.", "not_found");
  if (forward.status !== "draft") return err("This forward has already been started. Open it to carry on.", "conflict");
  const cp = captionProblem(input.caption ?? "");
  if (cp) return err(cp);
  const checked = checkRecipientIds(input.customerIds ?? []);
  if (!checked.ok) return err(checked.error);

  const sorted = await whoCanBeSent(checked.ids);
  if (!sorted) return err(NOT_IN_BOOK, "not_permitted");
  const { usable, skipped, byId } = sorted;
  if (!usable.length) return err("None of the people chosen can be sent to, so there is nobody to forward to.");

  const earlier = await alreadySentTo(user.id, forward.sha256, forward.id, usable);
  const { fresh, repeats } = alreadyForwarded(usable, earlier);
  if (repeats.length && !input.includeRepeats) {
    return ok({ started: 0, skipped, repeats: repeats.map((id) => ({ id, name: byId.get(id)!.company })) });
  }
  const final = input.includeRepeats ? usable : fresh;
  if (!final.length) return err("You have already forwarded this poster to everybody chosen.", "conflict");

  try {
    await db.transaction(async (tx) => {
      /* The status guard is the double-click guard: only the call that finds a draft starts it. */
      const claimed = await tx
        .update(studioForwards)
        .set({ status: "started", startedAt: new Date(), caption: input.caption ?? "" })
        .where(and(eq(studioForwards.id, forward.id), eq(studioForwards.status, "draft")))
        .returning({ id: studioForwards.id });
      if (!claimed.length) throw new Error("already_started");
      await tx.insert(studioForwardRecipients).values(
        final.map((id) => {
          const r = byId.get(id)!;
          return { id: newId("fwr"), forwardId: forward.id, customerId: id, company: r.company, place: [r.city, r.state].filter(Boolean).join(", ") };
        }),
      );
      await tx.insert(auditLog).values({
        id: newId("aud"),
        actorId: user.id,
        action: "studio.forward.started",
        entityType: "studio_forward",
        entityId: forward.id,
        afterState: { recipients: final.length, skipped: skipped.length, repeatsIncluded: input.includeRepeats ? repeats.length : 0 } as never,
      });
    });
  } catch (e) {
    if (e instanceof Error && e.message === "already_started") return err("This forward has already been started. Open it to carry on.", "conflict");
    console.error("[studio] forward start failed:", e instanceof Error ? e.message : e);
    return err("The forward could not be started. Try again.");
  }
  return ok({ started: final.length, skipped });
}

const CANCELLED = "This forward was cancelled, so nobody more is offered from it. What was already sent stays sent.";

/**
 * CANCELLING A FORWARD stops the list: nobody left on it is offered a chat any
 * more, and every recipient keeps exactly the status the person gave them —
 * MahekOne never sent anything, so what was sent stays sent. A draft that was
 * never started is cancelled the same way. Only its uploader may cancel it.
 */
export async function cancelForward(forwardId: string): Promise<Result<{ left: number }>> {
  const user = await guard();
  if (!user) return err("You do not have this part of the Studio.", "not_permitted");
  const forward = await getForward(user.id, forwardId);
  if (!forward) return err("That poster was not found.", "not_found");
  if (forward.status === "cancelled") return err("This forward is already cancelled.", "conflict");
  const left = await db.transaction(async (tx) => {
    const claimed = await tx
      .update(studioForwards)
      .set({ status: "cancelled", cancelledAt: new Date() })
      .where(and(eq(studioForwards.id, forward.id), inArray(studioForwards.status, ["draft", "started"])))
      .returning({ id: studioForwards.id });
    if (!claimed.length) return null;
    const rows = await tx
      .select({ status: studioForwardRecipients.status })
      .from(studioForwardRecipients)
      .where(eq(studioForwardRecipients.forwardId, forward.id));
    const pending = rows.filter((r) => r.status === "pending" || r.status === "opened").length;
    await tx.insert(auditLog).values({
      id: newId("aud"),
      actorId: user.id,
      action: "studio.forward.cancelled",
      entityType: "studio_forward",
      entityId: forward.id,
      afterState: { from: forward.status, notDone: pending, sent: rows.filter((r) => r.status === "sent").length } as never,
    });
    return pending;
  });
  if (left == null) return err("This forward is already cancelled.", "conflict");
  return ok({ left }, `Forward cancelled${left ? ` · ${left} not yet done will not be offered` : ""} · what was sent stays sent`);
}

/** One Timeline row for what the sender did by hand on a forward - a person's own act, never a delivery. */
async function recordForwardAct(userId: string, forwardId: string, customerId: string | null, company: string, action: "chat_opened" | "marked_sent" | "marked_skipped" | "marked_undone", reason: string | null) {
  const [f] = await db.select({ title: studioForwards.title, caption: studioForwards.caption }).from(studioForwards).where(eq(studioForwards.id, forwardId)).limit(1);
  await recordActivity({ kind: "image", contentName: f?.title ?? "Uploaded picture", contentRefType: "forward", contentRefId: forwardId, caption: f?.caption ?? null, senderId: userId, customerId, recipientName: company, mode: "forward_manual", channel: "whatsapp_chat", action, reason, batchRef: forwardId });
}

async function ownedRecipient(userId: string, recipientId: string) {
  const [row] = await db
    .select({ r: studioForwardRecipients, caption: studioForwards.caption, forwardStatus: studioForwards.status })
    .from(studioForwardRecipients)
    .innerJoin(studioForwards, eq(studioForwards.id, studioForwardRecipients.forwardId))
    .where(and(eq(studioForwardRecipients.id, recipientId), eq(studioForwards.createdById, userId)))
    .limit(1);
  return row ?? null;
}

/**
 * Opens their chat. The number is read here, on the server, and handed back
 * only for this one press; the page never carries a list of phone numbers.
 * Opening a chat is NOT sending: the status says "Chat opened" and no more.
 */
export async function openRecipientChat(recipientId: string, where: "studio" | "app" = "app"): Promise<Result<{ href: string }>> {
  const user = await guard();
  if (!user) return err("You do not have this part of the Studio.", "not_permitted");
  const row = await ownedRecipient(user.id, recipientId);
  if (!row) return err("That recipient was not found.", "not_found");
  if (row.forwardStatus === "cancelled") return err(CANCELLED, "rule_violation");
  if (!row.r.customerId) return err("The record is no longer in your book, so there is no number to open a chat on.");
  const { scope } = await resolveScope();
  const rec = await getRecipient(scope.userIds, row.r.customerId);
  if (!rec) return err("The record is no longer in your book, so there is no number to open a chat on.");
  if (rec.deactivated) return err(DEACTIVATED_REASON);
  if (rec.doNotContact) return err("Marked Do Not Contact — no chat is offered.");
  if (rec.whatsappDnd) return err("They asked not to be messaged on WhatsApp — no chat is offered.");
  /* Where the company number has already sent to them, or may have, the chat still opens (it is how one looks whether it
     arrived) but with no message written, so opening it does not invite a second send. */
  const tried = (await forwardSends([recipientId])).get(recipientId)?.status ?? null;
  const live = tried !== null && SEND_LIVE.includes(tried);
  const to = sendableNumber(rec.whatsappPhone);
  if (to && (await hasStopped(to))) return err("This number replied asking us to stop — no chat is offered.");
  let href = to ? waLink(to, live ? "" : row.caption) : null;
  if (!href) return err("There is no usable phone number on their record.");
  /* Whoever holds the Studio Inbox gets their chat there; the app link is what is left for everybody else. */
  if (where === "studio" && (await canOpenModule(user.id, "studio.inbox"))) {
    const conv = await conversationForNumber(rec.whatsappPhone, (await resolveStudioScope()).scope.userIds);
    href = conv ? `/studio/inbox?c=${encodeURIComponent(conv.id)}` : `/studio/inbox?new=${encodeURIComponent(row.r.customerId)}`;
  }
  if (row.r.status === "pending" && !live) {
    await db
      .update(studioForwardRecipients)
      .set({ status: "opened", openedAt: new Date() })
      .where(and(eq(studioForwardRecipients.id, recipientId), eq(studioForwardRecipients.status, "pending")));
  }
  await recordForwardAct(user.id, row.r.forwardId, row.r.customerId, row.r.company, "chat_opened", null);
  return ok({ href });
}

export async function markRecipient(recipientId: string, status: ForwardStatus, note?: string): Promise<Result> {
  const user = await guard();
  if (!user) return err("You do not have this part of the Studio.", "not_permitted");
  if (!(FORWARD_STATUSES as readonly string[]).includes(status)) return err("Not a valid status.");
  const row = await ownedRecipient(user.id, recipientId);
  if (!row) return err("That recipient was not found.", "not_found");
  if (row.forwardStatus === "cancelled") return err(CANCELLED, "rule_violation");
  if (!canMove(row.r.status as ForwardStatus, status)) return ok(undefined);
  if (status === "skipped") {
    const said = (await forwardSends([recipientId])).get(recipientId)?.status ?? null;
    if (said && SEND_CONFIRMED.includes(said)) return err("This picture has already gone to them from the company number.", "conflict");
  }
  await db.transaction(async (tx) => {
    await tx
      .update(studioForwardRecipients)
      .set({ status, decidedAt: status === "pending" ? null : new Date(), decidedById: status === "pending" ? null : user.id, note: note?.trim().slice(0, 200) || null })
      .where(eq(studioForwardRecipients.id, recipientId));
    await tx.insert(auditLog).values({
      id: newId("aud"),
      actorId: user.id,
      action: "studio.forward.recipient",
      entityType: "studio_forward",
      entityId: row.r.forwardId,
      afterState: { recipient: recipientId, from: row.r.status, to: status } as never,
    });
  });
  const act = status === "sent" ? "marked_sent" : status === "skipped" ? "marked_skipped" : status === "pending" ? "marked_undone" : null;
  if (act) await recordForwardAct(user.id, row.r.forwardId, row.r.customerId, row.r.company, act, note?.trim().slice(0, 200) || null);
  return ok(undefined);
}

export type PickRow = { id: string; company: string; contact: string | null; place: string; doNotContact: boolean; whatsappDnd: boolean; noNumber: boolean };

/** The picker's list, read through the same scope as every other Studio list. No phone number leaves the server. */
export async function searchRecipients(list: string, q: string, page = 1): Promise<Result<{ rows: PickRow[]; total: number; pageCount: number }>> {
  const user = await guard();
  if (!user) return err("You do not have this part of the Studio.", "not_permitted");
  const { isRecipientList, listRecipients } = await import("@/lib/studio/recipients");
  if (!isRecipientList(list)) return err("Not a list.");
  const { scope } = await resolveScope();
  const res = await listRecipients({ userIds: scope.userIds, list, q: q.slice(0, 80), page, pageSize: 50 });
  return ok({
    rows: res.rows.map((r) => ({ id: r.id, company: r.company, contact: r.contact, place: [r.city, r.state].filter(Boolean).join(", "), doNotContact: r.doNotContact, whatsappDnd: r.whatsappDnd, noNumber: r.noNumber })),
    total: res.total,
    pageCount: res.pageCount,
  });
}
