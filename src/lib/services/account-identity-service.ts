import "server-only";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers } from "@/db/schema";
import { TERMINAL_STAGES } from "../engines/lead-ladder";
import { conversionColumns, recordConversion } from "./lead-conversion-service";

/* ---------------------------------------------------------------------------
 * ONE SHOP, ONE IDENTITY — checked every night rather than once.
 *
 * A shop is a Lead, a Direct customer or a Third-party customer, and the
 * screens decide which from two columns: `kind` and the `third_party` mark
 * (`lib/account-types.ts`), with `notConverted` / `everALead` in
 * `lead-action-window.ts` the lead side and `NOT_A_LEAD_SQL` the customer
 * side. Those agree only while the row agrees with itself, so this asks the
 * row. On the real book (Dec 2026) 155 third-party shops were drawn as leads
 * by readers that asked `lead_stage is not null` alone; the readers are fixed
 * and `lead-identity-readers.test.ts` keeps them fixed. What is left is data
 * that no reader can classify, and it is of two sorts:
 *
 *   REPAIRED, because there is only one right answer. `kind = 'lead'` with
 *   `lead_converted_at` set is a conversion that half-saved — nothing in
 *   MahekOne turns a customer back into a lead, and the stamp is only ever
 *   written beside `kind = 'customer'`. Such a row is on NO list: the Leads
 *   lists drop it (it is converted) and Customers drops it (it is a lead). It
 *   is finished through the one conversion writer, with its audit and
 *   timeline rows, dated from the stamp.
 *
 *   REPORTED, because a person has to decide:
 *   - a third-party CUSTOMER with no parent customer recorded — since Dec
 *     2026 a third-party customer is `kind = 'customer'` with the mark AND a
 *     parent in `customer_distributors`, written together, so one without a
 *     parent was half-written or had its last parent removed by hand. (A
 *     customer carrying the mark is no longer a finding: it is the model.);
 *   - a lead on a winning rung that never converted — on no list either, and
 *     "did they actually buy" is not a thing to guess;
 *   - a lead and a customer that share a phone number — one shop written down
 *     twice, or two shops behind one number (a distributor's, an owner's).
 *     `trash-lead-twins` handles the same-NAME half by hand, on purpose.
 *
 * The report is the job's detail, so Admin → Jobs shows it every morning.
 * ------------------------------------------------------------------------- */

const WINNING = TERMINAL_STAGES.filter((s) => s !== "lost");

export type IdentityRow = { id: string; name: string; city: string | null };
export type PhoneTwin = {
  phone: string;
  lead: IdentityRow;
  customer: IdentityRow;
};

export type SharedNumber = { phone: string; shops: number };

/** More shops than this on one number is an office line, not a twin. */
const SHARED_NUMBER_SHOPS = 4;

export type IdentityReport = {
  dryRun: boolean;
  /** Half-saved conversions found; finished unless a dry run. */
  halfConverted: IdentityRow[];
  repaired: number;
  /** Third-party customers (kind = 'customer') with nobody recorded as billing them. */
  thirdPartyWithoutParent: IdentityRow[];
  wonNeverConverted: IdentityRow[];
  /** Numbers on so many shops they are an office line or a placeholder. */
  sharedNumbers: SharedNumber[];
  phoneTwins: PhoneTwin[];
};

export async function checkAccountIdentity({
  dryRun = false,
}: { dryRun?: boolean } = {}): Promise<IdentityReport> {
  const halfConverted = await db
    .select({
      id: customers.id,
      name: customers.name,
      city: customers.city,
      ownerId: customers.ownerId,
      salesAmId: customers.salesAmId,
      leadSource: customers.leadSource,
      leadStage: customers.leadStage,
      leadSalesType: customers.leadSalesType,
      convertedOn: sql<string>`to_char(${customers.leadConvertedAt} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`,
    })
    .from(customers)
    .where(
      and(
        eq(customers.kind, "lead"),
        isNotNull(customers.leadConvertedAt),
        isNull(customers.deletedAt),
        /* A permanently Dead lead is locked by a trigger; it is reported, not written. */
        isNull(customers.leadDeadAt),
      ),
    );

  let repaired = 0;
  if (!dryRun) {
    for (const row of halfConverted) {
      const lead = {
        id: row.id,
        kind: "lead" as const,
        ownerId: row.ownerId,
        salesAmId: row.salesAmId,
        leadSource: row.leadSource,
        leadStage: row.leadStage,
        salesType: row.leadSalesType,
      };
      const done = await db.transaction(async (tx) => {
        const columns = conversionColumns(lead, row.convertedOn);
        const changed = await tx
          .update(customers)
          /* The stamp is the one true fact here, so it is kept, not re-dated to tonight. */
          .set({ ...columns, leadConvertedAt: sql`${customers.leadConvertedAt}`, updatedAt: new Date() })
          /* Guarded on the kind, so a conversion landing in between wins. */
          .where(and(eq(customers.id, row.id), eq(customers.kind, "lead")))
          .returning({ id: customers.id });
        if (!changed.length) return false;
        await recordConversion(tx, lead, null, columns.salesAmId ?? null, "identity-check: half-saved conversion");
        return true;
      });
      if (done) repaired += 1;
    }
  }

  const thirdPartyWithoutParent = await db
    .select({ id: customers.id, name: customers.name, city: customers.city })
    .from(customers)
    .where(
      and(
        eq(customers.kind, "customer"),
        eq(customers.thirdParty, true),
        isNull(customers.deletedAt),
        sql`not exists (select 1 from customer_distributors cd where cd.customer_id = ${customers.id})`,
      ),
    );

  const wonNeverConverted = await db
    .select({ id: customers.id, name: customers.name, city: customers.city })
    .from(customers)
    .where(
      and(
        eq(customers.kind, "lead"),
        eq(customers.thirdParty, false),
        isNull(customers.leadConvertedAt),
        isNull(customers.deletedAt),
        inArray(sql`${customers.leadStage}::text`, WINNING as unknown as string[]),
      ),
    );

  /* Last ten digits, so "+91 98200 11001" and "9820011001" are one number.
     Deactivated rows are left out: a closed account sharing a number with a
     new lead is history, not a second identity.

     A number on MORE than a handful of shops is not a twin, it is an office
     line or a placeholder somebody typed when the real one was unknown — on
     the real book one number sat on 93 shops and made 1,952 of 2,146 "pairs".
     Those are reported once, as a number to clean up, and only the rest are
     listed pair by pair. */
  const live = sql`
    select id, name, city, kind, third_party,
           right(regexp_replace(phone, '\\D', '', 'g'), 10) as ph
      from customers
     where deleted_at is null
       and status <> 'deactivated'
       and length(regexp_replace(phone, '\\D', '', 'g')) >= 10`;
  const busy = (await db.execute(sql`
    with p as (${live})
    select ph as phone, count(*)::int as shops from p
     group by ph having count(*) > ${SHARED_NUMBER_SHOPS}
     order by count(*) desc
  `)) as unknown as SharedNumber[];

  const twins = (await db.execute(sql`
    with p as (${live}),
         n as (select ph, count(*) as k from p group by ph)
    select l.ph as phone,
           l.id as "leadId", l.name as "leadName", l.city as "leadCity",
           c.id as "customerId", c.name as "customerName", c.city as "customerCity"
      from p l
      join p c on c.ph = l.ph and c.id <> l.id
      join n on n.ph = l.ph and n.k <= ${SHARED_NUMBER_SHOPS}
     where l.kind = 'lead' and not l.third_party
       and (c.kind = 'customer' or c.third_party)
     order by l.name, c.name
  `)) as unknown as {
    phone: string;
    leadId: string;
    leadName: string;
    leadCity: string | null;
    customerId: string;
    customerName: string;
    customerCity: string | null;
  }[];

  return {
    dryRun,
    halfConverted: halfConverted.map(({ id, name, city }) => ({ id, name, city })),
    repaired,
    thirdPartyWithoutParent,
    wonNeverConverted,
    sharedNumbers: busy.map((b) => ({ phone: b.phone, shops: Number(b.shops) })),
    phoneTwins: twins.map((t) => ({
      phone: t.phone,
      lead: { id: t.leadId, name: t.leadName, city: t.leadCity },
      customer: { id: t.customerId, name: t.customerName, city: t.customerCity },
    })),
  };
}

/** The job's detail: a headline a manager can read, then the rows. */
export function identityReportText(r: IdentityReport): string {
  const at = (x: IdentityRow) => `${x.name}${x.city ? ` (${x.city})` : ""} [${x.id}]`;
  const lines: string[] = [];
  lines.push(
    r.dryRun
      ? `dry run — ${r.halfConverted.length} half-saved conversions would be finished.`
      : `${r.repaired} half-saved conversions finished.`,
  );
  lines.push(
    `For a person: ${r.thirdPartyWithoutParent.length} Distributor Pending third-party customers (no distributor yet), ` +
      `${r.wonNeverConverted.length} leads on a winning stage that never converted, ` +
      `${r.phoneTwins.length} lead/customer pairs sharing a phone, ` +
      `${r.sharedNumbers.length} numbers on more than ${SHARED_NUMBER_SHOPS} shops.`,
  );
  const section = (title: string, rows: string[]) => {
    if (rows.length) lines.push("", title, ...rows.map((s) => `  ${s}`));
  };
  section("Half-saved conversions:", r.halfConverted.map(at));
  section("Distributor Pending - third-party customers with no distributor yet (Accounts name one, or use No longer third party):", r.thirdPartyWithoutParent.map(at));
  section("Won but still a lead (convert, or move the stage back):", r.wonNeverConverted.map(at));
  section(
    `Numbers on more than ${SHARED_NUMBER_SHOPS} shops (an office line or a placeholder — put each shop's own number in):`,
    r.sharedNumbers.map((n) => `${n.phone}: ${n.shops} shops`),
  );
  section(
    "Same phone on a lead and a customer (one shop twice? trash the lead):",
    r.phoneTwins.map((t) => `${t.phone}: lead ${at(t.lead)} ↔ customer ${at(t.customer)}`),
  );
  return lines.join("\n");
}
