"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/overlays";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, Card, Checkbox, controlClass, cx, Field, Input, PaiseInput, Select } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { enterExpenseFromTally, enterExpensesFromTally } from "@/lib/actions/expense-entries";
import { acceptClaim, answerAssignment, askAdjustmentApproval, assignPayment, matchPayment, reverseMatch, withdrawAssignment } from "@/lib/actions/expense-matching";
import { confirmDraft } from "@/lib/actions/expense-conflicts";
import { entryLabel, EXPENSE_COMPANIES, mayUse, type SubcategoryRule } from "@/lib/engines/expense-entries";
import { ALLOCATION_KINDS, LINE_STATES, PAYMENT_STATES, type AllocationKind } from "@/lib/engines/expense-matching";
import { money, shortDate } from "@/lib/format";
import { AiNote } from "./ai-note";
import type { ExpenseDetail, ExpenseRow } from "@/lib/services/expense-entry-service";
import type { AssignmentView, ExpenseMatching, PaymentFilter, PaymentRow } from "@/lib/services/expense-matching-service";

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] text-body";
const small = "text-[11.5px] text-muted";

const VERIFY: Record<string, { label: string; tone: "neutral" | "success" | "danger" }> = {
  unverified: { label: "Not verified", tone: "neutral" },
  verified: { label: "Verified", tone: "success" },
  review: { label: "Payment to recheck", tone: "danger" },
};

/* ------------------------------------------------- an expense's payments */

/**
 * What paid this expense, inside its page. Everybody who may open the
 * expense reads it; whoever confirms payments in Accounts also matches,
 * undoes a match, records a small difference, and checks a claim.
 */
export function PaymentsPanel({ e, m }: { e: ExpenseDetail; m: ExpenseMatching }) {
  const router = useRouter();
  const { run } = useToast();
  const s = m.settlement;
  const claim = e.paidBy === "employee";
  const [undo, setUndo] = React.useState<string | null>(null);
  const done = (r: { ok: boolean }) => r.ok && router.refresh();
  const active = m.allocations.filter((a) => a.status === "active");
  const gone = m.allocations.filter((a) => a.status !== "active");
  return (
    <div className="mt-4 border-t border-divider pt-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <b className="text-[13px] text-ink">Payments</b>
        <Badge tone={s.payment === "paid" || s.payment === "reimbursed" ? "success" : s.paidPaise ? "warn" : "neutral"}>{PAYMENT_STATES[s.payment]}</Badge>
        <Badge tone={VERIFY[s.verification].tone}>{VERIFY[s.verification].label}</Badge>
      </div>
      <p className="m-0 mb-2 text-[13px] text-body">
        {claim && e.acceptedAt ? `Accepted ${money(s.eligiblePaise)} of ${money(e.amountPaise)}. ` : ""}
        {money(s.paidPaise)} {claim ? "paid back" : "paid"}
        {s.leftPaise ? `, ${money(s.leftPaise)} left` : ""}.{claim && !e.acceptedAt ? " Accounts check a claim before it is paid back." : ""}
      </p>
      {claim && e.acceptedReason ? <p className={cx(small, "m-0 mb-2")}>Not paid back: {e.acceptedReason}</p> : null}
      {active.map((a) => (
        <div key={a.id} className={cx("mb-1.5 flex items-start gap-2 text-[12.8px]", a.broken && "text-danger")}>
          <span className="min-w-0 flex-1">
            <b className="font-[650] tabular-nums">{money(a.amountPaise)}</b> {a.kind !== "payment" ? `${ALLOCATION_KINDS[a.kind as AllocationKind]} · ` : ""}
            {a.label}
            <span className={cx(small, "block")}>
              {a.broken ? "Changed or cancelled at source since it was matched. " : ""}
              {a.reason ? `${a.reason} · ` : ""}Matched by {a.by ?? "somebody"}, {shortDate(a.at)}
            </span>
          </span>
          {m.mayMatch ? (
            <Button size="sm" onClick={() => setUndo(a.id)}>
              Undo
            </Button>
          ) : null}
        </div>
      ))}
      {gone.length ? (
        <details className="mb-2 text-[12px] text-muted">
          <summary className="cursor-pointer">{gone.length} undone</summary>
          {gone.map((a) => (
            <div key={a.id} className="mt-1 line-through decoration-muted">
              {money(a.amountPaise)} · {a.label}
              <span className="ml-1 no-underline">({a.reversedReason})</span>
            </div>
          ))}
        </details>
      ) : null}
      {m.mayMatch && claim && !e.acceptedAt && e.status === "submitted" ? <AcceptClaim key={e.id} e={e} onDone={() => router.refresh()} /> : null}
      {m.mayMatch && m.suggestions.length ? (
        <div className="mt-3">
          <div className={cx(small, "mb-1 font-semibold uppercase tracking-[0.05em]")}>Likely payments</div>
          {m.suggestions.map((p) => (
            <MatchRow key={p.key} label={p.label} reasons={p.reasons} max={Math.min(p.leftPaise, s.leftPaise)} left={p.leftPaise} onMatch={async (amountPaise) => void done(await run(matchPayment({ expenseId: e.id, key: p.key, amountPaise, via: "suggestion" })))} />
          ))}
        </div>
      ) : m.mayMatch && e.status === "submitted" && s.leftPaise > 0 && (!claim || e.acceptedAt) ? (
        <p className={cx(small, "mt-2")}>No payment in Tally or Petty Cash looks like it yet. Payments to match lists every payment, to match by hand.</p>
      ) : null}
      {m.mayMatch && m.adjustable.length && (m.settlement.leftPaise > 0 || m.adjustable.some((b) => b.leftPaise > 0)) ? <Difference key={`${e.id}:${active.length}`} e={e} m={m} onDone={() => router.refresh()} /> : null}
      <ConfirmDialog
        key={undo ?? "none"}
        open={undo !== null}
        title="Undo this match?"
        body="The expense and the payment stay as they are; both are open again for what the match covered."
        confirmLabel="Undo match"
        cancelLabel="Close"
        destructive
        needsReason
        reasonLabel="Why was it wrong"
        onConfirm={async (reason) => void done(await run(reverseMatch(undo!, reason)))}
        onClose={() => setUndo(null)}
      />
    </div>
  );
}

function MatchRow({ label, reasons, max, left, onMatch }: { label: string; reasons: string[]; max: number; left: number; onMatch: (paise: number) => Promise<void> }) {
  const [amount, setAmount] = React.useState<number | null>(max);
  const [busy, go] = React.useTransition();
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-control border border-line px-2.5 py-2">
      <span className="min-w-[220px] flex-1 text-[12.8px]">
        {label}
        <span className={cx(small, "block")}>
          {money(left)} not matched{reasons.length ? ` · ${reasons.join(" · ")}` : ""}
        </span>
      </span>
      <PaiseInput paise={amount} onPaise={setAmount} aria-label="Amount it covers" className={controlClass({ className: "h-8 w-[110px]" })} />
      <Button size="sm" variant="primary" disabled={busy || !amount} onClick={() => go(() => onMatch(amount ?? 0))}>
        Match
      </Button>
    </div>
  );
}

function AcceptClaim({ e, onDone }: { e: ExpenseDetail; onDone: () => void }) {
  const { run } = useToast();
  const [amount, setAmount] = React.useState<number | null>(e.amountPaise);
  const [reason, setReason] = React.useState("");
  const [busy, go] = React.useTransition();
  const part = (amount ?? 0) < e.amountPaise;
  return (
    <div className="mt-2 flex flex-wrap items-end gap-2 rounded-control bg-canvas p-2.5">
      <Field label="Pay back">
        <PaiseInput paise={amount} onPaise={setAmount} className={controlClass({ className: "h-8 w-[120px]" })} />
      </Field>
      {part ? (
        <Field label="Why not all of it" required className="min-w-[200px] flex-1">
          <Input value={reason} onChange={(x) => setReason(x.target.value)} maxLength={300} />
        </Field>
      ) : null}
      <Button variant="primary" disabled={busy} onClick={() => go(async () => void ((await run(acceptClaim(e.id, amount ?? 0, reason))).ok && onDone()))}>
        Accept claim
      </Button>
    </div>
  );
}

/** A small genuine difference between the bank and the expense, recorded rather than hidden. */
function Difference({ e, m, onDone }: { e: ExpenseDetail; m: ExpenseMatching; onDone: () => void }) {
  const { run } = useToast();
  const banks = m.adjustable;
  const [open, setOpen] = React.useState(false);
  const [key, setKey] = React.useState(banks[0].key);
  const [kind, setKind] = React.useState<AllocationKind>(m.settlement.leftPaise > 0 ? "adjust_expense" : "adjust_bank");
  const bank = banks.find((b) => b.key === key) ?? banks[0];
  const [amount, setAmount] = React.useState<number | null>(null);
  const [reason, setReason] = React.useState("");
  const [busy, go] = React.useTransition();
  if (!open)
    return (
      <button type="button" className="mt-2 text-[12.5px] text-brand-deep underline" onClick={() => setOpen(true)}>
        Record a small difference
      </button>
    );
  return (
    <div className="mt-2 grid grid-cols-1 gap-2 rounded-control bg-canvas p-2.5 sm:grid-cols-2">
      <Field label="Bank payment">
        <Select value={key} onChange={(x) => setKey(x.target.value)}>
          {banks.map((b) => (
            <option key={b.key} value={b.key}>{b.label}</option>
          ))}
        </Select>
      </Field>
      <Field label="The difference is" hint={bank.roomPaise > 0 ? `Up to ${money(bank.roomPaise)} more on this payment; more needs an administrator.` : "Past what Accounts may record on this payment: an administrator approves it."} hintShown>
        <Select value={kind} onChange={(x) => setKind(x.target.value as AllocationKind)}>
          {m.settlement.leftPaise > 0 ? <option value="adjust_expense">{ALLOCATION_KINDS.adjust_expense}</option> : null}
          {bank.leftPaise > 0 ? <option value="adjust_bank">{ALLOCATION_KINDS.adjust_bank}</option> : null}
        </Select>
      </Field>
      <Field label="Amount">
        <PaiseInput paise={amount} onPaise={setAmount} className={controlClass({ className: "h-8.5" })} />
      </Field>
      <Field label="Reason" required>
        <Input value={reason} onChange={(x) => setReason(x.target.value)} maxLength={300} placeholder="Rounded off by the vendor" />
      </Field>
      <div className="flex gap-2 sm:col-span-2">
        <Button onClick={() => setOpen(false)}>Close</Button>
        {(amount ?? 0) > bank.roomPaise ? (
          <Button variant="primary" disabled={busy || !amount} onClick={() => go(async () => void ((await run(askAdjustmentApproval({ expenseId: e.id, key, amountPaise: amount ?? 0, kind, reason }))).ok && onDone()))}>
            Ask an administrator
          </Button>
        ) : (
          <Button variant="primary" disabled={busy || !amount} onClick={() => go(async () => void ((await run(matchPayment({ expenseId: e.id, key, amountPaise: amount ?? 0, kind, reason }))).ok && onDone()))}>
            Record difference
          </Button>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------- Accounts → Payments to match */

type PayData = { from: string; rows: PaymentRow[]; more: number; counts: { todo: number; assigned: number; matched: number } };
type PayOptions = {
  line: { label: string; leftPaise: number; absPaise: number };
  options: Array<{ id: string; label: string; date: string; payee: string | null; subcategoryName: string; leftPaise: number; reasons: string[] }>;
} | null;

/**
 * Every Tally payment out since expenses began, and what each still needs:
 * an expense matched to it, or a department to enter one. Matching is the
 * Accounts manager's; giving to a department is the desk's.
 */
export function PaymentsToMatch({
  base,
  data,
  filter,
  pay,
  payKey,
  departments,
  rules,
  regular,
  mayMatch,
  mayAssign,
}: {
  base: string;
  data: PayData;
  filter: PaymentFilter;
  pay: PayOptions;
  payKey: string | null;
  departments: string[];
  rules: SubcategoryRule[];
  /** Ledgers that are regular bills, as "company|guid". */
  regular: string[];
  mayMatch: boolean;
  mayAssign: boolean;
}) {
  const router = useRouter();
  const { run } = useToast();
  const [assigning, setAssigning] = React.useState<PaymentRow | null>(null);
  const [entering, setEntering] = React.useState<PaymentRow | null>(null);
  const [ticked, setTicked] = React.useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = React.useState<Array<{ key: string; why: string }>>([]);
  const [busy, go] = React.useTransition();
  const names = new Map(rules.map((r) => [r.code, r.name]));
  const follows = new Set(regular);
  /* Nobody was asked for it, nothing is on it, and what its ledger is for is known: one press can enter it. */
  const enterable = (r: PaymentRow) => mayMatch && r.state === "unmatched" && !r.usedPaise && !!r.subcategory && !r.likely.length;
  const chosen = data.rows.filter((r) => ticked.has(r.key) && enterable(r));
  const flip = (key: string) =>
    setTicked((was) => {
      const next = new Set(was);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const link = (over: Record<string, string | undefined>) => {
    const u = new URLSearchParams({ tab: "payments" });
    for (const [k, v] of Object.entries({ ...filter, ...over })) if (v) u.set(k, v);
    return `${base}?${u}`;
  };
  const show = filter.show ?? "";
  const segs: Array<[string, string, number | null]> = [
    ["", "Needs something", data.counts.todo],
    ["assigned", "With a department", data.counts.assigned],
    ["matched", "Matched", data.counts.matched],
    ["every", "All", null],
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {segs.map(([k, label, n]) => (
          <Link key={k} href={link({ show: k || undefined })} className={cx("rounded-full border px-3 py-1 text-[12.5px] no-underline hover:no-underline", show === k ? "border-brand bg-brand-soft text-brand-deep" : "border-line text-body")}>
            {label}
            {n !== null ? ` · ${n}` : ""}
          </Link>
        ))}
        {chosen.length ? (
          <span className="ml-auto flex items-center gap-2 text-[12.5px] text-muted">
            {chosen.length} ticked, {money(chosen.reduce((a, r) => a + r.leftPaise, 0))}
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() =>
                go(async () => {
                  const r = await run(enterExpensesFromTally(chosen.map((c) => c.key)));
                  if (!r.ok) return;
                  setTicked(new Set());
                  setRefused(r.data.refused);
                  router.refresh();
                })
              }
            >
              {busy ? "Entering…" : "Enter these from Tally"}
            </Button>
          </span>
        ) : null}
      </div>
      {refused.length ? (
        <Card className="mb-3 px-4 py-3 text-[13px] text-body">
          <b className="text-danger">
            {refused.length} {refused.length === 1 ? "was" : "were"} not entered
          </b>
          <ul className="mt-1 mb-0 list-disc pl-5">
            {refused.map((x) => (
              <li key={x.key}>
                {data.rows.find((r) => r.key === x.key)?.label ?? "A payment"}: {x.why}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <Card className="overflow-x-auto">
        <form key={JSON.stringify(filter)} action={base} className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-2.5">
          <input type="hidden" name="tab" value="payments" />
          {show ? <input type="hidden" name="show" value={show} /> : null}
          <input type="date" name="from" aria-label="From" defaultValue={data.from} className={controlClass({ className: "h-8 w-auto" })} />
          <input type="date" name="to" aria-label="To" defaultValue={filter.to} className={controlClass({ className: "h-8 w-auto" })} />
          <select name="company" aria-label="Company" defaultValue={filter.company ?? ""} className={controlClass({ className: "h-8 w-auto" })}>
            <option value="">Both companies</option>
            {Object.entries(EXPENSE_COMPANIES).map(([k, n]) => (
              <option key={k} value={k}>{n}</option>
            ))}
          </select>
          <input name="q" aria-label="Search" placeholder="Paid to, narration, UTR…" defaultValue={filter.q ?? ""} className={controlClass({ className: "h-8 w-[200px]" })} />
          <Checkbox label="Every kind of payment" name="all" value="1" defaultChecked={filter.all === "1"} />
          <Button type="submit" size="sm">
            Show
          </Button>
        </form>
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>
                {data.rows.some(enterable) ? (
                  <input
                    type="checkbox"
                    aria-label="Tick every payment that can be entered"
                    checked={chosen.length > 0 && chosen.length === data.rows.filter(enterable).length}
                    onChange={(e) => setTicked(new Set(e.target.checked ? data.rows.filter(enterable).map((r) => r.key) : []))}
                    className="h-[15px] w-[15px] accent-brand"
                  />
                ) : null}
              </th>
              <th className={th}>Date</th>
              <th className={th}>Paid to</th>
              <th className={cx(th, "text-right")}>Amount</th>
              <th className={th}>Expense MahekOne would enter</th>
              <th className={th}>Bill</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => {
              const st = LINE_STATES[r.state];
              return (
                <tr key={r.key} className="align-top hover:bg-canvas">
                  <td className={cx(td, "w-8")}>
                    <input
                      type="checkbox"
                      aria-label={`Tick ${r.paidTo ?? "payment"}`}
                      disabled={!enterable(r)}
                      title={enterable(r) ? undefined : !mayMatch ? "Only whoever confirms payments in Accounts enters them from Tally." : r.state !== "unmatched" || r.usedPaise ? "Already matched or with a department." : r.likely.length ? "Match it to the expense already entered." : "Say what this ledger is for first."}
                      checked={ticked.has(r.key) && enterable(r)}
                      onChange={() => flip(r.key)}
                      className="h-[15px] w-[15px] accent-brand"
                    />
                  </td>
                  <td className={cx(td, "whitespace-nowrap")}>
                    {shortDate(r.date)}
                    <div className={small}>{r.account} payment</div>
                  </td>
                  <td className={cx(td, "max-w-[280px]")}>
                    <b className="font-[650] text-ink">{r.paidTo ?? "—"}</b>
                    <div className={small}>{[r.narration, r.reference].filter(Boolean).join(" · ")}</div>
                  </td>
                  <td className={cx(td, "text-right whitespace-nowrap tabular-nums")}>
                    <b className="font-[650] text-ink">{money(r.absPaise)}</b>
                    {r.usedPaise ? <div className={small}>{money(r.leftPaise)} left</div> : null}
                  </td>
                  <td className={cx(td, "max-w-[260px]")}>
                    {r.state !== "unmatched" ? (
                      <>
                        <Badge tone={st.tone}>{st.label}</Badge>
                        {r.assignment && r.state !== "matched" ? (
                          <div className={small}>
                            {r.assignment.department}
                            {r.assignment.expenseNo ? ` entered ${entryLabel(r.assignment.expenseNo)}` : ""}
                            {r.assignment.returnReason ? `: ${r.assignment.returnReason}` : ""}
                            {r.assignment.suggestedDepartment ? ` (try ${r.assignment.suggestedDepartment})` : ""}
                          </div>
                        ) : null}
                      </>
                    ) : r.likely[0] ? (
                      <>
                        Already entered: <b className="font-[650] text-ink">{r.likely[0].label}</b>
                        <div className={small}>{r.likely[0].reasons.join(" · ")}</div>
                      </>
                    ) : (
                      <>
                        {r.subcategory ? (names.get(r.subcategory) ?? r.kindLabel) : r.kindLabel}
                        {r.otherGuid && follows.has(`${r.company}|${r.otherGuid}`) ? (
                          <span className="ml-2">
                            <Badge tone="brand">Regular bill</Badge>
                          </span>
                        ) : null}
                        <div className={small}>{r.subcategory ? "From what this ledger is for" : "Choose the category when you enter it"}</div>
                      </>
                    )}
                  </td>
                  <td className={cx(td, "whitespace-nowrap text-muted")}>{r.state === "unmatched" && !r.likely.length ? "To add" : ""}</td>
                  <td className={cx(td, "text-right whitespace-nowrap")}>
                    {r.state === "unmatched" && !r.usedPaise && mayMatch ? (
                      <button type="button" className="mr-3 text-[12.5px] font-semibold text-brand-deep" onClick={() => setEntering(r)}>
                        Enter from Tally
                      </button>
                    ) : null}
                    {r.state !== "matched" && mayMatch ? (
                      <Link href={link({ pay: r.key })} scroll={false} className="mr-3 text-[12.5px] font-semibold">
                        Match
                      </Link>
                    ) : null}
                    {mayAssign && (r.state === "unmatched" || r.state === "returned" || r.state === "assigned") ? (
                      <button type="button" className="text-[12.5px] font-semibold text-brand-deep" onClick={() => setAssigning(r)}>
                        {r.state === "unmatched" ? "Give to a department" : "Give again"}
                      </button>
                    ) : null}
                    {mayAssign && r.assignment && (r.state === "assigned" || r.state === "returned") ? (
                      <button type="button" className="ml-3 text-[12.5px] text-muted underline" onClick={async () => (await run(withdrawAssignment(r.assignment!.id))).ok && router.refresh()}>
                        Take back
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {data.rows.length === 0 ? (
              <tr>
                <td colSpan={7} className={cx(td, "py-8 text-center text-muted")}>
                  {show === "" ? "Every payment from Tally in these dates is matched or with a department." : "Nothing here in these dates."}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {data.more ? <div className="px-3 py-2.5 text-[12px] text-muted">{data.more} more. Narrow by dates or search.</div> : null}
        <div className="border-t border-divider px-3 py-2 text-[11.5px] text-muted">
          Entering from Tally makes the expense and matches it to this payment in one step. The bill can be added later. From {shortDate(data.from)}. Supplier, customer and salary payments, and money moved between our own accounts, show only with Every kind of payment.
        </div>
      </Card>
      {pay && payKey ? <PayDialog key={payKey} payKey={payKey} pay={pay} close={() => router.push(link({}), { scroll: false })} /> : null}
      {entering ? <EnterDialog key={entering.key} row={entering} departments={departments} rules={rules} close={() => setEntering(null)} /> : null}
      {assigning ? <AssignDialog key={assigning.key} row={assigning} departments={departments} rules={rules} close={() => setAssigning(null)} /> : null}
    </>
  );
}

/** One payment entered as an expense, with what Tally does not know: the department, and the category where its ledger has none. */
function EnterDialog({ row, departments, rules, close }: { row: PaymentRow; departments: string[]; rules: SubcategoryRule[]; close: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  const [subcategory, setSubcategory] = React.useState(row.subcategory ?? "");
  const [department, setDepartment] = React.useState("");
  const [payee, setPayee] = React.useState(row.narration || row.paidTo || "");
  const [description, setDescription] = React.useState([row.paidTo, row.narration].filter(Boolean).join(": "));
  const [separate, setSeparate] = React.useState(false);
  const [over, setOver] = React.useState("");
  const [error, setError] = React.useState<{ text: string; code?: string } | null>(null);
  const [busy, go] = React.useTransition();
  const groups = [...new Map(rules.map((r) => [r.categoryCode, r.category]))];
  return (
    <Modal
      open
      onClose={close}
      width={560}
      title={`Enter ${money(row.leftPaise)} to ${row.paidTo ?? "somebody"} as an expense`}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || !subcategory}
            title={subcategory ? undefined : "Choose what it was for."}
            onClick={() =>
              go(async () => {
                const r = await run(enterExpenseFromTally({ key: row.key, subcategory, department: department || null, payee, description, separate, overLimitReason: over }));
                if (!r.ok) return setError({ text: r.error, code: r.code });
                close();
                router.refresh();
              })
            }
          >
            {busy ? "Entering…" : "Enter expense"}
          </Button>
        </>
      }
    >
      <p className="mt-0 mb-3 text-[13px] text-pretty text-muted">
        Paid from {row.account} on {shortDate(row.date)}. The expense is matched to this payment as it is entered, and the bill can be added later.
      </p>
      {error ? (
        <p role="alert" className="mb-3 text-[13px] text-danger">
          {error.text}
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label="What for" required>
          <Select value={subcategory} onChange={(e) => setSubcategory(e.target.value)}>
            <option value="">Choose…</option>
            {groups.map(([code, name]) => (
              <optgroup key={code} label={name}>
                {rules.filter((r) => r.categoryCode === code).map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </Field>
        <Field label="Department" optional>
          <Select value={department} onChange={(e) => setDepartment(e.target.value)}>
            <option value="">None</option>
            {departments.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </Select>
        </Field>
        <Field label="Paid to">
          <Input value={payee} onChange={(e) => setPayee(e.target.value)} />
        </Field>
        <Field label="Description">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        {error?.code === "duplicate" ? (
          <div className="col-span-2">
            <Checkbox label="This is a separate expense" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
          </div>
        ) : null}
        {error && /limit/i.test(error.text) ? (
          <div className="col-span-2">
            <Field label="Why it goes over the limit" required>
              <Input value={over} onChange={(e) => setOver(e.target.value)} />
            </Field>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function PayDialog({ payKey, pay, close }: { payKey: string; pay: NonNullable<PayOptions>; close: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  return (
    <Modal open onClose={close} width={640} title={`Match ${money(pay.line.leftPaise)} of ${money(pay.line.absPaise)}`} footer={<Button onClick={close}>Close</Button>}>
      <p className="mt-0 mb-3 text-[13px] text-body">{pay.line.label}</p>
      {pay.options.length === 0 ? <p className="text-[13px] text-muted">No expense of this company is open within the dates matching looks at. Give it to a department to enter.</p> : null}
      {pay.options.map((o) => (
        <MatchRow
          key={o.id}
          label={`${o.label} · ${shortDate(o.date)} · ${o.subcategoryName}${o.payee ? ` · ${o.payee}` : ""}`}
          reasons={o.reasons}
          left={o.leftPaise}
          max={Math.min(o.leftPaise, pay.line.leftPaise)}
          onMatch={async (amountPaise) => {
            const r = await run(matchPayment({ expenseId: o.id, key: payKey, amountPaise, via: o.reasons[0] === "Entered for this payment" ? "assignment" : o.reasons.length ? "suggestion" : "hand" }));
            if (r.ok) {
              close();
              router.refresh();
            }
          }}
        />
      ))}
    </Modal>
  );
}

function AssignDialog({ row, departments, rules, close }: { row: PaymentRow; departments: string[]; rules: SubcategoryRule[]; close: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  const [department, setDepartment] = React.useState(row.assignment?.suggestedDepartment ?? row.assignment?.department ?? "");
  const [sub, setSub] = React.useState(row.subcategory ?? "");
  const [note, setNote] = React.useState(row.assignment?.note ?? "");
  const [busy, go] = React.useTransition();
  return (
    <Modal
      open
      onClose={close}
      width={520}
      title={`Give ${money(row.leftPaise)} to a department`}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || !department}
            onClick={() =>
              go(async () => {
                const r = await run(assignPayment({ key: row.key, department, subcategory: sub || null, note }));
                if (r.ok) {
                  close();
                  router.refresh();
                }
              })
            }
          >
            Give to {department || "department"}
          </Button>
        </>
      }
    >
      <p className="mt-0 mb-3 text-[13px] text-body">{row.label}</p>
      <div className="grid grid-cols-1 gap-3">
        <Field label="Department" required>
          <Select value={department} onChange={(x) => setDepartment(x.target.value)}>
            <option value="">Choose…</option>
            {departments.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </Select>
        </Field>
        <Field label="Likely what for" optional>
          <Select value={sub} onChange={(x) => setSub(x.target.value)}>
            <option value="">Not sure</option>
            {rules.map((r) => (
              <option key={r.code} value={r.code}>{r.category} › {r.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Note for them" optional>
          <Input value={note} onChange={(x) => setNote(x.target.value)} maxLength={300} placeholder="Train ticket booked on 12 Dec?" />
        </Field>
      </div>
    </Modal>
  );
}

/* ---------------------------------- My expenses: what Accounts asked */

/** Payments Accounts asked this person's department to enter: enter it, point at one already entered, or say not ours. */
export function AskedOfUs({ items, mine, departments, rules, onEnter }: { items: AssignmentView[]; mine: ExpenseRow[]; departments: string[]; rules: SubcategoryRule[]; onEnter: (a: AssignmentView) => void }) {
  const router = useRouter();
  const { run } = useToast();
  const [linking, setLinking] = React.useState<AssignmentView | null>(null);
  const [refusing, setRefusing] = React.useState<AssignmentView | null>(null);
  const [pick, setPick] = React.useState("");
  const [suggest, setSuggest] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const names = new Map(rules.map((r) => [r.code, r.name]));
  /* Refused for something the form asks (a bill, a limit): the form opens with the rest filled in. */
  const yes = async (a: AssignmentView) => {
    setBusy(a.id);
    const r = await run(confirmDraft(a.id, crypto.randomUUID()));
    setBusy(null);
    if (r.ok) router.refresh();
    else if (r.code === "conflict") router.refresh();
    else onEnter(a);
  };
  if (!items.length) return null;
  return (
    <Card className="mb-3.5 p-3">
      <b className="text-[15px] text-ink">Is this yours?</b>
      <p className="mt-0.5 mb-1 text-[13px] text-muted">These were paid and are in Tally, and Accounts think your department spent them.</p>
      {items.map((a) => {
        const what = a.subcategoryName ?? names.get(a.draft?.subcategory ?? "") ?? null;
        const rule = rules.find((r) => r.code === (a.subcategory ?? a.draft?.subcategory));
        const one = !!rule && mayUse(rule, a.department) && !a.draft?.warning;
        return (
          <div key={a.id} className="mt-2.5 grid grid-cols-1 gap-x-5 gap-y-2.5 border-t border-divider pt-2.5 md:grid-cols-[minmax(200px,3fr)_7fr]">
            <div className="min-w-0">
              <b className="block text-[18px] text-ink tabular-nums">{money(a.amountPaise)}</b>
              <span className="block text-[13px] break-words text-ink">{a.narration || a.label}</span>
              <span className={cx(small, "block")}>
                Paid {shortDate(a.paidOn)}
                {a.by ? `, asked by ${a.by}` : ""}
              </span>
              {a.note ? <span className="block text-[12.5px] text-body">{a.note}</span> : null}
            </div>
            <div className="min-w-0">
              {a.draft?.warning ? <p className="mt-0 mb-2 rounded-control border border-warn-line bg-warn-soft px-3 py-2 text-[13px] text-warn-ink">{a.draft.warning}</p> : null}
              {a.reason ? a.byAi ? <AiNote className="mb-2">{a.reason}</AiNote> : <p className="mt-0 mb-2 text-[13px] text-body">{a.reason}</p> : null}
              <dl className="mt-0 mb-2.5 flex flex-wrap gap-x-8 gap-y-1.5 text-[13px]">
                {[["What for", what ?? "Not known"], ["Paid to", a.draft?.payee || "Not known"], ["Department", a.department]].map(([k, v]) => (
                  <div key={k}>
                    <dt className={small}>{k}</dt>
                    <dd className="m-0 font-[650] text-ink">{v}</dd>
                  </div>
                ))}
              </dl>
              <div className="flex flex-wrap items-center gap-2">
                {one ? (
                  <Button variant="primary" disabled={busy !== null} onClick={() => yes(a)}>
                    {busy === a.id ? "Entering…" : "Yes, enter it"}
                  </Button>
                ) : null}
                <Button variant={one ? "secondary" : "primary"} disabled={busy !== null} onClick={() => onEnter(a)}>
                  {one ? "Change something" : "Fill it in"}
                </Button>
                <Button onClick={() => (setSuggest(""), setRefusing(a))}>Not mine</Button>
                {mine.length ? (
                  <button type="button" className="text-[12.5px] text-brand-deep underline" onClick={() => (setPick(""), setLinking(a))}>
                    I already entered it
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        );
      })}
      {linking ? (
        <Modal
          open
          onClose={() => setLinking(null)}
          width={480}
          title="Which expense is it?"
          footer={
            <>
              <Button onClick={() => setLinking(null)}>Close</Button>
              <Button variant="primary" disabled={!pick} onClick={async () => (await run(answerAssignment(linking.id, { expenseId: pick }))).ok && (setLinking(null), router.refresh())}>
                It is this one
              </Button>
            </>
          }
        >
          <Select value={pick} onChange={(x) => setPick(x.target.value)} aria-label="Expense">
            <option value="">Choose…</option>
            {mine.filter((e) => e.company === linking.company).map((e) => (
              <option key={e.id} value={e.id}>
                {entryLabel(e.no)} · {shortDate(e.date)} · {money(e.amountPaise)} · {e.subcategoryName}
              </option>
            ))}
          </Select>
        </Modal>
      ) : null}
      {refusing ? (
        <ConfirmDialog
          open
          title={`${money(refusing.amountPaise)} is not ours`}
          body={
            <Field label="Whose it may be" optional>
              <Select value={suggest} onChange={(x) => setSuggest(x.target.value)}>
                <option value="">Not sure</option>
                {departments.map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </Select>
            </Field>
          }
          confirmLabel="Send back to Accounts"
          cancelLabel="Close"
          needsReason
          reasonLabel="Why it is not your department's"
          onConfirm={async (reason) => void ((await run(answerAssignment(refusing.id, { notOurs: reason, suggestedDepartment: suggest || null }))).ok && router.refresh())}
          onClose={() => setRefusing(null)}
        />
      ) : null}
    </Card>
  );
}
