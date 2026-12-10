import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, customers, erpCustomerProfiles, erpRefValues, sheetPartyRows } from "@/db/schema";
import { sheetKeys } from "@/lib/customer-rename";
import { isOwnCompanyName } from "./own-company";
import { erpId } from "./server";

/* ---------------------------------------------------------------------------
 * The ERP customer profile starts from what the Sales Party sheet already
 * says — grade, weight type, segment, counter types, the allocation email —
 * rather than from nothing (spec §4.4).
 *
 * NEVER THE TRANSPORTER OR THE STANDING INSTRUCTIONS. The sheet carries no
 * customer id and customer names are not unique, so a copy by name can put one
 * shop's carrier and terms on another's record, where it reads as saved and
 * flows onto orders. Those two are typed by a person until a sheet row can
 * name its customer. What is already saved is left exactly as it is.
 *
 * Matched on the SAME name key the party projection uses, so a customer the
 * CRM matched to a sheet row is the customer this matches too. It fills
 * BLANKS only: a value somebody has set in the ERP is a decision, and a re-run
 * must never put the sheet's older answer back over it. Idempotent.
 *
 * It never sets `pending_activation`: whether a party may be supplied is
 * Accounts' decision now (customers are opened only in Accounts), and the
 * sheet's "Pending" is an older answer to it. Email and company name land on
 * the customer itself, blanks only, and an email shared by three or more
 * parties is a placeholder and is skipped.
 *
 * NEVER OUR OWN COMPANY AS THE PARTY'S NAME. On about two hundred rows the
 * sheet's "Company Name" is the company that bills the party — "Mahek
 * Marketing India" — not the party's own registered name. Copied, it became
 * the shop's name on every handset (MBOS shows `company_name` before `name`),
 * so a salesman read "Mahek Marketing India" on COLOUR CAMP's target. See
 * `isOwnCompanyName`; `clearOwnCompanyNames` undoes what was already copied.
 *
 * It also seeds the open reference lists with the values the sheet actually
 * uses.
 * ------------------------------------------------------------------------- */

/** "Abc @gmail .com" → "abc@gmail.com"; null where what is left is not an address. */
export function sheetEmail(raw: string | null): string | null {
  const v = (raw ?? "").replace(/\s+/g, "").toLowerCase();
  return /^[^@]+@[^@]+\.[a-z]{2,}$/.test(v) ? v : null;
}

/**
 * An address on three or more parties is a placeholder or an office inbox, not
 * the party's own — found by counting, never by a literal, because the next
 * sheet will use a different placeholder (`flagSharedMobiles`' rule).
 */
export function sharedEmails(emails: (string | null)[]): Set<string> {
  const n = new Map<string, number>();
  for (const e of emails) if (e) n.set(e, (n.get(e) ?? 0) + 1);
  return new Set([...n].filter(([, c]) => c >= 3).map(([e]) => e));
}

export async function seedErpCustomerProfiles(): Promise<{ matched: number; created: number; filled: number; customersFilled: number; refAdded: number }> {
  const parties = await db.select().from(sheetPartyRows).where(eq(sheetPartyRows.status, "present"));
  const all = await db.select({ id: customers.id, name: customers.name, sheetName: customers.sheetName, email: customers.email, companyName: customers.companyName }).from(customers);
  const byId = new Map(all.map((c) => [c.id, c]));
  const shared = sharedEmails(parties.map((p) => sheetEmail(p.email)));
  let customersFilled = 0;
  // A renamed party is still found under the name the sheet uses.
  const byKey = new Map(all.flatMap((c) => sheetKeys(c).map((k) => [k, c.id] as const)));
  const existing = new Map(
    (await db.select().from(erpCustomerProfiles)).map((p) => [p.customerId, p]),
  );

  let matched = 0;
  let created = 0;
  let filled = 0;
  for (const p of parties) {
    const customerId = byKey.get(p.partyKey);
    if (!customerId) continue;
    matched++;
    const counters = (p.counterType ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const fromSheet = {
      state: p.state,
      weightType: p.weightType,
      segment: p.segment,
      grade: p.grade,
      allocateEmail: p.allocateEmail,
    };
    /* The party's own email and legal name, onto the customer record — blanks only, like the profile. */
    const c = byId.get(customerId);
    const email = sheetEmail(p.email);
    const onCustomer: { email?: string; companyName?: string } = {};
    if (c && !c.email && email && !shared.has(email)) onCustomer.email = email;
    if (c && !c.companyName && p.companyName?.trim() && !isOwnCompanyName(p.companyName)) onCustomer.companyName = p.companyName.trim();
    if (Object.keys(onCustomer).length) {
      await db.update(customers).set(onCustomer).where(eq(customers.id, customerId));
      customersFilled++;
    }
    const have = existing.get(customerId);
    if (!have) {
      await db.insert(erpCustomerProfiles).values({ customerId, ...fromSheet, counterTypes: counters }).onConflictDoNothing();
      created++;
      continue;
    }
    const patch: Record<string, unknown> = {};
    (Object.keys(fromSheet) as (keyof typeof fromSheet)[]).forEach((k) => {
      if ((have[k] == null || have[k] === "") && fromSheet[k] != null && fromSheet[k] !== "") patch[k] = fromSheet[k];
    });
    if (have.counterTypes.length === 0 && counters.length) patch.counterTypes = counters;
    if (Object.keys(patch).length) {
      await db.update(erpCustomerProfiles).set({ ...patch, updatedAt: new Date() }).where(eq(erpCustomerProfiles.customerId, customerId));
      filled++;
    }
  }

  /* The open lists, from what the sheet uses. */
  const lists: [string, (string | null)[]][] = [
    ["area", parties.map((p) => p.area)],
    ["state", parties.map((p) => p.state)],
    ["segment", parties.map((p) => p.segment)],
    ["counterType", parties.flatMap((p) => (p.counterType ?? "").split(","))],
  ];
  let refAdded = 0;
  for (const [listKey, raw] of lists) {
    const values = Array.from(new Set(raw.map((v) => (v ?? "").trim()).filter(Boolean))).sort();
    for (const value of values) {
      const res = await db
        .insert(erpRefValues)
        .values({ id: erpId("erprv"), listKey, value })
        .onConflictDoNothing()
        .returning({ id: erpRefValues.id });
      refAdded += res.length;
    }
  }
  return { matched, created, filled, customersFilled, refAdded };
}

/**
 * UNDO WHAT THE SEED COPIED: our own company written as a party's name.
 *
 * Only where the customer's `company_name` is our own company AND a Sales
 * Party row matched to it says the same thing — the exact value the seed
 * would have put there. A person who typed "Mahek Marketing" into a lead's
 * company box did that by hand, outside this bug, and is left for a person
 * to look at. Idempotent; `dryRun` lists and writes nothing. One audit row
 * per customer, carrying the value it held.
 */
export async function clearOwnCompanyNames(opts: { dryRun?: boolean } = {}): Promise<{
  cleared: { id: string; name: string; city: string | null; was: string }[];
  leftAlone: { id: string; name: string; was: string }[];
}> {
  const parties = await db
    .select({ partyKey: sheetPartyRows.partyKey, companyName: sheetPartyRows.companyName })
    .from(sheetPartyRows)
    .where(eq(sheetPartyRows.status, "present"));
  const all = await db
    .select({ id: customers.id, name: customers.name, sheetName: customers.sheetName, city: customers.city, companyName: customers.companyName })
    .from(customers);
  const byKey = new Map(all.flatMap((c) => sheetKeys(c).map((k) => [k, c.id] as const)));
  const fromSheet = new Map<string, string>();
  for (const p of parties) {
    const id = byKey.get(p.partyKey);
    if (id && p.companyName && isOwnCompanyName(p.companyName)) fromSheet.set(id, p.companyName.trim());
  }

  const cleared: { id: string; name: string; city: string | null; was: string }[] = [];
  const leftAlone: { id: string; name: string; was: string }[] = [];
  for (const c of all) {
    if (!c.companyName || !isOwnCompanyName(c.companyName)) continue;
    if (fromSheet.get(c.id) === c.companyName.trim()) cleared.push({ id: c.id, name: c.name, city: c.city, was: c.companyName });
    else leftAlone.push({ id: c.id, name: c.name, was: c.companyName });
  }
  if (opts.dryRun) return { cleared, leftAlone };

  const written: typeof cleared = [];
  for (const c of cleared) {
    const done = await db.transaction(async (tx) => {
      /* Asked again inside the write: a name somebody corrected meanwhile is theirs. */
      const res = await tx
        .update(customers)
        .set({ companyName: null, updatedAt: new Date() })
        .where(and(eq(customers.id, c.id), eq(customers.companyName, c.was)))
        .returning({ id: customers.id });
      if (!res.length) return false;
      await tx.insert(auditLog).values({
        id: `aud_${randomUUID().slice(0, 12)}`,
        actorId: null,
        action: "customer.own-company-name-cleared",
        entityType: "customer",
        entityId: c.id,
        beforeState: { companyName: c.was } as never,
        afterState: { companyName: null, detail: "our own company, copied from the Sales Party sheet (erp-own-company-names)" } as never,
      });
      return true;
    });
    if (done) written.push(c);
  }
  return { cleared: written, leftAlone };
}
