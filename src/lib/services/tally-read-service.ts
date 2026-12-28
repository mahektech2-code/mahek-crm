import "server-only";
import { cache } from "react";
import { and, desc, eq, gte, ilike, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { bills, customers, expenseCategories, expenseSubcategories, tallyCompanies, tallyLedgerRoles, tallyLedgers, tallyVoucherLines, tallyVouchers, users } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { compareDebtors, compareSales, linkParties, summariseSales, type DebtorRow, type MahekDebtor, type SaleRow } from "@/lib/engines/tally-compare";
import { billPrefix } from "@/lib/engines/tally-receipts";
import { isLedgerKind, isMoneyLedger, movementsOf, suggestLedger, type LedgerRole, type Movement } from "@/lib/tally/ledger-map";
import { lastGoodTallyRun } from "@/lib/services/tally-sync-service";
import { correctedNumbersWaiting } from "@/lib/services/cancelled-invoices";

/* ---------------------------------------------------------------------------
 * What Accounts sees of Tally — read from the stored copy, never from Tally
 * itself, so the screen opens in the evening when the PCs are off and says
 * how old its copy is. See docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

/** The company the last good read was of — the one every screen shows. */
export const currentTallyCompany = cache(async (): Promise<{ company: string; readAt: Date } | null> => {
  const run = await lastGoodTallyRun();
  return run?.company ? { company: run.company, readAt: run.finishedAt ?? run.startedAt } : null;
});

const salesTypes = (raw: string) => raw.split(",").map((s) => s.trim()).filter(Boolean);

const liveSales = cache(async (company: string) => {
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
});

/** Every Tally bill against every MahekOne bill of the same books. */
export const tallySalesComparison = cache(async (company: string) => {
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
  return { rows, summary: summariseSales(rows), from, corrected: await correctedNumbersWaiting() };
});

/**
 * Which company's books a bill number is in, by its first word: `M/…` is
 * Melody's because Melody's own Tally bills under it. One no other company
 * bills under is the main company's.
 */
export const companyOfBill = cache(async (): Promise<(billNo: string) => string | null> => {
  const companies = await tallyMoneyCompanies();
  const main = (await currentTallyCompany())?.company ?? companies[0]?.company ?? null;
  const by = new Map<string, string>();
  for (const c of companies) {
    if (c.company === main) continue;
    for (const s of await liveSales(c.company)) if (s.number) by.set(billPrefix(s.number), c.company);
  }
  if (main) for (const s of await liveSales(main)) if (s.number) by.delete(billPrefix(s.number));
  return (billNo) => by.get(billPrefix(billNo)) ?? main;
});

/** What each customer owes, in Tally and here, linked through the bills both agree on. */
export async function tallyDebtors(company: string, sales?: SaleRow[]): Promise<DebtorRow[]> {
  const config = await getConfig();
  const rows = sales ?? (await tallySalesComparison(company)).rows;
  const links = linkParties(rows);
  const ledgers = await db
    .select({ guid: tallyLedgers.guid, name: tallyLedgers.name, parent: tallyLedgers.parent, closingPaise: tallyLedgers.closingPaise })
    .from(tallyLedgers)
    .where(and(eq(tallyLedgers.company, company), eq(tallyLedgers.primaryGroup, "Sundry Debtors"), isNull(tallyLedgers.removedAt)));
  /* Only this company's bills: a customer billed by both owes each its own. */
  const mine = await companyOfBill();
  const open = await db
    .select({ customerId: bills.customerId, name: customers.name, billNo: bills.billNo, left: sql<string>`${bills.amount} - ${bills.paidAmount}` })
    .from(bills)
    .innerJoin(customers, eq(customers.id, bills.customerId))
    .where(and(isNull(customers.deletedAt), eq(bills.paymentPosition, "stated"), sql`${bills.amount} > ${bills.paidAmount}`));
  const debtors = new Map<string, MahekDebtor>();
  for (const b of open) {
    if (mine(b.billNo) !== company) continue;
    const d = debtors.get(b.customerId) ?? { customerId: b.customerId, name: b.name, outstanding: 0 };
    d.outstanding += Number(b.left);
    debtors.set(b.customerId, d);
  }
  const quiet = [...new Set(links.values())].filter((id) => !debtors.has(id));
  if (quiet.length) for (const c of await db.select({ id: customers.id, name: customers.name }).from(customers).where(inArray(customers.id, quiet))) debtors.set(c.id, { customerId: c.id, name: c.name, outstanding: 0 });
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

/* ----------------------------------------------------------- money in and out */

/** Every company whose bank and cash lines are kept, the main one first. */
export async function tallyMoneyCompanies() {
  const [rows, current] = await Promise.all([db.select().from(tallyCompanies).orderBy(tallyCompanies.company), currentTallyCompany()]);
  return rows.sort((a, b) => Number(b.company === current?.company) - Number(a.company === current?.company));
}

/** What each ledger of a company is for: a person's word where there is one, else the suggestion. */
export async function ledgerRoles(company: string) {
  const [ledgers, roles] = await Promise.all([
    db
      .select({ guid: tallyLedgers.guid, name: tallyLedgers.name, parent: tallyLedgers.parent, primaryGroup: tallyLedgers.primaryGroup, openingPaise: tallyLedgers.openingPaise, closingPaise: tallyLedgers.closingPaise, removedAt: tallyLedgers.removedAt })
      .from(tallyLedgers)
      .where(eq(tallyLedgers.company, company)),
    db
      .select({ guid: tallyLedgerRoles.ledgerGuid, kind: tallyLedgerRoles.kind, subcategory: tallyLedgerRoles.subcategoryCode, by: users.name, at: tallyLedgerRoles.confirmedAt })
      .from(tallyLedgerRoles)
      .leftJoin(users, eq(users.id, tallyLedgerRoles.confirmedById))
      .where(eq(tallyLedgerRoles.company, company)),
  ]);
  const said = new Map(roles.map((r) => [r.guid, r]));
  return ledgers.map((l) => {
    const r = said.get(l.guid);
    const role: LedgerRole = r && isLedgerKind(r.kind) ? { kind: r.kind, subcategory: r.subcategory } : suggestLedger(l);
    return { ...l, role, confirmed: r ? { by: r.by, at: r.at } : null };
  });
}

export async function expenseCategoryNames() {
  const rows = await db
    .select({ code: expenseSubcategories.code, name: expenseSubcategories.name, category: expenseCategories.name, categoryCode: expenseCategories.code })
    .from(expenseSubcategories)
    .innerJoin(expenseCategories, eq(expenseCategories.code, expenseSubcategories.categoryCode))
    .where(and(eq(expenseSubcategories.active, true), eq(expenseCategories.active, true)))
    .orderBy(expenseCategories.sort, expenseSubcategories.sort);
  return rows;
}

/** A company's bank and cash movements between two days, newest first. */
export async function tallyMovements(company: string, from: string, to: string): Promise<Movement[]> {
  const live = and(
    eq(tallyVouchers.company, company),
    isNull(tallyVouchers.removedAt),
    eq(tallyVouchers.cancelled, false),
    eq(tallyVouchers.optional, false),
    gte(tallyVouchers.voucherDate, from),
    lte(tallyVouchers.voucherDate, to),
  );
  const onVoucher = and(eq(tallyVoucherLines.company, tallyVouchers.company), eq(tallyVoucherLines.voucherGuid, tallyVouchers.guid));
  const [ledgers, rows] = await Promise.all([
    ledgerRoles(company),
    db
      .select({
        voucher: { guid: tallyVouchers.guid, date: tallyVouchers.voucherDate, type: tallyVouchers.voucherType, number: tallyVouchers.voucherNumber, alterId: tallyVouchers.alterId },
        line: tallyVoucherLines,
      })
      .from(tallyVouchers)
      .innerJoin(tallyVoucherLines, onVoucher)
      .where(live)
      .orderBy(desc(tallyVouchers.voucherDate), desc(tallyVouchers.alterId), tallyVoucherLines.lineNo),
  ]);
  const byGuid = new Map(ledgers.map((l) => [l.guid, l.role]));
  const vouchers = [...new Map(rows.map((r) => [r.voucher.guid, r.voucher])).values()];
  return movementsOf(vouchers, rows.map((r) => r.line), (guid) => (guid ? byGuid.get(guid) : undefined) ?? { kind: "unknown", subcategory: null });
}

/**
 * Each bank and cash account: Tally's own balance, and the opening plus every
 * line read here. The two agreeing is the proof no movement was missed.
 */
export async function tallyAccounts(company: string) {
  const [ledgers, sums] = await Promise.all([
    db
      .select({ guid: tallyLedgers.guid, name: tallyLedgers.name, primaryGroup: tallyLedgers.primaryGroup, openingPaise: tallyLedgers.openingPaise, closingPaise: tallyLedgers.closingPaise })
      .from(tallyLedgers)
      .where(and(eq(tallyLedgers.company, company), isNull(tallyLedgers.removedAt))),
    db
      .select({ guid: tallyVoucherLines.ledgerGuid, n: sql<number>`count(*)::int`, paise: sql<string>`coalesce(sum(${tallyVoucherLines.amountPaise}), 0)` })
      .from(tallyVoucherLines)
      .innerJoin(tallyVouchers, and(eq(tallyVouchers.company, tallyVoucherLines.company), eq(tallyVouchers.guid, tallyVoucherLines.voucherGuid)))
      .where(
        and(eq(tallyVoucherLines.company, company), eq(tallyVoucherLines.isMoney, true), isNull(tallyVouchers.removedAt), eq(tallyVouchers.cancelled, false), eq(tallyVouchers.optional, false)),
      )
      .groupBy(tallyVoucherLines.ledgerGuid),
  ]);
  const by = new Map(sums.map((s) => [s.guid, s]));
  return ledgers
    .filter(isMoneyLedger)
    .map((l) => {
      const s = by.get(l.guid);
      return { guid: l.guid, name: l.name, movements: s?.n ?? 0, closingPaise: l.closingPaise, diffPaise: l.closingPaise - (l.openingPaise + Number(s?.paise ?? 0)) };
    })
    .filter((a) => a.movements || a.closingPaise)
    .sort((a, b) => b.movements - a.movements || a.name.localeCompare(b.name));
}

/**
 * The ledgers somebody should say the purpose of: every one that is not plainly
 * a customer, a supplier or our own account, and that has money on it.
 */
export async function tallyLedgerPurposes(company: string) {
  const [ledgers, used] = await Promise.all([
    ledgerRoles(company),
    db
      .select({ guid: tallyVoucherLines.ledgerGuid, n: sql<number>`count(distinct ${tallyVoucherLines.voucherGuid})::int` })
      .from(tallyVoucherLines)
      .where(and(eq(tallyVoucherLines.company, company), eq(tallyVoucherLines.isMoney, false)))
      .groupBy(tallyVoucherLines.ledgerGuid),
  ]);
  const uses = new Map(used.map((u) => [u.guid, u.n]));
  return ledgers
    .map((l) => ({ ...l, payments: uses.get(l.guid) ?? 0 }))
    .filter((l) => !l.removedAt && (l.confirmed || (!["customer", "supplier", "money"].includes(l.role.kind) && (l.payments > 0 || l.closingPaise !== 0))))
    .sort((a, b) => b.payments - a.payments || Math.abs(b.closingPaise) - Math.abs(a.closingPaise) || a.name.localeCompare(b.name));
}
