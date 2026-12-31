"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/overlays";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, Callout, Card, Checkbox, controlClass, cx, MetricStrip } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { cancelExpense, returnExpense, setExpenseRule, type SubcategoryRuleInput } from "@/lib/actions/expense-entries";
import { entryLabel, EXPENSE_AREAS, EXPENSE_COMPANIES, PAID_BY, statusOf, type ExpenseCompany, type ExpenseTotals, type PaidBy, type SubcategoryRule } from "@/lib/engines/expense-entries";
import { clock, money, shortDate } from "@/lib/format";
import type { ExpenseDetail, ExpenseFilter, ExpenseFormKit, ExpenseRow } from "@/lib/services/expense-entry-service";
import type { ConflictView, MatchesView } from "@/lib/services/expense-matches-service";
import type { Settlement } from "@/lib/engines/expense-matching";
import type { AssignmentView, ExpenseMatching, PaymentFilter, paymentsToMatch, expensesForPayment } from "@/lib/services/expense-matching-service";
import { ExpenseForm } from "./expense-form";
import { RegularBills, type RegularData } from "./regular-bills";
import { ConflictsDesk, MyConflicts, RaiseConflict, type Person } from "./conflict-parts";
import { MatchesDesk } from "./matches-parts";
import { AskedOfUs, PaymentsPanel, PaymentsToMatch } from "./matching-parts";
import { ApprovalHistory, ApprovalsInbox, DepartmentLimits, LimitsDesk } from "./limits-parts";
import type { ApprovalView, LimitLine } from "@/lib/services/expense-limits-service";

type Tab = "mine" | "team" | "all" | "matches" | "conflicts" | "payments" | "regular" | "categories" | "limits";
type Shown = { label: string; tone: "neutral" | "warn" | "danger" | "muted" | "success" };
type Row = ExpenseRow & { settlement: Settlement; shown: Shown; approval: string | null };
type Rule = SubcategoryRule & { active: boolean };

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] whitespace-nowrap text-body";
const box = controlClass({ className: "h-8 w-auto" });

/** "I paid it myself" is the enterer's own words; everybody else reads whose money it was. */
const paidSaid = (e: { paidBy: string; enteredById: string }, viewerId: string) =>
  e.paidBy === "employee" && e.enteredById !== viewerId ? "Paid by the employee" : (PAID_BY[e.paidBy as PaidBy] ?? e.paidBy);

const HISTORY: Record<string, string> = {
  "expense.enter": "Entered",
  "expense.correct": "Corrected",
  "expense.return": "Sent back",
  "expense.cancel": "Cancelled",
  "expense.match": "Payment matched",
  "expense.unmatch": "Match undone",
  "expense.accept": "Claim checked",
  "expense.approval.request": "Asked to go over the limit",
  "expense.approval.approve": "Over the limit approved",
  "expense.approval.reject": "Over the limit refused",
  "expense.approval.correction": "Sent back by the approver",
  "expense.bill.waive": "Accepted without a bill",
  "expense.adjust.request": "Difference sent to an administrator",
  "expense.adjust.approve": "Difference approved",
  "expense.adjust.reject": "Difference refused",
};

export function ExpensesScreen(props: {
  base: string;
  tab: Tab;
  hasTeam: boolean;
  viewerId: string;
  today: string;
  filter: ExpenseFilter;
  rows: Row[];
  more: number;
  matching: ExpenseMatching | null;
  payments: {
    data: Awaited<ReturnType<typeof paymentsToMatch>>;
    filter: PaymentFilter;
    pay: Awaited<ReturnType<typeof expensesForPayment>>;
    payKey: string | null;
  } | null;
  /** Ledgers that are regular bills, for the badge on Payments to match. */
  regularKeys: string[];
  regular: RegularData | null;
  matches: MatchesView | null;
  conflicts: { rows: ConflictView[]; open: number; picked: string | null; escalateDays: number; nowMs: number };
  people: Person[];
  readsBills: boolean;
  assignments: AssignmentView[];
  mineOpen: ExpenseRow[];
  totals: ExpenseTotals;
  returned: ExpenseRow[];
  kit: ExpenseFormKit;
  mayReturn: boolean;
  mayMatch: boolean;
  maySetUp: boolean;
  detail: ExpenseDetail | null;
  approvalHistory: ApprovalView[];
  inbox: ApprovalView[];
  limits: { lines: LimitLine[]; kit: { departments: string[]; categories: Array<{ code: string; name: string }>; month: string }; month: string } | null;
  ownLimits: { department: string; month: string; lines: LimitLine[] } | null;
  rules: Rule[] | null;
}) {
  const { base, tab, filter, rows, totals, kit, detail, viewerId } = props;
  const router = useRouter();
  const [form, setForm] = React.useState<"new" | ExpenseDetail | AssignmentView | null>(null);
  const [adding, setAdding] = React.useState(false);
  const desk = tab === "all" || tab === "matches" || tab === "conflicts" || tab === "payments" || tab === "regular" || tab === "categories" || tab === "limits";

  const link = (over: Record<string, string | undefined>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ tab: tab === "mine" || tab === "all" ? undefined : tab, ...filter, ...over })) if (v) u.set(k, v);
    return `${base}?${u}`;
  };
  const toggle = (show: string) => () => router.push(link({ show: filter.show === show ? undefined : show }));
  const tabs: Array<[string, string, Tab]> = [
    ...(desk
      ? ([
          [base, "Expenses", "all"],
          [`${base}?tab=matches`, "Matches", "matches"],
          [`${base}?tab=conflicts`, props.conflicts.open ? `Conflicts ${props.conflicts.open}` : "Conflicts", "conflicts"],
          [`${base}?tab=payments`, "Payments to match", "payments"],
          [`${base}?tab=regular`, "Regular bills", "regular"],
          [`${base}?tab=limits`, "Limits", "limits"],
          [`${base}?tab=categories`, "Categories", "categories"],
        ] as Array<[string, string, Tab]>)
      : []),
    ...(props.hasTeam ? ([[base, "Mine", "mine"], [`${base}?tab=team`, "My team", "team"]] as Array<[string, string, Tab]>) : []),
  ];
  const categories = [...new Map(kit.rules.map((r) => [r.categoryCode, r.category]))];

  return (
    <div className="w-full min-w-0 px-4 pt-5 pb-12 sm:px-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-bold text-heading">{desk ? "Expenses" : "My expenses"}</h1>
        {tab === "regular" ? (
          <Button variant="primary" disabled={!props.mayReturn} title={props.mayReturn ? undefined : "Only someone who records payments in Accounts can do this."} onClick={() => setAdding(true)}>
            Add a regular bill
          </Button>
        ) : tab !== "categories" && tab !== "payments" && tab !== "limits" && tab !== "matches" && tab !== "conflicts" ? (
          <Button variant="primary" onClick={() => setForm("new")}>
            Add expense
          </Button>
        ) : null}
      </div>

      {tabs.length ? (
        <div className="mb-3.5 flex gap-1 overflow-x-auto border-b border-line">
          {tabs.map(([href, label, key]) => (
            <Link key={key} href={href} className={cx("-mb-px border-b-2 px-3.5 whitespace-nowrap py-2 text-[13px] font-[650] no-underline hover:no-underline", tab === key ? "border-brand text-brand-deep" : "border-transparent text-muted hover:text-ink")}>
              {label}
            </Link>
          ))}
        </div>
      ) : null}

      {tab === "matches" && props.matches ? (
        <MatchesDesk data={props.matches} departments={kit.departments} rules={kit.rules} people={props.people} mayMatch={props.mayMatch} mayAsk={props.mayReturn} conflicts={props.conflicts.open} conflictsHref={`${base}?tab=conflicts`} />
      ) : tab === "conflicts" ? (
        <ConflictsDesk key={props.conflicts.picked ?? "all"} rows={props.conflicts.rows} picked={props.conflicts.picked} viewerId={viewerId} people={props.people} escalateDays={props.conflicts.escalateDays} nowMs={props.conflicts.nowMs} />
      ) : tab === "categories" ? (
        <Categories rules={props.rules ?? []} may={props.maySetUp} />
      ) : tab === "limits" && props.limits ? (
        <LimitsDesk base={base} month={props.limits.month} lines={props.limits.lines} kit={props.limits.kit} may={props.maySetUp} />
      ) : tab === "regular" && props.regular ? (
        <RegularBills data={props.regular} may={props.mayReturn} adding={adding} closeAdd={() => setAdding(false)} />
      ) : tab === "payments" && props.payments ? (
        <PaymentsToMatch
          base={base}
          data={props.payments.data}
          filter={props.payments.filter}
          pay={props.payments.pay}
          payKey={props.payments.payKey}
          departments={kit.departments}
          rules={kit.rules}
          regular={props.regularKeys}
          mayMatch={props.mayMatch}
          mayAssign={props.mayReturn}
        />
      ) : (
        <>
          {tab === "mine" || tab === "all" ? <ApprovalsInbox items={props.inbox} base={base} /> : null}
          {tab === "mine" ? <DepartmentLimits data={props.ownLimits} /> : null}
          {tab === "mine" ? <MyConflicts rows={props.conflicts.rows} viewerId={viewerId} /> : null}
          {tab === "mine" ? <AskedOfUs items={props.assignments} mine={props.mineOpen} departments={kit.departments} rules={kit.rules} onEnter={(a) => setForm(a)} /> : null}
          {props.returned.map((e) => (
            <Callout key={e.id} tone="danger">
              <span className="min-w-0 flex-1 text-[13px] text-body">
                <b className="text-ink">
                  {entryLabel(e.no)} · {money(e.amountPaise)}
                </b>{" "}
                needs correcting: {e.statusReason}
              </span>
              <Link href={link({ open: e.id })} className="shrink-0 text-[13px] font-semibold">
                Open
              </Link>
            </Callout>
          ))}

          <MetricStrip
            metrics={[
              { label: "Total", value: money(totals.paise), sub: `${totals.n} expense${totals.n === 1 ? "" : "s"}` },
              { label: "Not paid yet", value: money(totals.unpaidPaise), onClick: toggle("unpaid") },
              { label: tab === "mine" ? "Paid from my pocket" : "Paid by employees", value: money(totals.employeePaise), onClick: toggle("employee") },
              ...(totals.returned ? [{ label: "Needs correcting", value: String(totals.returned), tone: "danger" as const, onClick: toggle("returned") }] : []),
            ]}
          />

          <Card className="overflow-x-auto">
            {/* Remounted with the address, so a figure clicked above shows in the boxes. */}
            <form key={JSON.stringify(filter)} action={base} className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-2.5">
              {tab === "team" ? <input type="hidden" name="tab" value="team" /> : null}
              <input type="date" name="from" aria-label="From" defaultValue={filter.from} className={box} />
              <input type="date" name="to" aria-label="To" defaultValue={filter.to} className={box} />
              <select name="show" aria-label="Status" defaultValue={filter.show ?? ""} className={box}>
                <option value="">Every status</option>
                <option value="unpaid">Not paid yet</option>
                <option value="employee">{tab === "mine" ? "Paid by me" : "Paid by employees"}</option>
                <option value="returned">Needs correcting</option>
                <option value="partial">Partly paid</option>
                <option value="verified">Verified</option>
                <option value="review">Payment to recheck</option>
                <option value="approval">Waiting for approval</option>
                <option value="cancelled">Cancelled</option>
              </select>
              <select name="category" aria-label="Category" defaultValue={filter.category ?? ""} className={box}>
                <option value="">Every category</option>
                {categories.map(([code, name]) => (
                  <option key={code} value={code}>{name}</option>
                ))}
              </select>
              {tab !== "mine" ? (
                <>
                  <select name="department" aria-label="Department" defaultValue={filter.department ?? ""} className={box}>
                    <option value="">Every department</option>
                    {kit.departments.map((d) => (
                      <option key={d}>{d}</option>
                    ))}
                  </select>
                  <select name="company" aria-label="Company" defaultValue={filter.company ?? ""} className={box}>
                    <option value="">Both companies</option>
                    {Object.entries(EXPENSE_COMPANIES).map(([k, name]) => (
                      <option key={k} value={k}>{name}</option>
                    ))}
                  </select>
                </>
              ) : null}
              <input name="q" aria-label="Search" placeholder="Name, bill or number…" defaultValue={filter.q ?? ""} className={controlClass({ className: "h-8 w-[190px]" })} />
              <Button type="submit" size="sm">
                Show
              </Button>
            </form>
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={th}>Date</th>
                  <th className={th}>What for</th>
                  <th className={th}>Paid to</th>
                  {tab !== "mine" ? <th className={th}>Entered by</th> : null}
                  <th className={th}>How paid</th>
                  <th className={cx(th, "text-right")}>Amount</th>
                  <th className={th}>Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => {
                  const s = e.shown;
                  return (
                    <tr key={e.id} className={cx("align-top hover:bg-canvas", e.status === "cancelled" && "opacity-60")}>
                      <td className={td}>
                        <Link href={link({ open: e.id })} scroll={false} className="font-[650]">
                          {shortDate(e.date)}
                        </Link>
                        <div className="text-[11.5px] text-muted">{entryLabel(e.no)}</div>
                      </td>
                      <td className={cx(td, "max-w-[300px] overflow-hidden text-ellipsis")}>
                        <b className="font-[650] text-ink">{e.subcategoryName}</b>
                        <div className="overflow-hidden text-[11.5px] text-ellipsis text-muted">{e.description ?? e.category}</div>
                      </td>
                      <td className={cx(td, "max-w-[200px] overflow-hidden text-ellipsis")}>
                        {e.payee ?? "—"}
                        {e.forEmployee ? <div className="text-[11.5px] text-muted">for {e.forEmployee}</div> : null}
                      </td>
                      {tab !== "mine" ? (
                        <td className={td}>
                          {e.enteredBy}
                          <div className="text-[11.5px] text-muted">{e.department ?? "No department"}</div>
                        </td>
                      ) : null}
                      <td className={td}>
                        {paidSaid(e, viewerId)}
                        <div className="text-[11.5px] text-muted">{e.files ? "Bill attached" : "No bill"}</div>
                      </td>
                      <td className={cx(td, "text-right font-[650] text-ink tabular-nums")}>{money(e.amountPaise)}</td>
                      <td className={td}>
                        <Badge tone={s.tone}>{s.label}</Badge>
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 ? (
                  <tr>
                    <td className={cx(td, "py-8 text-center text-muted")} colSpan={7}>
                      No expenses between {shortDate(filter.from)} and {shortDate(filter.to)}.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
            {props.more ? <div className="px-3 py-2.5 text-[12px] text-muted">{props.more} more. Narrow by dates or search.</div> : null}
          </Card>
        </>
      )}

      {detail && !form ? (
        <Detail key={detail.id} e={detail} m={props.matching} approvals={props.approvalHistory} viewerId={viewerId} people={props.people} mayReturn={props.mayReturn} onClose={() => router.push(link({}), { scroll: false })} onEdit={() => setForm(detail)} />
      ) : null}
      {form ? (
        <ExpenseForm
          kit={kit}
          editing={form === "new" || !("no" in form) ? null : form}
          assignment={form !== "new" && !("no" in form) ? form : null}
          today={props.today}
          readsBills={props.readsBills}
          onClose={() => setForm(null)}
        />
      ) : null}
    </div>
  );
}

function Detail({ e, m, approvals, viewerId, people, mayReturn, onClose, onEdit }: { e: ExpenseDetail; m: ExpenseMatching | null; approvals: ApprovalView[]; viewerId: string; people: Person[]; mayReturn: boolean; onClose: () => void; onEdit: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  const [asking, setAsking] = React.useState<"cancel" | "return" | null>(null);
  const [raising, setRaising] = React.useState(false);
  const s = statusOf(e, m?.settlement, approvals.find((a) => a.kind === "spend")?.status ?? null);
  const mine = e.enteredById === viewerId;
  const locked = !!m?.settlement.locked;
  const matched = !!m?.allocations.some((a) => a.status === "active");
  const facts: Array<[string, React.ReactNode]> = [
    ["Date spent", shortDate(e.date)],
    ["What for", `${e.category} › ${e.subcategoryName}`],
    ["Company", EXPENSE_COMPANIES[e.company as ExpenseCompany] ?? e.company],
    ["Department", e.department],
    ["How paid", paidSaid(e, viewerId)],
    ["Reference", e.reference],
    ["Paid to", e.payee],
    ["Spent for", e.forEmployee],
    ["Bill number", e.billNo],
    ["Description", e.description],
  ];
  const act = async (reason: string) => {
    const r = await run(asking === "cancel" ? cancelExpense(e.id, reason) : returnExpense(e.id, reason));
    if (r.ok) router.refresh();
  };
  return (
    <>
      <Modal
        open
        onClose={onClose}
        width={560}
        title={`${entryLabel(e.no)} · ${money(e.amountPaise)}`}
        footer={
          <>
            <Button onClick={onClose}>Close</Button>
            {e.status !== "cancelled" ? <Button onClick={() => setRaising(true)}>Raise a conflict</Button> : null}
            {mine && e.status !== "cancelled" && !locked ? (
              <>
                <Button onClick={() => setAsking("cancel")} disabled={matched} title={matched ? "It is matched to a payment. Accounts undo the match first." : undefined}>
                  Cancel expense
                </Button>
                <Button variant="primary" onClick={onEdit}>{e.status === "returned" ? "Correct it" : "Change"}</Button>
              </>
            ) : null}
            {!mine && mayReturn && e.status === "submitted" && !locked ? <Button onClick={() => setAsking("return")}>Send back</Button> : null}
          </>
        }
      >
        <div className="mb-3">
          <Badge tone={s.tone}>{s.label}</Badge>
        </div>
        {e.statusReason ? (
          <Callout tone={e.status === "returned" ? "danger" : "neutral"}>
            <span className="text-[13px] text-body">
              {e.statusReason}
              {e.statusBy ? <span className="text-muted"> — {e.statusBy}</span> : null}
            </span>
          </Callout>
        ) : null}
        <dl className="grid grid-cols-[110px_1fr] gap-x-4 gap-y-2 text-[13px]">
          {facts
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <React.Fragment key={k}>
                <dt className="text-muted">{k}</dt>
                <dd className="m-0 break-words text-ink">{v}</dd>
              </React.Fragment>
            ))}
          <dt className="text-muted">Bill</dt>
          <dd className="m-0 text-ink">
            {e.fileList.length
              ? e.fileList.map((f) => (
                  <a key={f.id} href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer" className="block break-all">
                    {f.name}
                  </a>
                ))
              : e.billWaivedReason ? `Accepted without one: ${e.billWaivedReason}` : "None attached"}
          </dd>
        </dl>
        {m && e.status !== "cancelled" ? <PaymentsPanel e={e} m={m} /> : null}
        <ApprovalHistory items={approvals} />
        <div className="mt-4 border-t border-divider pt-3 text-[12.5px] text-muted">
          {e.history.map((h, i) => (
            <div key={i} className="mb-1">
              {HISTORY[h.action] ?? h.action} by {h.by ?? "somebody"}, {shortDate(h.at)}, {clock(h.at)}
              {h.reason ? `: ${h.reason}` : ""}
            </div>
          ))}
        </div>
      </Modal>
      {raising ? <RaiseConflict paymentKey={null} expenseId={e.id} title={`${entryLabel(e.no)} · ${money(e.amountPaise)}, ${e.subcategoryName}`} people={people} start={{ to: mine ? "accounts" : "enterer" }} close={() => setRaising(false)} /> : null}
      <ConfirmDialog
        key={asking ?? "none"}
        open={asking !== null}
        title={asking === "cancel" ? `Cancel ${entryLabel(e.no)}?` : `Send ${entryLabel(e.no)} back?`}
        body={asking === "cancel" ? "It stays in the list as cancelled and is counted nowhere." : `${e.enteredBy} is told what to correct.`}
        confirmLabel={asking === "cancel" ? "Cancel expense" : "Send back"}
        cancelLabel="Close"
        destructive={asking === "cancel"}
        needsReason
        reasonLabel={asking === "cancel" ? "Why" : "What to correct"}
        onConfirm={act}
        onClose={() => setAsking(null)}
      />
    </>
  );
}

/** Who may use each category and what it asks for. One row, one Save. */
function Categories({ rules, may }: { rules: Rule[]; may: boolean }) {
  const [q, setQ] = React.useState("");
  const want = q.trim().toLowerCase();
  const shown = rules.filter((r) => !want || `${r.category} ${r.name}`.toLowerCase().includes(want));
  return (
    <Card className="overflow-x-auto">
      <div className="border-b border-divider px-3 py-2.5">
        <input value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search categories" placeholder="Category…" className={controlClass({ className: "h-8 w-[220px]" })} />
      </div>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th className={th}>Category</th>
            <th className={th}>Departments that may use it</th>
            <th className={th}>Must have</th>
            <th className={th}>In use</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            /* Keyed by what is stored, so a saved row starts again from it. */
            <CategoryRow key={`${r.code}:${r.departments}:${r.billRequired}:${r.descriptionRequired}:${r.active}`} r={r} may={may} />
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function CategoryRow({ r, may }: { r: Rule; may: boolean }) {
  const router = useRouter();
  const { run } = useToast();
  const was: SubcategoryRuleInput = { departments: r.departments, billRequired: r.billRequired, descriptionRequired: r.descriptionRequired, active: r.active };
  const [v, setV] = React.useState(was);
  const [busy, go] = React.useTransition();
  const sorted = (x: SubcategoryRuleInput) => JSON.stringify({ ...x, departments: [...x.departments].sort() });
  const changed = sorted(v) !== sorted(was);
  const lock = { disabled: !may || busy, title: may ? undefined : "You need Delete on Accounts › Expenses to change this." };
  return (
    <tr className="align-top">
      <td className={td}>
        <b className="font-[650] text-ink">{r.name}</b>
        <div className="text-[11.5px] text-muted">{r.category}</div>
      </td>
      <td className={td}>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {Object.entries(EXPENSE_AREAS).map(([a, label]) => (
            <Checkbox key={a} label={label} {...lock} checked={v.departments.includes(a)} onChange={(e) => setV((x) => ({ ...x, departments: e.target.checked ? [...x.departments, a] : x.departments.filter((y) => y !== a) }))} />
          ))}
        </div>
      </td>
      <td className={td}>
        <div className="flex gap-4">
          <Checkbox label="Bill" {...lock} checked={v.billRequired} onChange={(e) => setV((x) => ({ ...x, billRequired: e.target.checked }))} />
          <Checkbox label="Description" {...lock} checked={v.descriptionRequired} onChange={(e) => setV((x) => ({ ...x, descriptionRequired: e.target.checked }))} />
        </div>
      </td>
      <td className={td}>
        <Checkbox label={<span className="sr-only">{r.name} in use</span>} {...lock} checked={v.active} onChange={(e) => setV((x) => ({ ...x, active: e.target.checked }))} />
      </td>
      <td className={cx(td, "text-right")}>
        {changed ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={() => go(async () => void ((await run(setExpenseRule(r.code, v))).ok && router.refresh()))}>
            Save
          </Button>
        ) : null}
      </td>
    </tr>
  );
}
