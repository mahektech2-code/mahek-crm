import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE } from "@/lib/business-date";
import {
  approvedAmountSql,
  expenseStateSql,
  isAllowanceSql,
} from "@/lib/expense-money-sql";
import { scopeCovers } from "@/lib/sales-gate";
import {
  ledgerTotals,
  monthOfDay,
  payablePaise,
  touchesMonth,
  type LedgerLine,
  type LedgerLineState,
  type LedgerPayout,
  type LedgerPeriod,
  type LedgerTotals,
} from "@/lib/engines/expense-ledger";
import { expenseLines, type ExpenseLineRow } from "./expense-claims-service";
import { managerScope, onlyMine } from "./sales-service";

/* ---------------------------------------------------------------------------
 * THE EXPENSE LEDGER, read.
 *
 * Two questions, two functions. The team view asks "who is owed what" and
 * reads every line and payout of everybody in scope, lean, and lets the engine
 * settle each month on its own. The person view
 * asks "explain his money" and reads one salesman's whole history in full:
 * each line with its bills, the decision and its remark, and everything the
 * policy said about it.
 *
 * Every figure is the engine's (`lib/engines/expense-ledger.ts`), over what a
 * line is WORTH as `lib/expense-money-sql.ts` defines it — the same reading
 * the claims list, the salary screen and the handset make.
 * ------------------------------------------------------------------------- */

export type Period = LedgerPeriod;

export type PayoutRow = LedgerPayout & {
  userId: string;
  mode: string | null;
  reference: string | null;
  note: string | null;
  recordedByName: string | null;
  recordedAt: string;
  voidedByName: string | null;
  voidedAt: string | null;
  voidReason: string | null;
};

export type LedgerTeamRow = {
  userId: string;
  userName: string;
  /** The period's own figures, each month settled on its own. */
  period: LedgerTotals;
  /** The latest payment that settles a month of the period. */
  lastPaidOn: string | null;
};

type Executor = Pick<typeof db, "execute">;

/** The columns the engine needs, for whichever lines `where` picks. */
async function readLines(ex: Executor, where: SQL) {
  return ex.execute<{
    id: string;
    userId: string;
    userName: string;
    day: string;
    loggedAt: string | null;
    allowance: boolean;
    state: LedgerLineState;
    claimedPaise: number | string;
    eligiblePaise: number | string | null;
    approvedAmountPaise: number | string | null;
  }>(sql`
    select e.id, e.user_id as "userId", u.name as "userName",
           e.expense_date::text as day,
           to_char(coalesce(e.client_created_at, e.server_created_at) at time zone ${APP_TIMEZONE},
                   'YYYY-MM-DD"T"HH24:MI:SS') as "loggedAt",
           ${isAllowanceSql("e")} as allowance,
           ${expenseStateSql("e")} as state,
           e.amount_paise as "claimedPaise",
           e.eligible_paise as "eligiblePaise",
           ${approvedAmountSql("e")} as "approvedAmountPaise"
      from mbos_expenses e
      join users u on u.id = e.user_id
     where e.superseded_by_id is null
       and e.settlement_tour_id is null
       ${where}
  `);
}

async function leanLines() {
  const scope = await managerScope();
  return readLines(db, onlyMine(scope, "e.user_id"));
}

/**
 * What ONE MONTH still owes ONE PERSON — the ceiling a payment is held to.
 * Read through the transaction that is about to write, behind its lock.
 */
export async function monthDuePaise(
  ex: Executor,
  userId: string,
  month: string,
): Promise<number> {
  const lines = await readLines(
    ex,
    sql`and e.user_id = ${userId} and to_char(e.expense_date, 'YYYY-MM') = ${month}`,
  );
  const [paid] = await ex.execute<{ paise: number | string }>(sql`
    select coalesce(sum(m.amount_paise), 0) as paise
      from mbos_expense_payout_months m
      join mbos_expense_payouts p on p.id = m.payout_id
     where p.user_id = ${userId} and p.voided_at is null
       and m.month = ${`${month}-01`}::date
  `);
  const payable = lines
    .map(toLedgerLine)
    .filter((l) => monthOfDay(l.day) === month)
    .reduce((n, l) => n + payablePaise(l), 0);
  return Math.max(0, payable - Number(paid.paise));
}

function toLedgerLine(r: {
  id: string;
  day: string;
  loggedAt: string | null;
  allowance: boolean;
  state: LedgerLineState;
  claimedPaise: number | string;
  eligiblePaise: number | string | null;
  approvedAmountPaise: number | string | null;
}): LedgerLine {
  return {
    id: r.id,
    day: r.day,
    loggedAt: r.loggedAt,
    allowance: r.allowance,
    state: r.state,
    claimedPaise: Number(r.claimedPaise),
    eligiblePaise: r.eligiblePaise == null ? null : Number(r.eligiblePaise),
    approvedAmountPaise:
      r.approvedAmountPaise == null ? null : Number(r.approvedAmountPaise),
  };
}

async function payoutRows(userId?: string): Promise<PayoutRow[]> {
  const scope = await managerScope();
  const rows = await db.execute<{
    id: string;
    userId: string;
    paidOn: string;
    amountPaise: number | string;
    mode: string | null;
    reference: string | null;
    note: string | null;
    recordedByName: string | null;
    recordedAt: string;
    voidedByName: string | null;
    voidedAt: string | null;
    voidReason: string | null;
    months: { month: string; amountPaise: number | string }[] | string;
  }>(sql`
    select p.id, p.user_id as "userId", p.paid_on::text as "paidOn", p.amount_paise as "amountPaise",
           p.mode, p.reference, p.note,
           rb.name as "recordedByName",
           to_char(p.recorded_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD"T"HH24:MI') as "recordedAt",
           vb.name as "voidedByName",
           to_char(p.voided_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD"T"HH24:MI') as "voidedAt",
           p.void_reason as "voidReason",
           coalesce((select json_agg(json_build_object(
                              'month', to_char(m.month, 'YYYY-MM'),
                              'amountPaise', m.amount_paise) order by m.month)
                       from mbos_expense_payout_months m
                      where m.payout_id = p.id), '[]'::json) as months
      from mbos_expense_payouts p
      left join users rb on rb.id = p.recorded_by_id
      left join users vb on vb.id = p.voided_by_id
     where true
       ${userId ? sql`and p.user_id = ${userId}` : sql``}
       ${onlyMine(scope, "p.user_id")}
     order by p.paid_on desc, p.recorded_at desc
  `);
  return rows.map((r) => ({
    ...r,
    amountPaise: Number(r.amountPaise),
    voided: r.voidedAt !== null,
    months: (typeof r.months === "string"
      ? (JSON.parse(r.months) as { month: string; amountPaise: number }[])
      : r.months
    ).map((m) => ({ month: m.month, amountPaise: Number(m.amountPaise) })),
  }));
}

/** Everybody in scope with something in the period. */
export async function expenseLedgerTeam(
  period: Period,
): Promise<LedgerTeamRow[]> {
  const [lines, payouts] = await Promise.all([leanLines(), payoutRows()]);
  const names = new Map<string, string>();
  const byUser = new Map<
    string,
    { lines: LedgerLine[]; payouts: LedgerPayout[] }
  >();
  const slot = (id: string) => {
    let s = byUser.get(id);
    if (!s) byUser.set(id, (s = { lines: [], payouts: [] }));
    return s;
  };
  for (const r of lines) {
    names.set(r.userId, r.userName);
    slot(r.userId).lines.push(toLedgerLine(r));
  }
  for (const p of payouts) slot(p.userId).payouts.push(p);

  const missing = [...byUser.keys()].filter((id) => !names.has(id));
  if (missing.length) {
    const rows = await db.execute<{ id: string; name: string }>(
      sql`select id, name from users where id in (${sql.join(
        missing.map((i) => sql`${i}`),
        sql`, `,
      )})`,
    );
    for (const r of rows) names.set(r.id, r.name);
  }

  return [...byUser.entries()]
    .map(([userId, s]) => {
      const counted = s.payouts
        .filter(
          (p) =>
            !p.voided && p.months.some((m) => touchesMonth(period, m.month)),
        )
        .map((p) => p.paidOn)
        .sort();
      return {
        userId,
        userName: names.get(userId) ?? "Unknown",
        period: ledgerTotals(s.lines, s.payouts, period),
        lastPaidOn: counted.at(-1) ?? null,
      };
    })
    .filter(
      (r) =>
        r.period.claimedCount + r.period.allowanceCount > 0 ||
        r.period.paidPaise > 0,
    );
}

export type PolicyNote = {
  message: string;
  severity: string;
  resolution: string | null;
  resolutionNote: string | null;
};

export type LedgerPerson = {
  userId: string;
  userName: string;
  lines: ExpenseLineRow[];
  /** Everything the policy said about a line, keyed by the line. */
  notes: Record<string, PolicyNote[]>;
  payouts: PayoutRow[];
};

/** One salesman's whole history, or null where he is not in the reader's scope. */
export async function expenseLedgerFor(
  userId: string,
): Promise<LedgerPerson | null> {
  const scope = await managerScope();
  if (!scopeCovers(scope, userId)) return null;
  const [user] = await db.execute<{ id: string; name: string }>(
    sql`select id, name from users where id = ${userId}`,
  );
  if (!user) return null;

  const [lines, payouts, notes] = await Promise.all([
    expenseLines({ userId }),
    payoutRows(userId),
    db.execute<PolicyNote & { expenseId: string }>(sql`
      select x.expense_id as "expenseId", x.message, x.severity, x.resolution,
             x.resolution_note as "resolutionNote"
        from mbos_expense_exceptions x
       where x.user_id = ${userId} and x.expense_id is not null
       order by x.raised_at
    `),
  ]);

  const byLine: Record<string, PolicyNote[]> = {};
  for (const { expenseId, ...n } of notes) (byLine[expenseId] ??= []).push(n);
  return { userId, userName: user.name, lines, notes: byLine, payouts };
}

/** The engine's view of a full row. */
export function ledgerLineOf(r: ExpenseLineRow): LedgerLine {
  return {
    id: r.id,
    day: r.day,
    loggedAt: r.raisedAt,
    allowance: r.allowance,
    state: r.state,
    claimedPaise: r.claimedPaise,
    eligiblePaise: r.eligiblePaise,
    approvedAmountPaise: r.approvedAmountPaise,
  };
}

export type Claimant = { id: string; name: string };

/**
 * Who the salesman filter offers: everybody in the reader's scope with at
 * least one expense or allowance on the book, ever — never the whole staff
 * list. A name with nothing behind it would only ever filter to an empty
 * table. All time rather than the period, so switching the month does not make
 * the person somebody picked vanish from the box that picked them.
 */
export async function expenseClaimants(): Promise<Claimant[]> {
  const scope = await managerScope();
  const rows = await db.execute<Claimant>(sql`
    select u.id, u.name
      from users u
     where exists (select 1 from mbos_expenses e
                    where e.user_id = u.id and e.superseded_by_id is null)
       ${onlyMine(scope, "u.id")}
     order by lower(u.name)
  `);
  return [...rows];
}

/**
 * Who the office may enter an expense FOR: everybody in the reader's scope who
 * holds the Salesman App and is still active, plus anybody already on the
 * expense book — a man who has left can still be owed for his last week.
 */
export async function expensePayees(): Promise<Claimant[]> {
  const scope = await managerScope();
  const rows = await db.execute<Claimant>(sql`
    select u.id, u.name
      from users u
     where ((u.active and exists (select 1 from app_access a where a.user_id = u.id and a.app = 'field'))
            or exists (select 1 from mbos_expenses e where e.user_id = u.id and e.superseded_by_id is null))
       ${onlyMine(scope, "u.id")}
     order by lower(u.name)
  `);
  return [...rows];
}
