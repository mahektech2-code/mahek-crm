import { and, asc, desc, eq, ilike, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { customers, places, users, type mbosLeadStageEnum } from "@/db/schema";
import { leadOrCustomerSql } from "@/lib/lead-identity";
import { likePattern, searchTerms, type PromoFeedQuery, type PromoFilters } from "@/lib/promo-feed";

/* ---------------------------------------------------------------------------
 * The SQL pieces of the Promotional App feed, built WITHOUT touching a
 * database connection so they can be tested by rendering them. This file only
 * builds read expressions (filters, ordering, joins' aliases): the one file
 * that runs them is `services/promo-feed-service.ts`.
 *
 * Every value a caller sends reaches the database as a bound parameter,
 * never as part of the SQL text.
 * ------------------------------------------------------------------------- */

export const promoOwner = alias(users, "promo_owner");
export const promoAccountManager = alias(users, "promo_am");
export const promoSalesManager = alias(users, "promo_sm");
export const promoState = alias(places, "promo_state");
export const promoDistrict = alias(places, "promo_district");

type LeadStage = (typeof mbosLeadStageEnum.enumValues)[number];

/**
 * LEAD OR CUSTOMER, AS THE SHOP IS WORKED — the ONE rule (`leadOrCustomerSql`),
 * not `kind`. A third-party shop is `kind = 'lead'` underneath, and reading the
 * column alone listed it among the leads, offered it a lead stage and, once
 * lost, released its number for a lost-lead WhatsApp promotion: a shop a
 * distributor bills being re-prospected by message.
 */
export const PROMO_KIND = leadOrCustomerSql("customers");
const isPromoKind = (k: "lead" | "customer") => sql`${PROMO_KIND} = ${k}`;

/** Who a record is shown as belonging to: a lead's owner; a customer's account manager, else whoever first found it. */
export const DISPLAY_OWNER_ID = sql`case when ${customers.kind} = 'lead' then ${customers.ownerId} else coalesce(${customers.salesAmId}, ${customers.ownerId}) end`;
export const COUNT = sql<number>`count(*)::int`;

/** The WHERE for a set of filters. Pure: building it touches no database, so it can be tested by rendering it. */
export function promoWhere(f: PromoFilters): SQL | undefined {
  const parts: (SQL | undefined)[] = [
    // anything in the trash is left out of every list, count and facet, as in every CRM screen. Only a lead can be
    // trashed (lead-trash-service refuses an account that has been billed: it is deactivated instead), and a
    // deactivated customer is NOT trash: it stays listed with its status.
    isNull(customers.deletedAt),
    f.kind ? isPromoKind(f.kind) : undefined,
    // The scope decides which leads are offered, and it is always explicit on the request (the default is `active`).
    //  - active: an archived or lost lead is never offered, to a list, a count, a facet or a lookup by id. A customer is
    //    not subject to it (an inactive or deactivated customer stays listed, with its status); only a lead is archived or lost.
    //  - lost: ONLY leads whose stage is lost, and never one that is archived (the trash is excluded above). No customer.
    f.scope === "lost"
      ? and(isPromoKind("lead"), eq(customers.leadArchived, false), eq(customers.leadStage, "lost"))
      : or(isPromoKind("customer"), and(eq(customers.leadArchived, false), or(isNull(customers.leadStage), ne(customers.leadStage, "lost")))),
    f.state ? eq(customers.resolvedStateId, f.state) : undefined,
    f.district ? eq(customers.resolvedDistrictId, f.district) : undefined,
    f.city ? sql`lower(${customers.city}) = lower(${f.city})` : undefined,
    f.owner ? sql`${DISPLAY_OWNER_ID} = ${f.owner}` : undefined,
    f.salesManager ? eq(customers.salesManagerId, f.salesManager) : undefined,
    f.stage ? and(isPromoKind("lead"), eq(customers.leadStage, f.stage as LeadStage)) : undefined,
    f.status ? and(isPromoKind("customer"), eq(customers.status, f.status)) : undefined,
  ];
  if (f.q) {
    // every word must match somewhere; the words are LIKE-escaped and bound, never part of the SQL text
    for (const term of searchTerms(f.q)) {
      const pattern = likePattern(term);
      parts.push(
        or(
          ilike(customers.name, pattern),
          ilike(customers.companyName, pattern),
          ilike(customers.contactPerson, pattern),
          ilike(customers.city, pattern),
          ilike(promoState.name, pattern),
          ilike(promoDistrict.name, pattern),
        ),
      );
    }
  }
  return and(...parts);
}

/** The ORDER BY for a sort: always ends on the id, so the order is total and a page never overlaps the next. */
export function promoOrderBy(sort: PromoFeedQuery["sort"]): SQL[] {
  switch (sort) {
    case "created_asc":
      return [asc(customers.createdAt), asc(customers.id)];
    case "name_asc":
      return [asc(sql`lower(${customers.name})`), asc(customers.id)];
    case "name_desc":
      return [desc(sql`lower(${customers.name})`), desc(customers.id)];
    default:
      return [desc(customers.createdAt), desc(customers.id)];
  }
}

/**
 * The WHERE for one lost lead's WhatsApp target: the LOST scope (a lead in stage lost that is not archived and not trashed; no customer)
 * and the id. Built here, with the other eligibility rules, so it can be tested by rendering it. It selects no column itself.
 */
export function promoWhatsappTargetWhere(id: string): SQL | undefined {
  return and(promoWhere({ scope: "lost", kind: "lead", q: null, state: null, district: null, city: null, owner: null, salesManager: null, stage: null, status: null }), eq(customers.id, id));
}
