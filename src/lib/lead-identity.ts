/* ---------------------------------------------------------------------------
 * IS THIS SHOP A LEAD — the one answer for a screen that labels a row, as
 * opposed to a worklist that lists open leads (`openLead` does that).
 *
 * A shop has ONE identity: Lead, Direct customer or Third-party customer. A
 * third-party shop is `kind = 'lead'` underneath — we have never invoiced it,
 * its distributor has — so `kind` alone tagged it "lead" in search, pickers,
 * promotions and the call panel while every lead list had already let it go.
 * The rule is `notConverted` and nothing here restates it; this only adds the
 * two things a LABEL needs that a worklist does not:
 *
 *  - `kind = 'lead'` in front, because `notConverted` answers "not converted",
 *    and a direct customer never on the ladder is not a lead either.
 *  - `is not false`, because `notConverted` compares `lead_stage` against the
 *    winning rungs and a lead with no rung yet compares null. A worklist
 *    already requires a stage; a label must not drop the row to "customer".
 *
 * Pure SQL text over an alias, like `notConverted`, so it splices into a
 * drizzle select (`"customers"`) or a raw statement (`"c"`) alike.
 * ------------------------------------------------------------------------- */

import { sql, type SQL } from "drizzle-orm";

import { everALead, notConverted } from "./lead-action-window";

/** True while the shop is worked as a lead, by the ONE rule. */
export function isLeadSql(alias = "c"): SQL<boolean> {
  const t = sql.raw(alias);
  return sql<boolean>`(${t}.kind = 'lead' and ${notConverted(alias)} is not false)`;
}

/** `'lead'` or `'customer'` — `kind` as the shop is WORKED, for a row that carries one word. */
export function leadOrCustomerSql(alias = "c"): SQL<"lead" | "customer"> {
  return sql<"lead" | "customer">`(case when ${isLeadSql(alias)} then 'lead' else 'customer' end)`;
}

/**
 * RAISED AS A LEAD — the cohort the funnel, the sources list and the "leads
 * generated" figures count. It was `kind = 'lead' or lead_stage is not null`:
 * the stage keeps a won lead (now a customer row) in the history it belongs
 * to, and the kind keeps the pre-funnel leads that carry no rung. Both halves
 * let a third-party shop in, which then counted as an OPEN lead in the funnel
 * while every lead list had let it go. `everALead` is the stage half without
 * the mark; the kind half gets the same exclusion here.
 */
export function raisedAsLead(alias = "c"): SQL<boolean> {
  const t = sql.raw(alias);
  return sql<boolean>`((${t}.kind = 'lead' and not ${t}.third_party) or ${everALead(alias)})`;
}
