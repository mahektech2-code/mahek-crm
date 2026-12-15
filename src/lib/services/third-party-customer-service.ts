import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { customerScopeClause } from "@/lib/queries";
import { distributorOptions } from "@/lib/services/distributor-service";
import type { LinkCandidate } from "@/lib/third-party-customer-rules";

/* ---------------------------------------------------------------------------
 * THIRD PARTIES — the reads behind Customers › Third Parties.
 *
 * Every relationship here is a row of `customer_distributors`: the shop is
 * `customer_id`, the parent customer we bill is `distributor_customer_id`. No
 * table of its own, so the customer record's Delivery panel, the handset's
 * "who bills this shop" and this screen can never disagree about one pair.
 *
 * A THIRD-PARTY CUSTOMER here is `kind = 'customer'` and marked. The older
 * marked shops that are still `kind = 'lead'` underneath are listed too — they
 * are third parties somebody already recorded, and hiding them would make a
 * parent's list shorter than its own record's Delivery panel.
 *
 * Narrowed by the reader's scope like the Customers list: a parent is listed
 * where the reader can see the PARENT. What the screen offers to DO is a
 * capability question the actions answer.
 * ------------------------------------------------------------------------- */

export type ParentRow = {
  id: string;
  name: string;
  city: string | null;
  sales: string | null;
  thirdParties: number;
  lastName: string | null;
  lastLinkedAt: string | null;
};

export type ThirdPartyOverview = {
  parents: ParentRow[];
  totals: { parents: number; thirdParties: number; underTwo: number; seenNotLinked: number; olderLeads: number };
};

const scoped = async (): Promise<SQL> => (await customerScopeClause()) ?? sql`true`;

/** Parents with at least one third party, and the four figures above them. */
export async function thirdPartyOverview(query?: string): Promise<ThirdPartyOverview> {
  const scope = await scoped();
  const like = query?.trim() ? `%${query.trim().toLowerCase()}%` : null;
  const parents = (await db.execute<ParentRow>(sql`
    select customers.id, customers.name, customers.city,
           coalesce(u.name, customers.sales_person_name) as sales,
           count(cd.id)::int as "thirdParties",
           (array_agg(k.name order by cd.created_at desc))[1] as "lastName",
           to_char(max(cd.created_at) at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as "lastLinkedAt"
      from customers
      join customer_distributors cd on cd.distributor_customer_id = customers.id
      join customers k on k.id = cd.customer_id and k.third_party and k.deleted_at is null
      left join users u on u.id = customers.sales_am_id
     where customers.deleted_at is null
       and ${scope}
       ${like ? sql`and (lower(customers.name) like ${like} or lower(coalesce(customers.city, '')) like ${like})` : sql``}
     group by customers.id, u.name
     order by customers.name asc
  `)) as unknown as ParentRow[];

  const [t] = (await db.execute<{
    parents: number;
    tp: number;
    two: number;
    seen: number;
    older: number;
  }>(sql`
    select
      (select count(distinct cd.distributor_customer_id)::int
         from customer_distributors cd join customers k on k.id = cd.customer_id
        where k.third_party and k.deleted_at is null) as parents,
      (select count(*)::int from customers where third_party and deleted_at is null) as tp,
      (select count(*)::int from (
          select cd.customer_id from customer_distributors cd join customers k on k.id = cd.customer_id
           where k.third_party and k.deleted_at is null group by cd.customer_id having count(*) > 1) x) as two,
      (select count(*)::int from (
          select distinct o.customer_id, o.delivery_customer_id from orders o
            join customers p on p.id = o.customer_id and p.kind = 'customer' and not p.third_party
           where o.delivery_customer_id is not null
             and not exists (select 1 from customer_distributors cd
                              where cd.customer_id = o.delivery_customer_id
                                and cd.distributor_customer_id = o.customer_id)) y) as seen,
      (select count(*)::int from customers c
        where c.kind = 'lead' and c.lead_sales_type = 'third_party' and not c.third_party
          and c.deleted_at is null and c.lead_converted_at is null
          and coalesce(c.lead_stage::text, '') <> 'lost') as older
  `)) as unknown as Array<{ parents: number; tp: number; two: number; seen: number; older: number }>;

  return {
    parents,
    totals: {
      parents: Number(t?.parents ?? 0),
      thirdParties: Number(t?.tp ?? 0),
      underTwo: Number(t?.two ?? 0),
      seenNotLinked: Number(t?.seen ?? 0),
      olderLeads: Number(t?.older ?? 0),
    },
  };
}

/** Every customer that may be a parent — the picker's list, uncapped. */
export async function parentCustomerOptions(): Promise<Array<{ id: string; name: string; city: string | null }>> {
  return distributorOptions();
}

export type ParentDetail = {
  id: string;
  name: string;
  city: string | null;
  phone: string | null;
  sales: string | null;
  kind: string;
  thirdParty: boolean;
  status: string;
  outstanding: number;
  lastOrderDate: string | null;
};

export type ThirdPartyLink = {
  linkId: string;
  customerId: string;
  name: string;
  city: string | null;
  phone: string | null;
  kind: string;
  outstanding: number;
  isPrimary: boolean;
  note: string | null;
  linkedBy: string | null;
  linkedOn: string | null;
  otherParents: string[];
  /** May the reader open this customer's record? Out of their book, the row is listed but not a link. */
  canOpen: boolean;
  /** Whose book it is in — said where the reader cannot open it. */
  bookOf: string | null;
};

export type SeenNotLinked = { customerId: string; name: string; city: string | null; kind: string; thirdParty: boolean; orders: number; last: string | null };

/** A parent customer, everyone linked under it, and what the order sheet saw but nobody recorded. */
export async function parentDetail(parentId: string): Promise<{
  parent: ParentDetail;
  links: ThirdPartyLink[];
  seen: SeenNotLinked[];
} | null> {
  const scope = await scoped();
  const [parent] = (await db.execute<ParentDetail>(sql`
    select customers.id, customers.name, customers.city, customers.phone,
           coalesce(u.name, customers.sales_person_name) as sales,
           customers.kind::text as kind, customers.third_party as "thirdParty",
           customers.status::text as status, customers.outstanding,
           to_char(customers.last_order_date, 'YYYY-MM-DD') as "lastOrderDate"
      from customers left join users u on u.id = customers.sales_am_id
     where customers.id = ${parentId} and customers.deleted_at is null and ${scope}
  `)) as unknown as ParentDetail[];
  if (!parent) return null;

  const links = (await db.execute<ThirdPartyLink>(sql`
    select cd.id as "linkId", k.id as "customerId", k.name, k.city, k.phone,
           k.kind::text as kind, k.outstanding, cd.is_primary as "isPrimary", cd.note,
           cu.name as "linkedBy",
           coalesce(ku.name, ko.name) as "bookOf",
           to_char(cd.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as "linkedOn",
           coalesce((select array_agg(op.name order by op.name)
                       from customer_distributors o join customers op on op.id = o.distributor_customer_id
                      where o.customer_id = k.id and o.distributor_customer_id <> ${parentId}), '{}') as "otherParents"
      from customer_distributors cd
      join customers k on k.id = cd.customer_id and k.third_party and k.deleted_at is null
      left join users cu on cu.id = cd.created_by_id
      left join users ku on ku.id = k.sales_am_id
      left join users ko on ko.id = k.owner_id
     where cd.distributor_customer_id = ${parentId}
     order by k.name asc
  `)) as unknown as ThirdPartyLink[];

  /* The same scope the record page asks, so a row is a link exactly where the record would open. */
  const ids = links.map((l) => l.customerId);
  const open = new Set(
    ids.length
      ? ((await db.execute<{ id: string }>(sql`
          select customers.id from customers where customers.id in ${ids} and ${scope}
        `)) as unknown as Array<{ id: string }>).map((r) => r.id)
      : [],
  );

  const seen = (await db.execute<SeenNotLinked>(sql`
    select k.id as "customerId", k.name, k.city, k.kind::text as kind, k.third_party as "thirdParty",
           count(*)::int as orders,
           to_char(max(o.ordered_at) at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as last
      from orders o join customers k on k.id = o.delivery_customer_id
     where o.customer_id = ${parentId}
       and k.deleted_at is null
       and not exists (select 1 from customer_distributors cd
                        where cd.customer_id = k.id and cd.distributor_customer_id = ${parentId})
     group by k.id
     order by count(*) desc, k.name asc
     limit 50
  `)) as unknown as SeenNotLinked[];

  return {
    parent: { ...parent, outstanding: Number(parent.outstanding ?? 0) },
    links: links.map((l) => ({
      ...l,
      outstanding: Number(l.outstanding ?? 0),
      otherParents: l.otherParents ?? [],
      canOpen: open.has(l.customerId),
    })),
    seen,
  };
}

/**
 * Existing customers the link dialog can offer, searched by name, town or the
 * last digits of a phone — every row says whether it may be linked and why not.
 * Leads come back too, so the dialog can say why they are not offered.
 */
export async function linkCandidates(parentId: string, query: string): Promise<LinkCandidate[]> {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const like = `%${q}%`;
  const digits = q.replace(/\D/g, "");
  return (await db.execute<LinkCandidate>(sql`
    select c.id, c.name, c.kind::text as kind, c.third_party as "thirdParty", c.status::text as status,
           exists (select 1 from customer_distributors x join customers xk on xk.id = x.customer_id
                    where x.distributor_customer_id = c.id and xk.third_party) as "isParent",
           exists (select 1 from customer_distributors x
                    where x.customer_id = c.id and x.distributor_customer_id = ${parentId}) as "underThisParent",
           (select p.name from customer_distributors x join customers p on p.id = x.distributor_customer_id
             where x.customer_id = c.id and x.is_primary limit 1) as "primaryParentName",
           c.city, c.phone
      from customers c
     where c.deleted_at is null and c.id <> ${parentId}
       and (lower(c.name) like ${like} or lower(coalesce(c.city, '')) like ${like}
            ${digits.length >= 4 ? sql`or regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like ${`%${digits}%`}` : sql``})
     order by (c.kind = 'customer') desc, c.name asc
     limit 30
  `)) as unknown as LinkCandidate[];
}

export type OlderThirdPartyLead = {
  id: string;
  name: string;
  city: string | null;
  phone: string | null;
  stage: string | null;
  raisedOn: string | null;
  owner: string | null;
  namedParentId: string | null;
  namedParentName: string | null;
};

/** Third-party LEADS raised before this section existed — the review list. */
export async function olderThirdPartyLeads(): Promise<OlderThirdPartyLead[]> {
  return (await db.execute<OlderThirdPartyLead>(sql`
    select c.id, c.name, c.city, c.phone, c.lead_stage::text as stage,
           to_char(c.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as "raisedOn",
           u.name as owner,
           p.id as "namedParentId", p.name as "namedParentName"
      from customers c
      left join users u on u.id = c.owner_id
      left join lateral (
        select pc.id, pc.name from customer_distributors cd
          join customers pc on pc.id = cd.distributor_customer_id
         where cd.customer_id = c.id
         order by cd.is_primary desc, cd.created_at asc limit 1
      ) p on true
     where c.kind = 'lead' and c.lead_sales_type = 'third_party' and not c.third_party
       and c.deleted_at is null and c.lead_converted_at is null
       and coalesce(c.lead_stage::text, '') <> 'lost'
     order by c.created_at asc
     limit 500
  `)) as unknown as OlderThirdPartyLead[];
}
