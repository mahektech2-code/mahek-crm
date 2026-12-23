"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, customerDistributors, customers, products } from "@/db/schema";
import { requireCapability, scopedToUsers, scopedUserIds } from "@/lib/access-control";
import { getConfig } from "@/lib/config/store";
import { sourcesFor } from "@/lib/lead-source-scope";
import { litresSchema } from "@/lib/decimal-schemas";
import { today } from "@/lib/recompute";
import { notifyEvent } from "@/lib/notify-event";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { checkDistributors } from "@/lib/services/distributor-service";
import { phoneAlreadyOnTheBook } from "@/lib/services/lead-intake-service";
import { assignableOwner } from "@/lib/services/lead-desk-assignment-service";
import { reconcileContacts } from "@/lib/services/customer-contact-service";
import { placeShopsNow } from "@/lib/services/place-tree-service";
import { linkCandidates as candidatesFor } from "@/lib/services/third-party-customer-service";
import { linkRefusal, type LinkCandidate } from "@/lib/third-party-customer-rules";

/* ---------------------------------------------------------------------------
 * THIRD-PARTY CUSTOMERS — the writes.
 *
 * A third-party customer is a CUSTOMER: `kind = 'customer'`, the `third_party`
 * mark, and a parent customer in `customer_distributors`. It is never a lead —
 * no stage, no sales type, no next action — so it is on no Lead Management list
 * and behaves like any direct customer everywhere else. The mark and the first
 * parent are written in ONE transaction, because a third-party customer with
 * nobody billing it is not a state that may exist.
 *
 * No new customer row is ever created except by `createThirdPartyCustomer`,
 * and that one refuses a mobile already on the book unless the person has
 * said it is a different shop — the same question New lead asks.
 * ------------------------------------------------------------------------- */

const gen = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

function refresh(...extra: string[]) {
  try {
    for (const p of ["/crm/customers", "/crm/third-parties", "/accounts/customers", "/crm/leads", ...extra]) {
      revalidatePath(p);
    }
  } catch {
    /* no request context (tests, scripts) */
  }
}

const CUSTOMER_TYPES = ["dealer", "manufacturer", "distributor", "retailer", "private_limited_user"] as const;

const createSchema = z.object({
  name: z.string().trim().min(2, "The shop needs a name.").max(200),
  companyName: z.string().trim().max(200).optional(),
  contactPerson: z.string().trim().max(120).optional(),
  phone: z
    .string()
    .trim()
    .refine((v) => v.replace(/[^0-9]/g, "").length >= 10, "A ten-digit mobile."),
  city: z.string().trim().min(2, "Which town?").max(120),
  address: z.string().trim().max(500).optional(),
  source: z.string().trim().min(1, "Where did this come from?").max(120),
  sourceDetail: z.string().trim().max(200).optional(),
  customerType: z.enum(CUSTOMER_TYPES).nullable().optional(),
  monthlyLitres: z.number().positive().max(1_000_000).pipe(litresSchema).nullable().optional(),
  competitor: z.string().trim().max(200).optional(),
  requirement: z.string().trim().max(500).optional(),
  requirementProductId: z.string().min(1).nullable().optional(),
  application: z.string().trim().max(200).optional(),
  ownerId: z.string().min(1).nullable().optional(),
  notes: z.string().trim().max(2000).optional(),
  /**
   * The distributor who bills them. OPTIONAL (Dec 2026): a shop saved without
   * one is Distributor Pending — still third-party, still activity-only, and
   * Accounts name the distributor later.
   */
  parentId: z.string().min(1).nullish(),
  allowDuplicate: z.boolean().optional(),
});

export type CreateThirdPartyInput = z.input<typeof createSchema>;

/**
 * New lead → Third-party customer. The form is New lead's own; the record it
 * writes is a customer.
 *
 * `lead.work` — the capability that opens New lead — is enough: adding a shop
 * a parent customer bills is the same everyday act as raising a lead, and
 * telecallers do it. Linking EXISTING customers and changing parents is
 * `customer.classify` (managers and accounts), checked in its own actions.
 */
export async function createThirdPartyCustomer(
  input: CreateThirdPartyInput,
): Promise<Result<{ customerId: string; parentName: string }>> {
  try {
    const parsed = createSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return err(issue.message, "validation", [{ field: String(issue.path[0] ?? ""), message: issue.message }]);
    }
    let v = parsed.data;
    const ctx = await requireCapability("lead.work");
    const config = await getConfig();

    if (!sourcesFor(config["leads.sources"], false).some((o) => o.code === v.source)) {
      return err(`"${v.source}" is not one of the sources we record. Pick one from the list.`, "validation", [
        { field: "source", message: "Pick where this came from." },
      ]);
    }
    if (v.source === "other" && !v.sourceDetail?.trim()) {
      return err("Say where this one actually came from.", "validation", [
        { field: "sourceDetail", message: "Where did it come from?" },
      ]);
    }

    if (v.parentId) {
      const parentProblem = await checkDistributors([v.parentId], []);
      if (parentProblem) return err(parentProblem, "rule_violation", [{ field: "parentId", message: parentProblem }]);
    }

    /* Whose book it is in, as for any customer: the named owner, or the person
       adding it. The sales seat is left for Accounts, who decide whose book an
       account is in everywhere else. */
    const ownerId = v.ownerId ?? ctx.user.id;
    if (ownerId && ownerId !== ctx.user.id && !(await assignableOwner(ownerId))) {
      return err("That person has no active CRM or Salesman App account.", "rule_violation", [
        { field: "ownerId", message: "Cannot open customers." },
      ]);
    }

    if (v.requirementProductId) {
      const [p] = await db
        .select({ name: products.name, active: products.active })
        .from(products)
        .where(eq(products.id, v.requirementProductId))
        .limit(1);
      if (!p || !p.active) {
        return err("That product is not in the active catalogue.", "validation", [
          { field: "requirementProductId", message: "Not in the active catalogue." },
        ]);
      }
      v = { ...v, requirement: p.name };
    }

    if (!v.allowDuplicate) {
      const existing = await phoneAlreadyOnTheBook(v.phone);
      if (existing) {
        return err(
          `${existing.name}${existing.city ? ` in ${existing.city}` : ""} is already on the book with this number. A second record for one shop cannot be merged back.`,
          "duplicate",
          [{ field: "phone", message: "Already on the book." }],
        );
      }
    }

    const [parent] = v.parentId
      ? await db
          .select({ id: customers.id, name: customers.name, salesAmId: customers.salesAmId })
          .from(customers)
          .where(eq(customers.id, v.parentId))
          .limit(1)
      : [];

    const day = await today();
    const customerId = gen("cus");
    const now = new Date();

    await db.transaction(async (tx) => {
      await tx.insert(customers).values({
        id: customerId,
        name: v.name,
        companyName: v.companyName || null,
        contactPerson: v.contactPerson || null,
        phone: v.phone,
        city: v.city,
        address: v.address || null,
        kind: "customer",
        status: "active",
        thirdParty: true,
        leadSource: v.source,
        leadSourceDetail: v.sourceDetail?.trim() || null,
        customerType: v.customerType ?? null,
        leadMonthlyVolumeLitres: v.monthlyLitres ?? null,
        leadCompetitor: v.competitor || null,
        leadRequirement: v.requirement || null,
        leadApplication: v.application || null,
        leadNotes: v.notes || null,
        ownerId,
        customerSince: day,
        cycleDays: 30,
        cycleIsDefault: true,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
        createdAt: now,
        updatedAt: now,
      });

      if (v.parentId) {
        await tx.insert(customerDistributors).values({
          id: gen("cd"),
          customerId,
          distributorCustomerId: v.parentId,
          isPrimary: true,
          note: "Added as a third-party customer",
          createdById: ctx.user.id,
          updatedById: ctx.user.id,
        });
      }

      await tx.insert(auditLog).values({
        id: gen("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "customer.thirdParty.create",
        entityType: "customer",
        entityId: customerId,
        beforeState: null,
        afterState: { ...v, ownerId, parent: parent?.name ?? null } as never,
      });
    });

    await reconcileContacts(customerId, ctx.user.id).catch(() => {});
    await placeShopsNow([customerId]).catch(() => {});

    const notMe = (u: string | null | undefined) => (u && u !== ctx.user.id ? u : null);
    await notifyEvent("customers.third_party.created", {
      message: {
        title: `New third-party customer: ${v.name}`,
        body: parent
          ? `${ctx.user.name} added ${v.name} (${v.city}) under ${parent.name}.`
          : `${ctx.user.name} added ${v.name} (${v.city}) - Distributor Pending.`,
        href: `/crm/customers/${customerId}`,
      },
      to: { owner: notMe(ownerId), parentSales: notMe(parent?.salesAmId) },
      actorId: ctx.user.id,
    }).catch(() => {});

    refresh(...(v.parentId ? [`/crm/third-parties/${v.parentId}`] : []));
    return ok(
      { customerId, parentName: parent?.name ?? "" },
      parent ? `${v.name} added under ${parent.name}` : `${v.name} added - Distributor Pending`,
    );
  } catch (e) {
    return fromThrown(e);
  }
}

/** The account a mobile already belongs to, so the form can offer to link it instead. */
export async function existingForPhone(
  phone: string,
): Promise<Result<{ id: string; name: string; city: string | null; kind: string; thirdParty: boolean } | null>> {
  try {
    await requireCapability("lead.work");
    const found = await phoneAlreadyOnTheBook(phone);
    if (!found) return ok(null);
    const [row] = await db
      .select({ thirdParty: customers.thirdParty })
      .from(customers)
      .where(eq(customers.id, found.id))
      .limit(1);
    return ok({ id: found.id, name: found.name, city: found.city, kind: found.kind, thirdParty: Boolean(row?.thirdParty) });
  } catch (e) {
    return fromThrown(e);
  }
}

/** The link dialog's search — every row says whether it may be linked. */
export async function searchLinkCandidates(parentId: string, query: string): Promise<Result<LinkCandidate[]>> {
  try {
    await requireCapability("customer.classify");
    return ok(await candidatesFor(parentId, query));
  } catch (e) {
    return fromThrown(e);
  }
}

const linkSchema = z.object({
  parentId: z.string().min(1),
  customerIds: z.array(z.string().min(1)).min(1, "Pick at least one customer.").max(200),
  note: z.string().trim().max(500).optional(),
});

/**
 * Link EXISTING customers under a parent customer. Nothing is created: each
 * account gains the third-party mark (if it lacked it) and one row in
 * `customer_distributors`. Its orders, bills, payments, seats and targets are
 * untouched — a third-party customer behaves like a direct one.
 *
 * Also the "Make third-party customer" on a direct customer's record: a list
 * of one.
 */
export async function linkCustomersAsThirdParty(
  input: z.input<typeof linkSchema>,
): Promise<Result<{ linked: number }>> {
  try {
    const parsed = linkSchema.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0].message, "validation");
    const { parentId, customerIds, note } = parsed.data;
    const ctx = await requireCapability("customer.classify");

    const parentProblem = await checkDistributors([parentId], customerIds);
    if (parentProblem) return err(parentProblem, "rule_violation");

    const clause = scopedToUsers(scopedUserIds(ctx.scope));
    if (clause) {
      const reachable = await db
        .select({ id: customers.id })
        .from(customers)
        .where(and(inArray(customers.id, customerIds), clause));
      if (reachable.length !== customerIds.length) return err("Some of those customers are not in your book.", "not_permitted");
    }

    /* The same rule the dialog drew, asked of the database rather than of the browser. */
    const rows = (await db.execute<LinkCandidate>(sql`
      select c.id, c.name, c.kind::text as kind, c.third_party as "thirdParty", c.status::text as status,
             exists (select 1 from customer_distributors x join customers xk on xk.id = x.customer_id
                      where x.distributor_customer_id = c.id and xk.third_party) as "isParent",
             exists (select 1 from customer_distributors x
                      where x.customer_id = c.id and x.distributor_customer_id = ${parentId}) as "underThisParent",
             null as "primaryParentName"
        from customers c where c.id in ${customerIds} and c.deleted_at is null
    `)) as unknown as LinkCandidate[];
    if (rows.length !== customerIds.length) return err("One of those customers no longer exists.", "not_found");
    for (const r of rows) {
      const refusal = linkRefusal(r, parentId);
      if (refusal) return err(`${r.name}: ${refusal}`, "rule_violation");
    }

    /* ONE DISTRIBUTOR PER SHOP: a shop that already has a different one is
       changed on its own record, not given a second. */
    const held = await db
      .select({ customerId: customerDistributors.customerId, distributorId: customerDistributors.distributorCustomerId })
      .from(customerDistributors)
      .where(inArray(customerDistributors.customerId, customerIds));
    const other = held.find((h) => h.distributorId !== parentId);
    if (other) {
      const name = rows.find((r) => r.id === other.customerId)?.name ?? "A shop";
      return err(`${name} already has a distributor. A shop has one - change it on its own record.`, "rule_violation");
    }

    await db.transaction(async (tx) => {
      for (const r of rows) {
        const [primary] = await tx
          .select({ id: customerDistributors.id })
          .from(customerDistributors)
          .where(and(eq(customerDistributors.customerId, r.id), eq(customerDistributors.isPrimary, true)))
          .limit(1);
        if (!r.thirdParty) {
          await tx
            .update(customers)
            .set({ thirdParty: true, updatedAt: new Date(), updatedById: ctx.user.id })
            .where(eq(customers.id, r.id));
        }
        await tx
          .insert(customerDistributors)
          .values({
            id: gen("cd"),
            customerId: r.id,
            distributorCustomerId: parentId,
            isPrimary: !primary,
            note: note || null,
            createdById: ctx.user.id,
            updatedById: ctx.user.id,
          })
          .onConflictDoNothing({ target: [customerDistributors.customerId, customerDistributors.distributorCustomerId] });
        await tx.insert(auditLog).values({
          id: gen("aud"),
          actorId: ctx.user.id,
          actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
          action: "customer.thirdParty.link",
          entityType: "customer",
          entityId: r.id,
          beforeState: { thirdParty: r.thirdParty } as never,
          afterState: { thirdParty: true, parentId, isPrimary: !primary, note: note ?? null } as never,
        });
      }
    });

    refresh(`/crm/third-parties/${parentId}`, ...customerIds.map((id) => `/crm/customers/${id}`));
    return ok({ linked: rows.length }, `${rows.length} customer${rows.length === 1 ? "" : "s"} linked. No new customer records.`);
  } catch (e) {
    return fromThrown(e);
  }
}

const moveSchema = z.object({
  moves: z
    .array(z.object({ customerId: z.string().min(1), parentId: z.string().min(1) }))
    .min(1, "Pick a parent customer for at least one.")
    .max(200),
});

/**
 * Third-party LEADS from before this section → third-party customers.
 *
 * The old New lead form saved a third-party shop as a lead on the third-party
 * ladder. Each becomes the customer it should have been: `kind = 'customer'`,
 * marked, under the parent named here. Its stage history stays (the funnel's
 * own record of what happened) — it simply stops being worked as a lead,
 * because every lead list reads `kind <> 'customer'` and the mark.
 */
export async function moveOlderThirdPartyLeads(
  input: z.input<typeof moveSchema>,
): Promise<Result<{ moved: number }>> {
  try {
    const parsed = moveSchema.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0].message, "validation");
    const { moves } = parsed.data;
    const ctx = await requireCapability("customer.classify");

    const ids = moves.map((m) => m.customerId);
    const leads = await db
      .select({ id: customers.id, name: customers.name, kind: customers.kind, salesType: customers.leadSalesType })
      .from(customers)
      .where(inArray(customers.id, ids));
    for (const m of moves) {
      const l = leads.find((x) => x.id === m.customerId);
      if (!l) return err("One of those leads no longer exists.", "not_found");
      if (l.kind !== "lead" || l.salesType !== "third_party") return err(`${l.name} is not a third-party lead.`, "rule_violation");
      const problem = await checkDistributors([m.parentId], [m.customerId]);
      if (problem) return err(`${l.name}: ${problem}`, "rule_violation");
    }

    const day = await today();
    await db.transaction(async (tx) => {
      for (const m of moves) {
        await tx
          .update(customers)
          .set({
            kind: "customer",
            thirdParty: true,
            customerSince: day,
            leadNextAction: null,
            leadNextActionDate: null,
            leadNextActionOwnerId: null,
            leadNextActionOutcome: null,
            updatedAt: new Date(),
            updatedById: ctx.user.id,
          })
          .where(eq(customers.id, m.customerId));
        /* One per shop: an arrangement already there is CHANGED, never added to. */
        const updated = await tx
          .update(customerDistributors)
          .set({ distributorCustomerId: m.parentId, isPrimary: true, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(customerDistributors.customerId, m.customerId))
          .returning({ id: customerDistributors.id });
        if (!updated.length) {
          await tx.insert(customerDistributors).values({
            id: gen("cd"),
            customerId: m.customerId,
            distributorCustomerId: m.parentId,
            isPrimary: true,
            note: "Moved from Lead Management",
            createdById: ctx.user.id,
            updatedById: ctx.user.id,
          });
        }
        await tx.insert(auditLog).values({
          id: gen("aud"),
          actorId: ctx.user.id,
          actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
          action: "customer.thirdParty.fromLead",
          entityType: "customer",
          entityId: m.customerId,
          beforeState: { kind: "lead", leadSalesType: "third_party" } as never,
          afterState: { kind: "customer", thirdParty: true, parentId: m.parentId } as never,
        });
      }
    });

    refresh();
    return ok({ moved: moves.length }, `${moves.length} moved to Third Parties — they have left the lead lists.`);
  } catch (e) {
    return fromThrown(e);
  }
}
