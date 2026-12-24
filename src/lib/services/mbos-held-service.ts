import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, customers, mbosHeldItems, mbosSyncFailures, mbosSyncReceipts, users } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import {
  heldAnswer,
  heldBehindMessage,
  heldDependency,
  heldRetryMessage,
  plainHeldMessage,
  RETRIED_HELD_CODES,
  RETRIED_HELD_ENTITIES,
  retryKind,
  shouldHoldRetry,
  splitBatch,
} from "@/lib/mbos/hold-rules";
import type { SyncItem, SyncResult } from "@/lib/mbos/types";
import { notifyEvent } from "@/lib/notify-event";
import { money } from "@/lib/format";
import { loadPrincipal, type MbosPrincipal } from "./mbos-service";

/**
 * NOTHING A SALESMAN SENDS STAYS STUCK ON HIS PHONE.
 *
 * A record a rule refused used to go back to the handset and wait there —
 * in an outbox nobody in the office can see, with everything queued behind it
 * waiting too. With `mbos.sync.holdRefusals` on (the default) the refusal is
 * kept here instead: the phone is told the record was taken, and the back
 * office finds it on Sales → Sync health with the rule's own reason, corrects
 * whatever the rule tripped on, and applies it — or discards it, telling the
 * salesman why. The rules themselves are unchanged and still decide what
 * lands in the book; only where a "no" waits has moved.
 *
 * `ingestSyncBatch` is left answering refusals as it always did — the
 * integration tests pin it — and this wraps it for the phone's own door.
 */

const gen = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

export async function ingestHoldingRefusals(
  principal: MbosPrincipal,
  items: SyncItem[],
): Promise<SyncResult[]> {
  const config = await getConfig();
  if (!config["mbos.sync.holdRefusals"]) return ingestSyncBatch(principal, items);

  /* Records waiting on a held one are held before the rules see them: their
     parent is in no table, so the rules could only answer "retry" for ever. */
  const deps = [...new Set(items.flatMap((i) => i.dependsOn ?? []))];
  const heldBefore = await heldEntityIds(deps);
  const { send, holdBehind } = splitBatch(items, heldBefore);

  const answers = new Map<string, SyncResult>();
  const receivedAt = Date.now();
  for (const { item, behind } of holdBehind) {
    await hold(principal, item, { code: "validation", message: heldBehindMessage(behind), behind });
    answers.set(item.queueId, heldAnswer(item, receivedAt));
  }

  const results = send.length ? await ingestSyncBatch(principal, send, { holding: true }) : [];
  const byQueue = new Map(send.map((i) => [i.queueId, i]));
  const heldNow = new Set(heldBefore);
  const newlyHeld: Array<{ item: SyncItem; message: string }> = [];
  const rules = {
    holdAfterServerErrors: config["mbos.sync.holdAfterServerErrors"],
    holdMissingParentHours: config["mbos.sync.holdMissingParentHours"],
  };
  for (const r of results) {
    const item = byQueue.get(r.queueId);
    /* A RETRY THAT NEVER COMES GOOD is counted, and held once it is plainly
       not weather — see `mbosSyncFailures`. Otherwise it goes back as it was. */
    if (item && r.status === "retry") {
      const held = await countRetry(principal, item, r.code, r.message, rules);
      if (held) {
        heldNow.add(item.entityId);
        newlyHeld.push({ item, message: held });
        answers.set(r.queueId, heldAnswer(item, receivedAt));
        continue;
      }
    }
    if (!item || r.status !== "rejected") {
      answers.set(r.queueId, r);
      continue;
    }
    const behind = heldDependency(item, heldNow);
    await hold(principal, item, { code: r.code, message: r.message, behind });
    heldNow.add(item.entityId);
    newlyHeld.push({ item, message: r.message });
    const answer = heldAnswer(item, receivedAt);
    answers.set(r.queueId, answer);
    /* The receipt says what the phone was told, so a resend of the same key
       is answered the same way rather than held a second time. */
    await db
      .update(mbosSyncReceipts)
      .set({ resultJson: { ...answer, held: true } })
      .where(eq(mbosSyncReceipts.idempotencyKey, item.idempotencyKey));
  }

  /* One line to the salesman per batch, not one per record: what he sent is
     with the office, and the office may ring him. */
  if (newlyHeld.length) {
    const first = newlyHeld[0];
    const title =
      newlyHeld.length === 1
        ? `A ${label(first.item.entityType)} was sent to the office to check`
        : `${newlyHeld.length} records were sent to the office to check`;
    await notifyEvent("field.sync.held", {
      message: { title, body: `${first.message} The office corrects it or calls the salesman.`, kind: "warn", mbosHref: "/notifications" },
      to: {
        salesman: {
          userId: principal.user.id,
          title:
            newlyHeld.length === 1
              ? `Your ${label(first.item.entityType)} was sent to the office to check`
              : `${newlyHeld.length} records were sent to the office to check`,
          body: `${first.message} Nothing is lost — the office will correct it or call you.`,
          kind: "warn",
          mbosHref: "/notifications",
        },
      },
      actorId: principal.user.id,
    }).catch(() => {});
  }

  /* What landed is no longer failing: its count goes. */
  const landedKeys = items
    .filter((i) => answers.get(i.queueId)?.status === "accepted")
    .map((i) => i.idempotencyKey);
  if (landedKeys.length) {
    await db.delete(mbosSyncFailures).where(inArray(mbosSyncFailures.idempotencyKey, landedKeys)).catch(() => {});
  }

  return items.map((i) => answers.get(i.queueId)!).filter(Boolean);
}

/**
 * One more "try again" for this write. Returns the held sentence when this
 * one tipped it over and it is now held, otherwise null.
 */
async function countRetry(
  principal: MbosPrincipal,
  item: SyncItem,
  code: string,
  message: string,
  rules: { holdAfterServerErrors: number; holdMissingParentHours: number },
): Promise<string | null> {
  const kind = retryKind(code);
  /* A change of kind starts the count again: a parent that finally landed and
     then a save that threw are two different stories. */
  const [row] = await db
    .insert(mbosSyncFailures)
    .values({
      idempotencyKey: item.idempotencyKey,
      userId: principal.user.id,
      deviceId: principal.deviceId,
      entityType: item.entityType,
      entityId: item.entityId,
      kind,
      lastMessage: message,
    })
    .onConflictDoUpdate({
      target: mbosSyncFailures.idempotencyKey,
      set: {
        failures: sql`case when ${mbosSyncFailures.kind} = ${kind} then ${mbosSyncFailures.failures} + 1 else 1 end`,
        firstFailedAt: sql`case when ${mbosSyncFailures.kind} = ${kind} then ${mbosSyncFailures.firstFailedAt} else now() end`,
        kind,
        lastFailedAt: new Date(),
        lastMessage: message,
      },
    })
    .returning({ failures: mbosSyncFailures.failures, firstFailedAt: mbosSyncFailures.firstFailedAt });
  if (!row || !shouldHoldRetry({ kind, failures: row.failures, firstFailedAt: row.firstFailedAt }, Date.now(), rules)) {
    return null;
  }

  const sentence = heldRetryMessage(kind, row.failures, message);
  await hold(principal, item, { code: kind, message: sentence, behind: null });
  /* A retry leaves no receipt, so one is written: a resend of the same key is
     then answered "taken" rather than tried and counted again. */
  const answer = { ...heldAnswer(item, Date.now()), held: true };
  await db
    .insert(mbosSyncReceipts)
    .values({
      id: gen("mbos_receipt"),
      idempotencyKey: item.idempotencyKey,
      deviceId: principal.deviceId,
      userId: principal.user.id,
      entityType: item.entityType,
      entityId: item.entityId,
      resultJson: answer,
    })
    .onConflictDoUpdate({ target: mbosSyncReceipts.idempotencyKey, set: { resultJson: answer, createdAt: new Date() } });
  await db.delete(mbosSyncFailures).where(eq(mbosSyncFailures.idempotencyKey, item.idempotencyKey));
  return sentence;
}

async function hold(
  principal: MbosPrincipal,
  item: SyncItem,
  why: { code: string; message: string; behind: string | null },
): Promise<void> {
  const customerId =
    typeof item.payload?.customerId === "string"
      ? item.payload.customerId
      : item.entityType === "customer" || item.entityType === "lead"
        ? item.entityId
        : null;
  await db
    .insert(mbosHeldItems)
    .values({
      id: gen("mbos_held"),
      idempotencyKey: item.idempotencyKey,
      deviceId: principal.deviceId,
      userId: principal.user.id,
      entityType: item.entityType,
      entityId: item.entityId,
      op: item.op,
      item: item as unknown as Record<string, unknown>,
      customerId,
      code: why.code,
      message: why.message,
      heldBehind: why.behind,
    })
    .onConflictDoUpdate({
      target: mbosHeldItems.idempotencyKey,
      set: { code: why.code, message: why.message, heldBehind: why.behind, lastTriedAt: new Date() },
      setWhere: sql`${mbosHeldItems.status} = 'held'`,
    });
}

/** Which of these handset ids are held right now. */
export async function heldEntityIds(ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db
    .select({ id: mbosHeldItems.entityId })
    .from(mbosHeldItems)
    .where(and(inArray(mbosHeldItems.entityId, [...ids]), eq(mbosHeldItems.status, "held")));
  return new Set(rows.map((r) => r.id));
}

/* ═════════════════════════════════════════════════════════════ the office */

export type HeldRow = {
  id: string;
  salesmanId: string;
  salesmanName: string;
  entityType: string;
  entityId: string;
  op: string;
  customerId: string | null;
  customerName: string | null;
  /** What the record says, in a line — picked off the payload. */
  summary: string;
  code: string;
  message: string;
  heldBehind: string | null;
  heldAt: Date;
  lastTriedAt: Date;
};

/** Every held record from the salesmen this person may see, oldest first. */
export async function heldFromHandsets(salesmanIds: string[] | null): Promise<HeldRow[]> {
  if (salesmanIds && !salesmanIds.length) return [];
  const rows = await db
    .select({
      id: mbosHeldItems.id,
      salesmanId: mbosHeldItems.userId,
      salesmanName: users.name,
      entityType: mbosHeldItems.entityType,
      entityId: mbosHeldItems.entityId,
      op: mbosHeldItems.op,
      customerId: mbosHeldItems.customerId,
      customerName: customers.name,
      item: mbosHeldItems.item,
      code: mbosHeldItems.code,
      message: mbosHeldItems.message,
      heldBehind: mbosHeldItems.heldBehind,
      heldAt: mbosHeldItems.heldAt,
      lastTriedAt: mbosHeldItems.lastTriedAt,
    })
    .from(mbosHeldItems)
    .innerJoin(users, eq(users.id, mbosHeldItems.userId))
    .leftJoin(customers, eq(customers.id, mbosHeldItems.customerId))
    .where(
      and(
        eq(mbosHeldItems.status, "held"),
        salesmanIds ? inArray(mbosHeldItems.userId, salesmanIds) : undefined,
      ),
    )
    .orderBy(asc(mbosHeldItems.heldAt))
    .limit(500);
  return rows.map(({ item, ...r }) => ({
    ...r,
    message: plainHeldMessage(r.message),
    summary: summarise(item as unknown as SyncItem),
  }));
}

/** How many are held in all — the list above stops at five hundred. */
export async function countHeld(salesmanIds: string[] | null): Promise<number> {
  if (salesmanIds && !salesmanIds.length) return 0;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(mbosHeldItems)
    .where(and(eq(mbosHeldItems.status, "held"), salesmanIds ? inArray(mbosHeldItems.userId, salesmanIds) : undefined));
  return Number(row?.n ?? 0);
}

/**
 * WHAT THE SERVER FAILED TO SAVE IS TRIED AGAIN BY THE SERVER, every hour.
 *
 * A record held because a save threw waits on nobody in the office: there is
 * nothing for them to correct, and pressing Apply once per record is not an
 * answer to eighteen hundred. A photograph that arrived after its record, or a
 * fault since fixed, clears here. See `RETRIED_HELD_ENTITIES` for what is
 * deliberately left to a person.
 *
 * A held departure whose journey has since arrived CLOSED is finished without
 * being run: the closing record carried the whole journey.
 */
export async function retryServerHeld(limit = 200): Promise<{ landed: number; applied: number; stillHeld: number }> {
  const done = await db.execute<{ id: string }>(sql`
    update mbos_held_items h
       set status = 'applied', resolved_at = now(),
           resolution_note = 'The journey had already arrived, closed.'
      from mbos_travel_legs l
     where h.status = 'held' and h.entity_type = 'travel_leg' and h.op = 'create'
       and h.code = 'server_error' and h.item->'payload'->>'endedAt' is null
       and l.id = h.entity_id and l.user_id = h.user_id and l.ended_at is not null
    returning h.id
  `);

  const rows = await db
    .select({ id: mbosHeldItems.id })
    .from(mbosHeldItems)
    .where(
      and(
        eq(mbosHeldItems.status, "held"),
        isNull(mbosHeldItems.heldBehind),
        inArray(mbosHeldItems.code, [...RETRIED_HELD_CODES]),
        inArray(mbosHeldItems.entityType, [...RETRIED_HELD_ENTITIES]),
      ),
    )
    /* The least recently tried first, so a few that never land cannot keep the rest waiting. */
    .orderBy(asc(mbosHeldItems.lastTriedAt), asc(mbosHeldItems.heldAt))
    .limit(limit);
  let applied = 0;
  let stillHeld = 0;
  for (const r of rows) {
    const outcome = await applyHeld(r.id, null).catch(() => ({ applied: 0, stillHeld: "failed" }));
    applied += outcome.applied;
    if (outcome.stillHeld) stillHeld++;
  }
  return { landed: done.length, applied, stillHeld };
}

export type HeldOutcome = { applied: number; stillHeld: string | null };

/**
 * Sends a held record through the rules again, as the salesman, now that the
 * office has corrected what it tripped on — and, once it lands, everything
 * held behind it, in the order it was held. No actor is the hourly pass.
 */
export async function applyHeld(heldId: string, actorId: string | null): Promise<HeldOutcome> {
  const [row] = await db.select().from(mbosHeldItems).where(eq(mbosHeldItems.id, heldId)).limit(1);
  if (!row || row.status !== "held") return { applied: 0, stillHeld: "That record is no longer held." };
  if (row.heldBehind && (await heldEntityIds([row.heldBehind])).size) {
    return { applied: 0, stillHeld: `This waits on ${row.heldBehind}, which is still held. Apply that one first.` };
  }

  const auth = await loadPrincipal(row.userId, row.deviceId ?? "", { requireDevice: false });
  if (!auth.ok) return { applied: 0, stillHeld: auth.error };

  const item = { ...(row.item as unknown as SyncItem), queueId: gen("office") };
  /* The receipt says "accepted" — what the phone was told — and would be
     replayed as such without the rules ever running. It goes first. */
  await db.delete(mbosSyncReceipts).where(eq(mbosSyncReceipts.idempotencyKey, row.idempotencyKey));
  const [result] = await ingestSyncBatch(auth.principal, [item], { holding: true });

  if (!result || result.status !== "accepted") {
    const message =
      result && "message" in result
        ? result.message
        : result?.status === "conflict"
          ? "It collided with a later change to the same record."
          : "The rules gave no answer.";
    await db
      .update(mbosHeldItems)
      .set({ message, lastTriedAt: new Date(), ...(result?.status === "rejected" ? { code: result.code } : {}) })
      .where(eq(mbosHeldItems.id, row.id));
    return { applied: 0, stillHeld: message };
  }

  await resolve(row.id, "applied", actorId, null);
  await audit(actorId, "mbos.held.applied", row);

  /* What waited on it goes in after it. One that is refused in its own right
     stays held with its own reason; the rest are not held up by it. */
  let applied = 1;
  const behind = await db
    .select({ id: mbosHeldItems.id })
    .from(mbosHeldItems)
    .where(and(eq(mbosHeldItems.heldBehind, row.entityId), eq(mbosHeldItems.status, "held")))
    .orderBy(asc(mbosHeldItems.heldAt));
  for (const b of behind) {
    await db.update(mbosHeldItems).set({ heldBehind: null }).where(eq(mbosHeldItems.id, b.id));
    applied += (await applyHeld(b.id, actorId)).applied;
  }
  return { applied, stillHeld: null };
}

/** Lets a held record go, with what held behind it, and tells the salesman. */
export async function discardHeld(heldId: string, actorId: string, note: string): Promise<number> {
  const [row] = await db.select().from(mbosHeldItems).where(eq(mbosHeldItems.id, heldId)).limit(1);
  if (!row || row.status !== "held") return 0;
  await resolve(row.id, "discarded", actorId, note);
  await audit(actorId, "mbos.held.discarded", row, note);
  let gone = 1;
  const behind = await db
    .select({ id: mbosHeldItems.id })
    .from(mbosHeldItems)
    .where(and(eq(mbosHeldItems.heldBehind, row.entityId), eq(mbosHeldItems.status, "held")));
  for (const b of behind) gone += await discardHeld(b.id, actorId, `Discarded with ${row.entityId}: ${note}`);
  if (!row.heldBehind) {
    await notifyEvent("field.held.discarded", {
      message: { title: `The office did not keep a ${label(row.entityType)}`, body: note, kind: "warn", mbosHref: "/notifications" },
      to: {
        salesman: {
          userId: row.userId,
          title: `The office did not keep your ${label(row.entityType)}`,
          body: note,
          kind: "warn",
          mbosHref: "/notifications",
        },
      },
      actorId,
    }).catch(() => {});
  }
  return gone;
}

async function resolve(id: string, status: "applied" | "discarded", actorId: string | null, note: string | null) {
  await db
    .update(mbosHeldItems)
    .set({ status, resolvedAt: new Date(), resolvedById: actorId, resolutionNote: note })
    .where(eq(mbosHeldItems.id, id));
}

async function audit(actorId: string | null, action: string, row: typeof mbosHeldItems.$inferSelect, note?: string) {
  await db.insert(auditLog).values({
    id: gen("aud"),
    actorId,
    action,
    entityType: row.entityType,
    entityId: row.entityId,
    afterState: { salesmanId: row.userId, code: row.code, message: row.message, ...(note ? { note } : {}) } as never,
  });
}

const LABELS: Record<string, string> = {
  order: "order",
  visit: "visit",
  payment: "payment",
  lead: "lead",
  customer: "shop",
  complaint: "complaint",
  sample: "sample request",
  expense: "expense",
  task: "task update",
};

export function label(entityType: string): string {
  return LABELS[entityType] ?? entityType.replace(/_/g, " ");
}

/** A line of what the record says: the fields a person would look for. */
function summarise(item: SyncItem): string {
  const p = (item?.payload ?? {}) as Record<string, unknown>;
  const bits: string[] = [];
  for (const k of ["name", "shopName", "contactName", "phone", "city", "notes", "note", "reason", "description"]) {
    if (typeof p[k] === "string" && (p[k] as string).trim()) bits.push((p[k] as string).trim());
  }
  if (Array.isArray(p.lines)) bits.push(`${p.lines.length} line${p.lines.length === 1 ? "" : "s"}`);
  for (const k of ["amountPaise", "totalPaise"]) {
    if (typeof p[k] === "number") bits.push(money(p[k] as number));
  }
  return bits.slice(0, 4).join(" · ").slice(0, 160);
}
