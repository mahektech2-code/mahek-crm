import "server-only";
import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { customerAliases } from "@/db/schema";

/* ---------------------------------------------------------------------------
 * AN OLD CUSTOMER ID STILL ANSWERS (requirements 19: "retain the old Customer
 * ID as an alias").
 *
 * A merge keeps the losing row and points `customer_aliases.old_id` at the
 * survivor. Everything that takes a customer id from OUTSIDE — an old link, a
 * handset's queued record, a sheet row — passes it through here first, so the
 * id somebody remembers still lands on the customer who now holds the history.
 *
 * It follows a chain (A -> B -> C when B was later merged into C) but a merge
 * flattens existing aliases when it writes, so one hop is the norm; the loop is
 * bounded so a corrupt cycle can never hang a request.
 * ------------------------------------------------------------------------- */

const MAX_HOPS = 8;

/** The id the survivor now holds, or the same id when it was never merged away. */
export async function resolveCustomerId(id: string): Promise<string> {
  return (await resolveCustomerIds([id])).get(id) ?? id;
}

/** `old id -> survivor id` for the ids that ARE aliases; ids that are not are absent. */
export async function aliasMap(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let pending = [...new Set(ids.filter((i) => typeof i === "string" && i.length > 0))];
  const origin = new Map(pending.map((i) => [i, i]));
  for (let hop = 0; hop < MAX_HOPS && pending.length; hop++) {
    const rows = await db
      .select({ oldId: customerAliases.oldId, survivorId: customerAliases.survivorId })
      .from(customerAliases)
      .where(inArray(customerAliases.oldId, pending));
    if (!rows.length) break;
    const next: string[] = [];
    for (const r of rows) {
      const start = origin.get(r.oldId) ?? r.oldId;
      out.set(start, r.survivorId);
      origin.set(r.survivorId, start);
      next.push(r.survivorId);
    }
    pending = next;
  }
  return out;
}

/** Every id mapped to where it lives now (itself when it never moved). */
export async function resolveCustomerIds(ids: string[]): Promise<Map<string, string>> {
  const aliases = await aliasMap(ids);
  return new Map(ids.map((i) => [i, aliases.get(i) ?? i]));
}

/* ---------------------------------------------------------------------------
 * AN OLD HANDSET KEEPS SENDING THE ID IT HOLDS.
 *
 * A salesman's phone was synced before the merge and still names the losing
 * id on the visit, order or payment it queues afterwards. Refusing those would
 * lose a day's work for a decision made at a desk, so the batch is read through
 * the alias: the fields of a sync item that name a customer are rewritten to
 * the survivor before any handler sees them. The receipt, the queue id and the
 * idempotency key stay exactly as the phone sent them.
 * ------------------------------------------------------------------------- */

const PAYLOAD_CUSTOMER_FIELDS = ["customerId", "customer_id", "leadId", "deliveryCustomerId", "distributorCustomerId"] as const;

export async function followAliases<
  T extends { entityType: string; entityId: string; payload: unknown; dependsOn?: string[] },
>(item: T): Promise<T> {
  const payload = (item.payload ?? {}) as Record<string, unknown>;
  const named: string[] = [];
  for (const f of PAYLOAD_CUSTOMER_FIELDS) if (typeof payload[f] === "string") named.push(payload[f] as string);
  const entityIsCustomer = item.entityType === "lead" || item.entityType === "customer";
  if (entityIsCustomer) named.push(item.entityId);
  for (const d of item.dependsOn ?? []) named.push(d);
  if (!named.length) return item;

  const moved = await aliasMap(named);
  if (!moved.size) return item;

  const nextPayload: Record<string, unknown> = { ...payload };
  for (const f of PAYLOAD_CUSTOMER_FIELDS) {
    const v = payload[f];
    if (typeof v === "string" && moved.has(v)) nextPayload[f] = moved.get(v);
  }
  return {
    ...item,
    payload: nextPayload,
    entityId: entityIsCustomer && moved.has(item.entityId) ? moved.get(item.entityId)! : item.entityId,
    dependsOn: item.dependsOn?.map((d) => moved.get(d) ?? d),
  };
}
