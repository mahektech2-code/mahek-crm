import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, erpAdvances, erpBankLines, erpBankMatches, erpMoneyAccounts, erpMoneyTxns } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import { bindErpFiles } from "./attachments";
import { subcategoriesFor } from "./expense-subcategories";
import { refValues } from "./refs";
import {
  advanceLabel,
  advancePosition,
  bankLineKey,
  cashLegs,
  cashUse,
  duplicateOf,
  FROM_CUSTOMER_CASH,
  FROM_WITHDRAWAL,
  matchCandidates,
  NO_HOLDER,
  parseBankStatement,
  PAY_MODES,
  potBalances,
  potKey,
  potLeft,
  potOf,
  reviewFor,
  sourceLabelOf,
  splitRefusal,
  txnLabel,
  type AdvancePosition,
  type CashLeg,
  type CashSourceKind,
  type CashTxnLike,
  type MoneyKind,
  type Pot,
  type Review,
} from "./engines/money";
import { erpId, nextNumber } from "./server";
import { erpLink } from "./registry";
import { notifyEvent } from "@/lib/notify-event";

/* ---------------------------------------------------------------------------
 * The Petty Cash module's reads and writes. The rules are the pure engine
 * (`engines/money.ts`); the screens are `screens/money.ts`. Every write here
 * is ONE transaction, numbered from the `moneyTxn` series inside it, and every
 * write lands in the audit log with its before and after.
 * ------------------------------------------------------------------------- */

export type Actor = { id: string; name: string; administrator: boolean; approver: boolean };

/**
 * WHO SEES WHAT THE ACCOUNTS HOLD. A balance — on Home, a statement, a "Paid
 * from" card, a drawer or a save's message — is for the accountant (the
 * `approveMoney` power) and an ERP administrator only. The team enters what
 * they paid and received; how much the bank holds is not theirs to see.
 */
export const seesBalances = (a: { approver: boolean; administrator: boolean }): boolean => a.approver || a.administrator;

type Ex = { execute: (q: SQL) => Promise<unknown> };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function q<T>(ex: Ex, query: SQL): Promise<T[]> {
  return (await ex.execute(query)) as unknown as T[];
}

const inr = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const today = () => calendarDate(new Date());

async function audit(actor: Actor, action: string, entityId: string | null, after?: unknown, before?: unknown) {
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: actor.id,
    action,
    entityType: "erp_money_txn",
    entityId,
    actorApp: "erp",
    beforeState: (before ?? null) as never,
    afterState: (after ?? null) as never,
  });
}

/** A refusal thrown from inside a transaction, so everything it wrote rolls back. */
/** A refusal that undoes the transaction it was raised in. One class for Petty Cash and the scrap desk, whose transactions write Petty Cash rows. */
export class Refused extends Error {
  constructor(public r: Result<never>) {
    super("refused");
  }
}
const refuse = (r: Result<never>): never => {
  throw new Refused(r as Result<never>);
};

async function inTx<T>(fn: (tx: Tx) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await db.transaction(fn);
  } catch (e) {
    if (e instanceof Refused) return e.r as Result<T>;
    throw e;
  }
}

/* =================================================================== reads */

export type MoneyAccount = { id: string; name: string; kind: "bank" | "cash" | "petty"; last4: string | null; openingPaise: number; openingDate: string | null; active: boolean; sort: number };

export async function moneyAccounts(): Promise<MoneyAccount[]> {
  const rows = await db.select().from(erpMoneyAccounts).orderBy(asc(erpMoneyAccounts.sort), asc(erpMoneyAccounts.name));
  return rows.map((r) => ({ ...r, kind: r.kind as MoneyAccount["kind"] }));
}

/** Every account's balance, read from the transactions. */
export async function accountBalanceMap(ex: Ex = db, before?: string): Promise<Map<string, number>> {
  const accounts = await moneyAccounts();
  const cut = before ? sql`and t.txn_date < ${before}::date` : sql``;
  const rows = await q<{ a: string; v: number }>(ex, sql`
    select a, sum(v)::float8 as v from (
      select t.from_account_id as a, -t.amount_paise as v from erp_money_txns t where t.status = 'active' and t.from_account_id is not null ${cut}
      union all
      select t.to_account_id as a, t.amount_paise as v from erp_money_txns t where t.status = 'active' and t.to_account_id is not null ${cut}
    ) x group by a`);
  const out = new Map(accounts.map((a) => [a.id, a.openingPaise]));
  for (const r of rows) out.set(r.a, (out.get(r.a) ?? 0) + Number(r.v));
  return out;
}

export type TxnRow = {
  id: string;
  txnNo: number;
  label: string;
  date: string;
  kind: MoneyKind;
  amountPaise: number;
  fromAccountId: string | null;
  toAccountId: string | null;
  from: string | null;
  to: string | null;
  fromKind: string | null;
  toKind: string | null;
  mode: string | null;
  reference: string | null;
  category: string | null;
  subcategory: string | null;
  department: string | null;
  payee: string | null;
  invoiceNo: string | null;
  description: string | null;
  petty: boolean;
  customerId: string | null;
  customer: string | null;
  payer: string | null;
  billsText: string | null;
  scrapReceiptId: string | null;
  sourceTxnId: string | null;
  sourceLabel: string | null;
  /** Whose hands cash left and went into, by account id, with the name today to show. */
  fromHolderId: string | null;
  toHolderId: string | null;
  fromHolder: string | null;
  toHolder: string | null;
  /** Which cash it is. Null: no cash moved, or nobody recorded it. */
  cashSource: CashSourceKind | null;
  advanceId: string | null;
  advanceLabel: string | null;
  advanceEmployee: string | null;
  noBillReason: string | null;
  review: Review;
  reviewNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  duplicateOverride: boolean;
  status: "active" | "cancelled";
  cancelReason: string | null;
  note: string | null;
  createdAt: string;
  createdById: string | null;
  by: string | null;
  /** How much of it bank lines explain. */
  matchedPaise: number;
  /** How much was paid onward from it (a cash receipt or a withdrawal). */
  usedPaise: number;
};

/** Transactions, newest first, narrowed by a condition on `t`. */
/** The departments HRMS records (`employees.department`) on anybody still employed, A–Z. Empty until HRMS has any. */
export async function hrmsDepartments(): Promise<string[]> {
  const rows = (await db.execute(
    sql`select distinct trim(department) as d from employees where status = 'active' and nullif(trim(department), '') is not null order by 1`,
  )) as unknown as { d: string }[];
  return rows.map((r) => r.d);
}

/** The signed-in person's own HRMS department, read through their account's HRMS link — never by matching a name. Null: no link, or HRMS records none. */
export async function departmentOfUser(userId: string): Promise<string | null> {
  const [r] = (await db.execute(
    sql`select nullif(trim(e.department), '') as d from users u join employees e on e.id = u.employee_id where u.id = ${userId}`,
  )) as unknown as { d: string | null }[];
  return r?.d ?? null;
}

export async function txnRows(where: SQL = sql`true`, ex: Ex = db): Promise<TxnRow[]> {
  const rows = await q<Record<string, unknown>>(ex, sql`
    select t.id, t.txn_no as "txnNo", t.txn_date::text as date, t.kind, t.amount_paise::float8 as amount,
           t.from_account_id as "fromAccountId", t.to_account_id as "toAccountId", fa.name as "from", ta.name as "to", fa.kind as "fromKind", ta.kind as "toKind",
           t.mode, t.reference, t.category, t.subcategory, t.department, t.payee, t.invoice_no as "invoiceNo", t.description, t.petty, t.customer_id as "customerId",
           c.name as customer, t.payer, t.bills_text as "billsText", t.scrap_receipt_id as "scrapReceiptId",
           t.source_txn_id as "sourceTxnId", s.txn_no as "sourceNo", s.txn_date::text as "sourceDate",
           t.from_holder_id as "fromHolderId", t.to_holder_id as "toHolderId", fh.name as "fromHolder", th.name as "toHolder", t.cash_source as "cashSource",
           t.advance_id as "advanceId", a.advance_no as "advanceNo", a.issued_on::text as "advanceOn", coalesce(au.name, a.employee_name) as "advanceEmployee",
           t.no_bill_reason as "noBillReason", t.review, t.review_note as "reviewNote", rv.name as "reviewedBy", t.reviewed_at::text as "reviewedAt",
           t.duplicate_override as "duplicateOverride", t.status, t.cancel_reason as "cancelReason", t.note,
           t.created_at::text as "createdAt", t.created_by_id as "createdById", u.name as by,
           coalesce((select sum(m.amount_paise) from erp_bank_matches m where m.txn_id = t.id and m.voided_at is null), 0)::float8 as matched,
           coalesce((select sum(o.amount_paise) from erp_money_txns o where o.source_txn_id = t.id and o.status = 'active'), 0)::float8 as used
      from erp_money_txns t
      left join erp_money_accounts fa on fa.id = t.from_account_id
      left join erp_money_accounts ta on ta.id = t.to_account_id
      left join customers c on c.id = t.customer_id
      left join erp_money_txns s on s.id = t.source_txn_id
      left join erp_advances a on a.id = t.advance_id
      left join users au on au.id = a.user_id
      left join users u on u.id = t.created_by_id
      left join users rv on rv.id = t.reviewed_by_id
      left join users fh on fh.id = t.from_holder_id
      left join users th on th.id = t.to_holder_id
     where ${where}
     order by t.txn_date desc, t.txn_no desc`);
  return rows.map((r) => ({
    id: r.id as string,
    txnNo: Number(r.txnNo),
    label: txnLabel(Number(r.txnNo), r.date as string),
    date: r.date as string,
    kind: r.kind as MoneyKind,
    amountPaise: Number(r.amount),
    fromAccountId: (r.fromAccountId as string) ?? null,
    toAccountId: (r.toAccountId as string) ?? null,
    from: (r.from as string) ?? null,
    to: (r.to as string) ?? null,
    fromKind: (r.fromKind as string) ?? null,
    toKind: (r.toKind as string) ?? null,
    mode: (r.mode as string) ?? null,
    reference: (r.reference as string) ?? null,
    category: (r.category as string) ?? null,
    subcategory: (r.subcategory as string) ?? null,
    department: (r.department as string) ?? null,
    payee: (r.payee as string) ?? null,
    invoiceNo: (r.invoiceNo as string) ?? null,
    description: (r.description as string) ?? null,
    petty: !!r.petty,
    customerId: (r.customerId as string) ?? null,
    customer: (r.customer as string) ?? null,
    payer: (r.payer as string) ?? null,
    billsText: (r.billsText as string) ?? null,
    scrapReceiptId: (r.scrapReceiptId as string) ?? null,
    sourceTxnId: (r.sourceTxnId as string) ?? null,
    sourceLabel: r.sourceNo != null ? txnLabel(Number(r.sourceNo), r.sourceDate as string) : null,
    fromHolderId: (r.fromHolderId as string) ?? null,
    toHolderId: (r.toHolderId as string) ?? null,
    fromHolder: (r.fromHolder as string) ?? null,
    toHolder: (r.toHolder as string) ?? null,
    cashSource: (r.cashSource as CashSourceKind) ?? null,
    advanceId: (r.advanceId as string) ?? null,
    advanceLabel: r.advanceNo != null ? advanceLabel(Number(r.advanceNo), r.advanceOn as string) : null,
    advanceEmployee: (r.advanceEmployee as string) ?? null,
    noBillReason: (r.noBillReason as string) ?? null,
    review: r.review as Review,
    reviewNote: (r.reviewNote as string) ?? null,
    reviewedBy: (r.reviewedBy as string) ?? null,
    reviewedAt: (r.reviewedAt as string) ?? null,
    duplicateOverride: !!r.duplicateOverride,
    status: r.status as "active" | "cancelled",
    cancelReason: (r.cancelReason as string) ?? null,
    note: (r.note as string) ?? null,
    createdAt: r.createdAt as string,
    createdById: (r.createdById as string) ?? null,
    by: (r.by as string) ?? null,
    matchedPaise: Number(r.matched),
    usedPaise: Number(r.used),
  }));
}

/** Who paid, or who was paid — the one name a list shows for a row. */
export function partyOf(t: Pick<TxnRow, "kind" | "payee" | "customer" | "payer" | "advanceEmployee" | "from" | "to" | "fromHolder" | "toHolder">): string {
  if (t.kind === "handover") return `${t.fromHolder ?? NO_HOLDER} → ${t.toHolder ?? "?"}`;
  if (t.kind === "receipt") return t.customer ?? t.payer ?? "—";
  if (t.kind === "transfer") return `${t.from ?? "?"} → ${t.to ?? "?"}`;
  if (t.kind === "advance" || t.kind === "advance_return" || t.kind === "advance_topup") return t.advanceEmployee ?? "—";
  return t.payee ?? "—";
}

/** Where the money left from, as one line: an account, or an employee's advance. */
export function paidFromOf(t: Pick<TxnRow, "from" | "advanceEmployee" | "advanceId" | "sourceLabel" | "mode">): string {
  if (t.advanceId && !t.from) return `Advance · ${t.advanceEmployee ?? "—"}`;
  const via = t.sourceLabel ? ` (from ${t.sourceLabel})` : "";
  return `${t.from ?? "—"}${t.mode ? ` · ${t.mode}` : ""}${via}`;
}

/** A customer as the receipt form offers them: the name, and the city where two share it. */
export async function customerChoices(): Promise<{ id: string; label: string }[]> {
  const rows = await q<{ id: string; name: string; city: string | null }>(db, sql`select id, name, city from customers where kind = 'customer' order by name`);
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.name.toLowerCase(), (count.get(r.name.toLowerCase()) ?? 0) + 1);
  return rows.map((r) => ({ id: r.id, label: (count.get(r.name.toLowerCase()) ?? 0) > 1 && r.city ? `${r.name} — ${r.city}` : r.name }));
}

/**
 * Cash that may be paid onward from: a receipt into Cash in Hand from a
 * customer, or a withdrawal from a bank into it, with what is left of it.
 */
export async function cashSources(kind: "customer" | "withdrawal", ex: Ex = db): Promise<{ id: string; label: string; left: number }[]> {
  const where =
    kind === "customer"
      ? sql`t.kind = 'receipt' and t.status = 'active' and ta.kind = 'cash'`
      : sql`t.kind = 'transfer' and t.status = 'active' and ta.kind = 'cash' and fa.kind = 'bank'`;
  const rows = await txnRows(where, ex);
  return rows
    .map((r) => ({ id: r.id, left: cashUse(r, [{ amountPaise: r.usedPaise, status: "active" }]).left, r }))
    .filter((x) => x.left > 0)
    .map((x) => ({ id: x.id, left: x.left, label: `${x.r.label} · ${kind === "customer" ? partyOf(x.r) : x.r.from} · ${inr(x.left)} left` }));
}

/* ==================================================== who holds the cash */

/** One pot of cash as a picker offers it. `left` null: the person asking does not see what it holds. */
export type PotChoice = { key: string; accountId: string; account: string; holderId: string | null; holder: string | null; source: CashSourceKind | null; left: number | null };

/** Every live leg on a cash or petty cash account, grouped — the one read every person-wise figure comes from. */
async function legRows(ex: Ex, range: { from: string; to: string } | null, accounts?: string[]): Promise<(CashLeg & { inPeriod: boolean })[]> {
  const only = accounts?.length ? sql`and (t.from_account_id in ${accounts} or t.to_account_id in ${accounts})` : sql``;
  const inPeriod = range ? sql`t.txn_date between ${range.from}::date and ${range.to}::date` : sql`true`;
  const rows = await q<Record<string, unknown>>(ex, sql`
    select x.kind, x."fromAccountId", x."toAccountId", x."fromKind", x."toKind", x."fromHolderId", x."toHolderId", x."cashSource", x."inPeriod", sum(x.amount)::float8 as amount
      from (select t.kind, t.from_account_id as "fromAccountId", t.to_account_id as "toAccountId", fa.kind as "fromKind", ta.kind as "toKind",
                   t.from_holder_id as "fromHolderId", t.to_holder_id as "toHolderId", t.cash_source as "cashSource", (${inPeriod}) as "inPeriod", t.amount_paise as amount
              from erp_money_txns t
              left join erp_money_accounts fa on fa.id = t.from_account_id
              left join erp_money_accounts ta on ta.id = t.to_account_id
             where t.status = 'active' and (fa.kind <> 'bank' or ta.kind <> 'bank') ${only}) x
     group by 1, 2, 3, 4, 5, 6, 7, 8, 9`);
  return rows.flatMap((r) => cashLegs({ ...(r as unknown as CashTxnLike), status: "active", amountPaise: Number(r.amount) }).map((l) => ({ ...l, inPeriod: !!r.inPeriod })));
}

/** The legs behind the person-wise board, and what the cash accounts opened with. */
export async function cashBoardData(range: { from: string; to: string } | null): Promise<{ legs: (CashLeg & { inPeriod: boolean })[]; openings: { accountId: string; openingPaise: number }[] }> {
  const [legs, accounts] = await Promise.all([legRows(db, range), moneyAccounts()]);
  return { legs, openings: accounts.filter((a) => a.kind !== "bank").map((a) => ({ accountId: a.id, openingPaise: a.openingPaise })) };
}

async function potBalanceMap(ex: Ex, accountIds?: string[]): Promise<Map<string, number>> {
  const accounts = (await moneyAccounts()).filter((a) => a.kind !== "bank" && (!accountIds || accountIds.includes(a.id)));
  const ids = new Set(accounts.map((a) => a.id));
  const legs = await legRows(ex, null, accountIds);
  return potBalances(legs.filter((l) => ids.has(l.accountId)), accounts.map((a) => ({ accountId: a.id, openingPaise: a.openingPaise })));
}

/**
 * The cash a person may pay out of. The accountant: everybody's, with what is
 * in each. Anybody else: their own, and cash not yet in anybody's name — which
 * is offered without its amount, since balances are not theirs to see.
 */
export async function potChoices(actor: Pick<Actor, "id" | "approver" | "administrator">): Promise<PotChoice[]> {
  const all = seesBalances(actor);
  const [bal, accounts] = await Promise.all([potBalanceMap(db), moneyAccounts()]);
  const pots = [...bal.keys()]
    .map((k) => potOf(k)!)
    .map((p) => ({ p, left: potLeft(p, bal) }))
    .filter((x) => x.left > 0 && (all || !x.p.holderId || x.p.holderId === actor.id));
  const names = await holderNames(pots.map((x) => x.p.holderId));
  const order = new Map(accounts.map((a, i) => [a.id, i]));
  return pots
    .map(({ p, left }) => ({ key: potKey(p), ...p, account: accounts.find((a) => a.id === p.accountId)?.name ?? "", holder: p.holderId ? (names.get(p.holderId) ?? null) : null, left: all || p.holderId === actor.id ? left : null }))
    .sort((a, b) => Number(b.holderId === actor.id) - Number(a.holderId === actor.id) || Number(!a.holderId) - Number(!b.holderId) || (a.holder ?? "").localeCompare(b.holder ?? "") || (order.get(a.accountId) ?? 0) - (order.get(b.accountId) ?? 0));
}

export async function holderNames(ids: (string | null)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await q<{ id: string; name: string }>(db, sql`select id, name from users where id in ${want}`);
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * WHOSE CASH, as a form sends it. A field left out means the caller does not
 * ask — a correction keeps what the row says, and a new row says nobody
 * recorded it. A field sent empty means it was asked and not answered, which
 * is refused.
 */
export type CashAsk = {
  /** The pot the cash leaves (`potKey`). */
  pot?: string | null;
  /** Who has the cash now, by account id. */
  toHolder?: string | null;
};

type CashSide = { fromHolderId: string | null; toHolderId: string | null; cashSource: CashSourceKind | null; asked: Pot | null };
type Acc = Pick<MoneyAccount, "id" | "name" | "kind"> | null;

/** Resolves who and which cash for one row. `traced` is what the row itself proves about the cash; `poolOk` whether cash in nobody's name may be used. */
async function cashSide(tx: Ex, actor: Actor, x: CashAsk & { from: Acc; to: Acc; traced: CashSourceKind | null; poolOk?: boolean }, before: TxnRow | null): Promise<Result<CashSide>> {
  const out = !!x.from && x.from.kind !== "bank";
  const into = !!x.to && x.to.kind !== "bank";
  const side: CashSide = { fromHolderId: null, toHolderId: null, cashSource: null, asked: null };
  if (out) {
    if (x.pot === undefined) {
      const same = before?.fromAccountId === x.from!.id;
      side.fromHolderId = same ? before!.fromHolderId : null;
      side.cashSource = x.traced ?? (same ? before!.cashSource : null);
    } else {
      const p = potOf(x.pot);
      if (!p) return fieldErr("pot", "Choose whose cash it is.");
      if (p.accountId !== x.from!.id) return fieldErr("pot", `Choose cash that is in ${x.from!.name}.`);
      if (p.holderId && p.holderId !== actor.id && !actor.approver && p.holderId !== before?.fromHolderId) return fieldErr("pot", "You can only use the cash that is with you.");
      if (!p.holderId && x.poolOk === false && !actor.approver) return fieldErr("pot", "Only the accountant gives out cash that is not with a named person.");
      if (p.holderId && !(await holderNames([p.holderId])).size) return fieldErr("pot", "Choose whose cash it is.");
      if (x.traced && p.source !== x.traced) return fieldErr("pot", `That cash is ${sourceLabelOf(x.traced).toLowerCase()} — choose the same kind here.`);
      side.fromHolderId = p.holderId;
      side.cashSource = p.source;
      side.asked = p;
    }
  } else if (into) side.cashSource = x.traced;
  if (into) {
    if (x.toHolder === undefined) side.toHolderId = before?.toAccountId === x.to!.id ? before!.toHolderId : null;
    else {
      if (!x.toHolder) return fieldErr("toHolder", "Choose who has the cash now.");
      const [u] = await q<{ active: boolean; name: string }>(tx, sql`select active, name from users where id = ${x.toHolder}`);
      if (!u) return fieldErr("toHolder", "Choose who has the cash from the list.");
      if (!u.active && before?.toHolderId !== x.toHolder) return fieldErr("toHolder", `${u.name} no longer works here.`);
      side.toHolderId = x.toHolder;
    }
  }
  return ok(side);
}

/**
 * NOBODY PAYS OUT CASH THEY DO NOT HOLD. Every write that touches cash goes
 * through here: it locks the people whose cash moves, writes, and rolls back
 * if a named person is left below zero and lower than they were. Two spends at
 * once take turns on the lock, so the second sees what the first left. Cash in
 * nobody's name is held to the same only where the row chose it (`asked`): the
 * older books let an account run below zero, with an alert.
 */
async function withCash<T>(tx: Tx, actor: Actor, rows: (CashTxnLike | null)[], asked: Pot | null, write: () => Promise<Result<T>>, spent?: string): Promise<Result<T>> {
  const pots = new Map(rows.flatMap((r) => (r ? cashLegs(r) : [])).map((l) => [potKey(l), { accountId: l.accountId, holderId: l.holderId, source: l.source } as Pot]));
  if (!pots.size) return write();
  for (const k of [...new Set([...pots.values()].map((p) => `erp-cash|${p.accountId}|${p.holderId ?? ""}`))].sort()) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${k}))`);
  const accounts = [...new Set([...pots.values()].map((p) => p.accountId))];
  const was = await potBalanceMap(tx, accounts);
  const res = await write();
  if (!res.ok) return res;
  const now = await potBalanceMap(tx, accounts);
  for (const [k, p] of pots) {
    if (!p.holderId && !(asked && potKey(asked) === k)) continue;
    const a = potLeft(p, was);
    const b = potLeft(p, now);
    if (b >= 0 || b >= a) continue;
    if (spent) return refuse(err(spent, "rule_violation"));
    const who = p.holderId ? ((await holderNames([p.holderId])).get(p.holderId) ?? "They") : null;
    const kind = sourceLabelOf(p.source).toLowerCase();
    if (!who) return refuse(fieldErr("amount", seesBalances(actor) ? `Only ${inr(Math.max(0, a))} of that ${kind} is there.` : "There is not that much cash there."));
    return refuse(fieldErr("amount", p.holderId === actor.id ? `You have only ${inr(Math.max(0, a))} of ${kind}.` : `${who} has only ${inr(Math.max(0, a))} of ${kind}.`));
  }
  return res;
}

/** Tells somebody cash was put in their name, or taken back out of it. Never the person who did it. */
export async function tellHolder(actor: Actor, holderId: string | null, event: "erp.cash.given" | "erp.cash.taken_back", title: string, body: string) {
  if (!holderId || holderId === actor.id) return;
  /* The link opens the ERP; somebody without it is told all the same, with no link. */
  const [a] = await q<{ n: number }>(db, sql`select count(*)::int as n from app_access where user_id = ${holderId} and app = 'erp'`);
  await notifyEvent(event, { message: { title, body, kind: "info", ...(Number(a?.n) ? { href: erpLink("cashPeople") } : { general: true as const }) }, to: { holder: [holderId] }, actorId: actor.id }).catch(() => undefined);
}

export type HandoverInput = { date: string; pot: string | null; toHolder: string | null; amountPaise: number | null; note: string | null; files: string[] };

/** Cash from one person's hands to another's: one row, both people. The account, the totals, income and expense do not move. */
export async function saveHandover(actor: Actor, x: HandoverInput): Promise<Result<{ id: string; label: string }>> {
  if (!x.date) return fieldErr("date", "When was it given?");
  if (x.date > today()) return fieldErr("date", "A transfer cannot be dated in the future.");
  if (!(x.amountPaise && x.amountPaise > 0)) return fieldErr("amount", "Enter the amount.");
  const p = potOf(x.pot);
  if (!p) return fieldErr("pot", "Choose whose cash it is.");
  const acc = (await moneyAccounts()).find((a) => a.id === p.accountId && a.kind !== "bank") ?? null;
  if (!acc) return fieldErr("pot", "Choose whose cash it is.");
  if (p.holderId && p.holderId === x.toHolder) return fieldErr("toHolder", "Choose somebody else: they already hold it.");
  const r = await inTx<{ id: string; label: string; to: string; from: string | null; source: CashSourceKind | null }>(async (tx) => {
    const c = await cashSide(tx, actor, { pot: x.pot, toHolder: x.toHolder, from: acc, to: acc, traced: null, poolOk: false }, null);
    if (!c.ok) return c;
    const { asked, ...held } = c.data;
    const row = { kind: "handover" as const, amountPaise: x.amountPaise!, fromAccountId: acc.id, toAccountId: acc.id, ...held };
    return withCash(tx, actor, [{ ...row, fromKind: acc.kind, toKind: acc.kind, status: "active" }], asked, async () => {
      const id = erpId("mtx");
      const no = await nextNumber(tx, "moneyTxn");
      await tx.insert(erpMoneyTxns).values({ id, txnNo: no, txnDate: x.date, ...row, mode: "Cash", note: x.note, createdById: actor.id });
      await bindErpFiles(tx as unknown as typeof db, x.files, "erp_money_txn", id, actor.id);
      return ok({ id, label: txnLabel(no, x.date), to: held.toHolderId!, from: held.fromHolderId, source: held.cashSource });
    });
  });
  if (!r.ok) return r;
  await audit(actor, "erp.money.handover.create", r.data.id, { ...x, files: x.files.length });
  const names = await holderNames([r.data.to, r.data.from]);
  await tellHolder(actor, r.data.to, "erp.cash.given", `${inr(x.amountPaise)} cash given to you`, `${r.data.label}: ${sourceLabelOf(r.data.source).toLowerCase()} from ${r.data.from ? (names.get(r.data.from) ?? actor.name) : actor.name}. It is in your name until you spend or pass it on.`);
  return ok({ id: r.data.id, label: r.data.label }, `${r.data.label} · ${inr(x.amountPaise)} given to ${names.get(r.data.to) ?? ""}`);
}

/* ================================================================ writes */

async function accountByName(ex: Ex, name: string | null): Promise<MoneyAccount | null> {
  if (!name) return null;
  const all = await moneyAccounts();
  return all.find((a) => a.name === name && a.active) ?? null;
}

async function cashAccount(): Promise<MoneyAccount | null> {
  return (await moneyAccounts()).find((a) => a.kind === "cash" && a.active) ?? null;
}

/** Locks a source of cash and answers what is left of it. */
async function lockedLeft(tx: Tx, sourceId: string): Promise<{ left: number; label: string } | null> {
  await tx.execute(sql`select id from erp_money_txns where id = ${sourceId} for update`);
  const [s] = await txnRows(sql`t.id = ${sourceId}`, tx);
  if (!s || s.status !== "active") return null;
  return { left: s.amountPaise - s.usedPaise, label: s.label };
}

export type ExpenseInput = {
  id?: string;
  petty: boolean;
  date: string;
  category: string | null;
  payee: string | null;
  invoiceNo: string | null;
  description: string | null;
  amountPaise: number | null;
  /** An account's name, or one of the two cash-traced choices. */
  paidFrom: string | null;
  /** The receipt or withdrawal the cash came from, by its label. */
  source: string | null;
  mode: string | null;
  reference: string | null;
  note: string | null;
  files: string[];
  duplicateOverride: boolean;
  /**
   * The Add expense dialog's own fields: it asks a subcategory and a
   * department, and asks no bill number, purpose or UTR. Left out (the petty
   * cash form, the correction form), the expense is asked and stored exactly
   * as before and these two columns are not touched.
   */
  short?: { subcategory: string | null; department: string | null };
} & Pick<CashAsk, "pot">;

/** Records an expense — always one already paid. On `id`, corrects it, keeping the before in the audit log. */
export async function saveExpense(actor: Actor, x: ExpenseInput): Promise<Result<{ id: string; label: string }>> {
  if (!x.date) return fieldErr("date", "When was it paid?");
  if (x.date > today()) return fieldErr("date", "A payment cannot be dated in the future.");
  if (!x.category) return fieldErr("category", "Choose the category.");
  if (x.short) {
    if (!x.payee) return fieldErr("payee", "Who was it paid to?");
    const subs = subcategoriesFor(await refValues("expenseSubcategory"), x.category);
    if (subs.length && !x.short.subcategory) return fieldErr("subcategory", "Choose the subcategory.");
    if (x.short.subcategory && !subs.includes(x.short.subcategory)) return fieldErr("subcategory", "That subcategory is not on the list for this category.");
    const depts = await hrmsDepartments();
    if (depts.length && !x.short.department) return fieldErr("department", "Choose the department.");
    if (x.short.department && !depts.includes(x.short.department)) return fieldErr("department", "That department is not in HRMS.");
  } else {
    if (!x.invoiceNo) return fieldErr("invoiceNo", "The invoice or bill number is required.");
    if (!x.description && !x.petty) return fieldErr("description", "Say what it was for.");
  }
  if (!(x.amountPaise && x.amountPaise > 0)) return fieldErr("amount", "Enter the amount paid.");
  if (x.mode && !(PAY_MODES as readonly string[]).includes(x.mode)) return fieldErr("mode", "Choose how it was paid.");

  let fromId: string | null = null;
  let sourceKind: "customer" | "withdrawal" | null = null;
  if (x.paidFrom === FROM_CUSTOMER_CASH || x.paidFrom === FROM_WITHDRAWAL) {
    const cash = await cashAccount();
    if (!cash) return fieldErr("paidFrom", "There is no Cash in Hand account.");
    fromId = cash.id;
    sourceKind = x.paidFrom === FROM_CUSTOMER_CASH ? "customer" : "withdrawal";
    if (!x.source) return fieldErr("source", sourceKind === "customer" ? "Choose the customer's cash receipt it was paid from." : "Choose the withdrawal it was paid from.");
  } else {
    const acc = await accountByName(db, x.paidFrom);
    if (!acc) return fieldErr("paidFrom", "Choose the account it was paid from.");
    fromId = acc.id;
  }
  const mode = x.mode ?? (sourceKind ? "Cash" : null);
  if (!mode) return fieldErr("mode", "Choose how it was paid.");

  const cfg = await getConfig();
  /* No bill number, nothing to match a duplicate on. */
  const existing = x.invoiceNo
    ? await txnRows(sql`t.kind = 'expense' and t.status = 'active' and regexp_replace(lower(coalesce(t.invoice_no, '')), '[^a-z0-9]', '', 'g') = ${x.invoiceNo.toLowerCase().replace(/[^a-z0-9]/g, "")}`)
    : [];
  const dup = x.invoiceNo && duplicateOf({ id: x.id, invoiceNo: x.invoiceNo, payee: x.payee, amountPaise: x.amountPaise }, existing);
  if (dup && !x.duplicateOverride) return fieldErr("invoiceNo", `Already on ${dup.label} (${dup.date}, ${inr(dup.amountPaise)}, ${dup.payee ?? "no payee"}). Open it — or tick "This is a different invoice" to save anyway.`);

  const r = await inTx<{ id: string; label: string; before: TxnRow | null }>(async (tx) => {
    let before: TxnRow | null = null;
    if (x.id) {
      await tx.execute(sql`select id from erp_money_txns where id = ${x.id} for update`);
      [before] = await txnRows(sql`t.id = ${x.id}`, tx);
      if (!before || before.kind !== "expense") return err("That expense no longer exists.", "not_found");
      if (before.status !== "active") return err("A cancelled expense cannot be changed.", "rule_violation");
      if (before.review === "approved" && !actor.approver) return err("An approved expense is closed. The accountant can correct it.", "not_permitted");
      if (before.createdById !== actor.id && !actor.approver) return err("Only the person who entered it, or the accountant, can correct it.", "not_permitted");
      if (before.matchedPaise > 0 && (before.amountPaise !== x.amountPaise || before.fromAccountId !== fromId)) return err("This expense is matched to a bank line. Undo the match before changing the amount or the account.", "rule_violation");
      if (before.advanceId) return err("A bill against an advance is corrected on the advance.", "rule_violation");
    }
    let sourceId: string | null = null;
    if (sourceKind) {
      const choices = await cashSources(sourceKind, tx);
      const keep = before?.sourceTxnId && before.sourceLabel && x.source?.startsWith(before.sourceLabel) ? before.sourceTxnId : null;
      sourceId = keep ?? choices.find((c) => c.label === x.source)?.id ?? null;
      if (!sourceId) return fieldErr("source", "That cash is not available any more — choose again.");
      const left = await lockedLeft(tx, sourceId);
      const mine = before?.sourceTxnId === sourceId ? before.amountPaise : 0;
      if (!left || left.left + mine < x.amountPaise!) return fieldErr("amount", `Only ${inr((left?.left ?? 0) + mine)} is left of ${left?.label ?? "that cash"}.`);
    }
    const from = (await moneyAccounts()).find((a) => a.id === fromId) ?? null;
    const c = await cashSide(tx, actor, { pot: x.pot, from, to: null, traced: sourceKind ? (sourceKind === "customer" ? "collection" : "withdrawal") : null }, before);
    if (!c.ok) return c;
    const { asked, ...held } = c.data;
    const values = {
      ...held,
      txnDate: x.date,
      kind: "expense" as const,
      amountPaise: x.amountPaise!,
      fromAccountId: fromId,
      toAccountId: null,
      mode,
      reference: x.reference,
      category: x.category,
      ...(x.short ? { subcategory: x.short.subcategory, department: x.short.department } : {}),
      payee: x.payee,
      invoiceNo: x.invoiceNo,
      description: x.description,
      petty: x.petty,
      sourceTxnId: sourceId,
      duplicateOverride: !!dup && x.duplicateOverride,
      note: x.note,
      updatedAt: new Date(),
    };
    return withCash(tx, actor, [before, { ...values, fromKind: from?.kind ?? null, toKind: null, status: "active" }], asked, async () => {
      let id = x.id ?? "";
      let no = before?.txnNo ?? 0;
      if (before) {
        /* A fixed send-back goes back to the accountant; an approved row stays approved (only the accountant can touch it); a correction that lifts an expense over the limit needs review. */
        const review: Review =
          before.review === "sent_back" ? "to_review" : before.review === "none" ? reviewFor({ petty: x.petty, advance: false, amountPaise: x.amountPaise! }, cfg["erp.money.approvalAbovePaise"]) : before.review;
        await tx.update(erpMoneyTxns).set({ ...values, review }).where(eq(erpMoneyTxns.id, before.id));
      } else {
        id = erpId("mtx");
        no = await nextNumber(tx, "moneyTxn");
        await tx.insert(erpMoneyTxns).values({ id, txnNo: no, ...values, review: reviewFor({ petty: x.petty, advance: false, amountPaise: x.amountPaise! }, cfg["erp.money.approvalAbovePaise"]), createdById: actor.id });
      }
      await bindErpFiles(tx as unknown as typeof db, x.files, "erp_money_txn", id, actor.id);
      return ok({ id, label: txnLabel(no, x.date), before });
    });
  });
  if (!r.ok) return r;
  await audit(actor, x.id ? "erp.money.expense.edit" : "erp.money.expense.create", r.data.id, { ...x, files: x.files.length }, r.data.before);
  const bal = (await accountBalanceMap()).get(fromId!) ?? 0;
  const acc = (await moneyAccounts()).find((a) => a.id === fromId);
  return ok({ id: r.data.id, label: r.data.label }, `${r.data.label} ${x.id ? "corrected" : "saved"} · ${acc?.name ?? ""} now ${inr(bal)}${bal < 0 ? " — below zero" : ""}`);
}

export type ReceiptInput = { id?: string; date: string; into: string | null; amountPaise: number | null; customer: string | null; payer: string | null; mode: string | null; reference: string | null; billsText: string | null; note: string | null; files: string[] } & Pick<CashAsk, "toHolder">;

export async function saveReceipt(actor: Actor, x: ReceiptInput): Promise<Result<{ id: string; label: string }>> {
  if (!x.date) return fieldErr("date", "When did it arrive?");
  if (x.date > today()) return fieldErr("date", "A receipt cannot be dated in the future.");
  const acc = await accountByName(db, x.into);
  if (!acc) return fieldErr("into", "Choose the account it came into.");
  if (!(x.amountPaise && x.amountPaise > 0)) return fieldErr("amount", "Enter the amount received.");
  if (!x.mode || !(PAY_MODES as readonly string[]).includes(x.mode)) return fieldErr("mode", "Choose how it came.");
  if (acc.kind !== "bank" && x.mode !== "Cash") return fieldErr("mode", `${acc.name} only takes cash.`);
  let customerId: string | null = null;
  if (x.customer) {
    customerId = (await customerChoices()).find((c) => c.label === x.customer)?.id ?? null;
    if (!customerId) return fieldErr("customer", "Choose the customer from the list.");
  }
  if (!customerId && !x.payer) return fieldErr("customer", "Choose the customer, or name who paid.");
  const r = await inTx<{ id: string; label: string; before: TxnRow | null; held: Omit<CashSide, "asked"> }>(async (tx) => {
    let before: TxnRow | null = null;
    if (x.id) {
      await tx.execute(sql`select id from erp_money_txns where id = ${x.id} for update`);
      [before] = await txnRows(sql`t.id = ${x.id}`, tx);
      if (!before || before.kind !== "receipt") return err("That receipt no longer exists.", "not_found");
      if (before.status !== "active") return err("A cancelled receipt cannot be changed.", "rule_violation");
      if (before.scrapReceiptId) return err("A scrap buyer's receipt is corrected on Scrap buyers.", "rule_violation");
      if (before.createdById !== actor.id && !actor.approver) return err("Only the person who entered it, or the accountant, can correct it.", "not_permitted");
      if (before.matchedPaise > 0 && (before.amountPaise !== x.amountPaise || before.toAccountId !== acc.id)) return err("This receipt is matched to a bank line. Undo the match first.", "rule_violation");
      if (before.usedPaise > x.amountPaise!) return err(`${inr(before.usedPaise)} of this cash has already been paid onward.`, "rule_violation");
    }
    const c = await cashSide(tx, actor, { toHolder: x.toHolder, from: null, to: acc, traced: "collection" }, before);
    if (!c.ok) return c;
    const { asked, ...held } = c.data;
    const values = { ...held, txnDate: x.date, kind: "receipt" as const, amountPaise: x.amountPaise!, fromAccountId: null, toAccountId: acc.id, mode: x.mode, reference: x.reference, customerId, payer: customerId ? null : x.payer, billsText: x.billsText, note: x.note, updatedAt: new Date() };
    return withCash(tx, actor, [before, { ...values, fromKind: null, toKind: acc.kind, status: "active" }], asked, async () => {
      let id = x.id ?? "";
      let no = before?.txnNo ?? 0;
      if (before) await tx.update(erpMoneyTxns).set(values).where(eq(erpMoneyTxns.id, before.id));
      else {
        id = erpId("mtx");
        no = await nextNumber(tx, "moneyTxn");
        await tx.insert(erpMoneyTxns).values({ id, txnNo: no, ...values, createdById: actor.id });
      }
      await bindErpFiles(tx as unknown as typeof db, x.files, "erp_money_txn", id, actor.id);
      return ok({ id, label: txnLabel(no, x.date), before, held });
    });
  });
  if (!r.ok) return r;
  await audit(actor, x.id ? "erp.money.receipt.edit" : "erp.money.receipt.create", r.data.id, { ...x, files: x.files.length }, r.data.before);
  if (r.data.held.toHolderId !== r.data.before?.toHolderId) await tellHolder(actor, r.data.held.toHolderId, "erp.cash.given", `${inr(x.amountPaise)} cash put in your name`, `${r.data.label}: received from ${x.customer ?? x.payer ?? "a customer"}, recorded by ${actor.name}.`);
  const bal = (await accountBalanceMap()).get(acc.id) ?? 0;
  return ok({ id: r.data.id, label: r.data.label }, `${r.data.label} ${x.id ? "corrected" : "recorded"} · ${acc.name} now ${inr(bal)}`);
}

export type TransferInput = { id?: string; date: string; from: string | null; to: string | null; amountPaise: number | null; mode: string | null; reference: string | null; source: string | null; note: string | null; files: string[] } & CashAsk;

export async function saveTransfer(actor: Actor, x: TransferInput): Promise<Result<{ id: string; label: string }>> {
  if (!x.date) return fieldErr("date", "When did it move?");
  if (x.date > today()) return fieldErr("date", "A transfer cannot be dated in the future.");
  const from = await accountByName(db, x.from);
  const to = await accountByName(db, x.to);
  if (!from) return fieldErr("from", "Choose where it came from.");
  if (!to) return fieldErr("to", "Choose where it went.");
  if (from.id === to.id) return fieldErr("to", "A transfer moves money between two different accounts.");
  if (!(x.amountPaise && x.amountPaise > 0)) return fieldErr("amount", "Enter the amount.");
  if (!x.mode || !(PAY_MODES as readonly string[]).includes(x.mode)) return fieldErr("mode", "Choose how it moved.");
  const r = await inTx<{ id: string; label: string; before: TxnRow | null; held: Omit<CashSide, "asked"> }>(async (tx) => {
    let before: TxnRow | null = null;
    if (x.id) {
      await tx.execute(sql`select id from erp_money_txns where id = ${x.id} for update`);
      [before] = await txnRows(sql`t.id = ${x.id}`, tx);
      if (!before || before.kind !== "transfer") return err("That transfer no longer exists.", "not_found");
      if (before.status !== "active") return err("A cancelled transfer cannot be changed.", "rule_violation");
      if (before.createdById !== actor.id && !actor.approver) return err("Only the person who entered it, or the accountant, can correct it.", "not_permitted");
      if (before.matchedPaise > 0 && (before.amountPaise !== x.amountPaise || before.fromAccountId !== from.id || before.toAccountId !== to.id)) return err("This transfer is matched to a bank line. Undo the match first.", "rule_violation");
      if (before.usedPaise > x.amountPaise!) return err(`${inr(before.usedPaise)} of this cash has already been paid onward.`, "rule_violation");
    }
    /* A deposit of a customer's cash may name the receipt it came from, so the receipt says where its cash went. */
    let sourceId: string | null = null;
    if (x.source && from.kind === "cash") {
      const choices = await cashSources("customer", tx);
      sourceId = (before?.sourceTxnId && before.sourceLabel && x.source.startsWith(before.sourceLabel) ? before.sourceTxnId : null) ?? choices.find((c) => c.label === x.source)?.id ?? null;
      if (!sourceId) return fieldErr("source", "That cash is not available any more — choose again.");
      const left = await lockedLeft(tx, sourceId);
      const mine = before?.sourceTxnId === sourceId ? before.amountPaise : 0;
      if (!left || left.left + mine < x.amountPaise!) return fieldErr("amount", `Only ${inr((left?.left ?? 0) + mine)} is left of ${left?.label ?? "that cash"}.`);
    }
    const c = await cashSide(tx, actor, { pot: x.pot, toHolder: x.toHolder, from, to, traced: sourceId ? "collection" : from.kind === "bank" && to.kind !== "bank" ? "withdrawal" : null }, before);
    if (!c.ok) return c;
    const { asked, ...held } = c.data;
    const values = { ...held, txnDate: x.date, kind: "transfer" as const, amountPaise: x.amountPaise!, fromAccountId: from.id, toAccountId: to.id, mode: x.mode, reference: x.reference, sourceTxnId: sourceId, note: x.note, updatedAt: new Date() };
    return withCash(tx, actor, [before, { ...values, fromKind: from.kind, toKind: to.kind, status: "active" }], asked, async () => {
      let id = x.id ?? "";
      let no = before?.txnNo ?? 0;
      if (before) await tx.update(erpMoneyTxns).set(values).where(eq(erpMoneyTxns.id, before.id));
      else {
        id = erpId("mtx");
        no = await nextNumber(tx, "moneyTxn");
        await tx.insert(erpMoneyTxns).values({ id, txnNo: no, ...values, createdById: actor.id });
      }
      await bindErpFiles(tx as unknown as typeof db, x.files, "erp_money_txn", id, actor.id);
      return ok({ id, label: txnLabel(no, x.date), before, held });
    });
  });
  if (!r.ok) return r;
  await audit(actor, x.id ? "erp.money.transfer.edit" : "erp.money.transfer.create", r.data.id, { ...x, files: x.files.length }, r.data.before);
  if (r.data.held.toHolderId !== r.data.before?.toHolderId) await tellHolder(actor, r.data.held.toHolderId, "erp.cash.given", `${inr(x.amountPaise)} cash put in your name`, `${r.data.label}: ${from.name} to ${to.name}, recorded by ${actor.name}.`);
  const bal = await accountBalanceMap();
  return ok({ id: r.data.id, label: r.data.label }, `${r.data.label} · ${from.name} ${inr(bal.get(from.id) ?? 0)} · ${to.name} ${inr(bal.get(to.id) ?? 0)}`);
}

/* ------------------------------------------------------------- review, cancel */

/** The accountant approves, or sends back with a note. Nobody decides what they entered themselves, unless an administrator. */
export async function reviewTxns(actor: Actor, ids: string[], decision: "approved" | "sent_back", note: string | null): Promise<Result> {
  if (!actor.approver) return err("Only the accountant reviews petty cash and expenses.", "not_permitted");
  if (decision === "sent_back" && !(note && note.trim().length >= 5)) return fieldErr("note", "Say what needs fixing.");
  const rows = await txnRows(sql`t.id in ${ids}`);
  const live = rows.filter((r) => r.status === "active" && (r.review === "to_review" || (decision === "approved" && r.review === "sent_back")));
  if (!live.length) return err("Nothing there is waiting for review.", "rule_violation");
  const own = live.filter((r) => r.createdById === actor.id && !actor.administrator);
  if (own.length === live.length) return err("Somebody else reviews what you entered.", "not_permitted");
  const go = live.filter((r) => !own.includes(r));
  await db.update(erpMoneyTxns).set({ review: decision, reviewNote: note?.trim() || null, reviewedById: actor.id, reviewedAt: new Date(), updatedAt: new Date() }).where(sql`${erpMoneyTxns.id} in ${go.map((r) => r.id)}`);
  for (const r of go) await audit(actor, decision === "approved" ? "erp.money.approve" : "erp.money.sendBack", r.id, { note }, { review: r.review });
  const skipped = own.length ? ` · ${own.length} of your own left for somebody else` : "";
  return okVoid(`${go.length} ${decision === "approved" ? "approved" : "sent back"}${skipped}`);
}

/** Why taking cash back out of somebody's hands is refused once they have used it. */
export const cashSpentWhy = (t: Pick<TxnRow, "toHolder">): string => `${t.toHolder ?? "The person holding it"} has already spent or passed on part of this cash. Cancel those first.`;

/** Whether cancelling `t` would leave the person it went to below zero — for the report shown before a cancel. */
export async function cancelLeavesShort(t: TxnRow): Promise<boolean> {
  if (!t.toHolderId || !t.toAccountId || t.toKind === "bank") return false;
  const bal = await potBalanceMap(db, [t.toAccountId]);
  return (bal.get(potKey({ accountId: t.toAccountId, holderId: t.toHolderId, source: t.cashSource })) ?? 0) < t.amountPaise;
}

/** Cancels a transaction with a reason. It stays, marked cancelled, and its legs stop counting. */
export async function cancelTxn(actor: Actor, id: string, reason: string): Promise<Result> {
  if (reason.trim().length < 10) return fieldErr("reason", "Say why (10 characters or more).");
  let gone: TxnRow | null = null;
  const r = await inTx(async (tx) => {
    await tx.execute(sql`select id from erp_money_txns where id = ${id} for update`);
    const [t] = await txnRows(sql`t.id = ${id}`, tx);
    if (!t) return err("That transaction no longer exists.", "not_found");
    if (t.status !== "active") return err("Already cancelled.", "conflict");
    if (!actor.approver && (t.createdById !== actor.id || t.review === "approved")) return err("Only the accountant cancels this — or whoever entered it, before it is approved.", "not_permitted");
    if (t.scrapReceiptId) return err("A scrap buyer's receipt is voided on Scrap buyers.", "rule_violation");
    if (t.kind === "advance") return err("Cancel the advance itself, on Advances.", "rule_violation");
    if (t.kind === "advance_return" || t.kind === "advance_topup") return err("A settlement is undone by reopening the advance.", "rule_violation");
    if (t.matchedPaise > 0) return err("It is matched to a bank line. Undo the match first.", "rule_violation");
    if (t.usedPaise > 0) return err("Cash from it has been paid onward. Cancel those first.", "rule_violation");
    if (t.advanceId) {
      const [a] = await tx.select().from(erpAdvances).where(eq(erpAdvances.id, t.advanceId));
      if (a?.status === "settled") return err("The advance is settled. Reopen it first.", "rule_violation");
    }
    return withCash(
      tx,
      actor,
      [t],
      null,
      async () => {
        await tx.update(erpMoneyTxns).set({ status: "cancelled", cancelReason: reason.trim(), cancelledById: actor.id, cancelledAt: new Date(), updatedAt: new Date() }).where(eq(erpMoneyTxns.id, id));
        gone = t;
        return okVoid(`${t.label} cancelled`);
      },
      cashSpentWhy(t),
    );
  });
  if (r.ok) {
    await audit(actor, "erp.money.cancel", id, { reason });
    const t = gone as TxnRow | null;
    if (t?.toHolderId) await tellHolder(actor, t.toHolderId, "erp.cash.taken_back", `${inr(t.amountPaise)} cash taken out of your name`, `${t.label} was cancelled by ${actor.name}: ${reason.trim()}`);
  }
  return r;
}

/* ---------------------------------------------------------------- advances */

export type AdvanceRow = {
  id: string;
  no: number;
  label: string;
  /** Who holds it, by account — null only on an old row nobody could be matched to. */
  userId: string | null;
  /** Their name today, or what was typed on the day where nobody matched. */
  employee: string;
  purpose: string | null;
  issuedOn: string;
  billsDueOn: string | null;
  status: "open" | "settled" | "cancelled";
  issueTxn: TxnRow | null;
  bills: TxnRow[];
  settlements: TxnRow[];
  position: AdvancePosition;
  by: string | null;
  createdAt: string;
};

export async function advanceRows(where: SQL = sql`true`): Promise<AdvanceRow[]> {
  const heads = await q<Record<string, unknown>>(db, sql`
    select a.id, a.advance_no as no, a.user_id as "userId", coalesce(h.name, a.employee_name) as employee, a.purpose, a.issued_on::text as "issuedOn", a.bills_due_on::text as "billsDueOn", a.status,
           u.name as by, a.created_at::text as "createdAt"
      from erp_advances a left join users u on u.id = a.created_by_id left join users h on h.id = a.user_id
     where ${where}
     order by a.issued_on desc, a.advance_no desc`);
  if (!heads.length) return [];
  const ids = heads.map((h) => h.id as string);
  const txns = await txnRows(sql`t.advance_id in ${ids}`);
  return heads.map((h) => {
    const mine = txns.filter((t) => t.advanceId === h.id);
    const issue = mine.find((t) => t.kind === "advance") ?? null;
    const bills = mine.filter((t) => t.kind === "expense");
    const settlements = mine.filter((t) => t.kind === "advance_return" || t.kind === "advance_topup");
    const status = h.status as AdvanceRow["status"];
    return {
      id: h.id as string,
      no: Number(h.no),
      label: advanceLabel(Number(h.no), h.issuedOn as string),
      userId: (h.userId as string) ?? null,
      employee: h.employee as string,
      purpose: (h.purpose as string) ?? null,
      issuedOn: h.issuedOn as string,
      billsDueOn: (h.billsDueOn as string) ?? null,
      status,
      issueTxn: issue,
      bills,
      settlements,
      position: advancePosition({
        given: issue && issue.status === "active" ? issue.amountPaise : 0,
        status,
        bills,
        returns: settlements.map((s) => ({ kind: s.kind as "advance_return" | "advance_topup", amountPaise: s.amountPaise, status: s.status })),
      }),
      by: (h.by as string) ?? null,
      createdAt: h.createdAt as string,
    };
  });
}

/** `userId` is the person it is given to — the account the picker offered, never a name. */
export type AdvanceInput = { userId: string | null; amountPaise: number | null; date: string; purpose: string | null; billsDueOn: string | null; from: string | null; mode: string | null; reference: string | null; note: string | null } & Pick<CashAsk, "pot">;

/** Gives an employee a lump sum: a transfer out of an account into their hands, not an expense. */
export async function giveAdvance(actor: Actor, x: AdvanceInput): Promise<Result<{ id: string; label: string }>> {
  if (!x.userId) return fieldErr("employee", "Who is it given to?");
  if (!(x.amountPaise && x.amountPaise > 0)) return fieldErr("amount", "Enter the amount given.");
  if (!x.date) return fieldErr("date", "When was it given?");
  if (x.date > today()) return fieldErr("date", "An advance cannot be dated in the future.");
  if (x.billsDueOn && x.billsDueOn < x.date) return fieldErr("billsDueOn", "Bills cannot be due before the advance is given.");
  const from = await accountByName(db, x.from);
  if (!from) return fieldErr("from", "Choose the account it was given from.");
  if (!x.mode || !(PAY_MODES as readonly string[]).includes(x.mode)) return fieldErr("mode", "Choose how it was handed over.");
  /* WHO, by account: the picker sends the person, never their name, and every
     question after this — "do they already hold an open advance" — is asked
     of that id, so a rename in HRMS cannot hide an advance still outstanding.
     The name stored beside it is only the label as it read on the day. */
  const [person] = await q<{ id: string; name: string; active: boolean; employeeId: string | null }>(
    db,
    sql`select id, name, active, employee_id as "employeeId" from users where id = ${x.userId}`,
  );
  if (!person) return fieldErr("employee", "Choose who it is given to from the list.");
  if (!person.active) return fieldErr("employee", `${person.name} no longer works here, so an advance cannot be given to them.`);
  const r = await inTx<{ id: string; label: string }>(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"erp-advance|" + person.id}))`);
    /* An advance from before the account id was stored is matched by its
       employee link, and one with neither by the name it was given under —
       until person-ids-backfill has filled it, refusing a second advance is
       the safer mistake. */
    const [open] = await q<{ no: number; on: string; who: string }>(
      tx,
      sql`select a.advance_no as no, a.issued_on::text as on, coalesce(h.name, a.employee_name) as who
            from erp_advances a left join users h on h.id = a.user_id
           where a.status = 'open'
             and (a.user_id = ${person.id}
                  ${person.employeeId ? sql`or (a.user_id is null and a.employee_id = ${person.employeeId})` : sql``}
                  or (a.user_id is null and a.employee_id is null and lower(btrim(a.employee_name)) = lower(btrim(${person.name})))) -- identity-ok: an old advance with no id to ask by
           limit 1`,
    );
    if (open) return fieldErr("employee", `${open.who} still holds ${advanceLabel(Number(open.no), open.on)}. Settle it before giving another.`);
    const c = await cashSide(tx, actor, { pot: x.pot, from, to: null, traced: null }, null);
    if (!c.ok) return c;
    const { asked, ...held } = c.data;
    return withCash(tx, actor, [{ kind: "advance", amountPaise: x.amountPaise!, fromAccountId: from.id, toAccountId: null, fromKind: from.kind, toKind: null, status: "active", ...held }], asked, async () => {
      const id = erpId("adv");
      const no = await nextNumber(tx, "advance");
      await tx.insert(erpAdvances).values({ id, advanceNo: no, userId: person.id, employeeId: person.employeeId, employeeName: person.name, purpose: x.purpose, issuedOn: x.date, billsDueOn: x.billsDueOn, createdById: actor.id });
      const tno = await nextNumber(tx, "moneyTxn");
      await tx.insert(erpMoneyTxns).values({ id: erpId("mtx"), txnNo: tno, txnDate: x.date, kind: "advance", amountPaise: x.amountPaise!, fromAccountId: from.id, ...held, mode: x.mode, reference: x.reference, advanceId: id, description: x.purpose, note: x.note, createdById: actor.id });
      return ok({ id, label: advanceLabel(no, x.date) });
    });
  });
  if (!r.ok) return r;
  await audit(actor, "erp.money.advance.give", r.data.id, x);
  const bal = (await accountBalanceMap()).get(from.id) ?? 0;
  return ok(r.data, `${r.data.label}: ${inr(x.amountPaise)} given to ${person.name} · ${from.name} now ${inr(bal)}`);
}

/**
 * What a correction of an advance may touch. `why` refuses it whole; `moneyWhy`
 * keeps the amount, date, account and mode as they are and leaves the purpose,
 * due date, reference and notes — once bills hang off the issue date and the
 * amount, or a bank line explains it, or it is settled, the money is not
 * changed in place. Pure, so the list, the form and the save say the same.
 */
export function advanceEditLock(a: Pick<AdvanceRow, "status" | "bills" | "issueTxn">, actorId: string, approver: boolean): { why: string; moneyWhy: string } {
  if (a.status === "cancelled") return { why: "This advance is cancelled", moneyWhy: "" };
  if (!a.issueTxn || a.issueTxn.status !== "active") return { why: "Its payment is cancelled", moneyWhy: "" };
  if (!approver && a.issueTxn.createdById !== actorId) return { why: "Only the accountant, or whoever gave it", moneyWhy: "" };
  const moneyWhy =
    a.status === "settled" ? "Settled — reopen it to change the amount, date or account"
    : a.bills.some((b) => b.status === "active") ? "Bills are against it — cancel them to change the amount, date or account"
    : a.issueTxn.matchedPaise > 0 ? "Matched to a bank line — undo the match to change the amount, date or account"
    : "";
  return { why: "", moneyWhy };
}

export type AdvanceEdit = { amountPaise: number | null; date: string; purpose: string | null; billsDueOn: string | null; from: string | null; mode: string | null; reference: string | null; note: string | null } & Pick<CashAsk, "pot">;

/** Corrects an advance and the row that paid it out, in place, keeping the before in the audit log. Who holds it never changes: that is a cancel and a new advance. */
export async function editAdvance(actor: Actor, advanceId: string, x: AdvanceEdit): Promise<Result> {
  if (!(x.amountPaise && x.amountPaise > 0)) return fieldErr("amount", "Enter the amount given.");
  if (!x.date) return fieldErr("date", "When was it given?");
  if (x.date > today()) return fieldErr("date", "An advance cannot be dated in the future.");
  if (x.billsDueOn && x.billsDueOn < x.date) return fieldErr("billsDueOn", "Bills cannot be due before the advance is given.");
  if (!x.mode || !(PAY_MODES as readonly string[]).includes(x.mode)) return fieldErr("mode", "Choose how it was handed over.");
  const r = await inTx<{ label: string; before: Record<string, unknown> }>(async (tx) => {
    await tx.execute(sql`select id from erp_advances where id = ${advanceId} for update`);
    await tx.execute(sql`select id from erp_money_txns where advance_id = ${advanceId} for update`);
    const [a] = await advanceRows(sql`a.id = ${advanceId}`);
    if (!a) return err("That advance no longer exists.", "not_found");
    const lock = advanceEditLock(a, actor.id, actor.approver);
    if (lock.why) return err(`${lock.why}.`, a.status === "cancelled" ? "rule_violation" : "not_permitted");
    const issue = a.issueTxn!;
    /* The account it was given from stays allowed even if it has since been closed. */
    const from = (await moneyAccounts()).find((m) => m.id === issue.fromAccountId && m.name === x.from) ?? (await accountByName(tx, x.from));
    if (!from) return fieldErr("from", "Choose the account it was given from.");
    if (lock.moneyWhy && (x.amountPaise !== issue.amountPaise || x.date !== a.issuedOn || from.id !== issue.fromAccountId || (issue.mode != null && x.mode !== issue.mode))) return err(`${lock.moneyWhy}.`, "rule_violation");
    const c = await cashSide(tx, actor, { pot: x.pot, from, to: null, traced: null }, issue);
    if (!c.ok) return c;
    const { asked, ...held } = c.data;
    if (lock.moneyWhy && (held.fromHolderId !== issue.fromHolderId || held.cashSource !== issue.cashSource)) return err(`${lock.moneyWhy}.`, "rule_violation");
    return withCash(tx, actor, [issue, { ...issue, ...held, amountPaise: x.amountPaise!, fromAccountId: from.id, fromKind: from.kind }], asked, async () => {
      await tx.update(erpAdvances).set({ purpose: x.purpose, issuedOn: x.date, billsDueOn: x.billsDueOn }).where(eq(erpAdvances.id, advanceId));
      await tx
        .update(erpMoneyTxns)
        .set({ ...held, txnDate: x.date, amountPaise: x.amountPaise!, fromAccountId: from.id, mode: x.mode, reference: x.reference, description: x.purpose, note: x.note, updatedAt: new Date() })
        .where(eq(erpMoneyTxns.id, issue.id));
      return ok({
        label: advanceLabel(a.no, x.date),
        before: { amountPaise: issue.amountPaise, date: a.issuedOn, purpose: a.purpose, billsDueOn: a.billsDueOn, from: issue.from, mode: issue.mode, reference: issue.reference, note: issue.note, fromHolderId: issue.fromHolderId, cashSource: issue.cashSource },
      });
    });
  });
  if (!r.ok) return r;
  await audit(actor, "erp.money.advance.edit", advanceId, x, r.data.before);
  return okVoid(`${r.data.label} saved`);
}

export type BillInput = { date: string | null; category: string | null; payee: string | null; invoiceNo: string | null; amountPaise: number | null; noBillReason: string | null; description: string | null; photo: string | null };

/** The employee's bills against their advance: each one an expense drawn from the advance, waiting for the accountant. */
export async function submitAdvanceBills(actor: Actor, advanceId: string, bills: BillInput[]): Promise<Result<{ n: number; total: number }>> {
  const real = bills.filter((b) => b.amountPaise || b.payee || b.invoiceNo || b.category);
  if (!real.length) return err("Add at least one bill.");
  for (let i = 0; i < real.length; i++) {
    const b = real[i];
    const l = `l${bills.indexOf(b)}`;
    if (!b.date) return fieldErr(`${l}.date`, `Bill ${i + 1}: the date is missing.`);
    if (b.date > today()) return fieldErr(`${l}.date`, `Bill ${i + 1}: a bill cannot be dated in the future.`);
    if (!b.category) return fieldErr(`${l}.category`, `Bill ${i + 1}: choose the category.`);
    if (!(b.amountPaise && b.amountPaise > 0)) return fieldErr(`${l}.amount`, `Bill ${i + 1}: enter the amount.`);
    if (!b.invoiceNo && !(b.noBillReason && b.noBillReason.trim().length >= 5)) return fieldErr(`${l}.noBillReason`, `Bill ${i + 1}: no bill number — say why there is no bill.`);
    if (b.invoiceNo && !b.photo) return fieldErr(`${l}.photo`, `Bill ${i + 1}: add a photo of the bill.`);
  }
  const r = await inTx<{ n: number; total: number }>(async (tx) => {
    await tx.execute(sql`select id from erp_advances where id = ${advanceId} for update`);
    const [a] = await tx.select().from(erpAdvances).where(eq(erpAdvances.id, advanceId));
    if (!a) return err("That advance no longer exists.", "not_found");
    if (a.status !== "open") return err(`This advance is ${a.status}.`, "rule_violation");
    let total = 0;
    for (const b of real) {
      if (b.date! < a.issuedOn) return refuse(fieldErr(`l${bills.indexOf(b)}.date`, "A bill cannot be older than the advance it was paid from."));
      const id = erpId("mtx");
      const no = await nextNumber(tx, "moneyTxn");
      await tx.insert(erpMoneyTxns).values({
        id,
        txnNo: no,
        txnDate: b.date!,
        kind: "expense",
        amountPaise: b.amountPaise!,
        mode: "Cash",
        category: b.category,
        payee: b.payee,
        invoiceNo: b.invoiceNo,
        description: b.description,
        advanceId,
        noBillReason: b.invoiceNo ? null : b.noBillReason!.trim(),
        review: "to_review",
        createdById: actor.id,
      });
      await bindErpFiles(tx as unknown as typeof db, [b.photo], "erp_money_txn", id, actor.id);
      total += b.amountPaise!;
    }
    return ok({ n: real.length, total });
  });
  if (!r.ok) return r;
  await audit(actor, "erp.money.advance.bills", advanceId, { n: r.data.n, total: r.data.total });
  return ok(r.data, `${r.data.n} bill${r.data.n === 1 ? "" : "s"} · ${inr(r.data.total)} sent for review`);
}

/** Closes an advance: the unspent part comes back, or the overspend is paid out — one transaction either way. */
export async function settleAdvance(actor: Actor, advanceId: string, accountName: string | null, mode: string | null, ask: CashAsk = {}): Promise<Result> {
  if (!actor.approver) return err("Only the accountant settles an advance.", "not_permitted");
  const acc = await accountByName(db, accountName);
  if (!acc) return fieldErr("account", "Choose the account.");
  const r = await inTx(async (tx) => {
    await tx.execute(sql`select id from erp_advances where id = ${advanceId} for update`);
    const [a] = await advanceRows(sql`a.id = ${advanceId}`);
    if (!a) return err("That advance no longer exists.", "not_found");
    if (a.position.settleWhy) return err(a.position.settleWhy, "rule_violation");
    const amount = a.position.settleAmount;
    if (amount !== 0) {
      const back = amount > 0;
      /* The unspent part is the same cash the advance was given from. */
      const given = a.issueTxn?.fromKind === "bank" ? ("withdrawal" as const) : (a.issueTxn?.cashSource ?? null);
      const c = await cashSide(tx, actor, { ...ask, from: back ? null : acc, to: back ? acc : null, traced: back ? given : null }, null);
      if (!c.ok) return c;
      const { asked, ...held } = c.data;
      const row = { kind: back ? ("advance_return" as const) : ("advance_topup" as const), amountPaise: Math.abs(amount), fromAccountId: back ? null : acc.id, toAccountId: back ? acc.id : null, ...held };
      const paid = await withCash(tx, actor, [{ ...row, fromKind: back ? null : acc.kind, toKind: back ? acc.kind : null, status: "active" }], asked, async () => {
        const no = await nextNumber(tx, "moneyTxn");
        await tx.insert(erpMoneyTxns).values({
          id: erpId("mtx"),
          txnNo: no,
          txnDate: today(),
          ...row,
          mode: mode ?? "Cash",
          advanceId,
          description: amount > 0 ? `Unspent part of ${a.label} returned` : `Spent beyond ${a.label}, paid back to ${a.employee}`,
          createdById: actor.id,
        });
        return okVoid();
      });
      if (!paid.ok) return paid;
    }
    await tx.update(erpAdvances).set({ status: "settled", settledAt: new Date(), settledById: actor.id }).where(eq(erpAdvances.id, advanceId));
    return okVoid(amount > 0 ? `${a.label} settled · ${inr(amount)} returned to ${acc.name}` : amount < 0 ? `${a.label} settled · ${inr(-amount)} paid to ${a.employee} from ${acc.name}` : `${a.label} settled · nothing left over`);
  });
  if (r.ok) await audit(actor, "erp.money.advance.settle", advanceId, { account: acc.name });
  return r;
}

/** Undoes a settlement: its transaction is cancelled and the advance is open again. */
export async function reopenAdvance(actor: Actor, advanceId: string, reason: string): Promise<Result> {
  if (!actor.approver) return err("Only the accountant reopens an advance.", "not_permitted");
  if (reason.trim().length < 10) return fieldErr("reason", "Say why (10 characters or more).");
  const r = await inTx(async (tx) => {
    const [a] = await tx.select().from(erpAdvances).where(eq(erpAdvances.id, advanceId)).for("update");
    if (!a) return err("That advance no longer exists.", "not_found");
    if (a.status !== "settled") return err("Only a settled advance is reopened.", "rule_violation");
    const [m] = await q<{ n: number }>(tx, sql`select count(*)::int as n from erp_bank_matches m join erp_money_txns t on t.id = m.txn_id where t.advance_id = ${advanceId} and t.kind in ('advance_return', 'advance_topup') and t.status = 'active' and m.voided_at is null`);
    if (Number(m?.n) > 0) return err("The settlement is matched to a bank line. Undo the match first.", "rule_violation");
    const undone = await txnRows(sql`t.advance_id = ${advanceId} and t.kind in ('advance_return', 'advance_topup') and t.status = 'active'`, tx);
    return withCash(tx, actor, undone, null, async () => {
      await tx.update(erpMoneyTxns).set({ status: "cancelled", cancelReason: `Advance reopened: ${reason.trim()}`, cancelledById: actor.id, cancelledAt: new Date(), updatedAt: new Date() }).where(and(eq(erpMoneyTxns.advanceId, advanceId), sql`${erpMoneyTxns.kind} in ('advance_return', 'advance_topup')`, eq(erpMoneyTxns.status, "active")));
      await tx.update(erpAdvances).set({ status: "open", settledAt: null, settledById: null }).where(eq(erpAdvances.id, advanceId));
      return okVoid("Advance open again");
    }, cashSpentWhy({ toHolder: undone.find((u) => u.toHolder)?.toHolder ?? null }));
  });
  if (r.ok) await audit(actor, "erp.money.advance.reopen", advanceId, { reason });
  return r;
}

/** An advance given in error: its money goes back, as long as no bill has been put against it. */
export async function cancelAdvance(actor: Actor, advanceId: string, reason: string): Promise<Result> {
  if (reason.trim().length < 10) return fieldErr("reason", "Say why (10 characters or more).");
  const r = await inTx(async (tx) => {
    const [a] = await tx.select().from(erpAdvances).where(eq(erpAdvances.id, advanceId)).for("update");
    if (!a) return err("That advance no longer exists.", "not_found");
    if (a.status !== "open") return err(`This advance is ${a.status}.`, "rule_violation");
    if (!actor.approver && a.createdById !== actor.id) return err("Only the accountant, or whoever gave it, cancels an advance.", "not_permitted");
    const [b] = await q<{ n: number; m: number }>(tx, sql`select count(*) filter (where kind = 'expense' and status = 'active')::int as n,
        (select count(*) from erp_bank_matches m join erp_money_txns t on t.id = m.txn_id where t.advance_id = ${advanceId} and m.voided_at is null)::int as m
      from erp_money_txns where advance_id = ${advanceId}`);
    if (Number(b?.n) > 0) return err("Bills have been put against it. Cancel them, or settle the advance.", "rule_violation");
    if (Number(b?.m) > 0) return err("It is matched to a bank line. Undo the match first.", "rule_violation");
    await tx.update(erpMoneyTxns).set({ status: "cancelled", cancelReason: `Advance cancelled: ${reason.trim()}`, cancelledById: actor.id, cancelledAt: new Date(), updatedAt: new Date() }).where(and(eq(erpMoneyTxns.advanceId, advanceId), eq(erpMoneyTxns.status, "active")));
    await tx.update(erpAdvances).set({ status: "cancelled" }).where(eq(erpAdvances.id, advanceId));
    return okVoid("Advance cancelled · the money is back in its account");
  });
  if (r.ok) await audit(actor, "erp.money.advance.cancel", advanceId, { reason });
  return r;
}

/* ------------------------------------------------------------ bank statements */

export type BankLineRow = {
  id: string;
  accountId: string;
  account: string;
  date: string;
  description: string;
  reference: string | null;
  debitPaise: number;
  creditPaise: number;
  balancePaise: number | null;
  status: "open" | "ignored";
  ignoreReason: string | null;
  matchedPaise: number;
  matches: { id: string; txnId: string; label: string; amountPaise: number; party: string }[];
  importBatch: string;
  createdAt: string;
};

export async function bankLineRows(where: SQL = sql`true`): Promise<BankLineRow[]> {
  const rows = await q<Record<string, unknown>>(db, sql`
    select l.id, l.account_id as "accountId", a.name as account, l.line_date::text as date, l.description, l.reference,
           l.debit_paise::float8 as debit, l.credit_paise::float8 as credit, l.balance_paise::float8 as balance, l.status, l.ignore_reason as "ignoreReason",
           l.import_batch as "importBatch", l.created_at::text as "createdAt",
           coalesce(json_agg(json_build_object('id', m.id, 'txnId', t.id, 'no', t.txn_no, 'date', t.txn_date::text, 'amount', m.amount_paise, 'party', coalesce(t.payee, c.name, t.payer, t.description, ''))) filter (where m.id is not null), '[]') as matches
      from erp_bank_lines l
      join erp_money_accounts a on a.id = l.account_id
      left join erp_bank_matches m on m.line_id = l.id and m.voided_at is null
      left join erp_money_txns t on t.id = m.txn_id
      left join customers c on c.id = t.customer_id
     where ${where}
     group by l.id, a.name
     order by l.line_date desc, l.created_at desc`);
  return rows.map((r) => {
    /* A line matched on Accounts → Bank statement management to a customer receipt or a vendor payout has no Petty Cash transaction behind it. */
    const matches = (r.matches as { id: string; txnId: string | null; no: number | null; date: string | null; amount: number; party: string }[]).map((m) => ({
      id: m.id,
      txnId: m.txnId ?? "",
      label: m.no == null ? "Accounts match" : txnLabel(Number(m.no), m.date ?? ""),
      amountPaise: Number(m.amount),
      party: m.party,
    }));
    return {
      id: r.id as string,
      accountId: r.accountId as string,
      account: r.account as string,
      date: r.date as string,
      description: r.description as string,
      reference: (r.reference as string) ?? null,
      debitPaise: Number(r.debit),
      creditPaise: Number(r.credit),
      balancePaise: r.balance == null ? null : Number(r.balance),
      status: r.status as "open" | "ignored",
      ignoreReason: (r.ignoreReason as string) ?? null,
      matchedPaise: matches.reduce((s, m) => s + m.amountPaise, 0),
      matches,
      importBatch: r.importBatch as string,
      createdAt: r.createdAt as string,
    };
  });
}

/** The candidates for each line, read once for a page of lines. */
export async function candidatesFor(lines: BankLineRow[], windowDays: number) {
  if (!lines.length) return new Map<string, ReturnType<typeof matchCandidates<TxnRow>>>();
  const accounts = [...new Set(lines.map((l) => l.accountId))];
  const txns = await txnRows(sql`t.status = 'active' and (t.from_account_id in ${accounts} or t.to_account_id in ${accounts})`);
  const matched = new Map(txns.map((t) => [t.id, t.matchedPaise]));
  return new Map(lines.map((l) => [l.id, matchCandidates({ ...l }, txns, (id) => matched.get(id) ?? 0, windowDays)]));
}

/** Imports a bank's statement; a line already imported is skipped. Lines with one exact match are matched as they land. */
export async function importBankStatement(actor: Actor, accountName: string | null, text: string | null): Promise<Result<{ added: number; repeated: number; skipped: number; matched: number }>> {
  if (!actor.approver) return err("Only the accountant imports bank statements.", "not_permitted");
  const acc = await accountByName(db, accountName);
  if (!acc || acc.kind !== "bank") return fieldErr("account", "Choose the bank the statement is from.");
  if (!text?.trim()) return fieldErr("file", "Choose the statement file (CSV), or paste it.");
  const parsed = parseBankStatement(text);
  if (parsed.problem) return fieldErr("file", parsed.problem);
  const batch = erpId("bimp");
  let added = 0;
  const ids: string[] = [];
  for (const l of parsed.lines) {
    const id = erpId("bl");
    const res = (await db
      .insert(erpBankLines)
      .values({ id, accountId: acc.id, lineDate: l.date, description: l.description, reference: l.reference, debitPaise: l.debitPaise, creditPaise: l.creditPaise, balancePaise: l.balancePaise, lineKey: bankLineKey(l), importBatch: batch, createdById: actor.id })
      .onConflictDoNothing()
      .returning({ id: erpBankLines.id })) as { id: string }[];
    if (res.length) {
      added++;
      ids.push(id);
    }
  }
  let matched = 0;
  if (ids.length) {
    const cfg = await getConfig();
    const lines = await bankLineRows(sql`l.id in ${ids}`);
    const cands = await candidatesFor(lines, cfg["erp.money.bankMatchDays"]);
    const taken = new Set<string>();
    for (const l of lines) {
      const exact = (cands.get(l.id) ?? []).filter((c) => c.score === "exact" && !taken.has(c.t.id));
      if (exact.length !== 1) continue;
      const r = await matchBankLine(actor, l.id, [exact[0].t.id]);
      if (r.ok) {
        matched++;
        taken.add(exact[0].t.id);
      }
    }
  }
  await audit(actor, "erp.money.bank.import", batch, { account: acc.name, added, repeated: parsed.lines.length - added, skipped: parsed.skipped, matched });
  return ok({ added, repeated: parsed.lines.length - added, skipped: parsed.skipped, matched }, `${added} line${added === 1 ? "" : "s"} added to ${acc.name}${parsed.lines.length - added ? ` · ${parsed.lines.length - added} already here` : ""}${matched ? ` · ${matched} matched by reference` : ""}`);
}

/**
 * Explains a bank line with one or more transactions. Each takes what it has
 * left, in the order given, until the line is covered; the parts must add up
 * to the line exactly.
 */
export async function matchBankLine(actor: Actor, lineId: string, txnIds: string[]): Promise<Result> {
  if (!actor.approver) return err("Only the accountant matches bank lines.", "not_permitted");
  const r = await inTx(async (tx) => {
    await tx.execute(sql`select id from erp_bank_lines where id = ${lineId} for update`);
    for (const id of [...txnIds].sort()) await tx.execute(sql`select id from erp_money_txns where id = ${id} for update`);
    const [line] = await bankLineRows(sql`l.id = ${lineId}`);
    if (!line) return err("That line is gone.", "not_found");
    if (line.status === "ignored") return err("This line is set aside. Bring it back first.", "rule_violation");
    if (line.matchedPaise > 0) return err("This line is already matched. Undo it to match again.", "conflict");
    const amount = line.debitPaise || line.creditPaise;
    const txns = await txnRows(sql`t.id in ${txnIds}`, tx);
    const parts: { id: string; amountPaise: number; left: number; label: string }[] = [];
    let rest = amount;
    for (const id of txnIds) {
      const t = txns.find((x) => x.id === id);
      if (!t || t.status !== "active") return err("A transaction chosen is cancelled or gone.", "conflict");
      const ok_ = line.debitPaise > 0 ? t.fromAccountId === line.accountId : t.toAccountId === line.accountId;
      if (!ok_) return err(`${t.label} does not ${line.debitPaise > 0 ? "take money out of" : "put money into"} ${line.account}.`, "rule_violation");
      const left = t.amountPaise - t.matchedPaise;
      const take = Math.min(left, rest);
      parts.push({ id, amountPaise: take, left, label: t.label });
      rest -= take;
    }
    const why = splitRefusal(amount, parts);
    if (why) return err(why, "rule_violation");
    for (const p of parts) await tx.insert(erpBankMatches).values({ id: erpId("bm"), lineId, txnId: p.id, amountPaise: p.amountPaise, byId: actor.id });
    return okVoid(`Matched to ${parts.map((p) => p.label).join(", ")}`);
  });
  if (r.ok) await audit(actor, "erp.money.bank.match", lineId, { txnIds });
  return r;
}

export async function unmatchBankLine(actor: Actor, lineId: string): Promise<Result> {
  if (!actor.approver) return err("Only the accountant matches bank lines.", "not_permitted");
  const n = (await db.update(erpBankMatches).set({ voidedAt: new Date(), voidedById: actor.id }).where(and(eq(erpBankMatches.lineId, lineId), sql`${erpBankMatches.voidedAt} is null`)).returning({ id: erpBankMatches.id })).length;
  if (!n) return err("Nothing is matched to this line.", "rule_violation");
  await audit(actor, "erp.money.bank.unmatch", lineId);
  return okVoid("Match undone · the line is open again");
}

export async function ignoreBankLine(actor: Actor, lineId: string, reason: string | null, back = false): Promise<Result> {
  if (!actor.approver) return err("Only the accountant works the bank statement.", "not_permitted");
  if (!back && !(reason && reason.trim().length >= 5)) return fieldErr("reason", "Say why this line needs no transaction.");
  const [l] = await bankLineRows(sql`l.id = ${lineId}`);
  if (!l) return err("That line is gone.", "not_found");
  if (!back && l.matchedPaise > 0) return err("A matched line is not set aside. Undo the match first.", "rule_violation");
  await db.update(erpBankLines).set({ status: back ? "open" : "ignored", ignoreReason: back ? null : reason!.trim() }).where(eq(erpBankLines.id, lineId));
  await audit(actor, back ? "erp.money.bank.restore" : "erp.money.bank.ignore", lineId, { reason });
  return okVoid(back ? "Line open again" : "Line set aside");
}

/**
 * Creates the transaction a bank line shows and matches it, in one step — only
 * where nothing already on the books explains the line, so a payment is never
 * entered a second time from its own statement.
 */
export async function createFromBankLine(actor: Actor, lineId: string, v: { category: string | null; party: string | null; description: string | null; counter: string | null }): Promise<Result> {
  if (!actor.approver) return err("Only the accountant creates a transaction from a bank line.", "not_permitted");
  const [l] = await bankLineRows(sql`l.id = ${lineId}`);
  if (!l) return err("That line is gone.", "not_found");
  if (l.matchedPaise > 0 || l.status !== "open") return err("This line is already explained.", "conflict");
  const cfg = await getConfig();
  const cands = (await candidatesFor([l], cfg["erp.money.bankMatchDays"])).get(l.id) ?? [];
  if (cands.some((c) => c.score !== "near")) return err(`${cands[0].t.label} may already be this line — match it instead.`, "rule_violation");
  const counter = v.counter ? await accountByName(db, v.counter) : null;
  const amountPaise = l.debitPaise || l.creditPaise;
  let saved: Result<{ id: string; label: string }>;
  if (counter) {
    saved = await saveTransfer(actor, {
      date: l.date,
      from: l.debitPaise > 0 ? l.account : counter.name,
      to: l.debitPaise > 0 ? counter.name : l.account,
      amountPaise,
      mode: counter.kind === "bank" ? "NEFT" : "Cash",
      reference: l.reference,
      source: null,
      note: `From the ${l.account} statement: ${l.description}`,
      files: [],
    });
  } else if (l.debitPaise > 0) {
    if (!v.category) return fieldErr("category", "Choose the category.");
    saved = await saveExpense(actor, {
      petty: false,
      date: l.date,
      category: v.category,
      payee: v.party,
      invoiceNo: l.reference || `BANK-${l.date}`,
      description: v.description || l.description,
      amountPaise,
      paidFrom: l.account,
      source: null,
      mode: "NEFT",
      reference: l.reference,
      note: `From the ${l.account} statement: ${l.description}`,
      files: [],
      duplicateOverride: true,
    });
  } else {
    saved = await saveReceipt(actor, { date: l.date, into: l.account, amountPaise, customer: null, payer: v.party || l.description, mode: "NEFT", reference: l.reference, billsText: null, note: `From the ${l.account} statement: ${l.description}`, files: [] });
  }
  if (!saved.ok) return saved;
  const m = await matchBankLine(actor, lineId, [saved.data.id]);
  return m.ok ? okVoid(`${saved.data.label} created and matched`) : m;
}

/* ---------------------------------------------------------------- accounts */

export async function saveAccount(actor: Actor, x: { id?: string; name: string | null; kind: string | null; last4: string | null; openingPaise: number | null; openingDate: string | null; active: boolean }): Promise<Result> {
  if (!actor.approver) return err("Only the accountant sets up accounts.", "not_permitted");
  if (!x.name) return fieldErr("name", "Name the account.");
  if (!x.id && !x.kind) return fieldErr("kind", "Choose what kind of account it is.");
  if (x.last4 && !/^\d{4}$/.test(x.last4)) return fieldErr("last4", "The last four digits, as on the passbook.");
  const all = await moneyAccounts();
  if (all.some((a) => a.name.toLowerCase() === x.name!.toLowerCase() && a.id !== x.id)) return fieldErr("name", "Another account already has that name.");
  const before = x.id ? all.find((a) => a.id === x.id) : null;
  if (x.id && !before) return err("That account is gone.", "not_found");
  const kindMap: Record<string, string> = { Bank: "bank", "Cash in hand": "cash", "Petty cash": "petty" };
  if (before) {
    await db.update(erpMoneyAccounts).set({ name: x.name, last4: x.last4, openingPaise: x.openingPaise ?? 0, openingDate: x.openingDate, active: x.active }).where(eq(erpMoneyAccounts.id, before.id));
  } else {
    await db.insert(erpMoneyAccounts).values({ id: erpId("macc"), name: x.name, kind: kindMap[x.kind!] ?? x.kind!, last4: x.last4, openingPaise: x.openingPaise ?? 0, openingDate: x.openingDate, active: true, sort: all.length + 1 });
  }
  await audit(actor, before ? "erp.money.account.edit" : "erp.money.account.create", before?.id ?? null, x, before);
  return okVoid(before ? `${x.name} saved` : `${x.name} added`);
}

/* ------------------------------------------------------------- scrap receipts */

/** The scrap desk's writes: they reach Petty Cash through a receipt, with their own powers already checked. */
const SCRAP_DESK: Actor = { id: "", name: "", administrator: false, approver: false };
/** The scrap forms call the field `heldBy`. */
const heldByErr = (r: Result<never>): Result<never> => (r.ok ? r : fieldErr("heldBy", r.fieldErrors?.[0]?.message ?? r.error));

/**
 * The money side of a scrap buyer's receipt, written in the receipt's own
 * transaction: one arrival of money, one row here, so the balances include it.
 */
export async function recordScrapMoney(tx: Ex & { insert: Tx["insert"] }, x: { scrapReceiptId: string; date: string; mode: string; amountPaise: number; accountName: string | null; payer: string; reference: string | null; note: string | null; createdById: string; toHolder?: string | null }): Promise<Result<null>> {
  const acc = (await moneyAccounts()).find((a) => a.name === x.accountName && a.active) ?? null;
  if (!acc) return fieldErr("into", "Choose the account it came into.");
  if (acc.kind !== "bank" && x.mode !== "Cash") return fieldErr("into", `${acc.name} only takes cash.`);
  /* Only money coming in, so nobody's cash can run short. */
  const c = await cashSide(tx, SCRAP_DESK, { toHolder: x.toHolder, from: null, to: acc, traced: "collection" }, null);
  if (!c.ok) return heldByErr(c);
  const no = await nextNumber(tx, "moneyTxn");
  await tx.insert(erpMoneyTxns).values({ id: erpId("mtx"), txnNo: no, txnDate: x.date, toHolderId: c.data.toHolderId, cashSource: c.data.cashSource, kind: "receipt", amountPaise: x.amountPaise, toAccountId: acc.id, mode: x.mode === "Bank transfer" ? "NEFT" : x.mode, reference: x.reference, payer: x.payer, scrapReceiptId: x.scrapReceiptId, note: x.note, createdById: x.createdById });
  return ok(null);
}

/**
 * The money side of a corrected scrap receipt, in the receipt's transaction.
 * A receipt from before Petty Cash has no row, and nothing to correct here.
 * Returns the account it was in, for the receipt's audit.
 */
export async function editScrapMoney(
  tx: Tx,
  x: { scrapReceiptId: string; date: string; mode: string; amountPaise: number; accountName: string | null; payer: string; reference: string | null; note: string | null; matchedToSales: boolean; toHolder?: string | null },
): Promise<Result<{ before: string | null }>> {
  await tx.execute(sql`select id from erp_money_txns where scrap_receipt_id = ${x.scrapReceiptId} and status = 'active' for update`);
  const [t] = await txnRows(sql`t.scrap_receipt_id = ${x.scrapReceiptId} and t.status = 'active'`, tx);
  if (!t) return ok({ before: null });
  /* The account it is already in stays allowed even if it has since been closed. */
  const accounts = await moneyAccounts();
  const acc = accounts.find((a) => a.id === t.toAccountId && a.name === x.accountName) ?? accounts.find((a) => a.name === x.accountName && a.active) ?? null;
  if (!acc) return fieldErr("into", "Choose the account it came into.");
  if (acc.kind !== "bank" && x.mode !== "Cash") return fieldErr("into", `${acc.name} only takes cash.`);
  const moved = acc.id !== t.toAccountId;
  if (moved && x.matchedToSales) return fieldErr("into", "This receipt is matched to a sale. Undo the match first to change the account it came into.");
  if (t.matchedPaise > 0 && (moved || x.amountPaise !== t.amountPaise)) return err("Its money is matched to a bank line. Undo that match first to change the amount or the account.", "rule_violation");
  if (t.usedPaise > 0 && moved) return fieldErr("into", "Cash from it has been paid onward, so it stays in the account it came into.");
  if (t.usedPaise > x.amountPaise) return fieldErr("amount", `${inr(t.usedPaise)} of it has been paid onward — it cannot be less than that.`);
  const c = await cashSide(tx, SCRAP_DESK, { toHolder: x.toHolder, from: null, to: acc, traced: "collection" }, t);
  if (!c.ok) return heldByErr(c);
  const held = { toHolderId: c.data.toHolderId, cashSource: c.data.cashSource };
  return withCash(
    tx,
    SCRAP_DESK,
    [t, { ...t, ...held, amountPaise: x.amountPaise, toAccountId: acc.id, toKind: acc.kind }],
    null,
    async () => {
      await tx
        .update(erpMoneyTxns)
        .set({ ...held, txnDate: x.date, amountPaise: x.amountPaise, toAccountId: acc.id, mode: x.mode === "Bank transfer" ? "NEFT" : x.mode, reference: x.reference, payer: x.payer, note: x.note, updatedAt: new Date() })
        .where(eq(erpMoneyTxns.id, t.id));
      return ok({ before: t.to });
    },
    cashSpentWhy(t),
  );
}

export async function cancelScrapMoney(tx: Tx, scrapReceiptId: string, reason: string, byId: string): Promise<Result<null>> {
  const [t] = await txnRows(sql`t.scrap_receipt_id = ${scrapReceiptId}`, tx);
  if (!t) return ok(null);
  if (t.matchedPaise > 0) return err("Its money is matched to a bank line. Undo that match on Petty Cash → Bank statement first.", "rule_violation");
  if (t.usedPaise > 0) return err("Cash from it has been paid onward. Cancel those first.", "rule_violation");
  return withCash(
    tx,
    SCRAP_DESK,
    [t],
    null,
    async () => {
      await tx.update(erpMoneyTxns).set({ status: "cancelled", cancelReason: `Scrap receipt voided: ${reason}`, cancelledById: byId, cancelledAt: new Date(), updatedAt: new Date() }).where(eq(erpMoneyTxns.id, t.id));
      return ok(null);
    },
    cashSpentWhy(t),
  );
}

/* ---------------------------------------------------------------- overview */

export type MoneyOverview = {
  accounts: (MoneyAccount & { balance: number; unmatched: number })[];
  review: { n: number; paise: number };
  sentBack: { n: number; paise: number };
  pettyReview: { n: number; paise: number };
  advancesOpen: { n: number; withThem: number; late: number };
  unmatchedLines: { n: number; paise: number };
  receiptsNotInBank: { n: number; paise: number };
  duplicates: { n: number; paise: number };
  byCustomer: { name: string; cash: number; bank: number }[];
  byCategory: { name: string; paise: number }[];
  month: { from: string; to: string };
};

export async function moneyOverview(day: string): Promise<MoneyOverview> {
  const from = `${day.slice(0, 7)}-01`;
  const [accounts, bal] = await Promise.all([moneyAccounts(), accountBalanceMap()]);
  const [counts] = await q<Record<string, number>>(db, sql`
    select
      count(*) filter (where t.review = 'to_review' and not t.petty and t.advance_id is null)::int as rn,
      coalesce(sum(t.amount_paise) filter (where t.review = 'to_review' and not t.petty and t.advance_id is null), 0)::float8 as rp,
      count(*) filter (where t.review = 'to_review' and (t.petty or t.advance_id is not null))::int as pn,
      coalesce(sum(t.amount_paise) filter (where t.review = 'to_review' and (t.petty or t.advance_id is not null)), 0)::float8 as pp,
      count(*) filter (where t.review = 'sent_back')::int as sn,
      coalesce(sum(t.amount_paise) filter (where t.review = 'sent_back'), 0)::float8 as sp,
      count(*) filter (where t.kind = 'receipt' and ta.kind = 'bank' and t.amount_paise > coalesce((select sum(m.amount_paise) from erp_bank_matches m where m.txn_id = t.id and m.voided_at is null), 0))::int as un,
      coalesce(sum(t.amount_paise) filter (where t.kind = 'receipt' and ta.kind = 'bank' and t.amount_paise > coalesce((select sum(m.amount_paise) from erp_bank_matches m where m.txn_id = t.id and m.voided_at is null), 0)), 0)::float8 as up,
      count(*) filter (where t.kind = 'expense' and t.duplicate_override)::int as dn,
      coalesce(sum(t.amount_paise) filter (where t.kind = 'expense' and t.duplicate_override), 0)::float8 as dp
    from erp_money_txns t left join erp_money_accounts ta on ta.id = t.to_account_id
    where t.status = 'active'`);
  const unmatchedByAccount = await q<{ a: string; n: number; p: number }>(db, sql`
    select l.account_id as a, count(*)::int as n, sum(l.debit_paise + l.credit_paise)::float8 as p
      from erp_bank_lines l
     where l.status = 'open' and not exists (select 1 from erp_bank_matches m where m.line_id = l.id and m.voided_at is null)
     group by l.account_id`);
  const advances = await advanceRows(sql`a.status = 'open'`);
  const byCustomer = await q<{ name: string; cash: number; bank: number }>(db, sql`
    select coalesce(c.name, t.payer, '—') as name,
           coalesce(sum(t.amount_paise) filter (where ta.kind <> 'bank'), 0)::float8 as cash,
           coalesce(sum(t.amount_paise) filter (where ta.kind = 'bank'), 0)::float8 as bank
      from erp_money_txns t join erp_money_accounts ta on ta.id = t.to_account_id left join customers c on c.id = t.customer_id
     where t.kind = 'receipt' and t.status = 'active' and t.txn_date >= ${from}::date and t.txn_date <= ${day}::date
     group by 1 order by sum(t.amount_paise) desc limit 8`);
  const byCategory = await q<{ name: string; paise: number }>(db, sql`
    select coalesce(t.category, 'Uncategorised') as name, sum(t.amount_paise)::float8 as paise
      from erp_money_txns t
     where t.kind = 'expense' and t.status = 'active' and (t.petty or t.advance_id is not null) and t.txn_date >= ${from}::date and t.txn_date <= ${day}::date
     group by 1 order by 2 desc limit 8`);
  const unAcc = new Map(unmatchedByAccount.map((u) => [u.a, Number(u.n)]));
  return {
    accounts: accounts.filter((a) => a.active).map((a) => ({ ...a, balance: bal.get(a.id) ?? 0, unmatched: unAcc.get(a.id) ?? 0 })),
    review: { n: Number(counts?.rn ?? 0), paise: Number(counts?.rp ?? 0) },
    pettyReview: { n: Number(counts?.pn ?? 0), paise: Number(counts?.pp ?? 0) },
    sentBack: { n: Number(counts?.sn ?? 0), paise: Number(counts?.sp ?? 0) },
    advancesOpen: { n: advances.length, withThem: advances.reduce((s, a) => s + a.position.withThem, 0), late: advances.filter((a) => a.billsDueOn && a.billsDueOn < day && a.bills.length === 0).length },
    unmatchedLines: { n: unmatchedByAccount.reduce((s, u) => s + Number(u.n), 0), paise: unmatchedByAccount.reduce((s, u) => s + Number(u.p), 0) },
    receiptsNotInBank: { n: Number(counts?.un ?? 0), paise: Number(counts?.up ?? 0) },
    duplicates: { n: Number(counts?.dn ?? 0), paise: Number(counts?.dp ?? 0) },
    byCustomer: byCustomer.map((r) => ({ name: r.name, cash: Number(r.cash), bank: Number(r.bank) })),
    byCategory: byCategory.map((r) => ({ name: r.name, paise: Number(r.paise) })),
    month: { from, to: day },
  };
}
