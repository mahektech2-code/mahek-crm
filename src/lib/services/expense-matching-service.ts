import "server-only";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { money } from "@/lib/format";
import { db } from "@/db";
import { attachments, expenseAiReads, expenseAllocations, expenseAssignments, expenseEntries, expenseSubcategories, users, type User } from "@/db/schema";
import { APP_TIMEZONE } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { entryLabel, statusOf } from "@/lib/engines/expense-entries";
import {
  adjustAllowance,
  expenseCompanyOfTally,
  lineState,
  pettyKey,
  settlementOf,
  suggestExpenses,
  suggestPayments,
  tallyKey,
  uses,
  type Alloc,
  type ExpenseForMatch,
  type LineState,
  type PaymentCandidate,
  type Settlement,
} from "@/lib/engines/expense-matching";
import { LEDGER_KINDS, type LedgerKind } from "@/lib/tally/ledger-map";
import { addDays } from "@/lib/format";
import { expenseDesk, type ExpenseRow } from "@/lib/services/expense-entry-service";
import { approvalStates } from "@/lib/services/expense-limits-service";
import { ledgerRoles, tallyMoneyCompanies } from "@/lib/services/tally-read-service";

/* ---------------------------------------------------------------------------
 * MATCHING, READ: what paid each expense, what each payment still has to
 * explain, and what looks like what. Every figure is derived from
 * `expense_allocations` and the live Tally and Petty Cash rows on each read —
 * nothing here is a cache. Writes: `lib/actions/expense-matching.ts`.
 * See "Matching" in docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

type Ex = Pick<typeof db, "execute">;
const rowsOf = <T>(r: unknown) => Array.from(r as Iterable<T>);

/** A Tally bank or cash line where money LEFT, with what the voucher says about it. */
export type TallyOut = {
  key: string;
  company: string;
  voucherGuid: string;
  ledgerGuid: string;
  account: string;
  date: string;
  type: string | null;
  number: string | null;
  absPaise: number;
  reference: string | null;
  narration: string | null;
  paidTo: string | null;
  otherGuid: string | null;
  isCash: boolean;
};

/**
 * Money that left a bank or cash ledger on a live voucher, one row per voucher
 * and ledger (never per line number: Tally may reorder a voucher's lines). A
 * voucher that also put money INTO one of our accounts is a transfer between
 * our own accounts and is not here.
 */
export async function tallyOutLines(where: { companies: string[]; from?: string; to?: string } | { keys: Array<{ company: string; voucherGuid: string; ledgerGuid: string }> }, ex: Ex = db): Promise<TallyOut[]> {
  let filter;
  if ("keys" in where) {
    if (!where.keys.length) return [];
    filter = sql`(l.company, l.voucher_guid, l.ledger_guid) in (${sql.join(
      where.keys.map((k) => sql`(${k.company}, ${k.voucherGuid}, ${k.ledgerGuid})`),
      sql`, `,
    )})`;
  } else {
    if (!where.companies.length) return [];
    filter = sql`l.company in (${sql.join(where.companies.map((c) => sql`${c}`), sql`, `)})
      ${where.from ? sql`and v.voucher_date >= ${where.from}` : sql``} ${where.to ? sql`and v.voucher_date <= ${where.to}` : sql``}
      and not exists (select 1 from tally_voucher_lines m where m.company = l.company and m.voucher_guid = l.voucher_guid and m.is_money and m.amount_paise > 0)`;
  }
  const rows = rowsOf<Omit<TallyOut, "key" | "isCash"> & { grp: string | null }>(
    await ex.execute(sql`
      select l.company, l.voucher_guid as "voucherGuid", l.ledger_guid as "ledgerGuid", max(l.ledger_name) as account,
             v.voucher_date::text as date, v.voucher_type as type, v.voucher_number as number,
             (-sum(l.amount_paise))::float8 as "absPaise", max(l.reference) as reference,
             /* Tally keeps the words on the expense line more often than on the bank's: read both. */
             (select string_agg(distinct nullif(trim(n.narration), ''), ' · ') from tally_voucher_lines n
               where n.company = l.company and n.voucher_guid = l.voucher_guid) as narration,
             max(lg.primary_group) as grp,
             (select string_agg(o.ledger_name, ', ' order by abs(o.amount_paise) desc) from tally_voucher_lines o
               where o.company = l.company and o.voucher_guid = l.voucher_guid and not o.is_money and o.amount_paise <> 0) as "paidTo",
             (select o.ledger_guid from tally_voucher_lines o
               where o.company = l.company and o.voucher_guid = l.voucher_guid and not o.is_money and o.amount_paise <> 0
               order by abs(o.amount_paise) desc limit 1) as "otherGuid"
        from tally_voucher_lines l
        join tally_vouchers v on v.company = l.company and v.guid = l.voucher_guid
        left join tally_ledgers lg on lg.company = l.company and lg.guid = l.ledger_guid
       where l.is_money and l.ledger_guid is not null and v.removed_at is null and not v.cancelled and not v.optional and ${filter}
       group by l.company, l.voucher_guid, l.ledger_guid, v.voucher_date, v.voucher_type, v.voucher_number
      having sum(l.amount_paise) < 0
       order by v.voucher_date desc, l.voucher_guid`),
  );
  return rows.map(({ grp, ...r }) => ({ ...r, absPaise: Number(r.absPaise), key: tallyKey(r.company, r.voucherGuid, r.ledgerGuid), isCash: /cash/i.test(grp ?? "") }));
}

/** A Petty Cash expense that moved money out of an account. */
export type PettyOut = { key: string; id: string; no: number; date: string; absPaise: number; payee: string | null; invoiceNo: string | null; reference: string | null; description: string | null; account: string | null; status: string };

export async function pettyCashOut(where: { from: string; to: string } | { ids: string[] }, ex: Ex = db): Promise<PettyOut[]> {
  if ("ids" in where && !where.ids.length) return [];
  const filter =
    "ids" in where
      ? sql`t.id in (${sql.join(where.ids.map((i) => sql`${i}`), sql`, `)})`
      : sql`t.kind = 'expense' and t.status = 'active' and t.from_account_id is not null and t.txn_date between ${where.from} and ${where.to}`;
  const rows = rowsOf<Omit<PettyOut, "key">>(
    await ex.execute(sql`
      select t.id, t.txn_no as no, t.txn_date::text as date, t.amount_paise::float8 as "absPaise", t.payee, t.invoice_no as "invoiceNo", t.reference,
             t.description, a.name as account, t.status
        from erp_money_txns t left join erp_money_accounts a on a.id = t.from_account_id
       where ${filter}
       order by t.txn_date desc`),
  );
  return rows.map((r) => ({ ...r, absPaise: Number(r.absPaise), key: pettyKey(r.id) }));
}

/** Active allocations against these payments, by payment key: what they use of the payment and what of it is adjustment. */
export async function takenOfSources(keys: string[], ex: Ex = db): Promise<Map<string, { usedPaise: number; adjustedPaise: number }>> {
  const out = new Map<string, { usedPaise: number; adjustedPaise: number }>();
  if (!keys.length) return out;
  const rows = rowsOf<{ key: string; kind: string; amount: number }>(
    await ex.execute(sql`
      select case when a.source = 'tally' then 't|' || a.tally_company || '|' || a.tally_voucher_guid || '|' || a.tally_ledger_guid else 'p|' || a.money_txn_id end as key,
             a.kind, sum(a.amount_paise)::float8 as amount
        from expense_allocations a
       where a.status = 'active'
         and (case when a.source = 'tally' then 't|' || a.tally_company || '|' || a.tally_voucher_guid || '|' || a.tally_ledger_guid else 'p|' || a.money_txn_id end)
             in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
       group by 1, 2`),
  );
  for (const r of rows) {
    const u = out.get(r.key) ?? { usedPaise: 0, adjustedPaise: 0 };
    if (uses({ kind: r.kind, amountPaise: Number(r.amount), status: "active" })) u.usedPaise += Number(r.amount);
    if (r.kind !== "payment") u.adjustedPaise += Number(r.amount);
    out.set(r.key, u);
  }
  /* Counted somewhere else already: all of it is used, and none of it is an allocation. */
  const elsewhere = rowsOf<{ key: string; amount: number }>(
    await ex.execute(sql`select payment_key as key, amount_paise::float8 as amount from expense_payments_elsewhere where payment_key in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`),
  );
  for (const e of elsewhere) {
    const u = out.get(e.key) ?? { usedPaise: 0, adjustedPaise: 0 };
    u.usedPaise += Number(e.amount);
    out.set(e.key, u);
  }
  return out;
}

export type AllocationView = {
  id: string;
  expenseId: string;
  kind: string;
  source: string;
  key: string;
  amountPaise: number;
  reason: string | null;
  via: string;
  status: string;
  by: string | null;
  at: Date;
  reversedReason: string | null;
  /** The payment, in words: "HDFC Bank, 12 Dec, Payment 45 — Sharma Transport". */
  label: string;
  /** The payment was cancelled, removed or reduced at source since. */
  broken: boolean;
};

const sourceKeyOf = (a: { source: string; tallyCompany: string | null; tallyVoucherGuid: string | null; tallyLedgerGuid: string | null; moneyTxnId: string | null }) =>
  a.source === "tally" ? tallyKey(a.tallyCompany!, a.tallyVoucherGuid!, a.tallyLedgerGuid!) : pettyKey(a.moneyTxnId!);

const dayText = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
export const tallyLabel = (t: Pick<TallyOut, "account" | "date" | "type" | "number" | "paidTo">) =>
  `${t.account}, ${dayText(t.date)}${t.type ? `, ${t.type}${t.number ? ` ${t.number}` : ""}` : ""}${t.paidTo ? ` — ${t.paidTo}` : ""}`;
export const pettyLabel = (p: Pick<PettyOut, "no" | "date" | "account" | "payee">) => `Petty Cash ${p.no}, ${p.account ?? "no account"}, ${dayText(p.date)}${p.payee ? ` — ${p.payee}` : ""}`;

/** Every allocation of these expenses, reversed ones too, each saying whether its payment still stands. */
export async function allocationsOf(expenseIds: string[], ex: Ex = db): Promise<AllocationView[]> {
  if (!expenseIds.length) return [];
  const rows = await db
    .select({ a: expenseAllocations, by: users.name })
    .from(expenseAllocations)
    .leftJoin(users, eq(users.id, expenseAllocations.confirmedById))
    .where(inArray(expenseAllocations.expenseId, expenseIds))
    .orderBy(expenseAllocations.createdAt);
  if (!rows.length) return [];
  const keys = [...new Set(rows.map((r) => sourceKeyOf(r.a)))];
  const tallyKeys = rows.filter((r) => r.a.source === "tally").map((r) => ({ company: r.a.tallyCompany!, voucherGuid: r.a.tallyVoucherGuid!, ledgerGuid: r.a.tallyLedgerGuid! }));
  const [tally, petty, use] = await Promise.all([
    tallyOutLines({ keys: tallyKeys }, ex),
    pettyCashOut({ ids: rows.flatMap((r) => (r.a.moneyTxnId ? [r.a.moneyTxnId] : [])) }, ex),
    takenOfSources(keys, ex),
  ]);
  const t = new Map(tally.map((x) => [x.key, x]));
  const p = new Map(petty.map((x) => [x.key, x]));
  return rows.map(({ a, by }) => {
    const key = sourceKeyOf(a);
    const line = t.get(key);
    const cash = p.get(key);
    const live = line ? line.absPaise : cash && cash.status === "active" ? cash.absPaise : 0;
    const broken = live === 0 || (use.get(key)?.usedPaise ?? 0) > live;
    const label = line ? tallyLabel(line) : cash ? pettyLabel(cash) : a.source === "tally" ? "A Tally payment no longer in the books" : "A Petty Cash entry";
    return { id: a.id, expenseId: a.expenseId, kind: a.kind, source: a.source, key, amountPaise: a.amountPaise, reason: a.reason, via: a.via, status: a.status, by, at: a.createdAt, reversedReason: a.reversedReason, label, broken };
  });
}

type SettleIn = Pick<ExpenseRow, "id" | "amountPaise" | "paidBy" | "status" | "acceptedPaise" | "acceptedAt" | "billRequired" | "files">;

/** Each expense's payment, verification and lock, from its allocations. */
export async function settlementsFor(rows: SettleIn[]): Promise<Map<string, Settlement>> {
  const allocs = await allocationsOf(rows.map((r) => r.id));
  const by = new Map<string, Alloc[]>();
  for (const a of allocs) by.set(a.expenseId, [...(by.get(a.expenseId) ?? []), a]);
  return new Map(rows.map((r) => [r.id, settlementOf(r, by.get(r.id) ?? [], !r.billRequired || r.files > 0)]));
}

/** List rows with their settlement and the status word drawn from both. */
export async function withSettlement<R extends SettleIn & { paidBy: string; status: string }>(rows: R[]) {
  const [s, approvals] = await Promise.all([settlementsFor(rows), approvalStates(rows.map((r) => r.id))]);
  return rows.map((r) => {
    const settlement = s.get(r.id)!;
    const approval = approvals.get(r.id) ?? null;
    return { ...r, settlement, approval, shown: statusOf(r, settlement, approval) };
  });
}

export type OpenExpense = ExpenseForMatch & { company: string; label: string };

/** Expenses that something may still be paid against, in a window. */
async function openExpenses(company: "mahek" | "melody" | null, from: string, to: string): Promise<OpenExpense[]> {
  const rows = await db
    .select({
      id: expenseEntries.id,
      no: expenseEntries.entryNo,
      company: expenseEntries.company,
      date: expenseEntries.expenseDate,
      amountPaise: expenseEntries.amountPaise,
      paidBy: expenseEntries.paidBy,
      status: expenseEntries.status,
      acceptedPaise: expenseEntries.acceptedPaise,
      acceptedAt: expenseEntries.acceptedAt,
      reference: expenseEntries.paymentReference,
      payee: expenseEntries.payee,
      billNo: expenseEntries.billNo,
      subcategory: expenseEntries.subcategoryCode,
      subcategoryName: expenseSubcategories.name,
      billRequired: sql<boolean>`(${expenseSubcategories.billRequired} and ${expenseEntries.billWaivedAt} is null)`,
      files: sql<number>`0`,
    })
    .from(expenseEntries)
    .innerJoin(expenseSubcategories, eq(expenseSubcategories.code, expenseEntries.subcategoryCode))
    .where(
      and(
        eq(expenseEntries.status, "submitted"),
        company ? eq(expenseEntries.company, company) : undefined,
        sql`${expenseEntries.expenseDate} between ${from} and ${to}`,
        sql`(${expenseEntries.paidBy} <> 'employee' or ${expenseEntries.acceptedAt} is not null)`,
      ),
    );
  const s = await settlementsFor(rows);
  return rows.flatMap((r) => {
    const left = s.get(r.id)!.leftPaise;
    return left > 0 ? [{ ...r, leftPaise: left, label: entryLabel(r.no) }] : [];
  });
}

async function matchSettings() {
  const c = await getConfig();
  return { windowDays: c["expenses.matchWindowDays"], percent: c["expenses.adjustPercent"], capPaise: c["expenses.adjustCapPaise"], matchFrom: c["expenses.matchFrom"] };
}

/** Our two companies' Tally names: every company whose money lines are kept. */
async function tallyCompaniesOf(company: "mahek" | "melody" | null) {
  const all = (await tallyMoneyCompanies()).map((c) => c.company);
  return company ? all.filter((c) => expenseCompanyOfTally(c) === company) : all;
}

/** Payments as candidates, each with what is left of it and the expense a department entered for it. */
async function candidates(company: "mahek" | "melody" | null, from: string, to: string): Promise<Array<PaymentCandidate & { label: string; company: string | null }>> {
  const companies = await tallyCompaniesOf(company);
  const [tally, petty, assigned] = await Promise.all([
    tallyOutLines({ companies, from, to }),
    company === "melody" ? Promise.resolve([] as PettyOut[]) : pettyCashOut({ from, to }),
    db
      .select({ company: expenseAssignments.tallyCompany, voucher: expenseAssignments.tallyVoucherGuid, ledger: expenseAssignments.tallyLedgerGuid, expenseId: expenseAssignments.expenseId })
      .from(expenseAssignments)
      .where(eq(expenseAssignments.status, "submitted")),
  ]);
  const use = await takenOfSources([...tally.map((t) => t.key), ...petty.map((p) => p.key)]);
  const entered = new Map(assigned.map((a) => [tallyKey(a.company, a.voucher, a.ledger), a.expenseId]));
  const roles = new Map<string, Map<string, { kind: LedgerKind; subcategory: string | null }>>();
  for (const c of new Set(tally.map((t) => t.company))) roles.set(c, new Map((await ledgerRoles(c)).map((l) => [l.guid, l.role])));
  return [
    ...tally.map((t) => ({
      key: t.key,
      company: t.company,
      date: t.date,
      absPaise: t.absPaise,
      leftPaise: t.absPaise - (use.get(t.key)?.usedPaise ?? 0),
      reference: t.reference,
      narration: t.narration,
      paidTo: t.paidTo,
      subcategory: (t.otherGuid && roles.get(t.company)?.get(t.otherGuid)?.subcategory) || null,
      via: t.isCash ? ("cash" as const) : ("bank" as const),
      billNo: null,
      assignedExpenseId: entered.get(t.key) ?? null,
      label: tallyLabel(t),
    })),
    ...petty.map((p) => ({
      key: p.key,
      company: null,
      date: p.date,
      absPaise: p.absPaise,
      leftPaise: p.absPaise - (use.get(p.key)?.usedPaise ?? 0),
      reference: p.reference,
      narration: p.description,
      paidTo: p.payee,
      subcategory: null,
      via: "petty_cash" as const,
      billNo: p.invoiceNo,
      assignedExpenseId: null,
      label: pettyLabel(p),
    })),
  ];
}

/**
 * Everything the expense's page shows about its payments: what is matched,
 * what that leaves, and — for whoever confirms payments — the likeliest
 * payments, each with its reasons, and how much may still be adjusted on each.
 */
export async function expenseMatching(user: User, e: ExpenseRow) {
  const [allocations, desk, cfg] = await Promise.all([allocationsOf([e.id]), expenseDesk(user), matchSettings()]);
  const settlement = settlementOf(e, allocations, !e.billRequired || e.files > 0);
  const mayMatch = desk.maySetUp;
  let suggestions: Array<{ key: string; label: string; leftPaise: number; reasons: string[]; via: string }> = [];
  let adjustable: Array<{ key: string; label: string; roomPaise: number; leftPaise: number }> = [];
  if (mayMatch && e.status === "submitted") {
    const from = addDays(e.date, -cfg.windowDays);
    const to = addDays(e.date, cfg.windowDays);
    const pool = await candidates(e.company as "mahek" | "melody", from, to);
    const me: ExpenseForMatch = { id: e.id, date: e.date, leftPaise: settlement.leftPaise, reference: e.reference, payee: e.payee, billNo: e.billNo, subcategory: e.subcategory, subcategoryName: e.subcategoryName, paidBy: e.paidBy };
    const already = new Set(allocations.filter((a) => a.status === "active" && a.kind === "payment").map((a) => a.key));
    if (e.paidBy !== "employee" || e.acceptedAt)
      suggestions = suggestPayments(me, pool.filter((p) => !already.has(p.key)), cfg.windowDays).map((s) => ({ key: s.payment.key, label: (s.payment as (typeof pool)[number]).label, leftPaise: s.payment.leftPaise, reasons: s.reasons, via: s.payment.via }));
    /* Adjustments sit on a bank payment this expense is already matched to. */
    const banks = [...new Map(allocations.filter((a) => a.status === "active" && a.source === "tally" && !a.broken).map((a) => [a.key, a])).values()];
    if (banks.length) {
      const [lines, use] = await Promise.all([
        tallyOutLines({ keys: banks.map((b) => { const [, company, voucherGuid, ledgerGuid] = b.key.split("|"); return { company, voucherGuid, ledgerGuid }; }) }),
        takenOfSources(banks.map((b) => b.key)),
      ]);
      adjustable = lines.map((l) => {
        const u = use.get(l.key) ?? { usedPaise: 0, adjustedPaise: 0 };
        return { key: l.key, label: tallyLabel(l), roomPaise: adjustAllowance(l.absPaise, cfg.percent, cfg.capPaise) - u.adjustedPaise, leftPaise: l.absPaise - u.usedPaise };
      });
    }
  }
  return { allocations, settlement, mayMatch, suggestions, adjustable };
}
export type ExpenseMatching = Awaited<ReturnType<typeof expenseMatching>>;

/** The first day Payments to match looks at: the setting, or the day the first expense was entered. */
export async function matchFloor(): Promise<string | null> {
  const set = (await matchSettings()).matchFrom.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(set)) return set;
  const [r] = rowsOf<{ d: string | null }>(await db.execute(sql`select min((created_at at time zone ${APP_TIMEZONE})::date)::text as d from expense_entries`));
  return r?.d ?? null;
}

export type PaymentFilter = { from: string; to: string; company?: string; show?: string; q?: string; all?: string };
const SHOWN_KINDS: LedgerKind[] = ["expense", "unknown"];

/**
 * Accounts → Expenses → Payments to match: Tally money out from the first day
 * expenses were entered, each with what is matched, what is left, who was
 * asked, and the likeliest expense. By default only the payments that still
 * want something, and only those Tally books to an expense or a ledger nobody
 * has named: a supplier's or a salary payment is not an expense entry.
 */
export async function paymentsToMatch(f: PaymentFilter) {
  const q = f.q?.trim().toLowerCase();
  const { from, rows: relevant } = await paymentRows(f);
  const counts = {
    todo: relevant.filter((r) => r.state !== "matched" && r.state !== "assigned").length,
    assigned: relevant.filter((r) => r.state === "assigned").length,
    matched: relevant.filter((r) => r.state === "matched").length,
  };
  const shown = relevant.filter((r) => {
    if (f.show === "assigned" ? r.state !== "assigned" : f.show === "matched" ? r.state !== "matched" : f.show === "every" ? false : r.state === "matched" || r.state === "assigned") return false;
    return !q || [r.account, r.paidTo, r.narration, r.reference, r.number].some((v) => (v ?? "").toLowerCase().includes(q));
  });
  const CAP = 300;
  return { from, rows: shown.slice(0, CAP), more: Math.max(0, shown.length - CAP), counts };
}

/** Every payment in the dates that an expense could explain, none left out, with the expenses still open around them. */
export async function paymentRows(f: PaymentFilter) {
  const floor = await matchFloor();
  const from = floor && floor > f.from ? floor : f.from;
  const company = f.company === "mahek" || f.company === "melody" ? f.company : null;
  const cfg = await matchSettings();
  if (!floor || from > f.to) return { from: floor ?? f.from, rows: [], expenses: [], windowDays: cfg.windowDays };
  const companies = await tallyCompaniesOf(company);
  const lines = await tallyOutLines({ companies, from, to: f.to });
  const [use, assignments, expenses] = await Promise.all([
    takenOfSources(lines.map((l) => l.key)),
    lines.length
      ? db
          .select({ a: expenseAssignments, sub: expenseSubcategories.name, no: expenseEntries.entryNo })
          .from(expenseAssignments)
          .leftJoin(expenseSubcategories, eq(expenseSubcategories.code, expenseAssignments.subcategoryCode))
          .leftJoin(expenseEntries, eq(expenseEntries.id, expenseAssignments.expenseId))
          .where(ne(expenseAssignments.status, "withdrawn"))
      : [],
    openExpenses(company, addDays(from, -cfg.windowDays), addDays(f.to, cfg.windowDays)),
  ]);
  const byLine = new Map(assignments.map((a) => [tallyKey(a.a.tallyCompany, a.a.tallyVoucherGuid, a.a.tallyLedgerGuid), a]));
  const roles = new Map<string, Map<string, { kind: LedgerKind; subcategory: string | null }>>();
  for (const c of new Set(lines.map((l) => l.company))) roles.set(c, new Map((await ledgerRoles(c)).map((l) => [l.guid, l.role])));
  const all = lines.map((l) => {
    const u = use.get(l.key) ?? { usedPaise: 0, adjustedPaise: 0 };
    const as = byLine.get(l.key);
    const role = (l.otherGuid && roles.get(l.company)?.get(l.otherGuid)) || { kind: "unknown" as LedgerKind, subcategory: null };
    const state: LineState = lineState(l.absPaise, u.usedPaise, as?.a.status ?? null);
    const candidate: PaymentCandidate = {
      key: l.key, date: l.date, absPaise: l.absPaise, leftPaise: l.absPaise - u.usedPaise, reference: l.reference, narration: l.narration, paidTo: l.paidTo,
      subcategory: role.subcategory, via: l.isCash ? "cash" : "bank", billNo: null, assignedExpenseId: as?.a.status === "submitted" ? as.a.expenseId : null,
    };
    const likely = state === "matched" ? [] : suggestExpenses(candidate, expenses.filter((e) => e.company === expenseCompanyOfTally(l.company)), cfg.windowDays, 3);
    return {
      ...l,
      label: tallyLabel(l),
      usedPaise: u.usedPaise,
      leftPaise: Math.max(0, l.absPaise - u.usedPaise),
      kind: role.kind,
      kindLabel: LEDGER_KINDS[role.kind],
      subcategory: role.subcategory,
      state,
      assignment: as ? { id: as.a.id, department: as.a.department, status: as.a.status, note: as.a.note, subcategory: as.sub, returnReason: as.a.returnReason, suggestedDepartment: as.a.suggestedDepartment, expenseNo: as.no, expenseId: as.a.expenseId } : null,
      likely: likely.map((s) => ({ id: s.expense.id, label: (s.expense as ExpenseForMatch & { label: string }).label, leftPaise: s.expense.leftPaise, reasons: s.reasons })),
    };
  });
  const relevant = all.filter((r) => f.all === "1" || SHOWN_KINDS.includes(r.kind) || r.usedPaise > 0 || r.assignment);
  return { from, rows: relevant, expenses, windowDays: cfg.windowDays };
}
export type PaymentRow = Awaited<ReturnType<typeof paymentRows>>["rows"][number];

/** A payment row as the matching rules read it. */
export const candidateOf = (r: PaymentRow): PaymentCandidate => ({
  key: r.key, date: r.date, absPaise: r.absPaise, leftPaise: r.leftPaise, reference: r.reference, narration: r.narration, paidTo: r.paidTo,
  subcategory: r.subcategory, via: r.isCash ? "cash" : "bank", billNo: null, assignedExpenseId: r.assignment?.status === "submitted" ? r.assignment.expenseId : null,
});

/** The expenses one payment might be, for the Match dialog on Payments to match. */
export async function expensesForPayment(key: string) {
  const [, company, voucherGuid, ledgerGuid] = key.split("|");
  const [line] = await tallyOutLines({ keys: [{ company, voucherGuid, ledgerGuid }] });
  if (!line) return null;
  const cfg = await matchSettings();
  const [use, [as], expenses] = await Promise.all([
    takenOfSources([key]),
    db.select().from(expenseAssignments).where(and(eq(expenseAssignments.tallyCompany, company), eq(expenseAssignments.tallyVoucherGuid, voucherGuid), eq(expenseAssignments.tallyLedgerGuid, ledgerGuid), ne(expenseAssignments.status, "withdrawn"))),
    openExpenses(expenseCompanyOfTally(company), addDays(line.date, -cfg.windowDays), addDays(line.date, cfg.windowDays)),
  ]);
  const roles = new Map((await ledgerRoles(company)).map((l) => [l.guid, l.role]));
  const left = line.absPaise - (use.get(key)?.usedPaise ?? 0);
  const p: PaymentCandidate = {
    key, date: line.date, absPaise: line.absPaise, leftPaise: left, reference: line.reference, narration: line.narration, paidTo: line.paidTo,
    subcategory: (line.otherGuid && roles.get(line.otherGuid)?.subcategory) || null, via: line.isCash ? "cash" : "bank", billNo: null,
    assignedExpenseId: as?.status === "submitted" ? as.expenseId : null,
  };
  const strong = suggestExpenses(p, expenses, cfg.windowDays, 8);
  const seen = new Set(strong.map((s) => s.expense.id));
  /* Then the rest of the window, closest first, so Accounts can still pick by hand. */
  const rest = expenses
    .filter((e) => !seen.has(e.id))
    .sort((a, b) => Math.abs(Date.parse(a.date) - Date.parse(line.date)) - Math.abs(Date.parse(b.date) - Date.parse(line.date)))
    .slice(0, 30)
    .map((expense) => ({ expense, reasons: [] as string[], score: 0 }));
  return {
    line: { ...line, label: tallyLabel(line), leftPaise: left },
    options: [...strong, ...rest].map((s) => ({ id: s.expense.id, label: (s.expense as ExpenseForMatch & { label: string }).label, date: s.expense.date, payee: s.expense.payee, subcategoryName: s.expense.subcategoryName, leftPaise: s.expense.leftPaise, reasons: s.reasons })),
  };
}

/**
 * Payments of exactly this amount that nothing explains and nobody was asked
 * about, for somebody typing the expense. Only those Tally books to an expense
 * ledger, and never the account: whoever types an amount must not learn of a
 * salary or a supplier from it.
 */
export async function paymentsLike(x: { company: "mahek" | "melody"; amountPaise: number; date: string }): Promise<Array<{ key: string; label: string; cash: boolean }>> {
  const { windowDays } = await matchSettings();
  const lines = (await tallyOutLines({ companies: await tallyCompaniesOf(x.company), from: addDays(x.date, -windowDays), to: addDays(x.date, windowDays) }))
    .filter((l) => l.absPaise === x.amountPaise)
    .sort((a, b) => Math.abs(Date.parse(a.date) - Date.parse(x.date)) - Math.abs(Date.parse(b.date) - Date.parse(x.date)));
  const out: Array<{ key: string; label: string; cash: boolean }> = [];
  for (const l of lines) {
    if (out.length === 3) break;
    if (await payableLine(l.key, x)) out.push({ key: l.key, label: `${dayText(l.date)}, ${[l.paidTo, l.narration].filter(Boolean).join(": ") || "no notes"}`, cash: l.isCash });
  }
  return out;
}

/** The payment, if somebody may still say an expense of this amount is it. */
export async function payableLine(key: string, x: { company: string; amountPaise: number }): Promise<TallyOut | null> {
  const [source, company, voucherGuid, ledgerGuid] = key.split("|");
  if (source !== "t" || !ledgerGuid || expenseCompanyOfTally(company) !== x.company) return null;
  const [[line], use, [as]] = await Promise.all([
    tallyOutLines({ keys: [{ company, voucherGuid, ledgerGuid }] }),
    takenOfSources([key]),
    db.select({ id: expenseAssignments.id }).from(expenseAssignments).where(and(eq(expenseAssignments.tallyCompany, company), eq(expenseAssignments.tallyVoucherGuid, voucherGuid), eq(expenseAssignments.tallyLedgerGuid, ledgerGuid), ne(expenseAssignments.status, "withdrawn"))),
  ]);
  if (!line || line.absPaise !== x.amountPaise || as || (use.get(key)?.usedPaise ?? 0) > 0) return null;
  const kind = (await ledgerRoles(company)).find((l) => l.guid === line.otherGuid)?.role.kind;
  return kind === "expense" ? line : null;
}

/* ------------------------------------------------------------- assignments */

/** The people of one HRMS department, by their accounts' HRMS links. */
export async function departmentPeople(department: string, ex: Ex = db): Promise<string[]> {
  const rows = rowsOf<{ id: string }>(
    await ex.execute(sql`
      select u.id from users u join employees e on e.id = u.employee_id
       where u.active = true and lower(trim(e.department)) = lower(trim(${department}))`),
  );
  return rows.map((r) => r.id);
}

/** Payments Accounts asked this person's department to enter, still waiting on them. */
export async function assignmentsForUser(user: User) {
  const [mine] = rowsOf<{ d: string | null }>(await db.execute(sql`select nullif(trim(e.department), '') as d from users u join employees e on e.id = u.employee_id where u.id = ${user.id}`));
  if (!mine?.d) return [];
  const rows = await db
    .select({ a: expenseAssignments, sub: expenseSubcategories.name, by: users.name })
    .from(expenseAssignments)
    .leftJoin(expenseSubcategories, eq(expenseSubcategories.code, expenseAssignments.subcategoryCode))
    .leftJoin(users, eq(users.id, expenseAssignments.assignedById))
    .where(and(eq(expenseAssignments.status, "pending"), sql`lower(trim(${expenseAssignments.department})) = lower(${mine.d})`))
    .orderBy(expenseAssignments.paidOn);
  const lines = new Map(
    (await tallyOutLines({ keys: rows.map((r) => ({ company: r.a.tallyCompany, voucherGuid: r.a.tallyVoucherGuid, ledgerGuid: r.a.tallyLedgerGuid })) })).map((l) => [l.key, l]),
  );
  const keyOf = (a: (typeof rows)[number]["a"]) => tallyKey(a.tallyCompany, a.tallyVoucherGuid, a.tallyLedgerGuid);
  const drafts = new Map(
    rows.length ? (await db.select({ key: expenseAiReads.paymentKey, draft: expenseAiReads.draft, reason: expenseAiReads.reason, model: expenseAiReads.model }).from(expenseAiReads).where(inArray(expenseAiReads.paymentKey, rows.map((r) => keyOf(r.a))))).map((d) => [d.key, d]) : [],
  );
  return rows.map(({ a, sub, by }) => {
    const l = lines.get(keyOf(a));
    return {
      id: a.id,
      amountPaise: a.amountPaise,
      paidOn: a.paidOn,
      department: a.department,
      company: expenseCompanyOfTally(a.tallyCompany),
      subcategory: a.subcategoryCode,
      subcategoryName: sub,
      note: a.note,
      by,
      label: l ? tallyLabel(l) : "A Tally payment no longer in the books",
      reference: l?.reference ?? null,
      narration: l?.narration ?? null,
      isCash: l?.isCash ?? false,
      draft: drafts.get(keyOf(a))?.draft ?? null,
      reason: drafts.get(keyOf(a))?.draft ? (drafts.get(keyOf(a))!.reason) : null,
      byAi: !!drafts.get(keyOf(a))?.model,
    };
  });
}
export type AssignmentView = Awaited<ReturnType<typeof assignmentsForUser>>[number];

/** The person's HRMS department is this one: by their account's HRMS link, never a name. */
export async function inDepartment(userId: string, department: string): Promise<boolean> {
  return (await departmentPeople(department)).includes(userId);
}

/** What a correction, a cancel or a send-back may not do to an expense with payments matched. Null: nothing stops it. */
export async function lockRefusal(expenseId: string, change: { amountPaise?: number; company?: string; cancelling?: boolean } = {}): Promise<string | null> {
  const [e] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, expenseId));
  if (!e) return null;
  const allocs = (await allocationsOf([e.id])).filter((a) => a.status === "active");
  const [[sub], [files]] = await Promise.all([
    db.select({ billRequired: expenseSubcategories.billRequired }).from(expenseSubcategories).where(eq(expenseSubcategories.code, e.subcategoryCode)),
    db.select({ n: sql<number>`count(*)::int` }).from(attachments).where(and(eq(attachments.parentType, "expense_entry"), eq(attachments.parentId, e.id), eq(attachments.status, "available"))),
  ]);
  const s = settlementOf(e, allocs, !sub?.billRequired || !!e.billWaivedAt || Number(files?.n ?? 0) > 0);
  if (s.locked) return e.paidBy === "employee" ? "Accounts have checked this claim, so it cannot be changed." : "This expense is verified, so it cannot be changed.";
  if (!allocs.length) return null;
  if (change.cancelling) return "It is matched to a payment. Ask Accounts to undo the match first.";
  if (change.company && change.company !== e.company) return "It is matched to a payment of this company. Ask Accounts to undo the match first.";
  if (change.amountPaise != null && change.amountPaise < s.paidPaise) return `${money(s.paidPaise)} of it is already matched to payments.`;
  return null;
}
