import "server-only";
import { and, desc, eq, gt, gte, ilike, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { bills, customers, tallyLedgers, tallyVouchers } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { compareDebtors, compareSales, linkParties, summariseSales, type DebtorRow, type MahekDebtor, type SaleRow } from "@/lib/engines/tally-compare";
import { lastGoodTallyRun } from "@/lib/services/tally-sync-service";

/* ---------------------------------------------------------------------------
 * What Accounts sees of Tally — read from the stored copy, never from Tally
 * itself, so the screen opens in the evening when the PCs are off and says
 * how old its copy is. See docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

/** The company the last good read was of — the one every screen shows. */
export async function currentTallyCompany(): Promise<{ company: string; readAt: Date } | null> {
  const run = await lastGoodTallyRun();
  return run?.company ? { company: run.company, readAt: run.finishedAt ?? run.startedAt } : null;
}

const salesTypes = (raw: string) => raw.split(",").map((s) => s.trim()).filter(Boolean);

async function liveSales(company: string) {
  const config = await getConfig();
  const types = salesTypes(config["tally.salesVoucherTypes"]);
  return db
    .select({
      guid: tallyVouchers.guid,
      number: tallyVouchers.voucherNumber,
      date: tallyVouchers.voucherDate,
      party: tallyVouchers.party,
      amountPaise: tallyVouchers.amountPaise,
    })
    .from(tallyVouchers)
    .where(
      and(
        eq(tallyVouchers.company, company),
        types.length ? inArray(tallyVouchers.voucherType, types) : sql`false`,
        eq(tallyVouchers.cancelled, false),
        eq(tallyVouchers.optional, false),
        isNull(tallyVouchers.removedAt),
      ),
    );
}

/** Every Tally bill against every MahekOne bill of the same books. */
export async function tallySalesComparison(company: string) {
  const config = await getConfig();
  const sales = await liveSales(company);
  // The books start where Tally's earliest voucher does; a bill before that
  // belongs to last year's company, not to a gap in this one.
  const from = sales.reduce((m, s) => (s.date < m ? s.date : m), sales[0]?.date ?? "9999-12-31");
  const mahek = await db
    .select({
      billNo: bills.billNo,
      billDate: bills.billDate,
      amount: bills.amount,
      customerId: bills.customerId,
      customerName: customers.name,
    })
    .from(bills)
    .innerJoin(customers, eq(customers.id, bills.customerId))
    .where(gte(bills.billDate, from));
  const rows = compareSales({ vouchers: sales, bills: mahek, from, tolerancePaise: config["tally.amountTolerancePaise"] });
  return { rows, summary: summariseSales(rows), from };
}

/** What each customer owes, in Tally and here, linked through the bills both agree on. */
export async function tallyDebtors(company: string, sales?: SaleRow[]): Promise<DebtorRow[]> {
  const config = await getConfig();
  const rows = sales ?? (await tallySalesComparison(company)).rows;
  const links = linkParties(rows);
  const ledgers = await db
    .select({ guid: tallyLedgers.guid, name: tallyLedgers.name, parent: tallyLedgers.parent, closingPaise: tallyLedgers.closingPaise })
    .from(tallyLedgers)
    .where(and(eq(tallyLedgers.company, company), eq(tallyLedgers.primaryGroup, "Sundry Debtors"), isNull(tallyLedgers.removedAt)));
  const linkedIds = [...new Set(links.values())];
  const owing = await db
    .select({ customerId: customers.id, name: customers.name, outstanding: customers.outstanding })
    .from(customers)
    .where(and(isNull(customers.deletedAt), linkedIds.length ? or(gt(customers.outstanding, 0), inArray(customers.id, linkedIds)) : gt(customers.outstanding, 0)));
  const debtors = new Map<string, MahekDebtor>(owing.map((c) => [c.customerId, c]));
  return compareDebtors({ ledgers, links, debtors, tolerancePaise: config["tally.amountTolerancePaise"] });
}

export type VoucherFilter = { type: string | null; q: string | null; from: string | null; to: string | null };

/** The voucher list, newest first, capped — a search narrows it rather than a pager. */
export async function tallyVoucherList(company: string, f: VoucherFilter, limit = 300) {
  const where = and(
    eq(tallyVouchers.company, company),
    isNull(tallyVouchers.removedAt),
    f.type ? eq(tallyVouchers.voucherType, f.type) : undefined,
    f.from ? gte(tallyVouchers.voucherDate, f.from) : undefined,
    f.to ? lte(tallyVouchers.voucherDate, f.to) : undefined,
    f.q ? or(ilike(tallyVouchers.voucherNumber, `%${f.q}%`), ilike(tallyVouchers.party, `%${f.q}%`)) : undefined,
  );
  const [rows, [total], types] = await Promise.all([
    db.select().from(tallyVouchers).where(where).orderBy(desc(tallyVouchers.voucherDate), desc(tallyVouchers.alterId)).limit(limit),
    db.select({ n: sql<number>`count(*)::int`, paise: sql<number>`coalesce(sum(${tallyVouchers.amountPaise}), 0)::bigint` }).from(tallyVouchers).where(where),
    db
      .select({ type: tallyVouchers.voucherType, n: sql<number>`count(*)::int` })
      .from(tallyVouchers)
      .where(and(eq(tallyVouchers.company, company), isNull(tallyVouchers.removedAt)))
      .groupBy(tallyVouchers.voucherType)
      .orderBy(desc(sql`count(*)`)),
  ]);
  return { rows, total: { n: total?.n ?? 0, paise: Number(total?.paise ?? 0) }, types };
}

/** Counts for the console: what the stored copy holds. */
export async function tallyCopyCounts(company: string) {
  const [[l], [v]] = await Promise.all([
    db
      .select({ live: sql<number>`count(*) filter (where removed_at is null)::int`, removed: sql<number>`count(*) filter (where removed_at is not null)::int` })
      .from(tallyLedgers)
      .where(eq(tallyLedgers.company, company)),
    db
      .select({
        live: sql<number>`count(*) filter (where removed_at is null)::int`,
        removed: sql<number>`count(*) filter (where removed_at is not null)::int`,
        newest: sql<string | null>`max(voucher_date) filter (where removed_at is null)`,
      })
      .from(tallyVouchers)
      .where(eq(tallyVouchers.company, company)),
  ]);
  return { ledgers: l?.live ?? 0, ledgersRemoved: l?.removed ?? 0, vouchers: v?.live ?? 0, vouchersRemoved: v?.removed ?? 0, newestVoucher: v?.newest ?? null };
}
