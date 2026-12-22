/**
 * ADMIN MERGE OF TWO CUSTOMER RECORDS (requirements 19).
 *
 * Nothing automatic; Admin only on every door; one transaction repoints every
 * reference; the losing row is kept hidden with an alias; money is moved and
 * never doubled or lost; a clash on a unique key never fails the merge half-way;
 * a handset that still names the losing id loses nothing.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  auditLog,
  bills,
  calls,
  complaints,
  customerAliases,
  customerContacts,
  customerDistributors,
  customerMerges,
  customers,
  focusCustomers,
  monthlyTargets,
  orders,
  paymentReceipts,
  products,
  reminders,
  timelineEvents,
  users,
} from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { mergeCustomerRecords, previewCustomerMerge } from "@/lib/actions/customer-merge";
import { MERGE_REGISTRY, mergeCoverage } from "@/lib/customer-merge-registry";
import { mergeConfirmationFor } from "@/lib/customer-merge-types";
import { resolveCustomerId } from "@/lib/services/customer-alias-service";
import { restoreLeads } from "@/lib/services/lead-trash-service";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type U = typeof users.$inferSelect;

let admin: U;
let manager: U;
let accountsMgr: U;
let salesman: U;
let principal: MbosPrincipal;
let phoneSeq = 0;
const phone = () => `98444${String(10000 + phoneSeq++)}`;
let billSeq = 0;

async function mkUser(name: string, role: "associate" | "manager" | "admin", app: "crm" | "accounts" | "field" | "admin", level = role) {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${id("e")}@test.local`, passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase() })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: row.id, app, role: level });
  return row;
}

async function shop(over: Partial<typeof customers.$inferInsert> = {}) {
  const cid = id("cus");
  await db.insert(customers).values({
    id: cid,
    name: `Shop ${cid.slice(-4)}`,
    phone: phone(),
    kind: "customer",
    city: "Nagpur",
    territoryRegion: "Maharashtra",
    ownerId: salesman.id,
    salesAmId: salesman.id,
    ...over,
  });
  return cid;
}

const get = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

async function bill(customerId: string, amount: number, paid = 0) {
  const bid = id("bil");
  await db.insert(bills).values({ id: bid, customerId, billNo: `B${++billSeq}-${bid.slice(-4)}`, billDate: "2026-11-01", dueDate: "2026-12-01", amount, paidAmount: paid, status: paid >= amount ? "paid" : "unpaid" } as never);
  return bid;
}

async function receipt(customerId: string, amount: number) {
  await db.insert(paymentReceipts).values({ id: id("rcp"), customerId, amount, receivedAt: "2026-12-01", mode: "Cash", status: "confirmed", source: "accounts", idempotencyKey: id("k") } as never);
}

async function seedHistory(cid: string, n: number) {
  for (let i = 0; i < n; i++) {
    await db.insert(calls).values({ id: id("cal"), customerId: cid, userId: salesman.id, startedAt: new Date(), direction: "outbound", outcome: "no_answer" } as never);
  }
  await db.insert(orders).values({ id: id("ord"), customerId: cid, userId: salesman.id, source: "crm", orderedAt: new Date(), totalAmount: 100000 * n, status: "dispatched" } as never);
  await db.insert(complaints).values({ id: id("cmp"), customerId: cid, loggedByUserId: salesman.id, category: "product_quality", description: "x", severity: "low", status: "open", slaDueAt: new Date() } as never);
  await db.insert(reminders).values({ id: id("rem"), customerId: cid, createdByUserId: salesman.id, assignedUserId: salesman.id, dueDate: "2026-12-30", note: "call back" } as never);
  await db.insert(timelineEvents).values({ id: id("tl"), customerId: cid, eventType: "note", sourceApp: "crm", occurredAt: new Date(), summary: "hello" });
}

function item(over: Partial<SyncItem> & Pick<SyncItem, "entityType" | "payload">): SyncItem {
  const entityId = over.entityId ?? `mbos_${over.entityType}_${randomUUID()}`;
  return { queueId: id("q"), entityId, op: "create", idempotencyKey: `${entityId}:create:${randomUUID()}`, clientCreatedAt: Date.now(), ...over };
}

const merge = (survivorId: string, loserId: string, over: Record<string, unknown> = {}) =>
  get(loserId).then((l) =>
    mergeCustomerRecords({
      survivorId,
      loserId,
      reason: "Same shop, raised twice",
      confirmation: mergeConfirmationFor(l.customerCode),
      ...over,
    } as never),
  );

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

beforeEach(async () => {
  await db.execute(sql`truncate table mbos_sync_receipts, mbos_deletions, audit_log, notifications, app_access, customers, users, app_settings, products restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  admin = await mkUser("Admin A", "admin", "admin", "admin");
  manager = await mkUser("CRM Manager", "manager", "crm", "manager");
  accountsMgr = await mkUser("Accounts Mgr", "manager", "accounts", "manager");
  salesman = await mkUser("Mahesh", "associate", "field", "associate");
  await db.insert(appAccess).values({ id: id("acc"), userId: salesman.id, app: "crm", role: "associate" });
  principal = { user: salesman, deviceId: "probe-device", role: "associate", scope: { kind: "own", userIds: [salesman.id] } } as MbosPrincipal;
  setTestUser(admin);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("The registry covers every reference to a customer", () => {
  test("every foreign key to customers, and every column named for a customer id, is handled or exempt", async () => {
    const covered = mergeCoverage();
    const fk = (await db.execute(sql`
      select conrelid::regclass::text as t, a.attname as c
        from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey)
       where k.confrelid = 'customers'::regclass and k.contype = 'f'`)) as unknown as Array<{ t: string; c: string }>;
    const named = (await db.execute(sql`
      select table_name as t, column_name as c from information_schema.columns
       where table_schema = 'public'
         and ((column_name ~ 'customer_ids?$' and table_name <> 'customers')
              or (data_type = 'jsonb' and column_name in ('customer_ids', 'pending_moves')))`)) as unknown as Array<{ t: string; c: string }>;
    const found = new Set([...fk, ...named].map((r) => `${r.t}.${r.c}`));
    const missing = [...found].filter((k) => !covered.has(k) && !k.startsWith("customers."));
    assert.deepEqual(
      missing,
      [],
      `A table points at customers and the merge does not know it. Add it to customer-merge-registry.ts (move, unique with its clash rule, or exempt with a reason): ${missing.join(", ")}`,
    );
  });

  test("every entry in the registry names a column that exists", async () => {
    const cols = (await db.execute(sql`select table_name as t, column_name as c from information_schema.columns where table_schema = 'public'`)) as unknown as Array<{ t: string; c: string }>;
    const have = new Set(cols.map((r) => `${r.t}.${r.c}`));
    const gone = MERGE_REGISTRY.map((s) => `${s.table}.${s.column}`).filter((k) => !have.has(k));
    assert.deepEqual(gone, []);
  });
});

describe("Only an Admin merges, in every door", () => {
  test("a manager, an accounts manager and a salesman are refused, and nothing changes", async () => {
    const a = await shop();
    const b = await shop();
    for (const u of [manager, accountsMgr, salesman]) {
      setTestUser(u);
      const p = await previewCustomerMerge(a, b);
      assert.equal(p.ok, false);
      const m = await merge(a, b);
      assert.equal(m.ok, false);
      assert.equal(!m.ok && m.code, "not_permitted");
    }
    assert.equal((await get(b)).mergedIntoId, null);
    assert.equal((await db.select().from(customerMerges)).length, 0);
  });

  test("it is never done on a matching GSTIN, name or number alone: a confirmation, a reason and a survivor are all needed", async () => {
    const a = await shop({ gstin: "27ABCDE1234F1Z5" });
    const b = await shop({ gstin: "27ABCDE1234F1Z5" });
    const bad = await mergeCustomerRecords({ survivorId: a, loserId: b, reason: "same gstin", confirmation: "yes" });
    assert.equal(bad.ok, false);
    const noReason = await mergeCustomerRecords({ survivorId: a, loserId: b, reason: " ", confirmation: mergeConfirmationFor((await get(b)).customerCode) });
    assert.equal(noReason.ok, false);
    const same = await mergeCustomerRecords({ survivorId: a, loserId: a, reason: "oops here", confirmation: mergeConfirmationFor((await get(a)).customerCode) });
    assert.equal(same.ok, false);
    assert.equal((await db.select().from(customerMerges)).length, 0);
    assert.equal((await get(b)).deletedAt, null);
  });
});

describe("A merge moves everything, once", () => {
  test("history moves; the loser is kept, hidden and aliased; the money is neither doubled nor lost", async () => {
    const s = await shop({ name: "Survivor Paints" });
    const l = await shop({ name: "Survivor Paints (dup)" });
    await seedHistory(s, 2);
    await seedHistory(l, 3);
    await bill(s, 500000, 100000);
    await bill(l, 300000, 50000);
    await bill(l, 200000, 0);
    await receipt(s, 100000);
    await receipt(l, 50000);
    const before = {
      outstanding: 400000 + 250000 + 200000,
      billed: 500000 + 300000 + 200000,
    };

    const preview = await previewCustomerMerge(s, l);
    assert.ok(preview.ok);
    assert.equal(preview.ok && preview.data.a.counts.calls, 2);
    assert.equal(preview.ok && preview.data.b.counts.calls, 3);
    assert.equal(preview.ok && preview.data.b.totals.outstandingPaise, 450000);

    const r = await merge(s, l);
    assert.ok(r.ok, JSON.stringify(r));

    const survivor = await get(s);
    const loser = await get(l);
    assert.equal(Number(survivor.outstanding), before.outstanding);
    assert.equal(Number(loser.outstanding), 0);
    assert.ok(loser.deletedAt, "the loser is hidden like a trashed lead");
    assert.equal(loser.mergedIntoId, s);
    assert.equal(survivor.deletedAt, null);

    const [{ billed }] = (await db.execute(sql`select coalesce(sum(amount),0)::bigint as billed from bills where customer_id = ${s}`)) as unknown as Array<{ billed: string }>;
    assert.equal(Number(billed), before.billed);
    const loserBills = (await db.select().from(bills).where(eq(bills.customerId, l))).length;
    assert.equal(loserBills, 0);
    for (const t of ["calls", "orders", "complaints", "reminders", "payment_receipts"]) {
      const [{ n }] = (await db.execute(sql`select count(*)::int as n from ${sql.identifier(t)} where customer_id = ${l}`)) as unknown as Array<{ n: number }>;
      assert.equal(n, 0, `${t} still points at the loser`);
    }
    assert.equal((await db.select().from(calls).where(eq(calls.customerId, s))).length, 5);
    assert.equal((await db.select().from(orders).where(eq(orders.customerId, s))).length, 2);

    /* the alias, the merge record with its before-snapshot, and the audit row */
    const [alias] = await db.select().from(customerAliases).where(eq(customerAliases.oldId, l));
    assert.equal(alias.survivorId, s);
    const [rec] = await db.select().from(customerMerges).where(eq(customerMerges.loserId, l));
    assert.equal(rec.reason, "Same shop, raised twice");
    assert.equal(rec.mergedById, admin.id);
    assert.equal((rec.beforeSnapshot as { name: string }).name, "Survivor Paints (dup)");
    assert.equal((rec.beforeSnapshot as { id: string }).id, l);
    assert.equal((rec.totals as { survivorAfter: { billedPaise: number } }).survivorAfter.billedPaise, before.billed);
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, "customer.merge"));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorId, admin.id);
    assert.equal(await resolveCustomerId(l), s);
    assert.equal(await resolveCustomerId(s), s);
  });

  test("the generic sweep: no registered column still names the loser", async () => {
    const s = await shop();
    const l = await shop();
    await seedHistory(l, 1);
    await bill(l, 1000);
    const r = await merge(s, l);
    assert.ok(r.ok);
    for (const spec of MERGE_REGISTRY) {
      if (spec.rule === "exempt" || spec.rule === "jsonb") continue;
      const [{ n }] = (await db.execute(sql`select count(*)::int as n from ${sql.identifier(spec.table)} where ${sql.identifier(spec.column)} = ${l}`)) as unknown as Array<{ n: number }>;
      assert.equal(n, 0, `${spec.table}.${spec.column} still names the loser`);
    }
  });

  test("a merged record cannot be restored from the trash, merged twice, or used again", async () => {
    const s = await shop();
    const l = await shop();
    const other = await shop();
    assert.ok((await merge(s, l)).ok);
    const again = await merge(other, l);
    assert.equal(again.ok, false);
    const viaLoser = await merge(l, other);
    assert.equal(viaLoser.ok, false);
    const restored = await restoreLeads({ ids: [l] });
    assert.equal(restored.ok, false);
    assert.ok((await get(l)).deletedAt);
  });

  test("a chain keeps resolving: A into B, then B into C", async () => {
    const a = await shop();
    const b = await shop();
    const c = await shop();
    assert.ok((await merge(b, a)).ok);
    assert.ok((await merge(c, b)).ok);
    assert.equal(await resolveCustomerId(a), c);
    assert.equal(await resolveCustomerId(b), c);
    assert.equal((await get(a)).mergedIntoId, c);
  });

  test("two Admins pressing merge on the same pair make exactly one merge", async () => {
    const s = await shop();
    const l = await shop();
    await bill(l, 70000);
    const [x, y] = await Promise.all([merge(s, l), merge(s, l)]);
    assert.equal([x, y].filter((r) => r.ok).length, 1);
    assert.equal(Number((await get(s)).outstanding), 70000);
    assert.equal((await db.select().from(customerMerges)).length, 1);
  });
});

describe("A clash on a unique key never fails the merge half-way", () => {
  test("the survivor's row stands and the loser's is kept on the losing record, counted", async () => {
    const s = await shop();
    const l = await shop();
    const distA = await shop({ name: "Dist A" });
    const distB = await shop({ name: "Dist B" });
    await db.update(customers).set({ thirdParty: true }).where(eq(customers.id, s));
    await db.update(customers).set({ thirdParty: true }).where(eq(customers.id, l));
    await db.insert(customerDistributors).values({ id: id("cd"), customerId: s, distributorCustomerId: distA, isPrimary: true });
    await db.insert(customerDistributors).values({ id: id("cd"), customerId: l, distributorCustomerId: distB, isPrimary: true });
    await db.insert(customerContacts).values({ id: id("ct"), customerId: s, name: "Owner S", phone: phone(), isPrimary: true, forWhatsapp: true } as never);
    await db.insert(customerContacts).values({ id: id("ct"), customerId: l, name: "Owner L", phone: phone(), isPrimary: true, forWhatsapp: true } as never);
    await db.insert(monthlyTargets).values({ id: id("mt"), customerId: s, year: 2026, month: 12, targetAmount: 100 } as never);
    await db.insert(monthlyTargets).values({ id: id("mt"), customerId: l, year: 2026, month: 12, targetAmount: 999 } as never);
    await db.insert(monthlyTargets).values({ id: id("mt"), customerId: l, year: 2026, month: 11, targetAmount: 555 } as never);
    await db.insert(focusCustomers).values({ id: id("fc"), customerId: s } as never);
    await db.insert(focusCustomers).values({ id: id("fc"), customerId: l } as never);

    const r = await merge(s, l);
    assert.ok(r.ok, JSON.stringify(r));

    /* one distributor per shop: the survivor's, the loser's link stays on the loser */
    const sLinks = await db.select().from(customerDistributors).where(eq(customerDistributors.customerId, s));
    assert.equal(sLinks.length, 1);
    assert.equal(sLinks[0].distributorCustomerId, distA);
    assert.equal((await db.select().from(customerDistributors).where(eq(customerDistributors.customerId, l))).length, 1);
    /* contacts: both kept, one primary */
    const contacts = await db.select().from(customerContacts).where(eq(customerContacts.customerId, s));
    assert.equal(contacts.length, 2);
    assert.equal(contacts.filter((c) => c.isPrimary).length, 1);
    assert.equal(contacts.filter((c) => c.forWhatsapp).length, 1);
    assert.equal(contacts.find((c) => c.isPrimary)?.name, "Owner S");
    /* targets: the month the survivor had keeps its figure, the other month moves */
    const targets = await db.select().from(monthlyTargets).where(eq(monthlyTargets.customerId, s));
    assert.equal(targets.length, 2);
    assert.equal(targets.find((t) => t.month === 12)?.targetAmount, 100);
    assert.equal(targets.find((t) => t.month === 11)?.targetAmount, 555);
    assert.equal((await db.select().from(focusCustomers).where(eq(focusCustomers.customerId, s))).length, 1);

    const [rec] = await db.select().from(customerMerges);
    assert.ok((rec.clashes as Record<string, number>)["customer_distributors.customer_id"] >= 1);
    assert.ok((rec.clashes as Record<string, number>)["monthly_targets.customer_id"] >= 1);
  });
});

describe("Classification and Dead are never changed silently", () => {
  test("Direct against Third-party needs the Admin's choice, and it is applied", async () => {
    const s = await shop();
    const l = await shop({ thirdParty: true });
    const no = await merge(s, l);
    assert.equal(no.ok, false);
    assert.equal((await get(l)).mergedIntoId, null);
    const preview = await previewCustomerMerge(s, l);
    assert.ok(preview.ok && preview.data.needsClassificationChoice);
    assert.ok(preview.ok && preview.data.conflicts.some((c) => c.field === "classification"));
    const yes = await merge(s, l, { classification: "third_party" });
    assert.ok(yes.ok, JSON.stringify(yes));
    assert.equal((await get(s)).thirdParty, true);
    const [rec] = await db.select().from(customerMerges);
    assert.equal(rec.classificationChoice, "third_party");
  });

  test("a Dead record on either side needs an explicit acknowledgement", async () => {
    const s = await shop();
    const l = await shop({ status: "dead" } as never);
    const no = await merge(s, l);
    assert.equal(no.ok, false);
    const flipped = await merge(l, s);
    assert.equal(flipped.ok, false);
    const preview = await previewCustomerMerge(s, l);
    assert.ok(preview.ok && preview.data.needsDeadAcknowledgement);
    assert.ok((await merge(s, l, { acknowledgeDead: true })).ok);
  });

  test("a record in the lead trash is refused", async () => {
    const s = await shop();
    const l = await shop({ kind: "lead" });
    await db.update(customers).set({ deletedAt: new Date() }).where(eq(customers.id, l));
    assert.equal((await merge(s, l)).ok, false);
  });
});

describe("Old handsets keep working", () => {
  test("an order naming the losing id lands on the survivor and is accepted", async () => {
    const s = await shop();
    const l = await shop();
    const [sku] = await db
      .insert(products)
      .values({ id: id("prd"), name: `Nano Thinner 5 L ${randomUUID().slice(0, 6)}`, packing: "Loose", millilitresPerCan: 5000, cansPerBox: 1 })
      .returning({ id: products.id });
    assert.ok((await merge(s, l)).ok);

    const sent = item({
      entityType: "order",
      payload: { customerId: l, orderedAt: Date.now(), totalAmountPaise: 120000, lines: [{ productId: sku.id, quantityCans: 5, ratePaise: 24000 }] },
      dependsOn: [l],
    });
    const [res] = await ingestSyncBatch(principal, [sent]);
    assert.equal(res.status, "accepted", JSON.stringify(res));
    const onSurvivor = await db.select().from(orders).where(eq(orders.customerId, s));
    assert.equal(onSurvivor.length, 1);
    assert.equal((await db.select().from(orders).where(eq(orders.customerId, l))).length, 0);
  });

  test("the loser is told to every handset as gone", async () => {
    const s = await shop();
    const l = await shop();
    assert.ok((await merge(s, l)).ok);
    const tomb = (await db.execute(sql`select entity, entity_id from mbos_deletions where entity_id = ${l}`)) as unknown as Array<{ entity: string }>;
    assert.ok(tomb.some((t) => t.entity === "customers"));
  });
});
