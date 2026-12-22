import "server-only";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  auditLog,
  customerAliases,
  customerMerges,
  customers,
  users,
  type User,
} from "@/db/schema";
import { MERGE_REGISTRY, type MergeSpec, type MergeUnique } from "@/lib/customer-merge-registry";
import { err, ok, type Result } from "@/lib/result";
import { writeTimelineEvent, CRM_EVENT } from "@/lib/timeline";
import { leadsLeftHandsets } from "@/lib/services/lead-trash-sync";
import { convertLeadsWithInvoicedOrders } from "@/lib/services/lead-conversion-service";
import { recomputeBuyingCycle, recomputeFollowUpState, recomputeOutstanding } from "@/lib/recompute";
import { calendarDate } from "@/lib/business-date";
import { mergeConfirmationFor, type MergePreview, type MergeReport, type MergeSide } from "@/lib/customer-merge-types";

/* ---------------------------------------------------------------------------
 * ADMIN MERGE OF TWO CUSTOMER RECORDS THAT ARE THE SAME REAL CUSTOMER
 * (requirements 19).
 *
 * NOTHING HERE IS AUTOMATIC. A matching GSTIN, name or phone only puts a pair
 * on the duplicates screen; a person with the Admin level looks at both
 * records, picks which id survives, says why, and TYPES the confirmation. The
 * server re-checks all of it, because a server action is a URL.
 *
 * One transaction repoints every reference (`customer-merge-registry.ts` is
 * the list, and a test fails if the schema grows a reference that is not on
 * it). The losing row is KEPT — hidden like a trashed lead through
 * `deleted_at`, marked `merged_into_id`, never deleted, never restorable — and
 * `customer_aliases` keeps its id resolving. `customer_merges` holds the
 * before-snapshot of both rows, what moved, and what could not (the clashes),
 * which is enough to undo the merge by hand.
 *
 * Money is moved and never added up: bills, receipts and payments change owner
 * and the survivor's outstanding is REBUILT from its bills afterwards, so
 * nothing is doubled and nothing is lost. The merge record stores both sides'
 * figures before and the survivor's after, and refuses to commit if they do
 * not add up.
 * ------------------------------------------------------------------------- */

export const isMergeAdmin = (user: Pick<User, "role">) => user.role === "admin";

const NOT_ADMIN = "Only an Admin can merge two customer records.";

type Row = typeof customers.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const COUNT_TABLES: Array<[string, string, string]> = [
  ["calls", "calls", "customer_id"],
  ["visits", "mbos_visits", "customer_id"],
  ["orders", "orders", "customer_id"],
  ["bills", "bills", "customer_id"],
  ["payments", "payments", "customer_id"],
  ["receipts", "payment_receipts", "customer_id"],
  ["complaints", "complaints", "customer_id"],
  ["timeline", "timeline_events", "customer_id"],
  ["reminders", "reminders", "customer_id"],
  ["tasks", "tasks", "customer_id"],
  ["contacts", "customer_contacts", "customer_id"],
];

async function totalsOf(tx: Pick<Tx, "execute">, id: string) {
  const [b] = (await tx.execute(sql`
    select coalesce(sum(case when payment_position = 'stated' then greatest(amount - paid_amount, 0) else 0 end), 0)::bigint as outstanding,
           coalesce(sum(amount), 0)::bigint as billed,
           coalesce(sum(paid_amount), 0)::bigint as paid
      from bills where customer_id = ${id}`)) as unknown as Array<{ outstanding: string; billed: string; paid: string }>;
  const [o] = (await tx.execute(sql`
    select coalesce(sum(total_amount), 0)::bigint as v from orders where customer_id = ${id}`)) as unknown as Array<{ v: string }>;
  const [r] = (await tx.execute(sql`
    select coalesce(sum(amount), 0)::bigint as v from payment_receipts where customer_id = ${id} and status = 'confirmed'`)) as unknown as Array<{ v: string }>;
  return {
    outstandingPaise: Number(b.outstanding),
    billedPaise: Number(b.billed),
    paidPaise: Number(b.paid),
    orderValuePaise: Number(o.v),
    receiptsConfirmedPaise: Number(r.v),
  };
}

async function countsOf(id: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, table, col] of COUNT_TABLES) {
    const [r] = (await db.execute(
      sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(col)} = ${id}`,
    )) as unknown as Array<{ n: number }>;
    out[label] = r.n;
  }
  return out;
}

async function sideOf(c: Row): Promise<MergeSide> {
  const ids = [c.salesAmId, c.backOfficeAmId, c.salesManagerId, c.relationshipOwnerId, c.ownerId].filter((v): v is string => !!v);
  const names = new Map<string, string>();
  if (ids.length) {
    for (const u of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))) {
      names.set(u.id, u.name);
    }
  }
  const nm = (id: string | null | undefined) => (id ? (names.get(id) ?? id) : null);
  const [dist] = (await db.execute(sql`
    select string_agg(d.name, ', ') as names
      from customer_distributors l join customers d on d.id = l.distributor_customer_id
     where l.customer_id = ${c.id}`)) as unknown as Array<{ names: string | null }>;
  const [asDist] = (await db.execute(sql`
    select count(*)::int as n from customer_distributors where distributor_customer_id = ${c.id}`)) as unknown as Array<{ n: number }>;
  return {
    id: c.id,
    code: c.customerCode,
    name: c.name,
    kind: c.kind,
    thirdParty: c.thirdParty,
    classification: c.thirdParty ? "third_party" : "direct",
    status: c.status,
    dead: c.status === "dead" || c.leadDeadAt != null,
    stage: c.leadStage ?? null,
    phone: c.phone,
    gstin: c.gstin ?? null,
    city: c.city,
    salesperson: nm(c.salesAmId) ?? nm(c.ownerId),
    telecaller: nm(c.ownerId),
    backOffice: nm(c.backOfficeAmId),
    salesManager: nm(c.salesManagerId),
    relationshipOwner: nm(c.relationshipOwnerId),
    distributor: dist?.names ?? null,
    isDistributor: (asDist?.n ?? 0) > 0,
    createdOn: calendarDate(c.createdAt),
    counts: await countsOf(c.id),
    totals: await totalsOf(db, c.id),
  };
}

async function load(id: string): Promise<Row | null> {
  const [row] = await db.select().from(customers).where(eq(customers.id, id));
  return row ?? null;
}

/** Why two records cannot be merged at all, or null. */
function refusal(a: Row | null, b: Row | null): string | null {
  if (!a || !b) return "One of the two customers no longer exists.";
  if (a.id === b.id) return "Pick two different customers.";
  for (const c of [a, b]) {
    if (c.mergedIntoId) return `${c.name} was already merged into another customer.`;
    if (c.deletedAt) return `${c.name} is in the lead trash. Restore it first, or leave it out of the merge.`;
  }
  return null;
}

export async function previewMerge(user: User, aId: string, bId: string): Promise<Result<MergePreview>> {
  if (!isMergeAdmin(user)) return err(NOT_ADMIN, "not_permitted");
  const [ca, cb] = await Promise.all([load(aId), load(bId)]);
  const why = refusal(ca, cb);
  if (why) return err(why, "validation");
  const [a, b] = await Promise.all([sideOf(ca!), sideOf(cb!)]);

  const conflicts: MergePreview["conflicts"] = [];
  const diff = (field: string, label: string, x: string | null, y: string | null) => {
    if ((x ?? "") !== (y ?? "")) conflicts.push({ field, label, a: x ?? "—", b: y ?? "—" });
  };
  diff("classification", "Direct or Third-party", a.classification === "direct" ? "Direct" : "Third-party", b.classification === "direct" ? "Direct" : "Third-party");
  diff("kind", "Lead or customer", a.kind, b.kind);
  diff("status", "Status", a.status, b.status);
  diff("salesperson", "Salesperson", a.salesperson, b.salesperson);
  diff("telecaller", "Telecaller", a.telecaller, b.telecaller);
  diff("backOffice", "Back office", a.backOffice, b.backOffice);
  diff("salesManager", "Sales Manager", a.salesManager, b.salesManager);
  diff("relationshipOwner", "Relationship owner", a.relationshipOwner, b.relationshipOwner);
  diff("distributor", "Distributor", a.distributor, b.distributor);
  diff("stage", "Lead stage", a.stage, b.stage);

  const warnings: string[] = [];
  const needsDeadAcknowledgement = a.dead || b.dead;
  if (needsDeadAcknowledgement) {
    warnings.push("One of these records is Dead — a permanent business closure. Merging it moves its whole history into the other record.");
  }
  for (const s of [a, b]) {
    if (s.status === "lost" || s.status === "deactivated") warnings.push(`${s.name} is ${s.status}.`);
    if (s.isDistributor) warnings.push(`${s.name} is a distributor: other shops are billed through it. Their links move to the surviving record.`);
  }
  if (a.counts.orders > 0 && b.counts.orders > 0) {
    warnings.push("Both records have ordered. Check they are one business and not two counters of one family.");
  }
  if (a.distributor && b.distributor && a.distributor !== b.distributor) {
    warnings.push("The two records name different distributors. A shop has one: the survivor's stands and the other link stays on the losing record.");
  }
  return ok({
    a,
    b,
    conflicts,
    warnings,
    needsClassificationChoice: a.classification !== b.classification,
    needsDeadAcknowledgement,
    clashRules: MERGE_REGISTRY.filter((s): s is MergeUnique => s.rule === "unique").map((s) => ({
      table: s.table,
      column: s.column,
      rule: s.clash,
    })),
  });
}

export type MergeInput = {
  survivorId: string;
  loserId: string;
  reason: string;
  /** Typed: `MERGE <loser's customer code>`. */
  confirmation: string;
  /** Required when the two disagree about Direct / Third-party. */
  classification?: "direct" | "third_party";
  /** Required when either record is Dead. */
  acknowledgeDead?: boolean;
};

const key = (s: MergeSpec) => `${s.table}.${s.column}`;

/** Tables that carry `updated_at`, so a moved row is re-pulled by a handset. */
async function tablesWithUpdatedAt(tx: Tx): Promise<Set<string>> {
  const rows = (await tx.execute(
    sql`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'updated_at'`,
  )) as unknown as Array<{ table_name: string }>;
  return new Set(rows.map((r) => r.table_name));
}

async function repoint(tx: Tx, loser: string, survivor: string) {
  const touch = await tablesWithUpdatedAt(tx);
  const moved: Record<string, number> = {};
  const clashes: Record<string, number> = {};
  const set = (table: string, column: string) =>
    touch.has(table)
      ? sql`${sql.identifier(column)} = ${survivor}, updated_at = now()`
      : sql`${sql.identifier(column)} = ${survivor}`;

  for (const spec of MERGE_REGISTRY) {
    if (spec.rule === "exempt") continue;
    const T = sql.identifier(spec.table);
    const C = sql.identifier(spec.column);

    if (spec.rule === "move") {
      const r = (await tx.execute(
        sql`update ${T} set ${set(spec.table, spec.column)} where ${C} = ${loser} returning 1`,
      )) as unknown as unknown[];
      if (r.length) moved[key(spec)] = r.length;
      continue;
    }

    if (spec.rule === "contacts") {
      /* One primary, one WhatsApp and one payment-reminder contact per customer:
         the survivor's keep their flag and the loser's contacts arrive without it. */
      for (const flag of ["is_primary", "for_whatsapp", "for_payment_reminders"]) {
        const F = sql.identifier(flag);
        await tx.execute(sql`
          update ${T} set ${F} = false
           where ${C} = ${loser} and ${F}
             and exists (select 1 from ${T} x where x.${C} = ${survivor} and x.${F})`);
      }
      const r = (await tx.execute(
        sql`update ${T} set ${set(spec.table, spec.column)} where ${C} = ${loser} returning 1`,
      )) as unknown as unknown[];
      if (r.length) moved[key(spec)] = r.length;
      continue;
    }

    if (spec.rule === "jsonb") {
      moved[key(spec)] = await repointJson(tx, spec.table, spec.column, loser, survivor);
      if (!moved[key(spec)]) delete moved[key(spec)];
      continue;
    }

    /* unique */
    const keyEq = spec.keys.map((k) => sql`x.${sql.identifier(k)} = ${T}.${sql.identifier(k)}`);
    const sameKeys = keyEq.length ? sql.join(keyEq, sql` and `) : sql`true`;
    const survivorHas = spec.when
      ? sql`(${sql.raw(spec.when)}) and exists (select 1 from ${T} x where x.${C} = ${survivor} and (${sql.raw(spec.when)}) and ${sameKeys})`
      : sql`exists (select 1 from ${T} x where x.${C} = ${survivor} and ${sameKeys})`;
    const r = (await tx.execute(sql`
      update ${T} set ${set(spec.table, spec.column)}
       where ${C} = ${loser} and not (${survivorHas})
       returning 1`)) as unknown as unknown[];
    if (r.length) moved[key(spec)] = r.length;
    if (spec.cache) {
      const d = (await tx.execute(sql`delete from ${T} where ${C} = ${loser} returning 1`)) as unknown as unknown[];
      if (d.length) clashes[`${key(spec)} (cache dropped)`] = d.length;
    } else {
      const [left] = (await tx.execute(sql`select count(*)::int as n from ${T} where ${C} = ${loser}`)) as unknown as Array<{ n: number }>;
      if (left.n) clashes[key(spec)] = left.n;
    }
  }
  return { moved, clashes };
}

/** A jsonb column holding customer ids, as a list of strings or of `{ customerId }` objects. */
async function repointJson(tx: Tx, table: string, column: string, loser: string, survivor: string): Promise<number> {
  const T = sql.identifier(table);
  const C = sql.identifier(column);
  const rows = (await tx.execute(
    sql`select id, ${C} as v from ${T} where ${C}::text like ${"%" + loser + "%"}`,
  )) as unknown as Array<{ id: string; v: unknown }>;
  let changed = 0;
  for (const row of rows) {
    const list = Array.isArray(row.v) ? row.v : [];
    const seen = new Set<string>();
    const next: unknown[] = [];
    for (const item of list) {
      const swapped =
        typeof item === "string"
          ? item === loser
            ? survivor
            : item
          : item && typeof item === "object" && (item as { customerId?: string }).customerId === loser
            ? { ...(item as object), customerId: survivor }
            : item;
      const id = typeof swapped === "string" ? swapped : (swapped as { customerId?: string })?.customerId;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      next.push(swapped);
    }
    await tx.execute(sql`update ${T} set ${C} = ${JSON.stringify(next)}::jsonb where id = ${row.id}`);
    changed++;
  }
  return changed;
}

export async function mergeCustomers(user: User, input: MergeInput): Promise<Result<MergeReport>> {
  /* The Admin check comes FIRST and is not a hidden button: this is a URL. */
  if (!isMergeAdmin(user)) return err(NOT_ADMIN, "not_permitted");
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) return err("Say why these two are the same customer. The next person to open either record reads it.", "validation");

  const [s0, l0] = await Promise.all([load(input.survivorId), load(input.loserId)]);
  const why = refusal(s0, l0);
  if (why) return err(why, "validation");
  if (input.confirmation?.trim() !== mergeConfirmationFor(l0!.customerCode)) {
    return err(`Type ${mergeConfirmationFor(l0!.customerCode)} exactly to confirm.`, "validation");
  }
  if (s0!.thirdParty !== l0!.thirdParty && !input.classification) {
    return err("One is a Direct customer and the other is Third-party. Pick which one the merged customer is.", "validation");
  }
  if ((s0!.status === "dead" || s0!.leadDeadAt || l0!.status === "dead" || l0!.leadDeadAt) && !input.acknowledgeDead) {
    return err("One of these records is Dead (a permanent closure). Tick the warning to merge it anyway.", "validation");
  }

  const mergeId = `mrg_${randomUUID().slice(0, 12)}`;
  const report = await db.transaction(async (tx) => {
    /* Both rows locked in a fixed order, so two Admins merging overlapping
       pairs queue instead of deadlocking — and re-checked under the lock. */
    const locked = (await tx.execute(
      sql`select id from customers where id in (${input.survivorId}, ${input.loserId}) order by id for update`,
    )) as unknown as Array<{ id: string }>;
    if (locked.length !== 2) throw new Error("One of the two customers no longer exists.");
    const [s] = await tx.select().from(customers).where(eq(customers.id, input.survivorId));
    const [l] = await tx.select().from(customers).where(eq(customers.id, input.loserId));
    const again = refusal(s ?? null, l ?? null);
    if (again) throw new Error(again);

    const loserBefore = await totalsOf(tx, l.id);
    const survivorBefore = await totalsOf(tx, s.id);
    const [snapL] = (await tx.execute(sql`select to_jsonb(c) as j from customers c where c.id = ${l.id}`)) as unknown as Array<{ j: Record<string, unknown> }>;
    const [snapS] = (await tx.execute(sql`select to_jsonb(c) as j from customers c where c.id = ${s.id}`)) as unknown as Array<{ j: Record<string, unknown> }>;

    await tx.insert(customerMerges).values({
      id: mergeId,
      survivorId: s.id,
      loserId: l.id,
      reason,
      mergedById: user.id,
      classificationChoice: s.thirdParty !== l.thirdParty ? (input.classification ?? null) : null,
      beforeSnapshot: snapL.j,
      survivorSnapshot: snapS.j,
    });

    const { moved, clashes } = await repoint(tx, l.id, s.id);

    /* Nothing doubled, nothing lost — checked INSIDE the transaction, so a merge
       whose money does not add up rolls back instead of committing. */
    const survivorAfter = await totalsOf(tx, s.id);
    for (const k of Object.keys(loserBefore) as Array<keyof MergeSide["totals"]>) {
      if (survivorAfter[k] !== loserBefore[k] + survivorBefore[k]) {
        throw new Error(`The merge would change the totals (${k}). Nothing was merged.`);
      }
    }

    /* The classification the Admin chose; a merge never changes it silently. */
    const wantThird = s.thirdParty !== l.thirdParty ? input.classification === "third_party" : s.thirdParty;
    const now = new Date();
    await tx
      .update(customers)
      .set({ thirdParty: wantThird, updatedAt: now })
      .where(eq(customers.id, s.id));

    /* The losing row: kept, hidden, marked, and drained of its derived figures. */
    await tx
      .update(customers)
      .set({
        mergedIntoId: s.id,
        mergedAt: now,
        deletedAt: now,
        deletedReason: `Merged into ${s.name} (${s.customerCode})`,
        outstanding: 0,
        updatedAt: now,
      })
      .where(eq(customers.id, l.id));

    /* Anything that already pointed at the loser now points at the survivor. */
    await tx.update(customerAliases).set({ survivorId: s.id }).where(eq(customerAliases.survivorId, l.id));
    await tx.update(customers).set({ mergedIntoId: s.id }).where(eq(customers.mergedIntoId, l.id));
    await tx.insert(customerAliases).values({
      oldId: l.id,
      survivorId: s.id,
      mergeId,
      mergedById: user.id,
      reason,
    });

    /* Handsets: the loser leaves the Customers and Leads lists, and the
       survivor (touched above) is re-sent with everything that moved. */
    await leadsLeftHandsets(tx, [l.id]);

    /* A lead that now holds invoiced orders converts by the ordinary rule. */
    if (s.kind === "lead") {
      await convertLeadsWithInvoicedOrders(tx, { customerIds: [s.id], actorId: user.id, how: "customer_merge" }).catch(() => 0);
    }

    await writeTimelineEvent(tx, {
      customerId: s.id,
      eventType: CRM_EVENT.customerMerged,
      sourceApp: "crm",
      sourceRecordId: mergeId,
      occurredAt: now,
      actorUserId: user.id,
      summary: `Merged with ${l.name} (${l.customerCode}) — ${reason}`,
    });

    return { mergeId, moved, clashes, loserBefore, survivorBefore, survivorAfter, loserId: l.id, survivorId: s.id, lName: l.name, sName: s.name };
  });

  /* The survivor's derived figures are REBUILT from what it now holds, never added. */
  await recomputeOutstanding(report.survivorId);
  await recomputeOutstanding(report.loserId);
  await recomputeBuyingCycle(report.survivorId).catch(() => {});
  await recomputeFollowUpState(report.survivorId).catch(() => {});

  const totals = { loserBefore: report.loserBefore, survivorBefore: report.survivorBefore, survivorAfter: report.survivorAfter };
  await db
    .update(customerMerges)
    .set({ moved: report.moved, clashes: report.clashes, totals })
    .where(eq(customerMerges.id, report.mergeId));
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: user.id,
    actorRole: "admin",
    action: "customer.merge",
    entityType: "customer",
    entityId: report.survivorId,
    beforeState: { loserId: report.loserId, loser: report.lName, survivor: report.sName, mergeId: report.mergeId } as never,
    afterState: { reason, moved: report.moved, clashes: report.clashes, totals } as never,
  });
  return ok(
    { mergeId: report.mergeId, survivorId: report.survivorId, loserId: report.loserId, moved: report.moved, clashes: report.clashes, totals },
    `Merged ${report.lName} into ${report.sName}.`,
  );
}
