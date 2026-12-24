import "server-only";
import { and, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { tallyLedgers } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { lastMonths } from "@/lib/engines/regular-bills";
import { daysBetween, nowMs } from "@/lib/format";
import { today } from "@/lib/recompute";
import { isMoneyLedger, movementTotals } from "@/lib/tally/ledger-map";
import { currentTallyCompany, tallyMoneyCompanies, tallyMovements } from "@/lib/services/tally-read-service";
import { expenseCompanyOfTally } from "@/lib/engines/expense-matching";

/* ---------------------------------------------------------------------------
 * CASH FLOW → POSITION: what Tally says is in the bank and the cash boxes,
 * owed to us and owed by us, today. Bank balances: only for whoever confirms
 * payments, and the page asks before calling this.
 * ------------------------------------------------------------------------- */

export type CashPosition = Awaited<ReturnType<typeof cashPosition>>;

const GROUPS = ["Sundry Debtors", "Sundry Creditors", "Secured Loans", "Suspense A/c"];
const say = (company: string) => (expenseCompanyOfTally(company) === "melody" ? "Melody" : "Mahek");

export async function cashPosition() {
  const [companies, main, config, day] = await Promise.all([tallyMoneyCompanies(), currentTallyCompany(), getConfig(), today()]);
  if (!main || !companies.length) return null;
  const names = companies.map((c) => c.company);
  const months = lastMonths(day, 6);
  const [ledgers, cleared, moves] = await Promise.all([
    db
      .select({ company: tallyLedgers.company, guid: tallyLedgers.guid, name: tallyLedgers.name, group: tallyLedgers.primaryGroup, paise: tallyLedgers.closingPaise })
      .from(tallyLedgers)
      .where(and(inArray(tallyLedgers.company, names), isNull(tallyLedgers.removedAt), sql`${tallyLedgers.closingPaise} <> 0`)),
    db.execute(sql`select company, ledger_guid as guid, max(cleared_on)::text as d from tally_voucher_lines where is_money and cleared_on is not null group by 1, 2`),
    tallyMovements(main.company, `${months[0]}-01`, day),
  ]);
  const clearedOn = new Map((cleared as unknown as Array<{ company: string; guid: string; d: string }>).map((c) => [`${c.company}|${c.guid}`, c.d]));
  const accounts = ledgers
    .map((l) => ({ ...l, primaryGroup: l.group }))
    .filter(isMoneyLedger)
    .map((l) => ({ company: l.company, companyLabel: say(l.company), name: l.name, paise: l.paise, isCash: /cash/i.test(l.group ?? ""), clearedOn: clearedOn.get(`${l.company}|${l.guid}`) ?? null }))
    .sort((a, b) => Number(b.company === main.company) - Number(a.company === main.company) || b.paise - a.paise);
  const boxes = accounts.filter((a) => a.isCash).sort((a, b) => b.paise - a.paise);
  const rows = accounts.map((a) => ({
    ...a,
    warning:
      a.isCash && a === boxes[0] && a.paise > config["tally.cashWarnPaise"]
        ? { kind: "count" as const, since: null }
        : !a.isCash && a.clearedOn && daysBetween(a.clearedOn, day) > config["tally.bankCheckDays"]
          ? { kind: "unchecked" as const, since: a.clearedOn }
          : null,
  }));
  const mine = accounts.filter((a) => a.company === main.company);
  const sum = (of: Array<{ paise: number }>) => ({ paise: of.reduce((t, x) => t + x.paise, 0), n: of.length });
  const group = (g: string) => sum(ledgers.filter((l) => l.company === main.company && l.group === g));
  const [debtors, creditors, loans, suspense] = GROUPS.map(group);
  return {
    companyLabel: say(main.company),
    bank: sum(mine.filter((a) => !a.isCash)),
    cash: sum(mine.filter((a) => a.isCash)),
    debtors,
    creditors: { ...creditors, paise: -creditors.paise },
    loans: { ...loans, paise: -loans.paise },
    suspense,
    accounts: rows,
    months: months
      .map((month) => {
        const t = movementTotals(moves.filter((m) => m.voucher.date.startsWith(month)));
        return { month, inPaise: t.inPaise, outPaise: t.outPaise };
      })
      .reverse(),
    /* The main company first. One never read has nothing to say. */
    reads: [{ label: say(main.company), at: main.readAt }, ...companies.flatMap((c) => (c.company !== main.company && c.readAt ? [{ label: say(c.company), at: c.readAt }] : []))],
    now: nowMs(),
  };
}
