import "server-only";
import { cache } from "react";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers, tallyLedgers, tallyPartyLinks, tallyReceiptReviews, users } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import { linkParties } from "@/lib/engines/tally-compare";
import { compareReceipts, NEEDS_LOOK, type OurReceipt, type ReceiptRow, type ReceiptRules, type ReceiptStatus, type TallyReceipt } from "@/lib/engines/tally-receipts";
import { addDays } from "@/lib/format";
import { today } from "@/lib/recompute";
import { companyOfBill, currentTallyCompany, tallyMoneyCompanies, tallySalesComparison } from "@/lib/services/tally-read-service";
import { openBillsFor } from "@/lib/services/receipt-service";

/* ---------------------------------------------------------------------------
 * TALLY'S RECEIPTS BESIDE OURS, read from the stored copy. Every company is
 * compared together — a payment here does not say which company it was for —
 * and shown one at a time. Nothing here enters or changes a payment; the
 * writes are `lib/actions/tally-receipts.ts`. See docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

const rowsOf = <T,>(r: unknown) => r as T[];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export const receiptKey = (company: string, voucherGuid: string, ledgerGuid: string) => `${company}|${voucherGuid}|${ledgerGuid}`;
/** What a payment entered from a Tally receipt carries as its idempotency key, before the attempt number. */
export const enteredForKey = (key: string) => `tally:${key}`;

export async function receiptRules(): Promise<ReceiptRules & { from: string }> {
  const c = await getConfig();
  const from = c["tally.receiptsFrom"].trim();
  return { from: ISO.test(from) ? from : "2026-10-01", tolerancePaise: c["tally.receiptTolerancePaise"], sameDays: c["tally.receiptSameDays"], nearDays: c["tally.receiptNearDays"] };
}

export type ReceiptView = ReceiptRow & {
  company: string;
  /** Whose bills Tally's party is on. */
  customerName: string | null;
  /** Whose account the payment here is on. */
  oursCustomerName: string | null;
  /** Looked at and left as it is; counted among the matches. */
  review: { reason: string; by: string | null } | null;
  waitingBy: string | null;
};

/** Money into a bank or cash ledger against a Sundry Debtors party. */
async function tallyReceipts(company: string, from: string) {
  const rows = rowsOf<{ voucherGuid: string; ledgerGuid: string; party: string; date: string; paise: string; bank: string | null; grp: string | null; reference: string | null }>(
    await db.execute(sql`
      select v.guid as "voucherGuid", l.ledger_guid as "ledgerGuid", max(l.ledger_name) as party, v.voucher_date::text as date, (-sum(l.amount_paise))::text as paise,
             (select m.ledger_name from tally_voucher_lines m where m.company = v.company and m.voucher_guid = v.guid and m.is_money and m.amount_paise > 0 order by m.amount_paise desc limit 1) as bank,
             (select g.primary_group from tally_voucher_lines m join tally_ledgers g on g.company = m.company and g.guid = m.ledger_guid
               where m.company = v.company and m.voucher_guid = v.guid and m.is_money and m.amount_paise > 0 order by m.amount_paise desc limit 1) as grp,
             (select max(m.reference) from tally_voucher_lines m where m.company = v.company and m.voucher_guid = v.guid and m.is_money) as reference
        from tally_vouchers v
        join tally_voucher_lines l on l.company = v.company and l.voucher_guid = v.guid and not l.is_money
        join tally_ledgers d on d.company = l.company and d.guid = l.ledger_guid and d.primary_group = 'Sundry Debtors'
       where v.company = ${company} and v.voucher_date >= ${from} and v.removed_at is null and not v.cancelled and not v.optional
         and exists (select 1 from tally_voucher_lines m where m.company = v.company and m.voucher_guid = v.guid and m.is_money and m.amount_paise > 0)
       group by v.company, v.guid, l.ledger_guid, v.voucher_date
      having sum(l.amount_paise) < 0`),
  );
  return rows;
}

/** Every receipt either side has since `tally.receiptsFrom`, and how each stands. */
export const receiptComparison = cache(async (): Promise<ReceiptView[]> => {
  const [companies, rules, day, main, billCompany] = await Promise.all([tallyMoneyCompanies(), receiptRules(), today(), currentTallyCompany(), companyOfBill()]);
  if (!companies.length) return [];
  const mainCompany = main?.company ?? companies[0].company;

  const [perCompany, said, ourRows, reviews] = await Promise.all([
    Promise.all(companies.map(async (c) => ({ company: c.company, links: linkParties((await tallySalesComparison(c.company)).rows), rows: await tallyReceipts(c.company, rules.from) }))),
    db.select({ customerId: tallyPartyLinks.customerId, ledger: tallyPartyLinks.ledgerName }).from(tallyPartyLinks),
    db.execute(sql`
      select r.id, r.customer_id as "customerId", r.received_at::text as date, r.amount::text as paise, r.mode, r.status, r.idempotency_key as "madeFrom", u.name as by,
             (select array_agg(b.bill_no) from payments p join bills b on b.id = p.bill_id where p.receipt_id = r.id) as bills
        from payment_receipts r left join users u on u.id = r.reported_by_id
       where r.status in ('confirmed', 'reported', 'held') and r.received_at between ${addDays(rules.from, -rules.sameDays)} and ${day}`),
    db
      .select({ r: tallyReceiptReviews, by: users.name })
      .from(tallyReceiptReviews)
      .leftJoin(users, eq(users.id, tallyReceiptReviews.reviewedById)),
  ]);

  /* A ledger Accounts chose for a customer (for billing) says who a party is only where no bill does, and only when one customer has it. */
  const chosen = new Map<string, string | null>();
  for (const s of said) chosen.set(s.ledger, chosen.has(s.ledger) ? null : s.customerId);
  const tally: TallyReceipt[] = perCompany.flatMap(({ company, links, rows }) =>
    rows.map((r) => ({
      key: receiptKey(company, r.voucherGuid, r.ledgerGuid),
      company,
      date: r.date,
      party: r.party,
      amountPaise: Number(r.paise),
      customerId: links.get(r.party) ?? (company === mainCompany ? (chosen.get(r.party) ?? null) : null),
      bank: r.bank,
      isCash: /cash/i.test(r.grp ?? ""),
      reference: r.reference,
    })),
  );
  const raw = rowsOf<{ id: string; customerId: string; date: string; paise: string; mode: string; status: OurReceipt["status"]; madeFrom: string | null; by: string | null; bills: string[] | null }>(ourRows);
  const reportedBy = new Map(raw.map((r) => [r.id, r.by]));
  const ours: OurReceipt[] = raw.map((r) => {
    const of = [...new Set((r.bills ?? []).map(billCompany))];
    return {
      id: r.id,
      customerId: r.customerId,
      date: r.date,
      amountPaise: Number(r.paise),
      mode: r.mode,
      status: r.status,
      company: of.length === 1 && of[0] ? of[0] : mainCompany,
      enteredFor: r.madeFrom?.startsWith("tally:") ? r.madeFrom.slice(6).replace(/#\d+$/, "") : null,
    };
  });

  const readOn = new Map(companies.map((c) => [c.company, c.linesReadAt ? calendarDate(c.linesReadAt) : null]));
  const rows = compareReceipts(tally, ours, rules).filter((r) => {
    if (r.tally) return true;
    /* Tally cannot have a payment from after it was last read, and the days before the start are only there to be matched. */
    const o = r.ours[0];
    const read = readOn.get(o.company);
    return o.date >= rules.from && !!read && o.date <= read;
  });

  const ids = [...new Set(rows.flatMap((r) => [r.tally?.customerId, r.ours[0]?.customerId]).filter((x): x is string => !!x))];
  const names = new Map(ids.length ? (await db.select({ id: customers.id, name: customers.name }).from(customers).where(inArray(customers.id, ids))).map((c) => [c.id, c.name]) : []);
  const looked = new Map(reviews.map(({ r, by }) => [receiptKey(r.company, r.voucherGuid, r.ledgerGuid), { ...r, by }]));
  return rows.map((r) => {
    const v = r.tally ? looked.get(r.key) : undefined;
    const here = r.ours.reduce((a, o) => a + o.amountPaise, 0);
    const stands = !!v && r.status !== "match" && v.tallyPaise === r.tally!.amountPaise && v.mahekPaise === here;
    return {
      ...r,
      ...(stands ? { status: "match" as const, hundred: false } : {}),
      company: r.tally?.company ?? r.ours[0].company,
      customerName: r.tally?.customerId ? (names.get(r.tally.customerId) ?? null) : null,
      oursCustomerName: r.ours[0] ? (names.get(r.ours[0].customerId) ?? null) : null,
      review: stands ? { reason: v.reason, by: v.by } : null,
      waitingBy: r.waiting ? (reportedBy.get(r.waiting.id) ?? null) : null,
    };
  });
});

export const RECEIPT_ORDER: ReceiptStatus[] = ["missing", "differs", "elsewhere", "only_here", "match"];

export async function receiptsFor(company: string) {
  const [all, rules] = await Promise.all([receiptComparison(), receiptRules()]);
  return { from: rules.from, rows: all.filter((r) => r.company === company) };
}

/** How many of a company's receipts want a look: the number on the tab. */
export async function receiptsToLookAt(company: string): Promise<number> {
  return (await receiptComparison()).filter((r) => r.company === company && NEEDS_LOOK.includes(r.status)).length;
}

export async function receiptByKey(key: string): Promise<ReceiptView | null> {
  return (await receiptComparison()).find((r) => r.key === key) ?? null;
}

/** Everything the Enter dialog shows: the receipt, whose bills are open in that company, and Tally's balance. */
export async function receiptEntry(key: string, customerId?: string) {
  const row = await receiptByKey(key);
  if (!row?.tally) return null;
  const who = customerId ?? row.tally.customerId;
  const [config, day, mine, [ledger]] = await Promise.all([
    getConfig(),
    today(),
    companyOfBill(),
    db.select({ closing: tallyLedgers.closingPaise }).from(tallyLedgers).where(and(eq(tallyLedgers.company, row.company), eq(tallyLedgers.guid, key.split("|").at(-1)!))),
  ]);
  const [customer] = who ? await db.select({ id: customers.id, name: customers.name }).from(customers).where(eq(customers.id, who)) : [];
  const bills = customer ? (await openBillsFor(customer.id)).filter((b) => mine(b.billNo) === row.company) : [];
  const modes = config["payments.modes"].filter((m) => m !== "Adjustment" && m !== "Credit note");
  return {
    key,
    status: row.status,
    waiting: !!row.waiting,
    tally: row.tally,
    customer: customer ?? null,
    bills: bills.map((b) => ({ id: b.id, billNo: b.billNo, billDate: b.billDate, amount: b.amount, paid: b.paid, balance: b.balance })),
    tallyBalancePaise: ledger?.closing ?? null,
    today: day,
    modes,
    datedModes: config["payments.datedModes"],
    referenceRequiredModes: config["payments.referenceRequiredModes"],
    allowOnAccount: config["payments.allowOnAccountRemainder"],
    defaultOption: config["payments.defaultAllocation"],
    mode: modes.find((m) => (row.tally!.isCash ? /cash/i : /transfer/i).test(m)) ?? modes[0],
  };
}
export type ReceiptEntry = NonNullable<Awaited<ReturnType<typeof receiptEntry>>>;

/** A customer's Tally receipts nobody has entered, from the last month — what Record a payment checks the typed amount against. */
export async function unenteredFor(customerId: string): Promise<TallyReceipt[]> {
  const since = addDays(await today(), -30);
  return (await receiptComparison()).flatMap((r) => (r.status === "missing" && !r.waiting && r.tally?.customerId === customerId && r.tally.date >= since ? [r.tally] : []));
}
