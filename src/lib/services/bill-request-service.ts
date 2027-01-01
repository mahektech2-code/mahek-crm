import "server-only";
import { and, eq, gte, inArray, isNull, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers, tallyEinvoices, tallyLedgers, tallyVouchers } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { findTallyBill, partyKey, waitTone } from "@/lib/erp/engines/bill-request";
import { invoiceKey } from "@/lib/erp/engines/order-flow";
import { addDaysIso } from "@/lib/erp/engines/sales";
import { businessDate, calendarDate, dayBoundaryWindow } from "@/lib/business-date";
import { billedRequestsBetween, openBillRequests, type BilledRequestRow, type BillRequestRow } from "@/lib/erp/screens/sales";
import { matchKey } from "@/lib/engines/tally-compare";
import { tallyStanding, type TallyStanding } from "@/lib/tally/billed-today";
import { currentTallyCompany } from "./tally-read-service";
import { deadInvoiceNumbers } from "@/lib/services/cancelled-invoices";

/* ---------------------------------------------------------------------------
 * ACCOUNTS → BILLS TO MAKE IN TALLY. Every bill the factory has asked for,
 * oldest first, with what to type into Tally and — where the half-hourly read
 * of Tally already holds a sales voucher that is plainly this bill — that
 * voucher, so Accounts confirm rather than retype. See "Bill requested" in
 * docs/agents/erp.md.
 * ------------------------------------------------------------------------- */

export type FoundInTally = { number: string; date: string; party: string | null; amountPaise: number };

export type BillToMake = BillRequestRow & {
  tone: "ok" | "warn" | "late";
  found: FoundInTally | null;
  /** Other requests for the same billing party on the same day — offered as one Tally invoice. */
  together: string[];
};

export type BillsToMake = {
  rows: BillToMake[];
  amberMinutes: number;
  redMinutes: number;
  /** When MahekOne last read Tally, so "Not in Tally yet" says how old it is. */
  tallyReadAt: string | null;
};

export async function billsToMake(nowMs: number): Promise<BillsToMake> {
  const [rows, config, current] = await Promise.all([openBillRequests(nowMs), getConfig(), currentTallyCompany()]);
  const amber = config["erp.billRequests.amberMinutes"];
  const red = config["erp.billRequests.redMinutes"];
  const found = current ? await foundInTally(rows, current.company, config["tally.salesVoucherTypes"], config["tally.amountTolerancePaise"]) : new Map<string, FoundInTally>();
  /* The Indian day it was asked on: a request at 1am IST is that day, not the UTC day before. */
  const day = (iso: string) => calendarDate(new Date(iso));
  return {
    amberMinutes: amber,
    redMinutes: red,
    tallyReadAt: current?.readAt.toISOString() ?? null,
    rows: rows.map((r) => ({
      ...r,
      tone: waitTone(r.waitedMinutes, amber, red),
      found: found.get(r.requestId) ?? null,
      together: rows
        .filter((o) => o.requestId !== r.requestId && o.billingId === r.billingId && day(o.requestedAt) === day(r.requestedAt) && (o.status === "requested" || o.startedById === r.startedById))
        .map((o) => o.requestId),
    })),
  };
}

/**
 * THE TALLY VOUCHER THAT IS EACH BILL, where exactly one fits
 * (`findTallyBill`): a live sales voucher of the same party — by the
 * customer's name or any Tally ledger carrying its GSTIN — for the same
 * total, made no earlier than the day before it was asked for, and whose
 * number no order carries yet.
 */
async function foundInTally(rows: BillRequestRow[], company: string, typesRaw: string, tolerancePaise: number): Promise<Map<string, FoundInTally>> {
  const out = new Map<string, FoundInTally>();
  if (!rows.length) return out;
  const types = typesRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!types.length) return out;
  const earliest = calendarDate(new Date(rows.reduce((m, r) => (r.requestedAt < m ? r.requestedAt : m), rows[0].requestedAt)));
  const since = addDaysIso(earliest, -1);
  const vouchers = await db
    .select({ number: tallyVouchers.voucherNumber, date: tallyVouchers.voucherDate, party: tallyVouchers.party, amountPaise: tallyVouchers.amountPaise })
    .from(tallyVouchers)
    .where(
      and(
        eq(tallyVouchers.company, company),
        inArray(tallyVouchers.voucherType, types),
        eq(tallyVouchers.cancelled, false),
        eq(tallyVouchers.optional, false),
        isNull(tallyVouchers.removedAt),
        gte(tallyVouchers.voucherDate, since),
      ),
    );
  if (!vouchers.length) return out;
  /* A number some order already carries is that order's bill, never this one. */
  const keys = [...new Set(vouchers.map((v) => invoiceKey(v.number)).filter((k): k is string => !!k))];
  const taken = new Set<string>();
  if (keys.length) {
    const used = (await db.execute(sql`
      select distinct upper(regexp_replace(o.tally_bill_no, '[[:space:]]', '', 'g')) as k from erp_orders o
       where o.tally_bill_no is not null and o.status <> 'Cancel'
         /* Billed orders only, as invoiceHolders reads it: a number Undo billing left behind is free. */
         and (o.entry_status = 'Done' or exists (select 1 from erp_order_details d where d.order_id = o.id))
         and upper(regexp_replace(o.tally_bill_no, '[[:space:]]', '', 'g')) in ${keys}
    `)) as unknown as { k: string }[];
    for (const u of used) taken.add(u.k);
    /* Nor is one an administrator cancelled or moved away from: Tally may still hold it until somebody updates it. */
    for (const n of await deadInvoiceNumbers()) taken.add(invoiceKey(n)!);
  }
  /* The names Tally may call each customer: its own, and every debtor ledger carrying its GSTIN. */
  const ids = [...new Set(rows.map((r) => r.billingId))];
  const gst = await db.select({ id: customers.id, gstin: customers.gstin }).from(customers).where(and(inArray(customers.id, ids), isNotNull(customers.gstin)));
  const gstins = [...new Set(gst.map((g) => g.gstin!.trim().toUpperCase()).filter(Boolean))];
  const ledgers = gstins.length
    ? await db
        .select({ name: tallyLedgers.name, gstin: tallyLedgers.gstin })
        .from(tallyLedgers)
        .where(and(eq(tallyLedgers.company, company), isNull(tallyLedgers.removedAt), inArray(sql`upper(trim(${tallyLedgers.gstin}))`, gstins)))
    : [];
  const namesByGstin = new Map<string, string[]>();
  for (const l of ledgers) {
    const k = (l.gstin ?? "").trim().toUpperCase();
    namesByGstin.set(k, [...(namesByGstin.get(k) ?? []), l.name]);
  }
  const gstinOf = new Map(gst.map((g) => [g.id, g.gstin!.trim().toUpperCase()]));
  const candidates = vouchers.map((v) => ({ voucherNumber: v.number, voucherDate: v.date, party: v.party, amountPaise: v.amountPaise, taken: taken.has(invoiceKey(v.number) ?? "") }));
  for (const r of rows) {
    const names = [r.billingName, ...(namesByGstin.get(gstinOf.get(r.billingId) ?? "") ?? [])];
    const hit = findTallyBill({ partyNames: names, totalPaise: r.totalPaise, requestedOn: calendarDate(new Date(r.requestedAt)), tolerancePaise }, candidates);
    if (hit?.voucherNumber) out.set(r.requestId, { number: hit.voucherNumber, date: hit.voucherDate, party: hit.party, amountPaise: hit.amountPaise });
  }
  /* One voucher is one bill: where it fits two requests (two orders of the same total), it is offered to neither. */
  const seen = new Map<string, number>();
  for (const f of out.values()) seen.set(partyKey(f.number), (seen.get(partyKey(f.number)) ?? 0) + 1);
  for (const [id, f] of out) if ((seen.get(partyKey(f.number)) ?? 0) > 1) out.delete(id);
  return out;
}

/* ---------------------------------------------------------------------------
 * BILLED TODAY. Every bill Accounts confirmed today, either way, and what the
 * reads of Tally since have found under its number: the voucher and its total
 * (`tallyStanding`), and the e-invoice and e-way bill Accounts made in Tally
 * after it (`tally_einvoices`). See "Billed today" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

export type BilledEinvoice = { irn: string | null; ackNo: string | null; ackDate: string | null; irnCancelled: boolean; ewayBillNo: string | null; ewayBillDate: string | null };

export type BilledToday = BilledRequestRow & {
  standing: TallyStanding;
  einvoice: BilledEinvoice | null;
};

export type BilledTodayList = {
  rows: BilledToday[];
  day: string;
  /** When MahekOne last read Tally, so "not seen yet" says how old the look is. */
  tallyReadAt: string | null;
  seenWithinMinutes: number;
  /** The e-invoice read is off (`tally.einvoiceDays` 0), so a blank column means nothing. */
  einvoiceOff: boolean;
};

export async function billedToday(nowMs: number): Promise<BilledTodayList> {
  const config = await getConfig();
  /* Today as the working day has it — the window is asked for, never a hand-made offset (AGENTS.md). */
  const wd = { timezone: config["workingDay.timezone"], dayBoundaryHour: config["workingDay.dayBoundaryHour"], workingDays: config["workingDay.workingDays"] };
  const day = businessDate(new Date(nowMs), wd);
  const w = dayBoundaryWindow(day, wd);
  const [rows, current] = await Promise.all([billedRequestsBetween(new Date(w.start), new Date(w.end)), currentTallyCompany()]);
  const seenWithin = config["tally.seenWithinMinutes"];
  const keys = [...new Set(rows.map((r) => matchKey(r.invoiceNo)).filter(Boolean))];
  const vouchers = new Map<string, { guid: string; amountPaise: number }>();
  const einvoices = new Map<string, BilledEinvoice>();
  if (current && keys.length) {
    const types = config["tally.salesVoucherTypes"].split(",").map((s) => s.trim()).filter(Boolean);
    const since = addDaysIso(day, -config["tally.einvoiceDays"] - 2);
    const found = types.length
      ? await db
          .select({ guid: tallyVouchers.guid, number: tallyVouchers.voucherNumber, amountPaise: tallyVouchers.amountPaise })
          .from(tallyVouchers)
          .where(
            and(
              eq(tallyVouchers.company, current.company),
              inArray(tallyVouchers.voucherType, types),
              eq(tallyVouchers.cancelled, false),
              eq(tallyVouchers.optional, false),
              isNull(tallyVouchers.removedAt),
              gte(tallyVouchers.voucherDate, addDaysIso(day, -7)),
            ),
          )
      : [];
    for (const v of found) {
      const k = v.number ? matchKey(v.number) : "";
      if (k && keys.includes(k) && !vouchers.has(k)) vouchers.set(k, { guid: v.guid, amountPaise: v.amountPaise });
    }
    const einv = await db
      .select()
      .from(tallyEinvoices)
      .where(and(eq(tallyEinvoices.company, current.company), gte(tallyEinvoices.voucherDate, since)));
    for (const e of einv) {
      const k = e.voucherNumber ? matchKey(e.voucherNumber) : "";
      if (k && keys.includes(k)) einvoices.set(k, { irn: e.irn, ackNo: e.ackNo, ackDate: e.ackDate, irnCancelled: e.irnCancelled, ewayBillNo: e.ewayBillNo, ewayBillDate: e.ewayBillDate });
    }
  }
  const readAtMs = current?.readAt.getTime() ?? null;
  return {
    day,
    tallyReadAt: current?.readAt.toISOString() ?? null,
    seenWithinMinutes: seenWithin,
    einvoiceOff: !config["tally.einvoiceDays"],
    rows: rows.map((r) => {
      const k = matchKey(r.invoiceNo);
      const v = vouchers.get(k);
      return {
        ...r,
        standing: tallyStanding({
          confirmedAtMs: Date.parse(r.confirmedAt),
          nowMs,
          lastReadAtMs: readAtMs,
          seenWithinMinutes: seenWithin,
          voucherPaise: v?.amountPaise ?? null,
          billPaise: r.totalPaise,
          tolerancePaise: config["tally.amountTolerancePaise"],
        }),
        einvoice: einvoices.get(k) ?? null,
      };
    }),
  };
}
