import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { requireCapability } from "../access-control";
import { decisionLine } from "./accounts-home-service";

/* ---------------------------------------------------------------------------
 * The audit log, for the desk that produces most of it.
 *
 * Every approve, decline, confirm, reject, record and credit note already
 * writes a row; nothing ever showed them. A decision nobody can look up later
 * is a decision nobody can be asked about, which is the opposite of why the
 * table exists.
 *
 * Read-only by construction — there is no update or delete path in this file,
 * and there is not meant to be one.
 * ------------------------------------------------------------------------- */

/** The actions this desk is answerable for. Anything else belongs elsewhere. */
const ACCOUNTS_ACTIONS = [
  "order.approve",
  "order.decline",
  "payment.record",
  "payment.confirm",
  "payment.reject",
  "payment.apply_on_account",
  // Every OTHER thing accounts do to a receipt after recording it. Leaving
  // these out did not make them quiet, it made them invisible: the log showed
  // "Recorded ₹8,000 as confirmed" and then said nothing when that same ₹8,000
  // was reversed, which reads as money still on the account. A log that shows
  // half of a pair of decisions is worse than one that shows neither, because
  // the half it shows is believed.
  "payment.hold",
  "payment.reverse",
  "payment.reallocate",
  "creditnote.raise",
  "creditnote.issue",
  "creditnote.refuse",
  // Changing who an account answers to is an accounts decision, so it belongs
  // in the log accounts read. Leaving it out would have meant the one screen
  // reviewing accounts' own actions was silent about a whole category of them.
  "customer.reassign",
] as const;

export type AuditRow = {
  id: string;
  at: Date;
  actorName: string | null;
  action: string;
  /** The sentence, built from the stored state rather than from the action. */
  what: string;
  /** What it happened to, named the way a person would name it. */
  on: string;
  entityType: string;
  entityId: string | null;
  kind:
    | "approve"
    | "decline"
    | "confirm"
    | "reject"
    | "record"
    | "issue"
    | "refuse"
    /* Its own word, for the same reason the receipt status is its own status:
     * reversed money COUNTED and then stopped counting, which is a different
     * thing to tell somebody than money that never arrived. */
    | "reverse"
    | "hold";
};

const KIND: Record<string, AuditRow["kind"]> = {
  "order.approve": "approve",
  "order.decline": "decline",
  "payment.confirm": "confirm",
  "payment.reject": "reject",
  "payment.record": "record",
  "payment.apply_on_account": "record",
  "creditnote.raise": "record",
  "creditnote.issue": "issue",
  "creditnote.refuse": "refuse",
  "customer.reassign": "record",
  "payment.reverse": "reverse",
  "payment.hold": "hold",
  "payment.reallocate": "record",
};

/**
 * How many rows one read of this log may carry.
 *
 * Named rather than typed into the signature because the SCREEN has to say
 * what it is a slice of, and a screen that spelled the number out again would
 * be a second answer to "how much did we load" — the half that drifts is
 * always the half somebody reads.
 */
export const ACCOUNTS_AUDIT_LIMIT = 500;

/** The one spelling of "the actions this desk is answerable for", in SQL. */
const ACTIONS_SQL = sql.raw(`(${ACCOUNTS_ACTIONS.map((x) => `'${x}'`).join(",")})`);

/**
 * How many rows there are, as opposed to how many we fetched.
 *
 * `count(*)` over the same filter the list runs, because a cap presented as a
 * total is worse than a cap: on a log of fifty thousand decisions the pager was
 * saying "of 500" with a straight face, on the one screen whose entire value is
 * being complete. It is the same discipline `customerTimelineCounts` keeps for
 * the customer record — the count comes from SQL, never from `rows.length`.
 */
export async function accountsAuditCount(): Promise<number> {
  await requireCapability("payment.record");

  const [row] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from audit_log a where a.action in ${ACTIONS_SQL}
  `);

  return Number(row?.n ?? 0);
}

export async function accountsAudit(limit = ACCOUNTS_AUDIT_LIMIT): Promise<AuditRow[]> {
  await requireCapability("payment.record");

  const rows = await db.execute<{
    id: string;
    at: Date;
    actor: string | null;
    action: string;
    entity_type: string;
    entity_id: string | null;
    after: Record<string, unknown> | null;
    subject: string | null;
  }>(sql`
    select a.id, a.at, u.name as actor, a.action, a.entity_type, a.entity_id,
           a.after_state as after,
           coalesce(oc.name, rc.name, cc.name, bc.name) as subject
      from audit_log a
      left join users u on u.id = a.actor_id
      left join orders o on a.entity_type = 'order' and o.id = a.entity_id
      left join customers oc on oc.id = o.customer_id
      left join payment_receipts r on a.entity_type = 'payment_receipt' and r.id = a.entity_id
      left join customers rc on rc.id = r.customer_id
      left join complaints cm on a.entity_type = 'complaint' and cm.id = a.entity_id
      left join customers cc on cc.id = cm.customer_id
      left join bills b on a.entity_type = 'bill' and b.id = a.entity_id
      left join customers bc on bc.id = b.customer_id
     where a.action in ${ACTIONS_SQL}
     order by a.at desc
     limit ${limit}
  `);

  return rows.map((r) => ({
    id: r.id,
    at: new Date(r.at),
    actorName: r.actor,
    action: r.action,
    what:
      r.action === "payment.apply_on_account"
        ? applyLine(r.after)
        : decisionLine(r.action, r.after),
    on: r.subject ?? "—",
    entityType: r.entity_type,
    entityId: r.entity_id,
    kind: KIND[r.action] ?? "record",
  }));
}

function applyLine(after: Record<string, unknown> | null): string {
  const paise = Number(after?.amount ?? 0);
  const rupees = `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
  return `Applied ${rupees} from on account to ${String(after?.billNo ?? "a bill")}`;
}
