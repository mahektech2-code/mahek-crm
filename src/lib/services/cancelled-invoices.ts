import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { invoiceCorrections } from "@/db/schema";
import { matchKey } from "@/lib/engines/tally-compare";

/* ---------------------------------------------------------------------------
 * A CANCELLED INVOICE'S NUMBER IS SPENT. GST does not allow it on a second
 * invoice, and in MahekOne it would join a dead bill to a live one, so nothing
 * offers it, takes it or finds it in Tally as a bill waiting to be recorded.
 * A number an edit moved AWAY from is not spent: the invoice never kept it.
 * ------------------------------------------------------------------------- */

export async function cancelledInvoiceNumbers(): Promise<string[]> {
  const rows = await db.selectDistinct({ n: invoiceCorrections.invoiceNo }).from(invoiceCorrections).where(eq(invoiceCorrections.kind, "cancel"));
  return rows.map((r) => r.n);
}

export async function isCancelledInvoice(number: string): Promise<boolean> {
  const key = matchKey(number);
  return (await cancelledInvoiceNumbers()).some((n) => matchKey(n) === key);
}

export async function cancelledNumberRefusal(number: string): Promise<string | null> {
  return (await isCancelledInvoice(number)) ? `Invoice ${number} was cancelled, and a cancelled number is not used again. Use a new number.` : null;
}

/** Numbers that are nobody's bill now: cancelled, or moved away from while Tally still holds the old one. */
export async function deadInvoiceNumbers(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select invoice_no as n from invoice_corrections where kind = 'cancel'
    union
    select x.n from invoice_corrections c cross join lateral jsonb_array_elements_text(coalesce(c.before_state -> 'tallyGone', '[]'::jsonb)) as x(n) where c.tally_state = 'pending'`)) as unknown as { n: string }[];
  return rows.map((r) => r.n);
}

/** Numbers Tally may still say differently because of a correction here, for the comparison to name them. */
export async function correctedNumbersWaiting(): Promise<Map<string, "edit" | "cancel">> {
  const rows = (await db.execute(sql`
    select x.n, c.kind from invoice_corrections c
     cross join lateral (
       select c.invoice_no_after as n union
       select jsonb_array_elements_text(coalesce(c.before_state -> 'tallyGone', '[]'::jsonb))
     ) x
     where c.tally_state = 'pending' and x.n is not null`)) as unknown as { n: string; kind: "edit" | "cancel" }[];
  return new Map(rows.map((r) => [matchKey(r.n), r.kind]));
}
