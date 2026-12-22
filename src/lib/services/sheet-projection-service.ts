import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { recordThirdPartyActivity, thirdPartyShopIds } from "./third-party-activity";
import { DEAD_SKIP_REASON, deadLeadIds, recordDeadSkips, type DeadSkip } from "./lead-dead-service";
import { db } from "@/db";
import {
  bills,
  customers,
  orders,
  paymentReceipts,
  sheetOrderRows,
  sheetPaymentRows,
  sheetSyncRuns,
  syncConflicts,
  type OrderLine,
} from "@/db/schema";
import { isReceived, netOfTaxPaise } from "@/lib/sheet-parse";
import type { LeadSalesType, LeadStage } from "@/lib/lead-labels";
import { convertLeadsWithInvoicedOrders } from "./lead-conversion-service";
import { getConfig } from "@/lib/config/store";
import {
  recomputeAllBillPaid,
  recomputeAllBuyingCycles,
  recomputeAllFollowUpStates,
  recomputeAllOutstanding,
  recomputeBillStatuses,
  recomputeSlowPayers,
} from "@/lib/recompute";

/* ---------------------------------------------------------------------------
 * Sheet rows → the CRM's own tables.
 *
 * The landing table is a faithful copy of somebody else's spreadsheet. This is
 * where it becomes customers and orders that the queue, the record and the
 * engines can read — and it is a SEPARATE pass on purpose, so that importing
 * and believing are two decisions rather than one.
 *
 * Three rules it will not bend:
 *
 *   IDEMPOTENT. Keyed on the party code and the order number, so running it
 *   twice changes nothing the second time. The sheet gets corrected and
 *   re-synced; this has to be re-runnable on top of that forever.
 *
 *   NOTHING IS INVENTED. A customer with no phone number in the source gets no
 *   phone number here. The temptation is a placeholder so the column looks
 *   full — and then somebody dials it. A blank is a fact; a filler is a lie
 *   that survives into a call.
 *
 *   BILLS ARE OPTIONAL AND OFF. The sheet records what was billed and never
 *   what was paid, so bills projected from it are unpaid by construction. That
 *   is not "everyone owes us everything", it is "we do not know" — and the
 *   collections screens cannot tell those apart. So bills are written only
 *   when explicitly asked for, and the default is not to.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/**
 * Rows per statement.
 *
 * The projection used to write a row at a time, which is invisible on a local
 * Postgres and ruinous on a hosted one: eleven thousand round trips took a
 * minute and a half against Neon, a third of the route's ceiling, and would
 * have started timing out mid-write as the sheet grew. Writing in chunks turns
 * the network cost from per-row into per-chunk.
 *
 * 500 leaves room under Postgres's 65,535 bind parameters for rows this wide.
 */
const WRITE_CHUNK = 500;

function chunked<T>(rows: T[], size = WRITE_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/** An order date, placed inside its own business day in IST.
 *
 *  Never a bare date cast: Postgres reads a timestamptz in the session zone,
 *  Neon runs in GMT, and midnight IST lands on the previous day there. Ten in
 *  the morning is comfortably inside the working day in any of them. */
const istNoon = (date: string) => new Date(`${date}T10:00:00+05:30`);

/**
 * The stable identity of an imported customer.
 *
 * Prefixed so it can never collide with a code from a real ERP later, and
 * derived from the name because that is what this document identifies a
 * customer by. Whitespace and case are folded so a stray double space in the
 * spreadsheet does not create a second customer on the next sync.
 */
const partyKey = (name: string) =>
  `SHEET:${name.trim().replace(/\s+/g, " ").toUpperCase()}`;

export type ProjectionReport = {
  customers: {
    created: number;
    updated: number;
    /**
     * Leads the field had already raised for a party, taken over and made the
     * customer rather than given a twin. See `projectCustomers`.
     */
    adoptedLeads: number;
    withoutPhone: number;
    /** Created in nobody's book, so visible on no list. */
    unassigned: number;
    /** Matched a permanently Dead lead and were left exactly as they are. */
    skippedDead: number;
  };
  orders: { created: number; updated: number; lines: number };
  bills: {
    created: number;
    updated: number;
    /**
     * Always 0, and kept so a caller reading the report can SEE that it is 0.
     * The sheet no longer writes money in any form — no receipt, no
     * `paid_amount`, no `status`, no `outstanding` — so a projection that
     * reported nothing about payments would look like one that had not been
     * asked rather than one that is forbidden.
     */
    payments: number;
    /** Marked Received with no date. Counted as evidence to act on, not acted on. */
    paidWithoutDate: number;
    /** No status at all — the blank that used to be read as settled. */
    blankStatus: number;
    /**
     * Orders whose bill number is already held by a different bill and could
     * not be made unique. Skipped and counted, never renamed into something
     * nobody can reconcile — and never thrown, because one unusable number
     * must not cost the other ten thousand rows.
     */
    clashed: number;
    /**
     * Bills created carrying no payment position, because nobody has stated
     * one. They count as neither paid nor owed until somebody does. This is
     * the number worth watching: it is how much of the book is waiting on a
     * person rather than how much has been decided.
     */
    unstated: number;
    skipped: boolean;
  };
  skipped: { reason: string; count: number }[];
};

export type ProjectionOptions = {
  /**
   * Write bills too. Off by default — see the note above. Turn it on only
   * when the source carries payments, or every customer reads as maximally
   * overdue and the follow-up list stops meaning anything.
   */
  includeBills?: boolean;
  /** Report what would change without writing. */
  dryRun?: boolean;
  /**
   * Who the imported customers answer to.
   *
   * This is NOT in the source. The sheet's only ownership column is Sales Man,
   * and it holds sales channels ("Company Own", "Indiamart") rather than
   * people, so nothing in the file says who works these accounts.
   *
   * It matters more than it looks: a customer with no owner and no sales AM
   * sits in nobody's scope, so it appears on no list for anybody — not the
   * team view, not a telecaller's. Left unset, the import succeeds and every
   * screen stays empty, which reads as a broken import rather than an
   * unassigned book.
   *
   * Set only on CREATE. Reassigning accounts is somebody's decision and a
   * re-import must not undo it.
   */
  assignToUserId?: string | null;
  /**
   * Also move customers that already exist to `assignToUserId`.
   *
   * Ownership is written on create, so an import that guessed wrong once used
   * to be uncorrectable without hand-written SQL — and a customer in nobody's
   * book appears on no list for anybody, which is exactly the mistake somebody
   * makes on a first run. This is the way back.
   *
   * Off by default: a routine re-sync must not quietly rearrange who works
   * which accounts.
   */
  reassign?: boolean;
};

/* ------------------------------------------------------------- customers */

type PartyRow = {
  partyCode: string | null;
  name: string;
  area: string | null;
  creditDays: number | null;
  segment: string | null;
  firstOrder: string | null;
};

/**
 * The distinct billing parties.
 *
 * The BILLING PARTY NAME is the key, not the Order Party Code. A code would be
 * the better key in principle — codes survive spelling changes, names do not —
 * but this document does not support it: the code is filled on 16% of rows,
 * 270 of the 557 parties never carry one at all, and where it is present it is
 * no longer one-to-one (7 codes name several parties, 20 parties carry several
 * codes). A key that is absent 84% of the time and ambiguous where it appears
 * is not a key.
 *
 * The name holds up: all 557 are already distinct under trimming, case folding
 * and punctuation stripping alike, so there are no variants to merge and no
 * fuzzy matching to get wrong.
 *
 * Area, credit days and segment are order-level in the sheet and repeat down
 * every line, so the most recent order's value is taken as the customer's.
 */
async function distinctParties(): Promise<PartyRow[]> {
  const rows = await db.execute<{
    party_code: string | null;
    name: string;
    area: string | null;
    credit_days: number | null;
    segment: string | null;
    first_order: string | null;
  }>(sql`
    select distinct on (r.billing_party_name)
      r.billing_party_name              as name,
      r.area                            as area,
      r.credit_days                     as credit_days,
      r.segment_counter_type            as segment,
      min(r.order_date) over (partition by r.billing_party_name) as first_order,
      -- Kept for reference only. Never the join key: see the note above.
      max(nullif(r.raw ->> 'Order Party Code', ''))
        over (partition by r.billing_party_name) as party_code
    from sheet_order_rows r
    where r.status = 'present'
      and r.billing_party_name is not null
    order by r.billing_party_name, r.order_date desc nulls last
  `);

  return (rows as unknown as Record<string, unknown>[]).map((r) => ({
    partyCode: (r.party_code as string) ?? null,
    name: r.name as string,
    area: (r.area as string) ?? null,
    creditDays: r.credit_days === null ? null : Number(r.credit_days),
    segment: (r.segment as string) ?? null,
    firstOrder: (r.first_order as string) ?? null,
  }));
}

export async function projectCustomers(
  options: ProjectionOptions = {},
): Promise<ProjectionReport["customers"]> {
  const parties = await distinctParties();
  const codes = parties.map((p) => partyKey(p.name));

  const existing = codes.length
    ? await db
        .select({
          id: customers.id,
          externalCode: customers.externalCode,
          phone: customers.phone,
          amDecidedAt: customers.amDecidedAt,
          // Read so the projected values can be compared with what is already
          // stored. See the skip below for why that comparison and not a hash.
          name: customers.name,
          sheetName: customers.sheetName,
          city: customers.city,
          creditTermDays: customers.creditTermDays,
          creditDays: customers.creditDays,
          ownerId: customers.ownerId,
          salesAmId: customers.salesAmId,
          mergedIntoId: customers.mergedIntoId,
        })
        .from(customers)
        .where(inArray(customers.externalCode, codes))
    : [];
  const byCode = new Map(existing.map((c) => [c.externalCode!, c]));

  /*
   * A PARTY THE FIELD ALREADY RAISED AS A LEAD IS THAT LEAD, NOT A NEW ROW.
   *
   * This projection knows a customer by its external code and nothing else,
   * and a lead raised on a handset, at a desk or from a website form has none.
   * So the day such a shop's first order reached the sheet, a SECOND row was
   * written beside the lead — a customer with the orders and the bills, and a
   * lead with the visits, the calls and the stage, both carrying one name. A
   * customer only ever comes from a lead, so a lead sharing a customer's name
   * is that customer's own past sitting on the calling list, and the office
   * rang shops it was already billing to ask for a first order.
   *
   * Matched on the same fold `partyKey` uses — case and spacing, nothing
   * looser — and ONLY where exactly one live lead carries the name. Two leads
   * called "Shree Paints" in two towns are two shops, and guessing which one
   * the sheet means would put one shop's orders on the other's record; that
   * party is created as before and the pair is left to the duplicates screen.
   * A lead already holding a code belongs to some other party and is never
   * taken.
   *
   * Adopting CONVERTS, through the one conversion the rest of the app uses:
   * every party this sheet names is billed, which is why a party it creates is
   * a customer from its first row, and a lead it adopts must not be the one
   * billed account still reading as a prospect.
   */
  const nameOf = (party: PartyRow) => partyKey(party.name).slice("SHEET:".length);
  const unmatchedNames = [
    ...new Set(parties.filter((p) => !byCode.has(partyKey(p.name))).map(nameOf)),
  ];
  const leadRows = unmatchedNames.length
    ? ((await db.execute(sql`
        select c.id, c.owner_id as "ownerId", c.sales_am_id as "salesAmId",
               c.lead_source as "leadSource",
               c.lead_stage as "leadStage", c.lead_sales_type as "salesType", c.phone, c.customer_since as "customerSince",
               case when upper(btrim(regexp_replace(c.name, '\\s+', ' ', 'g'))) in (${sql.join(
                 unmatchedNames.map((n) => sql`${n}`),
                 sql`, `,
               )})
                    then upper(btrim(regexp_replace(c.name, '\\s+', ' ', 'g')))
                    else upper(btrim(regexp_replace(c.sheet_name, '\\s+', ' ', 'g'))) end as key
          from customers c
         where c.kind = 'lead'
           and c.deleted_at is null
           and c.external_code is null
           and (upper(btrim(regexp_replace(c.name, '\\s+', ' ', 'g'))) in (${sql.join(
                  unmatchedNames.map((n) => sql`${n}`),
                  sql`, `,
                )})
                -- A lead somebody renamed is still the party the sheet names.
                or upper(btrim(regexp_replace(c.sheet_name, '\\s+', ' ', 'g'))) in (${sql.join(
                  unmatchedNames.map((n) => sql`${n}`),
                  sql`, `,
                )}))
      `)) as unknown as Array<{
        id: string;
        ownerId: string | null;
        salesAmId: string | null;
        leadSource: string | null;
        leadStage: LeadStage | null;
        salesType: LeadSalesType | null;
        phone: string;
        customerSince: string | null;
        key: string;
      }>)
    : [];
  const leadsByName = new Map<string, typeof leadRows>();
  for (const l of leadRows) leadsByName.set(l.key, [...(leadsByName.get(l.key) ?? []), l]);

  let created = 0;
  let adoptedLeads = 0;
  let updated = 0;
  let withoutPhone = 0;
  let unassigned = 0;

  const toInsert: (typeof customers.$inferInsert)[] = [];
  const toUpdate: { id: string; values: Partial<typeof customers.$inferInsert> }[] = [];

  for (const party of parties) {
    const known = byCode.get(partyKey(party.name));
    /* A party whose customer was MERGED into another keeps its external code on
       the losing row, so the sheet still finds it and must leave it alone: it is
       neither updated (the survivor holds the account) nor created again (the
       code is taken). Its orders and bills reach the survivor through the
       alias, below. */
    if (known?.mergedIntoId) continue;

    // This source carries no phone number at all. A new record therefore gets
    // none, and an existing one keeps whatever a person has since typed. The
    // count is what is actually blank afterwards, so it is a known quantity
    // rather than a surprise on a telecaller's screen.
    if (!known || !known.phone.trim()) withoutPhone++;

    if (!known && !options.assignToUserId) unassigned++;

    if (known) {
      // Only the fields the sheet actually owns. Anything a person has since
      // typed into the CRM — a phone number, a contact name — is theirs, and a
      // re-run must not wipe it back to the blank the sheet has.
      //
      // Ownership is the exception, and only when it is asked for: reassigning
      // a book is an operator's decision that the first import should not be
      // able to lock in forever.
      //
      // And `--reassign` yields in turn to a reassignment made in the app.
      // `am_decided_at` is the mark of one, exactly as `orders.approved_at`
      // marks an approval — this flag hands an entire book to one person, and
      // running it must not quietly undo the individual accounts somebody
      // moved to cover for a leaver.
      const amIsDecided = Boolean(known.amDecidedAt);
      const seats: { ownerId?: string; salesAmId?: string } =
        options.reassign && options.assignToUserId && !amIsDecided
          ? { ownerId: options.assignToUserId, salesAmId: options.assignToUserId }
          : {};
      // A party a person renamed keeps its name: `sheet_name` is the mark of
      // that decision, and writing the sheet's spelling back over it is the
      // revert `lib/customer-rename.ts` exists to stop.
      const name = known.sheetName ? known.name : party.name;
      const city = party.area ?? "";
      /*
       * CREDIT DAYS ARE FILLED, NEVER RESTATED.
       *
       * This loop wrote the sheet's credit days over every customer whose
       * figure differed, every thirty minutes — so a term a telecaller changed
       * in the CRM was put back within the half hour, and reported as "it goes
       * back to the old number". The Sales Party projection already treats the
       * field as a person's once anybody has stated it (`creditDays` non-null,
       * which the CRM edit writes alongside `creditTermDays` for exactly this
       * reason); this one did not. Now it does the same: the sheet fills an
       * EMPTY credit term and leaves a stated one alone.
       */
      const stated = known.creditDays !== null;
      const creditTermDays = stated ? known.creditTermDays : party.creditDays ?? 30;
      const creditDays = stated ? known.creditDays : party.creditDays ?? null;

      /*
       * A ROW THE SHEET STILL AGREES WITH IS NOT REWRITTEN.
       *
       * This tab is read every thirty minutes and its own log says "0 new, 0
       * changed, 1199 unchanged" — and this loop then rewrote 565 customer
       * rows anyway, because it built the same values and wrote them
       * unconditionally. Postgres has no in-place update: each of those was a
       * new tuple, a WAL record and a dirty page, for a row whose contents did
       * not move.
       *
       * The gate is the PROJECTED VALUES against the STORED ones, and
       * deliberately NOT the staging row's `row_hash`. What this loop writes
       * depends on more than the party row — the reassignment options, and
       * `am_decided_at`, which a person sets in the app long after the sheet
       * last changed. Hash-equality would skip a row whose seats genuinely
       * needed moving, silently, which is the one failure mode a projection
       * cannot afford. Comparing the outputs is correct whatever produced
       * them.
       *
       * `updated_at` is excluded and moves only when something else did. It is
       * what the MBOS pull delta cursors on, so advancing it on every pass
       * meant every handset re-pulled its whole book on every pull.
       */
      const unchanged =
        known.name === name &&
        known.city === city &&
        known.creditTermDays === creditTermDays &&
        known.creditDays === creditDays &&
        (seats.ownerId === undefined || known.ownerId === seats.ownerId) &&
        (seats.salesAmId === undefined || known.salesAmId === seats.salesAmId);

      if (unchanged) continue;

      toUpdate.push({
        id: known.id,
        values: {
          name,
          city,
          creditTermDays,
          creditDays,
          ...seats,
          updatedAt: new Date(),
        },
      });
      updated++;
    } else if (leadsByName.get(nameOf(party))?.length === 1) {
      const lead = leadsByName.get(nameOf(party))![0];
      // Taken once: a party spelled twice in one pass must not adopt it twice.
      leadsByName.delete(nameOf(party));
      if (!lead.phone.trim()) withoutPhone++;
      adoptedLeads++;
      if (options.dryRun) continue;

      /* ADOPTED, NOT CONVERTED. A row for this shop on the order sheet is not an
         invoice: the lead is linked to the party (so its orders and bills find
         it) and keeps its kind. It becomes a customer in the sweep at the end
         of `projectSheet`, once a bill for one of its orders has landed and
         the shared rule (`meetsConversionRule`) says so. */
      await db
        .update(customers)
        .set({
          externalCode: partyKey(party.name),
          creditTermDays: party.creditDays ?? 30,
          creditDays: party.creditDays,
          updatedAt: new Date(),
        })
        // Still a lead: a conversion that landed in between is not touched.
        .where(and(eq(customers.id, lead.id), eq(customers.kind, "lead")));
    } else {
      toInsert.push({
        id: newId("cus"),
        externalCode: partyKey(party.name),
        name: party.name,
        // Not known from this source. Empty is the honest value.
        contactPerson: "",
        phone: "",
        city: party.area ?? "",
        kind: "customer",
        status: "active",
        leadSource: party.segment,
        creditTermDays: party.creditDays ?? 30,
        creditDays: party.creditDays,
        customerSince: party.firstOrder,
        // NOT activeInOrderSystem. That flag means there is live activity in
        // the external order system, and the calling queue holds such a
        // customer back — `queue.excludeActiveInOrderSystem` is on by default.
        // Setting it from an import of order HISTORY mutes the entire book at
        // once: every customer imported, every customer suppressed, and a Call
        // Log that is empty for a reason nothing on the screen can show.
        // Both, deliberately: ownerId records who found the account and
        // salesAmId is what scope actually reads for a customer.
        ownerId: options.assignToUserId ?? null,
        salesAmId: options.assignToUserId ?? null,
      });
      created++;
    }
  }

  /* A PERMANENTLY DEAD LEAD IS NOT UPDATED BY THE SHEET. The database refuses
     it, and one refused row would fail its whole flight of updates and leave
     the others half applied — so it is taken out first, counted and named. */
  const dead = await deadLeadIds();
  const deadSkips: DeadSkip[] = [];
  for (let i = toUpdate.length - 1; i >= 0; i -= 1) {
    if (!dead.has(toUpdate[i].id)) continue;
    const held = existing.find((c) => c.id === toUpdate[i].id);
    deadSkips.push({ customerId: toUpdate[i].id, name: held?.name ?? null, what: "customer update from the Sales Party tab" });
    toUpdate.splice(i, 1);
    updated -= 1;
  }

  if (!options.dryRun) {
    await recordDeadSkips("sheet.customers", deadSkips);
    for (const batch of chunked(toInsert)) {
      await db.insert(customers).values(batch);
    }
    for (const batch of chunked(toUpdate, 100)) {
      await Promise.all(
        batch.map((u) =>
          db.update(customers).set(u.values).where(eq(customers.id, u.id)),
        ),
      );
    }
  }

  return { created, updated, adoptedLeads, withoutPhone, unassigned, skippedDead: deadSkips.length };
}

/* ---------------------------------------------------------------- orders */

/*
 * EVERY COLUMN BUT `raw`, for the two passes that read the whole order tab.
 *
 * `raw` is the sheet row as Google sent it — a few kilobytes of jsonb on each
 * of ~25,000 rows — and neither pass reads it: everything they need was parsed
 * into its own column when the row was synced. `select()` pulled it anyway,
 * twice a cycle: measured against prod, 119 MB of heap and ~15 s per read
 * against 5 MB and ~1 s without it, inside a Node process capped at 320 MB
 * that is serving every screen at the same moment. Leaving it out by
 * destructuring keeps the row type, so a pass that starts needing `raw` fails
 * to compile rather than reading `undefined`.
 */
const { raw: _raw, ...LINE_COLUMNS } = getTableColumns(sheetOrderRows);
void _raw;

export async function projectOrders(
  options: ProjectionOptions = {},
): Promise<{ orders: ProjectionReport["orders"]; skipped: ProjectionReport["skipped"] }> {
  const lines = await db
    .select(LINE_COLUMNS)
    .from(sheetOrderRows)
    .where(
      and(
        eq(sheetOrderRows.status, "present"),
        sql`${sheetOrderRows.orderNumber} is not null`,
      ),
    )
    .orderBy(sheetOrderRows.orderNumber, sheetOrderRows.rowNumber);

  // Group into orders. The sheet is flat: an order of seven products is seven
  // rows carrying the same order-level values, so the order is the group and
  // its value is the SUM of the group — never one row's Final Amount.
  const grouped = new Map<string, typeof lines>();
  for (const line of lines) {
    const key = line.orderNumber!;
    const list = grouped.get(key) ?? [];
    list.push(line);
    grouped.set(key, list);
  }

  const codes = [
    ...new Set(
      lines.map((l) => (l.billingPartyName ? partyKey(l.billingPartyName) : null)),
    ),
  ].filter(Boolean) as string[];
  const known = codes.length
    ? await db
        .select({ id: customers.id, externalCode: customers.externalCode, mergedIntoId: customers.mergedIntoId })
        .from(customers)
        .where(inArray(customers.externalCode, codes))
    : [];
  /* A merged customer's code resolves to the SURVIVOR: its orders land there. */
  const customerByCode = new Map(known.map((c) => [c.externalCode!, c.mergedIntoId ?? c.id]));

  const refs = [...grouped.keys()].map((n) => `SHEET-${n}`);
  const existing = refs.length
    ? await db
        .select({ id: orders.id, externalRef: orders.externalRef })
        .from(orders)
        .where(inArray(orders.externalRef, refs))
    : [];
  const orderByRef = new Map(existing.map((o) => [o.externalRef!, o.id]));
  const thirdParty = await thirdPartyShopIds();

  let created = 0;
  let updated = 0;
  let lineCount = 0;
  const pending: (typeof orders.$inferInsert)[] = [];
  const skipReasons = new Map<string, number>();
  const skip = (reason: string) =>
    skipReasons.set(reason, (skipReasons.get(reason) ?? 0) + 1);
  const deadForOrders = await deadLeadIds();
  const deadOrderSkips: DeadSkip[] = [];

  for (const [orderNumber, group] of grouped) {
    const head = group[0];
    const customerId = head.billingPartyName
      ? customerByCode.get(partyKey(head.billingPartyName))
      : undefined;

    if (!customerId) {
      skip("no matching customer for the billing party");
      continue;
    }
    /* An order for a permanently Dead lead is not written — the database would
       refuse it, and the batch it was in with it. Skipped, said so, and the
       rest of the sheet carries on. */
    if (deadForOrders.has(customerId)) {
      skip(DEAD_SKIP_REASON);
      deadOrderSkips.push({ customerId, name: head.billingPartyName, what: `sheet order ${orderNumber}` });
      continue;
    }
    if (!head.orderDate) {
      skip("no readable order date");
      continue;
    }

    // The order's value: the sum of its lines, GST and discount included, which
    // is what Final Amount is per line.
    const total = group.reduce((sum, l) => sum + (l.finalAmountPaise ?? 0), 0);

    /* A NEW sheet order billed to a third-party shop is kept as activity: no
       order and (below) no bill. One already in the book is left in step. */
    if (thirdParty.has(customerId) && !orderByRef.has(`SHEET-${orderNumber}`)) {
      skip("billed to a third-party shop - kept as activity, no order or bill");
      if (!options.dryRun) {
        await recordThirdPartyActivity(db, {
          id: `tpa_sheet_${orderNumber}`,
          customerId,
          kind: "order",
          source: "sheet",
          userId: null,
          occurredAt: istNoon(head.orderDate),
          amountPaise: total,
          lineItems: group.map((l) => ({ product: l.description ?? "(not named)", quantity: l.cans ?? 0 })),
          reference: orderNumber,
        });
      }
      continue;
    }
    // And the same sale in the unit a target is written in. See
    // `orders.net_amount_paise`, and `netOfTaxPaise` for why it is Amount AFTER
    // the discount rather than Amount.
    const net = group.reduce((sum, l) => sum + netOfTaxPaise(l), 0);

    const lineItems: OrderLine[] = group.map((l) => ({
      // The sheet's own words. Matching these to catalogue SKUs is a separate
      // decision — four of these names match nothing and five are ambiguous —
      // so the name is carried as written rather than resolved to a guess.
      product: l.description ?? "(not named)",
      quantity: l.cans ?? 0,
      unitPrice: l.ratePaise ?? 0,
      amount: l.finalAmountPaise ?? 0,
      netAmount: netOfTaxPaise(l),
    }));
    lineCount += lineItems.length;

    const externalRef = `SHEET-${orderNumber}`;
    const values = {
      customerId,
      source: "external" as const,
      externalRef,
      // Dispatched, because the sheet says so on every row and it is a
      // purchase status: these are sales that already happened, not orders
      // waiting on somebody's approval.
      status: "dispatched" as const,
      orderedAt: istNoon(head.orderDate),
      totalAmount: total,
      // Null rather than zero where no line of the order stated an Amount at
      // all: "nobody said" and "it was worth nothing" are different facts, and
      // the readers coalesce the first back to the billed total.
      netAmountPaise: group.some((l) => l.amountPaise !== null) ? net : null,
      lineItems,
      creditDays: head.creditDays,
      expectedDispatch: head.dispatchDate,
      updatedAt: new Date(),
    };

    if (orderByRef.has(externalRef)) updated++;
    else created++;
    pending.push({ id: orderByRef.get(externalRef) ?? newId("ord"), ...values });
  }

  // One statement per five hundred orders rather than one per order. The
  // external reference is unique, so an order already here is updated in place
  // and the pass stays re-runnable.
  /*
   * Read the decided orders BEFORE the upsert, because after it the kept
   * status and the sheet's are indistinguishable — the whole point of the
   * guard is that the row comes out unchanged.
   */
  if (!options.dryRun) {
    await recordStatusConflicts(pending);
  }

  if (!options.dryRun) {
    /*
     * Rows actually WRITTEN, counted off `returning` rather than off the loop
     * above. With the skip below, the loop counts the orders the sheet has and
     * this counts the ones that moved, and on a steady pass the second is
     * almost always zero — which is the number a person reading the run output
     * needs, and the one whose absence let ~11,000 no-op writes a cycle go
     * unnoticed for as long as they did. It costs nothing: in steady state
     * there is nothing to return.
     */
    let written = 0;
    for (const batch of chunked(pending)) {
      const touched = await db
        .insert(orders)
        .values(batch)
        .onConflictDoUpdate({
          target: orders.externalRef,
          set: {
            customerId: sql`excluded.customer_id`,
            /*
             * THE ONE COLUMN THE SHEET DOES NOT ALWAYS WIN.
             *
             * Every other field here is the sheet's to state and the sheet is
             * simply right about it. Status is different, because accounts
             * decide it in the app: approving or declining an order is a
             * person taking responsibility, and this statement used to undo
             * that on the next pass without telling anybody.
             *
             * `approved_at` is the evidence a decision was made — it is set by
             * both approve and decline, and never by this projection. Where it
             * is null the order is untouched by anybody and the sheet wins as
             * before; where it is set, the decision stands and the
             * disagreement is written to `sync_conflicts` instead.
             */
            status: sql`case when ${orders.approvedAt} is null
                             then excluded.status else ${orders.status} end`,
            orderedAt: sql`excluded.ordered_at`,
            totalAmount: sql`excluded.total_amount`,
            netAmountPaise: sql`excluded.net_amount_paise`,
            lineItems: sql`excluded.line_items`,
            creditDays: sql`excluded.credit_days`,
            expectedDispatch: sql`excluded.expected_dispatch`,
            updatedAt: sql`excluded.updated_at`,
          },
          /*
           * AN ORDER THE SHEET STILL AGREES WITH IS NOT REWRITTEN.
           *
           * The same measurement as the bills and the customers beside them:
           * this upsert rebuilt every order it could see on every thirty-minute
           * pass, on a book of 10,957. `DO UPDATE` is an update, so each of
           * those was a new tuple, a WAL record and a dirty page for a row
           * whose contents did not move — and `line_items` is jsonb, which
           * makes these the widest rows in the statement.
           *
           * The comparison is on the values that would be WRITTEN, which for
           * `status` means the resolved CASE rather than `excluded.status`: an
           * order accounts decided keeps the app's status, so comparing the
           * sheet's would rewrite exactly the rows the guard above exists to
           * leave alone, for ever.
           *
           * `is distinct from` rather than `<>` because `credit_days`,
           * `expected_dispatch` and `line_items` are all nullable, and
           * `null <> null` is null — a `<>` chain would answer "not different"
           * for every row carrying one and skip the rows that most need
           * writing.
           *
           * `updated_at` is outside the comparison and moves only when
           * something else did, which is what makes it mean anything.
           *
           * `recordStatusConflicts` runs BEFORE this statement and is
           * untouched, so a disagreement between the sheet and a decision is
           * still written down whether or not the row itself is rewritten.
           */
          setWhere: sql`(
            "orders"."customer_id" is distinct from excluded.customer_id
            or "orders"."status" is distinct from
                 (case when "orders"."approved_at" is null
                       then excluded.status else "orders"."status" end)
            or "orders"."ordered_at" is distinct from excluded.ordered_at
            or "orders"."total_amount" is distinct from excluded.total_amount
            or "orders"."net_amount_paise" is distinct from excluded.net_amount_paise
            or "orders"."line_items" is distinct from excluded.line_items
            or "orders"."credit_days" is distinct from excluded.credit_days
            or "orders"."expected_dispatch" is distinct from excluded.expected_dispatch
          )`,
        })
        .returning({ id: orders.id });
      written += touched.length;
    }
    // A created row is always written, so what is left is the updates that
    // actually changed something.
    updated = Math.max(0, written - created);
  }

  if (!options.dryRun) await recordDeadSkips("sheet.orders", deadOrderSkips);

  return {
    orders: { created, updated, lines: lineCount },
    skipped: [...skipReasons].map(([reason, count]) => ({ reason, count })),
  };
}


/**
 * Write down the orders where the sheet and a person disagree.
 *
 * Called before the upsert, because afterwards there is nothing to see: the
 * guard keeps the app's status, so the row that was protected and a row that
 * simply agreed look identical.
 *
 * Only orders with `approvedAt` set are considered — that is the mark of a
 * decision, written by approve and decline alike and never by this projection.
 * Of those, only the ones whose status the sheet actually contradicts, so an
 * order approved and then dispatched in the sheet raises nothing.
 */
async function recordStatusConflicts(
  pending: Array<{ externalRef?: string | null; status?: string }>,
): Promise<void> {
  const refs = pending
    .map((p) => p.externalRef)
    .filter((r): r is string => Boolean(r));
  if (!refs.length) return;

  const wanted = new Map(
    pending.flatMap((p) =>
      p.externalRef && p.status ? [[p.externalRef, p.status] as const] : [],
    ),
  );

  const decided = await db
    .select({
      id: orders.id,
      externalRef: orders.externalRef,
      status: orders.status,
      approvedById: orders.approvedById,
      approvedAt: orders.approvedAt,
    })
    .from(orders)
    .where(and(inArray(orders.externalRef, refs), sql`${orders.approvedAt} is not null`));

  const rows = decided
    .filter((o) => o.externalRef && wanted.get(o.externalRef) !== o.status)
    .map((o) => ({
      id: newId("cfl"),
      entityType: "orders",
      entityId: o.id,
      field: "status",
      sheetValue: wanted.get(o.externalRef as string) ?? null,
      appValue: o.status,
      decidedById: o.approvedById,
      decidedAt: o.approvedAt,
    }));

  if (!rows.length) return;

  /*
   * An unresolved conflict is re-detected on every pass — every thirty
   * minutes, for as long as nobody corrects the sheet. Doing nothing on
   * conflict keeps the ORIGINAL detection time, which is the useful one: how
   * long this has been waiting, not how recently a schedule ran.
   */
  await db.insert(syncConflicts).values(rows).onConflictDoNothing();
}

/* ----------------------------------------------------------------- bills */

/**
 * Bills — and NOT payments — from the Payment Status tab.
 *
 * That tab is one row per ORDER, and Order Number is its key — the Tally bill
 * number cannot be, because 113 of them repeat across 539 rows and
 * `bills.bill_no` is unique. Where a Tally number does repeat, the order
 * number is appended so the human-readable identifier stays unique without
 * losing what it was; `external_ref` carries the stable key either way.
 *
 * This path used to write money, and it had the best claim to: the tab really
 * does carry received/not-received, on 8,277 rows, which is evidence and not
 * an assumption. It still does not write money, because a receipt is the
 * assertion that funds reached the bank and a spreadsheet cell cannot make
 * that assertion — no person is behind it, and there is nobody to ask when it
 * turns out to be wrong. The tab now informs accounts rather than acting for
 * them.
 *
 * What the tab supports, and what is done with it:
 *
 *   RECEIVED is COUNTED, not applied. `paidWithoutDate` and `blankStatus` come
 *   back on the report so somebody can see how much of the book the tab claims
 *   to know about, and go and confirm it. Nothing is written to `paid_amount`,
 *   no receipt is created, and no bill changes status.
 *
 *   A BLANK STATUS is neither paid nor unpaid. 2,383 rows say nothing at all,
 *   and "not yet paid" and "nobody has updated this" wear the same blank. It
 *   was read as settled once and as unpaid before that; it is now read as what
 *   it is, which is the same `unstated` every other row gets.
 *
 *   A MISSING DUE DATE is left null. 87% of rows have none, and the existing
 *   rule already resolves one from the order's term, then the customer's, then
 *   the configured default — which is better than inventing a date here.
 */
/**
 * Order numbers the Payment Status tab affirmatively says are NOT settled.
 *
 * One definition, read by the projection that must not settle them and by the
 * revert that undoes the ones already settled. Two copies of this rule is how
 * a cleanup deletes a different set to the one the importer stopped writing,
 * and the difference would be money.
 *
 * Affirmative is the operative word. A row must EXIST, be present, carry a
 * non-blank status, and that status must not be "received". A blank says
 * nothing and is not evidence; an order with no row at all is not evidence
 * either. Neither is claimed as debt.
 */
export async function unpaidPerPaymentTab(): Promise<Set<string>> {
  const rows = await db
    .select({
      orderNumber: sheetPaymentRows.orderNumber,
      paymentStatus: sheetPaymentRows.paymentStatus,
    })
    .from(sheetPaymentRows)
    .where(eq(sheetPaymentRows.status, "present"));

  const unpaid = new Set<string>();
  for (const row of rows) {
    if (!row.paymentStatus?.trim()) continue;
    if (isReceived(row.paymentStatus)) continue;
    unpaid.add(row.orderNumber);
  }
  return unpaid;
}


/**
 * The orders the Payment Status tab says were RECEIVED — the one case a newly
 * imported bill is not counted as owed. See `positionFor`.
 */
export async function receivedPerPaymentTab(): Promise<Set<string>> {
  const rows = await db
    .select({
      orderNumber: sheetPaymentRows.orderNumber,
      paymentStatus: sheetPaymentRows.paymentStatus,
    })
    .from(sheetPaymentRows)
    .where(eq(sheetPaymentRows.status, "present"));
  return new Set(rows.filter((r) => isReceived(r.paymentStatus)).map((r) => r.orderNumber));
}

/**
 * WHERE NOBODY HAS SAID, A BILL PAST ITS DUE DATE IS OWED. Mahek's decision,
 * October 2026, and a reversal: a sheet bill used to land `unstated` and count
 * as neither paid nor owed until a person spoke, which kept a month of real
 * credit sales off Outstanding and off every collections screen. Now it lands
 * `stated` with its whole amount open, ages from its credit-term due date like
 * any other bill, and a receipt is what reduces it.
 *
 * The one exception is the Payment Status tab saying Received. That is not
 * silence — the office has written down that the money came — so the bill is
 * held `unstated` rather than chased for money we have a record of receiving.
 * The tab still writes no receipt: confirming it is accounts' job.
 */
function positionFor(received: boolean): "stated" | "unstated" {
  return received ? "unstated" : "stated";
}

/**
 * Bills from the ORDER history, one per order, every one marked paid.
 *
 * A sales bill in this business IS the order — the Order Details tab carries a
 * Tally bill number on 23,593 of its 23,619 lines and the amount on all of
 * them, and that ledger is what Sales Bills is meant to show. Sourcing bills
 * from the Payment Status tab alone left the screen empty whenever that tab
 * had not been pulled, which is a bill list missing because of a second
 * document rather than because there are no bills.
 *
 * IT STATES NO PAYMENT POSITION AT ALL, and that is the point.
 *
 * This path used to assume every bill was settled and write a confirmed
 * receipt for the full amount to say so. The reasoning was that the order tab
 * records what was billed and never what was received, so the only options
 * were to assume everything owed — roughly nine crore of invented debt, every
 * customer on the collections list — or to assume everything settled, which
 * understates rather than fabricates. It was called the safer of two lies.
 *
 * It was still a lie, and it was the one that hides money. Every customer's
 * every bill read as paid on the authority of a spreadsheet, with no person
 * behind any of it, and the assumption twice overwrote a real decision: the 9
 * August receivables report marked 395 bills owed and a scheduled pass settled
 * 348 of them again, Rs 1.18 crore, fourteen hours later.
 *
 * That was followed by a third answer — `unstated`, neither paid nor owed —
 * and Mahek has since overruled it: a bill nobody has spoken for is OWED, from
 * its credit-term due date, unless the Payment Status tab says Received. See
 * `positionFor`. What survives from all of this is the rule below.
 *
 * THE SHEET NEVER WRITES MONEY. Not a receipt, not `paid_amount`, not
 * `status`, not `outstanding`. Those are the app's, and only the app's. What
 * this function writes is what the tab actually knows: which bill exists,
 * against which order and customer, for how much, on what date. The payment
 * position is written on INSERT and never on UPDATE, because a bill somebody
 * has since spoken for must not have that undone by the next scheduled pass.
 */
/**
 * What the sheet states about a bill, as stored.
 *
 * Read so a projection can tell a bill it would rewrite identically from one
 * it would actually change. `bill_date` and `due_date` come back as strings
 * because they are `date` columns, which is the same shape the staging rows
 * hand over, so the two compare directly.
 */
type BillFacts = {
  customerId: string;
  billNo: string;
  orderId: string | null;
  billDate: string;
  dueDate: string | null;
  amount: number;
};

/**
 * A BILL THE SHEET STILL AGREES WITH IS NOT REWRITTEN.
 *
 * Both projections rebuilt every bill they could see on every pass — 11,007
 * updates per thirty-minute cycle on a table of 10,878 rows, in cycles whose
 * own log reported nothing changed. Postgres has no in-place update, so each
 * of those was a new tuple, a WAL record and a dirty page; on a 961 MB droplet
 * that is what evicts the page cache and keeps the box swapping while it is
 * otherwise idle.
 *
 * The comparison is the PROJECTED VALUES against the STORED ones rather than
 * the staging row's `row_hash`. What a bill comes out as depends on more than
 * its own sheet row: the customer is resolved through `orders`, the bill
 * number is settled against every number already taken across the whole table,
 * and a Tally number repeating elsewhere changes it. A hash of the source row
 * would skip a bill whose number genuinely had to move the day another order
 * claimed it — silently, and a projection that skips work it needed to do is
 * the worst failure available here. Comparing outputs is correct whatever
 * derived them.
 *
 * Two columns are deliberately outside the comparison, because both move on
 * every pass by construction and either alone would defeat the whole thing:
 * `updated_at`, which should mean the row changed, and `last_synced_at`, which
 * nothing in MahekOne reads and now means the same. "When the sheet last
 * CHANGED this bill" is the more useful of the two readings anyway.
 *
 * `payment_position` is not compared because it is not written by an update at
 * all — that rule is unchanged and is stated at each call site.
 */
function billUnchanged(stored: BillFacts, values: BillFacts): boolean {
  return (
    stored.customerId === values.customerId &&
    stored.billNo === values.billNo &&
    stored.orderId === values.orderId &&
    stored.billDate === values.billDate &&
    stored.dueDate === values.dueDate &&
    stored.amount === values.amount
  );
}

export async function projectBillsFromOrders(
  options: ProjectionOptions = {},
): Promise<ProjectionReport["bills"]> {
  const lines = await db
    .select(LINE_COLUMNS)
    .from(sheetOrderRows)
    .where(
      and(
        eq(sheetOrderRows.status, "present"),
        sql`${sheetOrderRows.orderNumber} is not null`,
      ),
    )
    .orderBy(sheetOrderRows.orderNumber, sheetOrderRows.rowNumber);

  // One order is one bill, and its value is the SUM of its lines — Final
  // Amount is line-level and roughly half these orders are multi-line.
  const grouped = new Map<string, typeof lines>();
  for (const line of lines) {
    const list = grouped.get(line.orderNumber!) ?? [];
    list.push(line);
    grouped.set(line.orderNumber!, list);
  }

  /*
   * The Payment Status tab used to be read here, to hold back the orders it
   * affirmatively called unpaid from being settled by assumption. There is no
   * assumption left to hold back — nothing on this path settles anything — so
   * the read is gone with it. `unpaidPerPaymentTab()` remains, because the
   * revert that undoes the receipts this path once wrote still needs it.
   */

  const received = await receivedPerPaymentTab();

  const refs = [...grouped.keys()].map((n) => `SHEET-${n}`);
  const orderRows = refs.length
    ? await db
        .select({ id: orders.id, externalRef: orders.externalRef, customerId: orders.customerId })
        .from(orders)
        .where(inArray(orders.externalRef, refs))
    : [];
  const orderByRef = new Map(orderRows.map((o) => [o.externalRef!, o]));

  // A Tally number carried by more than one order gains the order number, so
  // the identifier stays unique without losing what it was. Counted across
  // EVERY line, not just each order's first: three orders here carry a
  // different number further down, and a count that only reads the head is
  // blind to exactly the repeats it exists to find.
  const tallyCounts = new Map<string, number>();
  for (const [, group] of grouped) {
    const seen = new Set<string>();
    for (const line of group) {
      const t = line.tallyBillNo?.trim();
      if (t) seen.add(t);
    }
    for (const t of seen) tallyCounts.set(t, (tallyCounts.get(t) ?? 0) + 1);
  }

  // EVERY bill, not only the ones this importer wrote. `bills_no_key` is a
  // unique index over the whole table, so a number is available or it is not —
  // that is a fact about the table and cannot be worked out from this run.
  // Reading only `SHEETPAY-%` meant a number already held by a bill somebody
  // typed in, or written by the Payment Status path, or left behind by a run
  // that died halfway, collided on insert and took the whole import down with
  // it — after thousands of rows had already landed.
  const existing = await db
    .select({
      id: bills.id,
      billNo: bills.billNo,
      externalRef: bills.externalRef,
      paymentDecidedAt: bills.paymentDecidedAt,
      // The rest of what this pass would write, so `billUnchanged` can tell a
      // bill that needs rewriting from one that does not.
      customerId: bills.customerId,
      orderId: bills.orderId,
      billDate: bills.billDate,
      dueDate: bills.dueDate,
      amount: bills.amount,
    })
    .from(bills);
  const billByRef = new Map(
    existing.filter((b) => b.externalRef).map((b) => [b.externalRef!, b]),
  );
  const thirdParty = await thirdPartyShopIds();
  const billByNo = new Map(existing.map((b) => [b.billNo, b]));
  /*
   * The `decided` guard that used to sit here is gone with the thing it
   * guarded. It listed the bills a person had spoken for so that settling by
   * assumption would skip them; nothing on either path settles anything now,
   * so there is no assumption left to hold back. `payment_decided_at` is still
   * written and still read — by the app, which is the only thing that moves a
   * bill's paid position at all.
   */

  let created = 0;
  let updated = 0;
  let clashed = 0;
  // Reported, not silent. How much of the book is waiting on a person to say
  // what happened to the money is a fact the person reading the run output is
  // entitled to, and it is the number that should be falling over time.
  let unstated = 0;

  for (const [orderNumber, group] of grouped) {
    const head = group[0];
    const order = orderByRef.get(`SHEET-${orderNumber}`);
    if (!order) continue;

    const amount = group.reduce((sum, l) => sum + (l.finalAmountPaise ?? 0), 0);
    if (amount <= 0) continue;

    const billDate = head.dispatchDate ?? head.orderDate;
    if (!billDate) continue;

    const tally = head.tallyBillNo?.trim();
    let billNo =
      tally && (tallyCounts.get(tally) ?? 0) === 1
        ? tally
        : tally
          ? `${tally}/${orderNumber}`
          : `ORD-${orderNumber}`;

    const externalRef = `SHEETPAY-${orderNumber}`;

    // The number this order would like, then what it settles for. A candidate
    // held by a DIFFERENT bill is taken; held by this one is simply itself.
    const held = (candidate: string) => {
      const owner = billByNo.get(candidate);
      return Boolean(owner && owner.externalRef !== externalRef);
    };
    if (held(billNo)) billNo = tally ? `${tally}/${orderNumber}` : `ORD-${orderNumber}`;
    if (held(billNo)) billNo = `ORD-${orderNumber}`;
    // Nothing left to fall back on that is still recognisable, so the row is
    // reported rather than renamed into something nobody can reconcile.
    if (held(billNo)) {
      clashed++;
      continue;
    }

    const values = {
      customerId: order.customerId,
      billNo,
      orderId: order.id,
      billDate,
      // Left null on purpose: E3 resolves a due date from the order's term,
      // then the customer's, then the configured default. This tab has none.
      dueDate: null,
      amount,
      externalRef,
      lastSyncedAt: new Date(),
      updatedAt: new Date(),
    };

    const stored = billByRef.get(externalRef);
    /* No new bill to a third-party shop; one already raised stays in step. */
    if (!stored && thirdParty.has(order.customerId)) continue;
    // Reported as unchanged rather than as updated, here and on a real run,
    // because "565 updated" on a pass that wrote nothing is what let this run
    // for as long as it did.
    const noop = stored ? billUnchanged(stored, values) : false;

    if (options.dryRun) {
      if (stored) {
        if (!noop) updated++;
      } else created++;
      continue;
    }

    let billId = stored?.id;
    if (billId) {
      /*
       * `payment_position` is NOT in `values`, so an update never touches it.
       * A bill somebody has since spoken for — a receipt recorded, the
       * receivables report applied — must not be returned to silence because
       * a scheduled pass re-read the row it came from.
       */
      if (!noop) {
        await db.update(bills).set(values).where(eq(bills.id, billId));
        updated++;
      }
    } else {
      billId = newId("bil");
      // This tab records what was billed and never what was received, so the
      // bill is owed unless the Payment Status tab says otherwise.
      const position = positionFor(received.has(orderNumber));
      await db.insert(bills).values({ id: billId, ...values, paymentPosition: position });
      created++;
      if (position === "unstated") unstated++;
    }
    // So the next order in this same pass sees the number as taken. A bill
    // this pass just wrote carries no decision — the projection never makes
    // one — so the mark is null whether it was created or updated here.
    billByNo.set(billNo, {
      id: billId,
      billNo,
      externalRef,
      paymentDecidedAt: null,
      customerId: values.customerId,
      orderId: values.orderId,
      billDate: values.billDate,
      dueDate: values.dueDate,
      amount: values.amount,
    });
  }

  return {
    created,
    updated,
    // Structurally zero: this function writes no money and has no branch that
    // could. Reported rather than omitted so the run output says so out loud.
    payments: 0,
    // Neither figure applies here: this tab states no payment status at all,
    // so there is nothing "received without a date" and nothing left blank.
    paidWithoutDate: 0,
    blankStatus: 0,
    clashed,
    unstated,
    skipped: false,
  };
}

export async function projectBills(
  options: ProjectionOptions = {},
): Promise<ProjectionReport["bills"]> {
  if (!options.includeBills) {
    return {
      created: 0,
      updated: 0,
      payments: 0,
      paidWithoutDate: 0,
      blankStatus: 0,
      clashed: 0,
      unstated: 0,
      skipped: true,
    };
  }

  const rows = await db
    .select()
    .from(sheetPaymentRows)
    .where(eq(sheetPaymentRows.status, "present"));

  // Bills hang off the customer, and the customer is the billing party name.
  const names = [
    ...new Set(rows.map((r) => r.billingPartyName).filter(Boolean) as string[]),
  ];
  const known = names.length
    ? await db
        .select({ id: customers.id, externalCode: customers.externalCode, mergedIntoId: customers.mergedIntoId })
        .from(customers)
        .where(inArray(customers.externalCode, names.map(partyKey)))
    : [];
  const customerByKey = new Map(known.map((c) => [c.externalCode!, c.mergedIntoId ?? c.id]));
  const thirdParty = await thirdPartyShopIds();

  // Which orders exist, so a bill is never attached to a customer the order
  // does not belong to.
  const refs = rows.map((r) => `SHEET-${r.orderNumber}`);
  const orderRows = refs.length
    ? await db
        .select({
          id: orders.id,
          externalRef: orders.externalRef,
          customerId: orders.customerId,
        })
        .from(orders)
        .where(inArray(orders.externalRef, refs))
    : [];
  const orderByRef = new Map(orderRows.map((o) => [o.externalRef!, o.customerId]));
  // The bill records which order it came from, rather than leaving the two
  // joined by a naming convention only this file knows about.
  const orderIdByRef = new Map(orderRows.map((o) => [o.externalRef!, o.id]));

  // Tally numbers that repeat, so those bills can be disambiguated.
  const tallyCounts = new Map<string, number>();
  for (const r of rows) {
    if (!r.tallyBillNo) continue;
    tallyCounts.set(r.tallyBillNo, (tallyCounts.get(r.tallyBillNo) ?? 0) + 1);
  }

  const existing = await db
    .select({
      id: bills.id,
      externalRef: bills.externalRef,
      paymentDecidedAt: bills.paymentDecidedAt,
      // The rest of what this pass would write, so a bill the tab still agrees
      // with is left alone. See `billUnchanged` for why the comparison is on
      // the values and not on the staging row's hash.
      customerId: bills.customerId,
      billNo: bills.billNo,
      orderId: bills.orderId,
      billDate: bills.billDate,
      dueDate: bills.dueDate,
      amount: bills.amount,
    })
    .from(bills)
    .where(sql`${bills.externalRef} like 'SHEETPAY-%'`);
  const billByRef = new Map(existing.map((b) => [b.externalRef!, b]));
  let created = 0;
  let updated = 0;
  let paidWithoutDate = 0;
  let blankStatus = 0;
  let unstated = 0;

  for (const row of rows) {
    const externalRef = `SHEETPAY-${row.orderNumber}`;
    const customerId =
      orderByRef.get(`SHEET-${row.orderNumber}`) ??
      (row.billingPartyName ? customerByKey.get(partyKey(row.billingPartyName)) : undefined);

    if (!customerId) continue;
    if (row.billAmountPaise === null || row.billAmountPaise <= 0) continue;

    const received = isReceived(row.paymentStatus);
    if (!row.paymentStatus?.trim()) blankStatus++;
    if (received && !row.paymentReceivedDate) paidWithoutDate++;

    // A repeated Tally number keeps its text and gains the order number, so it
    // is still recognisable to whoever reads it against the ledger.
    const tally = row.tallyBillNo?.trim();
    const billNo =
      tally && (tallyCounts.get(tally) ?? 0) === 1
        ? tally
        : tally
          ? `${tally}/${row.orderNumber}`
          : `ORD-${row.orderNumber}`;

    const values = {
      customerId,
      billNo,
      orderId: orderIdByRef.get(`SHEET-${row.orderNumber}`) ?? null,
      billDate: row.dispatchDate ?? row.dueDate!,
      dueDate: row.dueDate,
      amount: row.billAmountPaise,
      // `paidAmount` is not set here. It is derived from confirmed receipts by
      // `recomputeBillPaid`, and writing it directly would make the importer a
      // second author of a cached figure that already has one.
      externalRef,
      lastSyncedAt: new Date(),
      updatedAt: new Date(),
    };
    if (!values.billDate) continue;

    const stored = billByRef.get(externalRef);
    const noop = stored ? billUnchanged(stored, values) : false;
    /* No new bill to a third-party shop; one already raised stays in step. */
    if (!stored && thirdParty.has(customerId)) continue;

    if (options.dryRun) {
      if (stored) {
        if (!noop) updated++;
      } else created++;
      continue;
    }

    if (stored) {
      // `payment_position` is not in `values`, so an update never touches it.
      if (!noop) {
        await db.update(bills).set(values).where(eq(bills.id, stored.id));
        updated++;
      }
    } else {
      // Owed unless this row says Received. Even then no receipt is written —
      // a cell is not somebody confirming money reached the bank.
      const position = positionFor(received);
      await db.insert(bills).values({ id: newId("bil"), ...values, paymentPosition: position });
      created++;
      if (position === "unstated") unstated++;
    }
  }

  /*
   * No recompute here any more. This function no longer writes money, so
   * `paid_amount` and the statuses over it cannot have changed — and running
   * them anyway would make a read-only import look like one that touches the
   * ledger every pass.
   */

  return {
    created,
    updated,
    // Structurally zero, like the order-history path: no branch writes money.
    payments: 0,
    // What the tab SAYS, still counted, so somebody can act on it.
    paidWithoutDate,
    blankStatus,
    // The Payment Status path keys one bill per order too, so a clash here
    // would mean the same thing — it simply has not been seen.
    clashed: 0,
    unstated,
    skipped: false,
  };
}

/* ------------------------------------------------------------ the whole */

export async function projectSheet(
  options: ProjectionOptions = {},
): Promise<ProjectionReport> {
  /*
   * THE ERP TAKES THE ORDERS once `erp.orders.live` is on, and from then the
   * Order Details tab is history rather than a source: it writes no order, no
   * bill — and no CUSTOMER. Two authors of one book is every order counted
   * twice, and `projectCustomers` reads its parties off this same tab, so it
   * used to run first and go on creating customers from whatever was still
   * typed into Order Details after the cut-over. A party is created in the ERP
   * (or in Accounts) now. The Sales Party tab is a different source with its
   * own switch, `erp.orders.partySheet`, and is published by `projectParties`
   * after this returns.
   */
  if ((await getConfig())["erp.orders.live"]) {
    const none = { created: 0, updated: 0, payments: 0, paidWithoutDate: 0, blankStatus: 0, clashed: 0, unstated: 0, skipped: true };
    return {
      customers: { created: 0, updated: 0, adoptedLeads: 0, withoutPhone: 0, unassigned: 0, skippedDead: 0 },
      orders: { created: 0, updated: 0, lines: 0 },
      bills: none,
      skipped: [{ reason: "the ERP takes the orders (erp.orders.live), so the order tab writes no customers, orders or bills", count: 0 }],
    };
  }

  const customerResult = await projectCustomers(options);

  const { orders: orderResult, skipped: orderSkips } = await projectOrders(options);
  /* The customer pass Dead skips join the order pass, in the one list the
     report and the Admin Console already print. */
  const skipped = customerResult.skippedDead
    ? [...orderSkips, { reason: DEAD_SKIP_REASON + " (customer update)", count: customerResult.skippedDead }]
    : orderSkips;

  // A sales bill is the order, so bills come from the order history by
  // default and every one starts settled EXCEPT the ones the Payment Status
  // tab calls unpaid. `--bills` swaps the source to that tab outright, which
  // carries real received/not-received for 8,277 of its rows. The two are
  // still not interchangeable — they key on the same `SHEETPAY-<order
  // number>` — but they no longer contradict each other on the one question
  // that moves money, so a caller that forgets the flag understates the bill
  // list rather than erasing the debt on it.
  const billResult = options.includeBills
    ? await projectBills(options)
    : await projectBillsFromOrders(options);

  if (!options.dryRun) {
    /* THE LEADS THAT NOW HAVE AN INVOICE. A bill raised here has no person or
       call behind it, so this sweep is where the sheet converts a lead: the same
       rule every other door asks, over every lead with a counting invoiced order. */
    await convertLeadsWithInvoicedOrders(db, {
      actorId: options.assignToUserId ?? null,
      how: "its first invoiced order reached the order sheet",
    });

    // Derived values are never written by hand — they are rebuilt from the
    // rows that just landed. Order matters: statuses come from paid_amount,
    // outstanding from the bills, and the follow-up stage from what is
    // outstanding and how old it is.
    await recomputeAllBuyingCycles();

    /*
     * `recomputeAllBillPaid` and `recomputeBillStatuses` are deliberately NOT
     * here any more. Both derive from confirmed receipts, and the projection
     * no longer writes one — so there is nothing new for them to read, and
     * running them would make a pass that touches no money look like a pass
     * that rewrites the ledger every thirty minutes. Nothing else calls them
     * on this path either: the money screens rebuild them when a person
     * records or confirms something, which is now the only way they change.
     *
     * Outstanding IS still rebuilt, because bills arriving changes it: a new
     * bill is owed from the day it lands, and a bill whose AMOUNT the sheet
     * corrected changes what it is worth. The follow-up stage and
     * the slow-payer flag follow outstanding, so they come after it, in that
     * order.
     */
    await recomputeAllOutstanding();
    await recomputeAllFollowUpStates();
    await recomputeSlowPayers();

    // The flag finally means something. It was written on every sync and read
    // only to warn that nothing was derived from these rows — which stopped
    // being true the moment a projection existed, leaving the console
    // contradicting the screens next to it. Marking the batches that have been
    // projected is the fact worth showing. Only the runs not yet marked: every
    // run since the first was rewritten on every pass, ~15,000 rows each time.
    await db
      .update(sheetSyncRuns)
      .set({ feedsCrm: true })
      .where(and(eq(sheetSyncRuns.status, "ok"), eq(sheetSyncRuns.feedsCrm, false)));
  }

  return {
    customers: customerResult,
    orders: orderResult,
    bills: billResult,
    skipped,
  };
}

/* -------------------------------------------------- undoing a settled book */

export type RevertReport = {
  /** Receipts deleted, and the money they wrongly claimed had arrived. */
  deleted: number;
  restoredPaise: number;
  /** Customers whose outstanding the deletion gives back a balance to. */
  customers: number;
  /**
   * Receipts left alone because the tab says the money DID arrive. Counted so
   * the run says what it kept as well as what it took.
   */
  kept: number;
  dryRun: boolean;
};

/**
 * Undo the receipts the order-history path wrote over known debt.
 *
 * WHAT WENT WRONG: `projectBillsFromOrders` settles by default, and every
 * scheduled `mode=project` call took that path because only the Admin Console
 * passes `bills: true`. Both key on `SHEETPAY-<order number>`, so the
 * scheduled run walked over the bills the screen import had correctly marked
 * unpaid and gave each a confirmed receipt for its full amount. Bills the tab
 * marked RECEIVED already held a receipt on that key and were skipped by the
 * idempotency check — so the set it damaged is exactly the set carrying real
 * debt, and outstanding went to zero across the book.
 *
 * WHY IT IS RECOVERABLE: the projection reads `sheet_payment_rows` and never
 * writes to it, and `mode=payments` keeps it current. The tab's own verdict
 * was never overwritten, so the receipts that should exist are derivable
 * rather than guessed at — `unpaidPerPaymentTab()` is that derivation, and
 * this function and the importer share it so they cannot disagree.
 *
 * WHAT IT DELETES is narrow on purpose: a receipt at `source = 'sheet_import'`
 * whose key names an order the tab affirmatively calls unpaid. Nothing a
 * person recorded is touched — a telecaller's reported payment and an
 * accounts confirmation both carry a different source. `payments.receipt_id`
 * cascades, so the allocation lines go with the receipt they belonged to.
 *
 * WHAT IT DELIBERATELY LEAVES: orders the tab calls Received, orders it
 * leaves BLANK, and orders it has no row for. The last two are silence, not
 * evidence, and turning silence into debt is the nine-crore mistake this
 * whole path exists to avoid. That is why "all the outstanding" does not come
 * back — only the outstanding the workbook can actually vouch for does.
 */
export async function revertSheetSettledBills(
  options: { dryRun?: boolean } = {},
): Promise<RevertReport> {
  const unpaid = await unpaidPerPaymentTab();

  const sheetReceipts = await db
    .select({
      id: paymentReceipts.id,
      customerId: paymentReceipts.customerId,
      amount: paymentReceipts.amount,
      key: paymentReceipts.idempotencyKey,
    })
    .from(paymentReceipts)
    .where(eq(paymentReceipts.source, "sheet_import"));

  const doomed: typeof sheetReceipts = [];
  let kept = 0;
  for (const receipt of sheetReceipts) {
    // The key is `SHEETPAY-<order number>`, and an order number may itself
    // contain a hyphen — so strip the known prefix rather than splitting.
    const orderNumber = receipt.key?.startsWith("SHEETPAY-")
      ? receipt.key.slice("SHEETPAY-".length)
      : null;
    if (orderNumber && unpaid.has(orderNumber)) doomed.push(receipt);
    else kept++;
  }

  const report: RevertReport = {
    deleted: doomed.length,
    restoredPaise: doomed.reduce((sum, r) => sum + r.amount, 0),
    customers: new Set(doomed.map((r) => r.customerId)).size,
    kept,
    dryRun: Boolean(options.dryRun),
  };

  if (options.dryRun || doomed.length === 0) return report;

  // One transaction. A half-deleted set would leave the book in a state
  // neither the sheet nor the app describes, and the next scheduled pass
  // would build on it.
  await db.transaction(async (tx) => {
    for (let i = 0; i < doomed.length; i += 500) {
      const batch = doomed.slice(i, i + 500).map((r) => r.id);
      await tx.delete(paymentReceipts).where(inArray(paymentReceipts.id, batch));
    }
  });

  // Derived values are never hand-edited — they are rebuilt. Same order as the
  // projection: paid_amount from the confirmed receipts that remain, statuses
  // from that, outstanding from the bills, then the follow-up stage from what
  // is outstanding and how old it is. The slow-payer flag comes last because
  // it reads the payment history the earlier passes have just corrected.
  await recomputeAllBillPaid();
  await recomputeBillStatuses();
  await recomputeAllOutstanding();
  await recomputeAllFollowUpStates();
  await recomputeSlowPayers();

  return report;
}
