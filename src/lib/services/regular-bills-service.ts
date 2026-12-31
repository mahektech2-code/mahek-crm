import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { regularBillAlerts, regularBills } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { lastMonths, ordinal, readRegular, repeatsMonthly, type BillPayment, type RegularBill, type RegularState } from "@/lib/engines/regular-bills";
import { money, monthLabel } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { expenseCompanyOfTally } from "@/lib/engines/expense-matching";
import { expenseCategoryNames, ledgerRoles, tallyMoneyCompanies } from "@/lib/services/tally-read-service";

/* ---------------------------------------------------------------------------
 * REGULAR BILLS — what Tally shows being paid every month. Found, not typed:
 * a ledger of a utility, rent or internet category paid in each of the last
 * three months is one. Accounts add others, or say a found one is not. See
 * "Regular bills" in docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

const rowsOf = <T,>(r: unknown) => r as T[];
export const regularKey = (company: string, ledgerGuid: string) => `${company}|${ledgerGuid}`;

/** Every payment to a ledger that is not our own money, since a day: one per voucher. */
async function ledgerPayments(company: string, from: string) {
  const rows = rowsOf<{ guid: string; date: string; paise: string; narration: string | null }>(
    await db.execute(sql`
      select l.ledger_guid as guid, v.voucher_date::text as date, sum(l.amount_paise)::text as paise,
             (select max(n.narration) from tally_voucher_lines n where n.company = v.company and n.voucher_guid = v.guid) as narration
        from tally_vouchers v join tally_voucher_lines l on l.company = v.company and l.voucher_guid = v.guid and not l.is_money and l.ledger_guid is not null
       where v.company = ${company} and v.voucher_date >= ${from} and v.removed_at is null and not v.cancelled and not v.optional
         and exists (select 1 from tally_voucher_lines m where m.company = v.company and m.voucher_guid = v.guid and m.is_money and m.amount_paise < 0)
       group by l.ledger_guid, v.company, v.guid, v.voucher_date
      having sum(l.amount_paise) > 0
       order by v.voucher_date desc`),
  );
  const by = new Map<string, Array<BillPayment & { narration: string | null }>>();
  for (const r of rows) by.set(r.guid, [...(by.get(r.guid) ?? []), { date: r.date, amountPaise: Number(r.paise), narration: r.narration }]);
  return by;
}

export type RegularBillRow = RegularBill & {
  key: string;
  company: string;
  companyLabel: "mahek" | "melody";
  ledgerGuid: string;
  /** "Office rent". */
  name: string;
  /** The Tally ledger. */
  ledger: string;
  added: boolean;
  payments: Array<BillPayment & { narration: string | null }>;
};

export async function regularBillsList(): Promise<{ months: string[]; rows: RegularBillRow[]; higherPercent: number }> {
  const [companies, config, day, said, subs] = await Promise.all([tallyMoneyCompanies(), getConfig(), today(), db.select().from(regularBills), expenseCategoryNames()]);
  const rules = { higherPercent: config["expenses.regularBillHigherPercent"], graceDays: config["expenses.regularBillGraceDays"], maxPerMonth: config["expenses.regularBillMaxPerMonth"] };
  const prefixes = config["expenses.regularBillCategories"].split(",").map((s) => s.trim()).filter(Boolean);
  const inCategory = (code: string | null) => !!code && prefixes.some((p) => code === p || code.startsWith(`${p}-`));
  const names = new Map(subs.map((s) => [s.code, s.name]));
  const words = new Map(said.map((r) => [regularKey(r.company, r.ledgerGuid), r]));
  const months = lastMonths(day, 4);
  const rows: RegularBillRow[] = [];
  for (const { company } of companies) {
    const [ledgers, paid] = await Promise.all([ledgerRoles(company), ledgerPayments(company, `${months[0]}-01`)]);
    for (const l of ledgers) {
      const w = words.get(regularKey(company, l.guid));
      const payments = paid.get(l.guid) ?? [];
      const found = l.role.kind === "expense" && inCategory(l.role.subcategory) && repeatsMonthly(payments, day, rules.maxPerMonth);
      if (w ? !w.followed : !found || l.removedAt) continue;
      rows.push({
        ...readRegular(payments, day, rules, { usualPaise: w?.usualPaise, byDay: w?.byDay }),
        key: regularKey(company, l.guid),
        company,
        companyLabel: expenseCompanyOfTally(company),
        ledgerGuid: l.guid,
        name: w?.name ?? (l.role.subcategory ? names.get(l.role.subcategory) : null) ?? l.name,
        ledger: l.name,
        added: !!w,
        payments,
      });
    }
  }
  rows.sort((a, b) => Math.max(...b.months.map((m) => m.paise)) - Math.max(...a.months.map((m) => m.paise)) || a.name.localeCompare(b.name));
  return { months, rows, higherPercent: rules.higherPercent };
}

/** Ledgers a regular bill can be added on: any with a payment in the last months that is not already followed. */
export async function regularBillChoices(rows: RegularBillRow[]): Promise<Array<{ company: string; ledgerGuid: string; ledger: string }>> {
  const have = new Set(rows.map((r) => r.key));
  const out: Array<{ company: string; ledgerGuid: string; ledger: string }> = [];
  const from = `${lastMonths(await today(), 6)[0]}-01`;
  for (const { company } of await tallyMoneyCompanies()) {
    const [ledgers, paid] = await Promise.all([ledgerRoles(company), ledgerPayments(company, from)]);
    for (const l of ledgers) if (!l.removedAt && l.role.kind !== "money" && l.role.kind !== "customer" && paid.has(l.guid) && !have.has(regularKey(company, l.guid))) out.push({ company, ledgerGuid: l.guid, ledger: l.name });
  }
  return out.sort((a, b) => a.ledger.localeCompare(b.ledger));
}

/** Everybody on the Accounts desk who can confirm a payment and holds Expenses. */
export async function expenseAccountsIds(): Promise<string[]> {
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`
      select distinct u.id from users u join app_access a on a.user_id = u.id and a.app = 'accounts'
       where u.active and a.role in ('manager', 'admin')
         and (a.role = 'admin'
              or not exists (select 1 from app_module_access m where m.user_id = u.id and m.app = 'accounts')
              or exists (select 1 from app_module_access m where m.user_id = u.id and m.app = 'accounts' and m.module = 'accounts.expenses'))`),
  );
  return rows.map((r) => r.id);
}

const TOLD: Partial<Record<RegularState, true>> = { late: true, higher: true, short: true };

/** Tells Accounts once a month about each bill that is late, short or higher than usual. Claimed first, so two runs tell once. */
export async function tellRegularBills(): Promise<number> {
  const { rows, months } = await regularBillsList();
  const month = months[3];
  const due = rows.filter((r) => TOLD[r.state]);
  if (!due.length) return 0;
  const people = await expenseAccountsIds();
  if (!people.length) return 0;
  let n = 0;
  for (const r of due) {
    const [claimed] = await db.insert(regularBillAlerts).values({ company: r.company, ledgerGuid: r.ledgerGuid, month, kind: r.state }).onConflictDoNothing().returning({ m: regularBillAlerts.month });
    if (!claimed) continue;
    const now = r.months[3].paise;
    const said =
      r.state === "higher"
        ? { title: `${r.name} is higher than usual`, body: `${r.ledger}: ${money(now)} this month, usually ${money(r.usualPaise!)}.` }
        : r.state === "late"
          ? { title: `${r.name} is not paid yet`, body: `${r.ledger}: usually paid by the ${ordinal(r.byDay!)}${r.usualPaise ? `, about ${money(r.usualPaise)}` : ""}. Tally has no payment for ${monthLabel(month)}.` }
          : { title: `${r.name}: ${r.missing} of ${r.usualCount} bills not paid yet`, body: `${r.ledger}: ${money(now)} this month, usually ${money(r.usualPaise!)}.` };
    await notifyEvent("orders.regularBill.look", { to: { accounts: people }, message: { kind: "warn", ...said, href: "/accounts/expenses?tab=regular" } });
    n++;
  }
  return n;
}
