import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { sharedNameLabels } from "./engines/party-key";

/** The order form's fields that name a party. */
export const PARTY_FIELDS = ["billing", "delivery"];

/**
 * The parties whose name another offerable record also carries, as id → label.
 * Offerable is what the order form can list: an account we invoice, a
 * third-party shop, or anything with an ERP profile.
 */
export async function sharedPartyLabels(): Promise<Map<string, string>> {
  const rows = (await db.execute(sql`
    with offered as (
      select c.id, c.name, c.city from customers c
       where c.kind = 'customer' or c.third_party
          or exists (select 1 from erp_customer_profiles p where p.customer_id = c.id)
    )
    select id, name, city from offered
     where name in (select name from offered group by name having count(*) > 1)
  `)) as unknown as { id: string; name: string; city: string | null }[];
  return sharedNameLabels(rows);
}

export function idOfLabel(labels: Map<string, string>, label: string): string | null {
  for (const [id, l] of labels) if (l === label) return id;
  return null;
}
