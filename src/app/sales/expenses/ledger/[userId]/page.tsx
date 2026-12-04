import Link from "next/link";
import { notFound } from "next/navigation";
import { shortDate } from "@/lib/format";
import { today } from "@/lib/recompute";
import { inPeriod as inPeriodOf, readPeriod } from "@/lib/expense-period";
import {
  expenseClaimants,
  expenseLedgerFor,
  expensePayees,
  ledgerLineOf,
  type PayoutRow,
  type PolicyNote,
} from "@/lib/services/expense-ledger-service";
import type { ExpenseLineRow } from "@/lib/services/expense-claims-service";
import {
  allocatePayouts,
  eligibilityOf,
  ledgerTotals,
  payStatusOf,
  coversMonth,
  monthOfDay,
  touchesMonth,
  payablePaise,
  disallowedPaise,
  statement,
  type Allocation,
} from "@/lib/engines/expense-ledger";
import {
  canDecideExpenseLines,
  canRecordExpensePayouts,
} from "@/lib/actions/sales";
import {
  Banner,
  Cell,
  Empty,
  FilterChips,
  HeadCell,
  MetricRow,
  Pill,
  Row,
  ScreenHeader,
  Table,
} from "@/components/console/parts";
import { plural } from "@/components/console/words";
import { DecideExpense } from "../../decide-expense";
import { EnteredExpenseActions } from "../../entered-expense-actions";
import { requireUser } from "@/lib/auth";
import { AddExpense } from "../../add-expense";
import { expenseKindLabel, inrExact } from "../../labels";
import { ExpenseTabs } from "../../tabs";
import { FilterRow, PeriodPicker, PersonSwitch } from "../../filters";
import { hrefWith, queryOf } from "../../query";
import {
  BILL_OPTIONS,
  POLICY_OPTIONS,
  kindOptions,
  matchesLine,
  type LineFilters,
} from "../../line-filters";
import { RecordPayment, VoidPayment } from "../ledger-actions";

export const metadata = {
  title: "Expense statement — Sales Dashboard — MahekOne",
};

/**
 * ONE SALESMAN'S EXPENSE STATEMENT.
 *
 * Every expense he logged and every allowance he earned, each with what he
 * asked for, what the policy allows and why, what his manager decided and
 * said, and whether it has been paid — and every payment handed over, in
 * date order, with what that month is still owed after each. Every month
 * settles on its own and its balance starts again; a payment that settled two
 * months is listed in both, for each one's share. A chip only narrows which
 * rows are drawn, never the balance beside them.
 */
const SHOWS = [
  "all",
  "expenses",
  "allowances",
  "approved",
  "disallowed",
  "waiting",
  "not_eligible",
  "unpaid",
  "payments",
] as const;
type Show = (typeof SHOWS)[number];

const KEYS = [
  "period",
  "on",
  "from",
  "to",
  "month",
  "show",
  "kind",
  "bill",
  "policy",
  "q",
];

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ userId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { userId } = await params;
  const query = queryOf(await searchParams, KEYS);
  const now = await today();
  const me = await requireUser();
  const period = readPeriod(query, now);
  const from = period.from;
  const range =
    period.from && period.to ? { from: period.from, to: period.to } : null;
  /* Pay settles one named month, so only a month view offers it. */
  const payMonth = period.kind === "month" ? period.from!.slice(0, 7) : null;
  const inPeriod = (day: string) => inPeriodOf(period, day);
  const lineFilters: LineFilters = {
    kind: query.kind,
    bill: query.bill,
    policy: query.policy,
    q: query.q,
  };
  const narrowed = Boolean(query.kind || query.bill || query.policy || query.q);

  const [ledger, claimants, canPay, canDecide, payees] = await Promise.all([
    expenseLedgerFor(userId),
    expenseClaimants(),
    canRecordExpensePayouts(),
    canDecideExpenseLines(),
    expensePayees(),
  ]);
  if (!ledger) notFound();

  const show: Show = (SHOWS as readonly string[]).includes(query.show ?? "")
    ? (query.show as Show)
    : "all";
  const rowsById = new Map(ledger.lines.map((r) => [r.id, r]));
  const lines = ledger.lines.map(ledgerLineOf);
  const alloc = allocatePayouts(lines, ledger.payouts);
  const t = ledgerTotals(lines, ledger.payouts, range);
  /* A payment counts in the period by the month it settles, not the day made. */
  const periodPayments = ledger.payouts.filter(
    (p) => !p.voided && p.months.some((m) => touchesMonth(range, m.month)),
  );

  const entries = statement(lines, ledger.payouts);
  /* Only a period that starts mid-month has anything before it: a month's
     balance starts at nothing. */
  const opening = from
    ? (entries
        .filter((e) => e.month === monthOfDay(from) && e.day < from)
        .at(-1)?.balancePaise ?? 0)
    : 0;

  /* The type, bill, policy and search filters are about LINES, so a payment
     leaves the view while any of them is on; the balance column still reads
     the whole statement, so it never changes with a filter. */
  const inView = entries.filter((e) => {
    if (e.kind === "payout") return !narrowed && coversMonth(range, e.month);
    return (
      inPeriod(e.line.day) && matchesLine(rowsById.get(e.line.id)!, lineFilters)
    );
  });
  const count = (s: Show) =>
    inView.filter((e) => matchesFor(s, e, alloc)).length;
  const drawn = inView.filter((e) => matchesFor(show, e, alloc)).reverse();

  const periodOnly = hrefWith("", {
    period: query.period,
    on: query.on,
    from: query.from,
    to: query.to,
    month: query.month,
  });
  const here = `/sales/expenses/ledger/${userId}`;
  const label = period.noun;

  return (
    <div className="p-6">
      <ScreenHeader
        title={
          <>
            <Link
              href={`/sales/expenses/ledger${periodOnly}`}
              className="text-muted no-underline hover:text-body"
            >
              Expenses
            </Link>
            <span className="text-muted"> / </span>
            {ledger.userName}
          </>
        }
        subtitle="Every expense he logged and every allowance he earned, what the policy allows, what was decided and why, and every payment made to him."
        actions={
          <div className="flex items-start gap-4">
            <Link
              href={`/sales/people/${userId}`}
              className="mt-1.5 text-sm font-medium"
            >
              Profile
            </Link>
            <PeriodPicker
              key={period.label}
              period={period}
              today={now}
              basePath={here}
              query={query}
            />
            {canPay ? (
              <AddExpense people={payees} defaultUserId={userId} today={now} canApprove={canDecide} />
            ) : null}
          </div>
        }
      />
      <ExpenseTabs current="ledger" query={{ ...query, who: userId }} />

      <Banner
        tone={t.duePaise > 0 ? "warn" : "info"}
        action={
          canPay && payMonth && t.duePaise > 0 ? (
            <RecordPayment
              key={payMonth}
              userId={userId}
              who={ledger.userName}
              duePaise={t.duePaise}
              month={payMonth}
              monthName={period.label}
              today={now}
            />
          ) : undefined
        }
        title={
          t.duePaise > 0
            ? `${inrExact(t.duePaise)} owed to ${ledger.userName} for ${period.label}`
            : t.advancePaise > 0
              ? `${inrExact(t.advancePaise)} paid in advance for ${period.label}`
              : `Nothing owed to ${ledger.userName} for ${period.label}`
        }
        body={
          <>
            {inrExact(t.payablePaise)} approved and earned,{" "}
            {inrExact(t.paidPaise)} paid against it.
            {t.pendingCount
              ? ` ${plural(t.pendingCount, "expense")} worth ${inrExact(t.pendingPaise)} still waiting for a decision — not counted until approved.`
              : ""}
            {t.advancePaise > 0
              ? " An advance stays on its own month."
              : ""}
          </>
        }
      />

      <MetricRow
        metrics={[
          {
            label: `Claimed ${label}`,
            value: inrExact(t.claimedPaise),
            sub: plural(t.claimedCount, "expense"),
          },
          {
            label: "Approved",
            value: inrExact(t.approvedPaise),
            sub: `${plural(t.approvedCount, "expense")}${t.partCount ? ` · ${t.partCount} in part` : ""}`,
            tone: "success",
          },
          {
            label: "Refused or cut",
            value: inrExact(t.disallowedPaise),
            sub: `${plural(t.refusedCount, "refusal")} · ${inrExact(t.refusedPaise)}`,
            tone: t.disallowedPaise ? "danger" : undefined,
          },
          {
            label: "Waiting",
            value: inrExact(t.pendingPaise),
            sub: plural(t.pendingCount, "expense"),
            tone: t.pendingCount ? "warn" : undefined,
          },
          {
            label: "Allowances",
            value: inrExact(t.allowancePaise),
            sub: plural(t.allowanceCount, "line"),
          },
          {
            label: "Outside policy",
            value: String(t.notEligibleCount + t.overPolicyCount),
            sub: `${t.notEligibleCount} not eligible · ${t.overPolicyCount} over`,
            tone: t.notEligibleCount + t.overPolicyCount ? "warn" : undefined,
          },
          {
            label: `Paid ${label}`,
            value: inrExact(t.paidPaise),
            sub: plural(t.paidPaise ? periodPayments.length : 0, "payment"),
          },
        ]}
      />

      <FilterRow
        basePath={here}
        query={query}
        search="Search"
        filters={[
          {
            param: "kind",
            all: "All types",
            label: "Type",
            value: query.kind ?? "",
            options: kindOptions(ledger.lines),
          },
          {
            param: "policy",
            all: "Any policy result",
            label: "Policy",
            value: query.policy ?? "",
            options: POLICY_OPTIONS,
          },
          {
            param: "bill",
            all: "Bill or not",
            label: "Bill",
            value: query.bill ?? "",
            options: BILL_OPTIONS,
          },
        ]}
      >
        <span className="ml-auto flex items-center gap-2 text-[13px] text-muted">
          Salesman
          <PersonSwitch
            people={claimants}
            current={userId}
            query={hrefQuery(query)}
          />
        </span>
      </FilterRow>

      <FilterChips
        current={show}
        options={(
          [
            ["all", "Everything"],
            ["expenses", "Expenses"],
            ["allowances", "Allowances"],
            ["approved", "Approved"],
            ["disallowed", "Refused or cut"],
            ["waiting", "Waiting"],
            ["not_eligible", "Outside policy"],
            ["unpaid", "Not paid yet"],
            ["payments", "Payments"],
          ] as const
        ).map(([key, text]) => ({
          key,
          label: text,
          count: count(key),
          href: hrefWith(here, query, { show: key }),
        }))}
      />

      {drawn.length === 0 ? (
        <Empty
          title="Nothing here"
          body={
            period.kind === "all"
              ? "Nothing matches these filters."
              : "Nothing matches these filters in this period. Try All time."
          }
        />
      ) : (
        <Table
          minWidth={1130}
          head={
            <>
              <HeadCell width={82}>Day</HeadCell>
              <HeadCell width={190}>Entry</HeadCell>
              <HeadCell align="right" width={90}>
                Claimed
              </HeadCell>
              <HeadCell width={210}>Policy</HeadCell>
              <HeadCell width={210}>Decision</HeadCell>
              <HeadCell align="right" width={110}>
                Approved
              </HeadCell>
              <HeadCell width={110}>Payment</HeadCell>
              <HeadCell align="right" width={100}>
                Balance
              </HeadCell>
            </>
          }
        >
          {drawn.map((e, i) =>
            e.kind === "payout" ? (
              <PayoutRowView
                key={`${e.payout.id}:${e.month}`}
                payout={ledger.payouts.find((p) => p.id === e.payout.id)!}
                share={e.sharePaise}
                balance={e.balancePaise}
                striped={i % 2 === 1}
                canVoid={canPay}
              />
            ) : (
              <LineRowView
                key={e.line.id}
                row={rowsById.get(e.line.id)!}
                notes={ledger.notes[e.line.id] ?? []}
                alloc={alloc}
                balance={e.balancePaise}
                striped={i % 2 === 1}
                canDecide={canDecide}
                userId={me.id}
                today={now}
              />
            ),
          )}
          {from && !from.endsWith("-01") && !narrowed && (show === "all" || show === "payments") ? (
            <Row striped={drawn.length % 2 === 1}>
              <Cell>{shortDate(from)}</Cell>
              <Cell colSpan={6}>
                <span className="text-[13px] text-muted">
                  Owed before this period
                </span>
              </Cell>
              <Cell align="right">
                <span className="tabular-nums text-muted">
                  {inrExact(opening)}
                </span>
              </Cell>
            </Row>
          ) : null}
        </Table>
      )}
      <p className="mt-3 text-[12px] text-muted">
        Newest first. Balance is what that month was still owed after each entry
        and starts again each month — approved expenses and allowances add to
        it, payments for that month take from it; a waiting or refused expense
        moves nothing. A month&apos;s payments settle its oldest approved
        expenses first
        {t.duePaise
          ? `; ${inrExact(t.duePaise)} of approved money is not paid yet`
          : ""}
        .
      </p>
    </div>
  );
}

function matchesFor(
  s: Show,
  e: ReturnType<typeof statement>[number],
  alloc: Allocation,
): boolean {
  if (e.kind === "payout") return s === "all" || s === "payments";
  const l = e.line;
  switch (s) {
    case "all":
      return true;
    case "expenses":
      return !l.allowance;
    case "allowances":
      return l.allowance;
    case "approved":
      return l.state === "approved" || l.state === "partially_approved";
    case "disallowed":
      return disallowedPaise(l) > 0;
    case "waiting":
      return l.state === "pending";
    case "not_eligible":
      return (
        eligibilityOf(l) === "not_eligible" ||
        eligibilityOf(l) === "over_policy"
      );
    case "unpaid": {
      const st = payStatusOf(l, alloc);
      return st === "unpaid" || st === "part_paid";
    }
    default:
      return false;
  }
}

function LineRowView({
  row,
  notes,
  alloc,
  balance,
  striped,
  canDecide,
  userId,
  today: day,
}: {
  row: ExpenseLineRow;
  notes: PolicyNote[];
  alloc: Allocation;
  balance: number;
  striped: boolean;
  canDecide: boolean;
  /** The reader — who entered a line may edit or delete it while it waits. */
  userId: string;
  today: string;
}) {
  const line = ledgerLineOf(row);
  const elig = eligibilityOf(line);
  const payable = payablePaise(line);
  const paid = alloc.paidByLine.get(line.id) ?? 0;
  const pay = payStatusOf(line, alloc);
  const cut = disallowedPaise(line);
  const detail = [
    row.vendorName,
    row.billNumber ? `bill ${row.billNumber}` : null,
    row.remarks,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Row striped={striped}>
      <Cell>{shortDate(row.day)}</Cell>
      <Cell>
        <span className="block text-[13px] font-medium text-ink">
          {expenseKindLabel(row.kind, row.allowance)}
        </span>
        {detail ? (
          <span
            className="block truncate text-[12px] text-muted"
            title={detail}
          >
            {detail}
          </span>
        ) : null}
        {row.allowance ? (
          <span className="block text-[12px] text-muted">
            From his work log
          </span>
        ) : row.files.length ? (
          <span className="block text-[12px]">
            {row.files.map((f, k) => (
              <a
                key={f.id}
                href={`/api/attachments/${f.id}`}
                target="_blank"
                rel="noreferrer"
                className={`mr-2 ${f.gone ? "text-muted line-through" : ""}`}
                title={f.filename}
              >
                {row.files.length === 1 ? "Bill" : `Bill ${k + 1}`}
              </a>
            ))}
          </span>
        ) : (
          <span className="block text-[12px] text-warn-ink">
            No bill attached
          </span>
        )}
        {row.enteredByName ? (
          <span className="block text-[12px] text-muted">Entered by {row.enteredByName}</span>
        ) : null}
      </Cell>
      <Cell align="right">
        <span className="tabular-nums">{inrExact(row.claimedPaise)}</span>
      </Cell>
      <Cell>
        <EligibilityView
          elig={elig}
          eligible={row.eligiblePaise}
          claimed={row.claimedPaise}
        />
        {notes.map((n, k) => (
          <span
            key={k}
            className={`mt-0.5 block text-[12px] leading-4 whitespace-normal ${n.severity === "info" ? "text-muted" : "text-warn-ink"}`}
          >
            {n.message}
            {n.resolution ? (
              <span className="text-muted">
                {" "}
                — {n.resolution}
                {n.resolutionNote ? `: “${n.resolutionNote}”` : ""}
              </span>
            ) : null}
          </span>
        ))}
      </Cell>
      <Cell>
        <DecisionView row={row} />
        {canDecide && row.state === "pending" ? (
          <span className="mt-1 block">
            <DecideExpense
              expenseId={row.id}
              who={row.userName}
              what={`${expenseKindLabel(row.kind, false)} · ${shortDate(row.day)}`}
              claimedPaise={row.claimedPaise}
              eligiblePaise={row.eligiblePaise}
              remarks={row.remarks}
              vendorName={row.vendorName}
              billNumber={row.billNumber}
              files={row.files}
            />
          </span>
        ) : null}
        {row.enteredById === userId && row.state === "pending" ? (
          <span className="mt-1 block">
            <EnteredExpenseActions
              today={day}
              line={{
                id: row.id,
                who: row.userName,
                day: row.day,
                kind: row.kind,
                claimedPaise: row.claimedPaise,
                vendorName: row.vendorName,
                billNumber: row.billNumber,
                remarks: row.remarks,
              }}
            />
          </span>
        ) : null}
      </Cell>
      <Cell align="right">
        {row.state === "pending" ? (
          <span className="text-muted">—</span>
        ) : (
          <>
            <span
              className={`tabular-nums ${payable ? "text-success" : "text-muted"}`}
            >
              {inrExact(payable)}
            </span>
            {cut > 0 ? (
              <span className="block text-[12px] leading-4 whitespace-normal text-danger">
                {inrExact(cut)} not allowed
              </span>
            ) : null}
          </>
        )}
      </Cell>
      <Cell>
        {pay === "paid" ? (
          <Pill tone="success">Paid</Pill>
        ) : pay === "part_paid" ? (
          <>
            <Pill tone="warn">Part paid</Pill>
            <span className="block text-[12px] text-muted">
              {inrExact(paid)} of {inrExact(payable)}
            </span>
          </>
        ) : pay === "unpaid" ? (
          <Pill tone="warn">Not paid</Pill>
        ) : (
          <span className="block text-[12px] leading-4 whitespace-normal text-muted">
            {row.state === "pending" ? "Once approved" : "Nothing due"}
          </span>
        )}
      </Cell>
      <Cell align="right">
        <span className="tabular-nums">{inrExact(balance)}</span>
      </Cell>
    </Row>
  );
}

function EligibilityView({
  elig,
  eligible,
  claimed,
}: {
  elig: ReturnType<typeof eligibilityOf>;
  eligible: number | null;
  claimed: number;
}) {
  switch (elig) {
    case "allowance":
      return <Pill tone="neutral">Earned automatically</Pill>;
    case "unpriced":
      return (
        <>
          <Pill tone="neutral">Not checked yet</Pill>
          <span className="block text-[12px] leading-4 whitespace-normal text-muted">
            The day has not been worked out against the policy yet.
          </span>
        </>
      );
    case "not_eligible":
      return (
        <>
          <Pill tone="danger">Not eligible</Pill>
          <span className="block text-[12px] leading-4 whitespace-normal text-muted">
            The policy allows nothing on this.
          </span>
        </>
      );
    case "over_policy":
      return (
        <>
          <Pill tone="warn">Over policy</Pill>
          <span className="block text-[12px] text-muted">
            Allows {inrExact(eligible ?? 0)} —{" "}
            {inrExact(claimed - (eligible ?? 0))} over
          </span>
        </>
      );
    default:
      return (
        <>
          <Pill tone="success">Eligible</Pill>
          <span className="block text-[12px] text-muted">
            Allows {inrExact(eligible ?? claimed)}
            {eligible !== null && eligible > claimed ? " (a fixed rate)" : ""}
          </span>
        </>
      );
  }
}

function DecisionView({ row }: { row: ExpenseLineRow }) {
  if (row.state === "allowance")
    return <span className="text-[12px] text-muted">No approval needed</span>;
  const who = [
    row.decidedByName,
    row.decidedOn ? shortDate(row.decidedOn) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const note = row.decisionNote ? (
    <span className="mt-0.5 block text-[12px] leading-4 whitespace-normal text-body">
      Remark: “{row.decisionNote}”
    </span>
  ) : null;
  if (row.state === "pending") {
    return (
      <>
        <Pill tone="warn">Waiting</Pill>
        {row.openFlags ? (
          <span className="block text-[12px] text-warn-ink">
            {plural(row.openFlags, "thing")} to check
          </span>
        ) : null}
      </>
    );
  }
  const pill =
    row.state === "approved" ? (
      <Pill tone="success">Approved</Pill>
    ) : row.state === "partially_approved" ? (
      <Pill tone="warn">Approved in part</Pill>
    ) : (
      <Pill tone="danger">Refused</Pill>
    );
  return (
    <>
      {pill}
      {who ? <span className="block text-[12px] text-muted">{who}</span> : null}
      {note}
    </>
  );
}

function PayoutRowView({
  payout,
  share,
  balance,
  striped,
  canVoid,
}: {
  payout: PayoutRow;
  /** What of this payment settles the month the row sits in. */
  share: number;
  balance: number;
  striped: boolean;
  canVoid: boolean;
}) {
  const how = [payout.mode, payout.reference ? `ref ${payout.reference}` : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <Row striped={striped}>
      <Cell>{shortDate(payout.paidOn)}</Cell>
      <Cell>
        <span
          className={`block text-[13px] font-medium ${payout.voided ? "text-muted line-through" : "text-ink"}`}
        >
          Payment to him
        </span>
        {how ? (
          <span className="block truncate text-[12px] text-muted">{how}</span>
        ) : null}
        {payout.note ? (
          <span
            className="block truncate text-[12px] text-muted"
            title={payout.note}
          >
            {payout.note}
          </span>
        ) : null}
      </Cell>
      <Cell />
      <Cell />
      <Cell>
        <span className="block text-[12px] text-muted">
          Recorded by {payout.recordedByName ?? "—"} ·{" "}
          {shortDate(payout.recordedAt.slice(0, 10))}
        </span>
        {payout.voided ? (
          <span className="mt-0.5 block text-[12px] leading-4 whitespace-normal text-danger">
            Voided by {payout.voidedByName ?? "—"}: “{payout.voidReason}”
          </span>
        ) : canVoid ? (
          <VoidPayment
            payoutId={payout.id}
            what={`${inrExact(payout.amountPaise)} paid on ${shortDate(payout.paidOn)}`}
          />
        ) : null}
      </Cell>
      <Cell />
      <Cell>
        <span
          className={`tabular-nums font-medium ${payout.voided ? "text-muted line-through" : "text-ink"}`}
        >
          − {inrExact(share)}
        </span>
        {share !== payout.amountPaise ? (
          <span className="block text-[12px] text-muted">
            of {inrExact(payout.amountPaise)}
          </span>
        ) : null}
        {payout.voided ? (
          <span className="block text-[12px] text-muted">Not counted</span>
        ) : null}
      </Cell>
      <Cell align="right">
        <span className="tabular-nums">{inrExact(balance)}</span>
      </Cell>
    </Row>
  );
}

/** The period alone — what carries across when switching salesman. */
function hrefQuery(q: Record<string, string | undefined>) {
  return { period: q.period, on: q.on, from: q.from, to: q.to, month: q.month };
}
