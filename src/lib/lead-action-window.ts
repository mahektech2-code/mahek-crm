/* ---------------------------------------------------------------------------
 * §24 — WHAT MAKES A NEXT ACTION DUE, AND WHAT MAKES ONE LATE.
 *
 * Two date windows, and they were written inside `lead-actions-service.ts`
 * because for a long time that file was the only thing that asked. It is not
 * any more: the summary strip above the leads list counts the same two
 * populations and offers a view of each, and a strip whose figures were
 * derived beside the screens they open is exactly the drift this codebase
 * argues against everywhere else — the tile says eleven, the screen lists
 * nine, and nothing on either says which is wrong.
 *
 * So the windows live here and both readers take them. Extracted rather than
 * copied: the park half of each is the kind of rule that gets added to one
 * copy and not the other, and it is invisible when it happens, because both
 * screens look right on their own.
 *
 * It imports drizzle and the ladder and nothing else — no database, no
 * `server-only` — so it sits below both services and neither has to import
 * the other. Two services that import each other to share one clause is a
 * cycle waiting for the day somebody adds a top-level read.
 *
 * `day` is the business date the CALLER already resolved. Never `now()` in
 * the statement: the working day is Asia/Kolkata and a bare cast reads in the
 * session's zone, which on a server running in GMT puts a Monday promise on
 * Sunday. Every comparison below is date-to-date, so there is no midnight to
 * name — the moment one of these columns becomes a timestamp,
 * `::timestamp at time zone 'Asia/Kolkata'` is the spelling, and the grep
 * tests will say so before anybody deploys it.
 * ------------------------------------------------------------------------- */

import { sql, type SQL } from "drizzle-orm";

import { TERMINAL_STAGES } from "./engines/lead-ladder";

/**
 * The rungs that are still the funnel's work, built from the engine rather
 * than typed out — a fifth terminal rung has to leave every queue in the
 * product on the same day, and a hand-typed list leaves exactly one behind.
 *
 * `::text` on the left rather than four enum literals on the right: the
 * parameters go down untyped, and comparing an enum against an untyped
 * parameter is a resolution Postgres usually gets right and is not obliged to.
 * The cast costs nothing here — it is a comparison, not a date.
 */
export const STILL_WORKING: SQL = sql`
  -- lead-identity-ok: a building block; every list that uses it adds convertedOff or notConverted
  c.lead_stage is not null
    and c.lead_archived = false
    and c.deleted_at is null
    and c.lead_stage::text not in (${sql.join(
      TERMINAL_STAGES.map((s) => sql`${s}`),
      sql`, `,
    )})
`;

/**
 * A LEAD THAT HAS BECOME A CUSTOMER IS NO LONGER ON A LEADS LIST.
 *
 * Mahek's own rule, and a reversal: the lists used to show anything that had
 * ever been a lead, on the reasoning that the won band is the one a manager
 * most wants to see. The office's answer is that a converted shop is worked
 * as a customer from then on, and a Leads list still carrying it — badge or
 * no badge — is a list of work that is not lead work. The FUNNEL and the
 * reports still count it, which is where "how were leads won" is asked; the
 * Handovers view still lists it, because a handover exists only once a lead
 * has converted.
 *
 * Converted is any of four facts, because there is more than one way to stop
 * being a lead: the ledger calling the account a customer (`kind`, which an
 * order flips — including the first-order conversions made before the rule
 * moved to the second), a conversion stamped by an order (`lead_converted_at`),
 * a ladder that ended on a winning rung (every terminal one except `lost`,
 * from the engine rather than typed out), and a shop marked as one somebody
 * else bills — a third-party shop is a customer, which is also why the
 * handset's leads channel stopped sending them. The handset applies the same
 * four in `releaseConvertedLeads`, so a phone and a desk agree.
 *
 * A FUNCTION OF THE ALIAS, because the calling desk reads `customers` bare.
 * Parenthesised, because it is spliced after an `and`.
 */
export function notConverted(alias = "c"): SQL {
  const t = sql.raw(alias);
  return sql`(${t}.kind <> 'customer'
    and ${t}.lead_converted_at is null
    and not ${t}.third_party
    and ${t}.lead_stage::text not in (${sql.join(
      TERMINAL_STAGES.filter((s) => s !== "lost").map((s) => sql`${s}`),
      sql`, `,
    )}))`;
}

/**
 * AN OPEN LEAD — the ONE predicate every lead worklist, count and queue reads.
 *
 * Still on the funnel (`STILL_WORKING`: a stage, not archived, not deleted, not
 * on a terminal rung) AND not converted (`notConverted`: not invoiced, no
 * conversion stamp, not a third-party shop, not on a winning rung). Before this
 * existed the console, the qualify desk, the dashboard, the commercial desks,
 * the Sales Manager pipeline and the founder's command centre each kept their
 * own copy of the first half and none of the second, so a third-party shop or
 * an invoiced account at `second_order` was counted as an open lead on six
 * screens and listed on none of Lead Management's — two answers to "how many
 * open leads", both believable.
 *
 * A function of the alias, like `notConverted`, because some readers select
 * from `customers` bare. Parenthesised, because it is spliced after a `where`
 * or an `and`.
 */
export function openLead(alias = "c"): SQL {
  const t = sql.raw(alias);
  return sql`(${t}.lead_stage is not null
    and ${t}.lead_archived = false
    and ${t}.deleted_at is null
    and ${t}.lead_stage::text not in (${sql.join(
      TERMINAL_STAGES.map((s) => sql`${s}`),
      sql`, `,
    )})
    and ${notConverted(alias)})`;
}

/** `openLead()` on the conventional `c` alias. */
export const OPEN_LEAD: SQL = openLead();

/**
 * EVER WORKED AS A LEAD — the funnel's population, which is wider than an open
 * lead and narrower than "has a stage".
 *
 * The funnel, the nurture schedule and the lead record keep a won lead: how a
 * lead was won is the question they exist to answer. What they must NOT keep
 * is a third-party shop. Most of those were leads before they were marked and
 * kept their stage, deliberately, so lifting the mark resumes the ladder — but
 * while marked the shop is a customer somebody else bills, listed on
 * Customers, and a reader that asked only `lead_stage is not null` drew the
 * same shop as a lead as well: one shop, two identities, on 155 rows of the
 * real book. Every reader that wants "has been a lead" asks this instead.
 */
export function everALead(alias = "c"): SQL {
  const t = sql.raw(alias);
  return sql`(${t}.lead_stage is not null and not ${t}.third_party)`;
}

/**
 * The same, for a list read through a VIEW: the one view that exists to show
 * converted leads is Handovers, and it keeps them.
 */
export function convertedOff(view: string | undefined): SQL {
  return view === "handover" ? sql`` : sql`and ${notConverted()}`;
}

/**
 * A park read back — the other half of "owed", and the reason neither window
 * is one column.
 *
 * `on_hold` is a live prospect somebody deliberately stopped working until a
 * day they named, so the day arriving is as much a thing owed as a promise
 * falling due. The comparison is passed in because the two windows differ only
 * in it, and writing the park out twice is how the two come to disagree about
 * which day a hold comes back.
 */
function parkComesBack(cmp: SQL): SQL {
  return sql`(c.lead_stage = 'on_hold' and c.lead_hold_resume_date ${cmp})`;
}

/** What is owed TODAY. */
export function dueTodayWindow(day: string): SQL {
  return sql`(
    c.lead_next_action_date = ${day}::date
    or ${parkComesBack(sql`= ${day}::date`)}
  )`;
}

/**
 * Past its day. And it USED TO SAY "with nobody having said anything since",
 * which read the column backwards and emptied the screen of its own subject.
 *
 * The clause was `and c.lead_next_action_outcome is null`, on the reading that
 * a lead whose answer has been written down has been worked whatever its date
 * says. That would be sound if the column held what HAPPENED. It holds §24's
 * fourth answer — "what that person is expected to come back with" — written
 * in the same breath as the action and the day. The record's own band renders
 * it as "Expected back: …", the handset's sheet asks for it under "What you
 * expect to come back with", and `advanceLeadStage` REFUSES a move without it.
 *
 * So the clause excluded every lead that followed the rule, and admitted only
 * the ones missing an answer §24 demands. A lead planned carefully and then
 * forgotten was the one thing this screen could not show, which is precisely
 * the lead it exists for. Nothing anywhere records whether the call was made,
 * so there is no second half to this sentence to write: the day has gone, and
 * that is the whole of it.
 *
 * The park half is unchanged and needed no such clause in the first place —
 * what was promised there was not a call, it was that somebody would look
 * again, so the day arriving is the whole event.
 */
export function overdueWindow(day: string): SQL {
  return sql`(
    c.lead_next_action_date < ${day}::date
    or ${parkComesBack(sql`< ${day}::date`)}
  )`;
}

/**
 * §24's exception, as a window: an active lead with nothing owed by anybody.
 *
 * Two shapes, one population, because "what is nobody working" means both. NO
 * PLAN AT ALL — no action, no day or nobody named — and a plan whose day has
 * gone with no answer written beside it. It is spelled here, beside the two
 * windows it is the complement of, so the Lead Management list's `unworked`
 * view and the screen that has always listed these (`leadsWithoutNextAction`)
 * read ONE definition: a count on one and a list on the other that disagreed
 * about it is the exact failure the views exist to rule out.
 */
export function unworkedWindow(day: string): SQL {
  return sql`(
    c.lead_next_action is null
    or c.lead_next_action_date is null
    or c.lead_next_action_owner_id is null
    or (c.lead_next_action_date < ${day}::date and c.lead_next_action_outcome is null)
  )`;
}
