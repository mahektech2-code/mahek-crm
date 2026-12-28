import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { cashBoard, type CashSourceKind, type HolderRow } from "./engines/money";
import { advanceRows, cashBoardData, holderNames, seesBalances, txnRows, type Actor, type TxnRow } from "./money";
import { PERIODS, periodRange, type Period } from "./money-views";

/* ---------------------------------------------------------------------------
 * CASH WITH PEOPLE: who holds the company's cash, which cash it is, and how it
 * got there. The one read behind ERP → Petty Cash → Cash with people, Accounts
 * → Cash with people and the ERP dashboard's tiles, so they cannot disagree.
 * Everything is a sum of `erp_money_txns` (`engines/money.ts`, `cashBoard`).
 *
 * The accountant and an ERP administrator see everybody (`seesBalances`).
 * Anybody else sees the cash in their own name, and nothing about others'.
 * ------------------------------------------------------------------------- */

/** Every period here ends today, so what came in less what went out is the balance shown. "Last month" would not add up to it. */
export const CASH_PERIODS = PERIODS.filter((p) => p.v !== "last");

export function cashPeriodOf(v: string | undefined): Period {
  return CASH_PERIODS.find((p) => p.v === v)?.v ?? "all";
}

export type CashPerson = HolderRow & {
  /** Null: cash not with a named person. */
  name: string | null;
  /** Given to them as an open advance: already out of the cash accounts, so in no total here. */
  advance: number;
};

export type CashHistoryKind = "all" | "transfers";
export type CashFilters = { period: Period; person?: string; source?: CashSourceKind | "none"; history: CashHistoryKind };

export type CashPeople = {
  sees: boolean;
  period: Period;
  people: CashPerson[];
  total: Omit<HolderRow, "holderId">;
  advances: { n: number; paise: number };
  history: { rows: TxnRow[]; total: number; capped: boolean };
};

const HISTORY_MAX = 300;

export async function cashPeople(actor: Pick<Actor, "id" | "approver" | "administrator">, f: CashFilters, day: string): Promise<CashPeople> {
  const sees = seesBalances(actor);
  const range = periodRange(f.period, day);
  const [data, open] = await Promise.all([cashBoardData(range), advanceRows(sees ? sql`a.status = 'open'` : sql`a.status = 'open' and a.user_id = ${actor.id}`)]);
  const mine = sees ? data : { legs: data.legs.filter((l) => l.holderId === actor.id), openings: [] };
  const board = cashBoard(mine.legs, mine.openings);

  const advance = new Map<string, number>();
  for (const a of open) if (a.userId) advance.set(a.userId, (advance.get(a.userId) ?? 0) + a.position.withThem);
  /* Somebody with only an advance is still somebody holding company cash. */
  const rows: HolderRow[] = [...board.rows];
  for (const id of [...advance.keys(), ...(sees ? [] : [actor.id])])
    if (!rows.some((r) => r.holderId === id)) rows.push({ holderId: id, before: 0, received: 0, expense: 0, transferIn: 0, transferOut: 0, other: 0, balance: 0, bySource: { withdrawal: 0, collection: 0, none: 0 } });
  const names = await holderNames(rows.map((r) => r.holderId));
  const people = rows
    .map((r) => ({ ...r, name: r.holderId ? (names.get(r.holderId) ?? null) : null, advance: r.holderId ? (advance.get(r.holderId) ?? 0) : 0 }))
    .sort((a, b) => Number(!a.holderId) - Number(!b.holderId) || b.balance - a.balance || (a.name ?? "").localeCompare(b.name ?? ""));

  const where = historyWhere(sees ? (f.person ?? null) : actor.id, f, range);
  const [c] = (await db.execute(sql`select count(*)::int as n from erp_money_txns t where ${where}`)) as unknown as { n: number }[];
  const total = Number(c?.n ?? 0);
  const history = total ? await txnRows(sql`t.id in (select t.id from erp_money_txns t where ${where} order by t.txn_date desc, t.txn_no desc limit ${HISTORY_MAX})`) : [];
  return {
    sees,
    period: f.period,
    people,
    total: board.total,
    advances: { n: open.length, paise: open.reduce((s, a) => s + a.position.withThem, 0) },
    history: { rows: history, total, capped: total > history.length },
  };
}

/** Rows that touch a cash or petty cash account, live or cancelled. `person` "none" is cash in nobody's name. */
function historyWhere(person: string | null, f: CashFilters, range: { from: string; to: string } | null): SQL {
  const cashOut = sql`exists (select 1 from erp_money_accounts a where a.id = t.from_account_id and a.kind <> 'bank')`;
  const cashIn = sql`exists (select 1 from erp_money_accounts a where a.id = t.to_account_id and a.kind <> 'bank')`;
  const parts: SQL[] = [sql`(${cashOut} or ${cashIn})`];
  if (person === "none") parts.push(sql`((${cashOut} and t.from_holder_id is null) or (${cashIn} and t.to_holder_id is null))`);
  else if (person) parts.push(sql`(t.from_holder_id = ${person} or t.to_holder_id = ${person})`);
  if (f.source) parts.push(f.source === "none" ? sql`t.cash_source is null` : sql`t.cash_source = ${f.source}`);
  if (f.history === "transfers") parts.push(sql`(t.kind = 'handover' or (${cashOut} and ${cashIn} and t.from_holder_id is distinct from t.to_holder_id))`);
  if (range) parts.push(sql`t.txn_date between ${range.from}::date and ${range.to}::date`);
  return sql.join(parts, sql` and `);
}

/** Cash in each employee's own hands, for HRMS: a leaver hands it over before they are settled. */
export async function cashInHandOf(userIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!userIds.length) return out;
  const want = new Set(userIds);
  const { legs } = await cashBoardData(null);
  for (const l of legs) if (l.holderId && want.has(l.holderId)) out.set(l.holderId, (out.get(l.holderId) ?? 0) + l.delta);
  return out;
}
