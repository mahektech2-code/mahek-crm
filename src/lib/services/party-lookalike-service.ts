import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers } from "@/db/schema";
import { resolveScope, scopedToUsers, scopedUserIds } from "../access-control";
import { findLookalikes, identifyingWords } from "../engines/party-match";
import { NOT_A_LEAD_SQL } from "../queries";

/* ---------------------------------------------------------------------------
 * WHICH PARTIES LOOK LIKE THIS ONE — the office's half of "Similar Party Names
 * Found". The rule is `engines/party-match.ts`, the SAME file the handset runs.
 * This only reads the candidates.
 *
 * TWO RULES THAT ARE NOT OPTIONAL:
 *  - A lead is compared with leads and a customer with customers, never across.
 *    `NOT_A_LEAD_SQL` is the one definition of the split, so what counts as a
 *    lead here cannot differ from what every list calls one.
 *  - Only what the person may already SEE is offered. A pop-up listing a shop
 *    out of their book would be a way to read it, and nobody could pick it.
 *
 * NOTHING HERE WRITES. The audit record of a confirmation is a separate
 * decision and is not made.
 * ------------------------------------------------------------------------- */

export type PartyLookalike = {
  id: string;
  name: string;
  city: string | null;
  districtState: string | null;
  address: string | null;
  /** Not drawn in the pop-up; carried so a caller that needs it need not ask again. */
  phone: string | null;
  isFirstPick: boolean;
};

const SCAN = 400;

/** The party picked, then the ones it could be mistaken for, closest first. */
export async function lookalikesOf(
  partyId: string,
  /** Where only a party we bill ourselves may be chosen — a distributor. */
  opts: {
    billedDirectly?: boolean;
    /** The ERP offers the whole book to whoever holds its order screen; the caller has checked that. */
    wholeBook?: boolean;
  } = {},
): Promise<{ parties: PartyLookalike[]; total: number }> {
  const scope = opts.wholeBook ? undefined : scopedToUsers(scopedUserIds((await resolveScope()).scope));

  const [picked] = await db
    .select({
      id: customers.id,
      name: customers.name,
      city: customers.city,
      isLead: sql<boolean>`(customers.kind = 'lead' and not customers.third_party)`,
    })
    .from(customers)
    .where(and(eq(customers.id, partyId), scope))
    .limit(1);
  if (!picked) return { parties: [], total: 0 };

  const words = identifyingWords(picked.name);
  if (!words.length) return { parties: [], total: 0 };
  // Long first words are scanned by their first three letters, so a one-letter
  // slip in the spelling ("Bhawani", "Bhavani") is still in the pool.
  const first = words[0];
  const like = `%${(first.length >= 6 ? first.slice(0, 3) : first).replace(/[\\%_]/g, (c) => "\\" + c)}%`;

  const district = sql<string | null>`(select p.name from places p where p.id = customers.resolved_district_id)`;
  const state = sql<string | null>`(select p.name from places p where p.id = customers.resolved_state_id)`;

  const pool = await db
    .select({
      id: customers.id,
      name: customers.name,
      city: customers.city,
      region: customers.region,
      area: customers.area,
      address: customers.address,
      phone: customers.phone,
      district,
      state,
    })
    .from(customers)
    .where(
      and(
        scope,
        sql`customers.name ilike ${like}`,
        picked.isLead ? sql`not (${NOT_A_LEAD_SQL})` : NOT_A_LEAD_SQL,
        sql`customers.status <> 'deactivated'`,
        opts.billedDirectly ? sql`not customers.third_party` : undefined,
      ),
    )
    .limit(SCAN);

  const { parties, total } = findLookalikes(picked, pool);
  if (!parties.length) return { parties: [], total: 0 };

  const draw = (r: (typeof pool)[number], isFirstPick: boolean): PartyLookalike => {
    const where = [r.district, r.state ?? r.region].filter(Boolean).join(", ");
    return {
      id: r.id,
      name: r.name,
      city: r.city,
      districtState: where || null,
      address: r.address || [r.area, r.city].filter(Boolean).join(", ") || null,
      phone: r.phone ?? null,
      isFirstPick,
    };
  };
  const self = pool.find((r) => r.id === picked.id);
  const head: PartyLookalike = self
    ? draw(self, true)
    : { id: picked.id, name: picked.name, city: picked.city, districtState: null, address: null, phone: null, isFirstPick: true };
  return { parties: [head, ...parties.map((r) => draw(r, false))], total };
}
