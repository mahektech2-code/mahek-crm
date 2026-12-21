"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/overlays";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, Callout, Card, Checkbox, controlClass, cx, Field, Input, PaiseInput, Select, Textarea } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { decideApproval, extendCarry, setLimit } from "@/lib/actions/expense-limits";
import { decideAdjustment } from "@/lib/actions/expense-matching";
import { APPROVAL_STATES, addMonths, limitWords, monthLabel, type Breach, type LimitRevision } from "@/lib/engines/expense-limits";
import { money, shortDate } from "@/lib/format";
import type { ApprovalView, LimitLine } from "@/lib/services/expense-limits-service";

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] whitespace-nowrap text-body";
const num = "text-right tabular-nums";

const TONE: Record<string, "neutral" | "warn" | "danger" | "muted" | "success"> = { pending: "warn", approved: "success", rejected: "danger", correction: "danger", superseded: "muted", withdrawn: "muted" };

function BreachLines({ breaches }: { breaches: Breach[] }) {
  return (
    <ul className="m-0 mt-1 list-none p-0 text-[12px] text-muted">
      {breaches.map((b) => (
        <li key={b.scope}>
          {b.scope}: allowed {money(b.limitPaise)}, used {money(b.usedPaise)}, {b.availablePaise >= 0 ? `${money(b.availablePaise)} left` : `already ${money(-b.availablePaise)} over`} — {money(b.extraPaise)} over
        </li>
      ))}
    </ul>
  );
}

/** The three answers to one request. Refusing and sending back say why. */
function Decide({ a, onDone }: { a: ApprovalView; onDone: () => void }) {
  const { run } = useToast();
  const [asking, setAsking] = React.useState<"approve" | "reject" | "correction" | null>(null);
  const decide = async (reason: string) => {
    const r = a.kind === "adjustment" ? await run(decideAdjustment(a.id, asking === "approve", reason)) : await run(decideApproval(a.id, asking!, reason));
    if (r.ok) onDone();
  };
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={() => setAsking("approve")}>
          Approve
        </Button>
        {a.kind === "spend" ? (
          <Button size="sm" onClick={() => setAsking("correction")}>
            Send back
          </Button>
        ) : null}
        <Button size="sm" onClick={() => setAsking("reject")}>
          Refuse
        </Button>
      </div>
      <ConfirmDialog
        open={asking !== null}
        title={asking === "approve" ? `Approve ${money(a.extraPaise)}?` : asking === "reject" ? "Refuse it?" : "Send it back to correct?"}
        body={
          asking === "approve"
            ? a.kind === "adjustment"
              ? "The difference is recorded against the payment as Accounts asked."
              : "It may go over the limit by this much. Approving does not say it was paid: Accounts still match the payment."
            : asking === "reject"
              ? "Whoever asked is told why."
              : "It goes back to whoever entered it, who corrects the same expense."
        }
        confirmLabel={asking === "approve" ? "Approve" : asking === "reject" ? "Refuse" : "Send back"}
        destructive={asking === "reject"}
        needsReason={asking !== "approve"}
        reasonLabel={asking === "correction" ? "What to correct" : "Why"}
        onConfirm={decide}
        onClose={() => setAsking(null)}
      />
    </>
  );
}

/**
 * WAITING ON YOU: every request this person may decide, oldest first. Shown
 * at the top of My expenses; empty, nothing is drawn.
 */
export function ApprovalsInbox({ items, base }: { items: ApprovalView[]; base: string }) {
  const router = useRouter();
  if (!items.length) return null;
  return (
    <Card className="mb-3.5 px-3.5 py-3">
      <div className="mb-2 text-[13px] font-bold text-ink">Waiting for your approval</div>
      {items.map((a) => (
        <div key={a.id} className="flex flex-wrap items-start justify-between gap-3 border-t border-divider py-2.5 first:border-t-0">
          <div className="min-w-0 flex-1 text-[13px] text-body">
            <b className="text-ink">{a.kind === "adjustment" ? `${money(a.extraPaise)} difference` : `${money(a.extraPaise)} over the limit`}</b> · {a.requestedBy} ·{" "}
            <Link href={`${base}?open=${a.expenseId}`} scroll={false}>
              {a.label}
            </Link>{" "}
            {money(a.amountPaise)} on {shortDate(a.date)}
            {a.emergency ? (
              <Badge tone="warn" className="ml-2">
                Already spent
              </Badge>
            ) : null}
            <div className="text-[12px] text-muted">
              {a.what}
              {a.department ? ` · ${a.department}` : ""}
            </div>
            <div className="mt-1 text-[12.5px] text-ink">“{a.reason}”</div>
            {a.kind === "spend" ? <BreachLines breaches={a.breaches} /> : null}
          </div>
          <Decide a={a} onDone={() => router.refresh()} />
        </div>
      ))}
    </Card>
  );
}

/** Every request ever made about one expense, inside its detail. */
export function ApprovalHistory({ items }: { items: ApprovalView[] }) {
  const router = useRouter();
  if (!items.length) return null;
  return (
    <div className="mt-4 border-t border-divider pt-3">
      <div className="mb-1.5 text-[13px] font-bold text-ink">Over the limit</div>
      {items.map((a) => (
        <div key={a.id} className="mb-2.5 text-[13px] text-body">
          <div className="flex flex-wrap items-center gap-2">
            <b className="text-ink">{a.kind === "adjustment" ? `${money(a.extraPaise)} difference` : `${money(a.extraPaise)} over`}</b>
            <Badge tone={TONE[a.status] ?? "neutral"}>{APPROVAL_STATES[a.status]}</Badge>
            {a.emergency ? <Badge tone="warn">Already spent</Badge> : null}
          </div>
          <div className="text-[12px] text-muted">
            Asked by {a.requestedBy}, {shortDate(a.requestedOn)}: “{a.reason}”. {a.routeWhy}
          </div>
          {a.kind === "spend" ? <BreachLines breaches={a.breaches} /> : null}
          {a.decidedBy ? (
            <div className="text-[12px] text-muted">
              {APPROVAL_STATES[a.status]} by {a.decidedBy}
              {a.decisionReason ? `: ${a.decisionReason}` : ""}
            </div>
          ) : null}
          {a.mayDecide ? (
            <div className="mt-1.5">
              <Decide a={a} onDone={() => router.refresh()} />
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function LimitRows({ lines, onSet, onKeep, onHistory }: { lines: LimitLine[]; onSet?: (l: LimitLine) => void; onKeep?: (l: LimitLine) => void; onHistory?: (l: LimitLine) => void }) {
  return (
    <table className="w-full border-collapse">
      <thead>
        <tr>
          <th className={th}>Department</th>
          <th className={th}>Category</th>
          <th className={th}>Limit</th>
          <th className={cx(th, num)}>Carried in</th>
          <th className={cx(th, num)}>Over earlier</th>
          <th className={cx(th, num)}>Used</th>
          <th className={cx(th, num)}>Available</th>
          <th className={cx(th, num)}>Waiting approval</th>
          {onSet ? <th className={th} /> : null}
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => {
          const m = l.month;
          return (
            <tr key={`${l.department}|${l.categoryCode}`} className="align-top hover:bg-canvas">
              <td className={td}>{l.department}</td>
              <td className={cx(td, l.categoryCode === null && "font-[650] text-ink")}>{l.category}</td>
              <td className={td}>{limitWords(l.setting, money)}</td>
              <td className={cx(td, num)}>{m?.limited && m.carryInPaise ? money(m.carryInPaise) : "—"}</td>
              <td className={cx(td, num)}>{m?.limited && m.deficitInPaise ? money(m.deficitInPaise) : "—"}</td>
              <td className={cx(td, num)}>{m ? money(m.usedPaise) : "—"}</td>
              <td className={cx(td, num, "font-[650]", m?.limited && m.availablePaise < 0 ? "text-danger" : "text-ink")}>{m?.limited ? money(m.availablePaise) : "—"}</td>
              <td className={cx(td, num)}>{l.pendingPaise ? money(l.pendingPaise) : "—"}</td>
              {onSet ? (
                <td className={cx(td, "text-right")}>
                  <button type="button" className="text-[12.5px] text-brand-deep underline" onClick={() => onSet(l)}>
                    Change
                  </button>
                  {m?.lots.length && onKeep ? (
                    <button type="button" className="ml-3 text-[12.5px] text-brand-deep underline" onClick={() => onKeep(l)}>
                      Keep longer
                    </button>
                  ) : null}
                  {onHistory ? (
                    <button type="button" className="ml-3 text-[12.5px] text-muted underline" onClick={() => onHistory(l)}>
                      History
                    </button>
                  ) : null}
                </td>
              ) : null}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** My expenses: the person's own department's limits this month, for a department head to see where it stands. */
export function DepartmentLimits({ data }: { data: { department: string; month: string; lines: LimitLine[] } | null }) {
  if (!data) return null;
  return (
    <Card className="mb-3.5 overflow-x-auto">
      <div className="px-3.5 pt-3 pb-2 text-[13px] font-bold text-ink">
        {data.department}: spending limits, {monthLabel(data.month)}
        <span className="ml-2 text-[12px] font-normal text-muted">Set by Accounts and Admin. Not the financial budget.</span>
      </div>
      <LimitRows lines={data.lines} />
    </Card>
  );
}

type Kit = { departments: string[]; categories: Array<{ code: string; name: string }>; month: string };

/**
 * ACCOUNTS → EXPENSES → LIMITS: every department's monthly allowances in one
 * month, and the setting of them. A change is a new setting from a month on;
 * the old one stays in the history.
 */
export function LimitsDesk({ base, month, lines, kit, may }: { base: string; month: string; lines: LimitLine[]; kit: Kit; may: boolean }) {
  const [editing, setEditing] = React.useState<LimitLine | "new" | null>(null);
  const [keeping, setKeeping] = React.useState<LimitLine | null>(null);
  const [history, setHistory] = React.useState<LimitLine | null>(null);
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <form action={base} className="flex items-center gap-2">
          <input type="hidden" name="tab" value="limits" />
          <input type="month" name="month" aria-label="Month" defaultValue={month} className={controlClass({ className: "h-8 w-auto" })} />
          <Button type="submit" size="sm">
            Show
          </Button>
        </form>
        {may ? (
          <Button variant="primary" onClick={() => setEditing("new")}>
            Set a limit
          </Button>
        ) : null}
      </div>
      <Callout tone="neutral">
        <span className="text-[13px] text-body">
          A limit is what a department may spend in a month without anybody&apos;s approval. Going past it, the extra goes to the person&apos;s manager, or to Accounts or an administrator. It is not the financial budget: going over a budget needs no approval.
        </span>
      </Callout>
      <Card className="overflow-x-auto">
        {lines.length ? (
          <LimitRows lines={lines} onSet={may ? (l) => setEditing(l) : undefined} onKeep={may ? (l) => setKeeping(l) : undefined} onHistory={(l) => setHistory(l)} />
        ) : (
          <div className="px-3 py-8 text-center text-[13px] text-muted">No limit is set for any department. Without one, nothing needs approving.</div>
        )}
      </Card>
      {editing ? <SetLimit key={editing === "new" ? "new" : `${editing.department}|${editing.categoryCode}`} line={editing === "new" ? null : editing} kit={kit} month={month} onClose={() => setEditing(null)} /> : null}
      {keeping ? <KeepLonger key={`${keeping.department}|${keeping.categoryCode}`} line={keeping} onClose={() => setKeeping(null)} /> : null}
      {history ? <History line={history} onClose={() => setHistory(null)} /> : null}
    </>
  );
}

function SetLimit({ line, kit, month, onClose }: { line: LimitLine | null; kit: Kit; month: string; onClose: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  const was: LimitRevision | null = line?.setting ?? null;
  const [department, setDepartment] = React.useState(line?.department ?? kit.departments[0] ?? "");
  const [category, setCategory] = React.useState(line?.categoryCode ?? "");
  const [none, setNone] = React.useState(was ? was.amountPaise === null : false);
  const [amount, setAmount] = React.useState<number | null>(was?.amountPaise ?? null);
  const [carry, setCarry] = React.useState(was?.carryForward ?? false);
  const [months, setMonths] = React.useState(String(was?.carryMonths ?? 1));
  const [from, setFrom] = React.useState(month < kit.month ? kit.month : month);
  const [reason, setReason] = React.useState("");
  const [busy, go] = React.useTransition();
  const save = () =>
    go(async () => {
      const r = await run(setLimit({ department, categoryCode: category || null, amountPaise: none ? null : amount, carryForward: !none && carry, carryMonths: Number(months) || 1, month: from, reason }));
      if (r.ok) {
        onClose();
        router.refresh();
      }
    });
  return (
    <Modal
      open
      onClose={onClose}
      width={520}
      title={line ? `Change the limit: ${line.department}, ${line.category}` : "Set a monthly limit"}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={save} disabled={busy || (!none && amount === null) || (!!line && reason.trim().length < 3)} title={line && reason.trim().length < 3 ? "Say why it changes." : undefined}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Department">
          <Select value={department} onChange={(e) => setDepartment(e.target.value)} disabled={!!line}>
            {kit.departments.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </Select>
        </Field>
        <Field label="Category">
          <Select value={category} onChange={(e) => setCategory(e.target.value)} disabled={!!line}>
            <option value="">All categories together</option>
            {kit.categories.map((c) => (
              <option key={c.code} value={c.code}>{c.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Each month">
          <PaiseInput paise={none ? null : amount} onPaise={setAmount} disabled={none} className={controlClass({ className: "h-9" })} />
        </Field>
        <Field label="From">
          <Input type="month" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <div className="sm:col-span-2">
          <Checkbox label="No limit: nothing in it needs approving" checked={none} onChange={(e) => setNone(e.target.checked)} />
        </div>
        {!none ? (
          <>
            <div className="sm:col-span-2">
              <Checkbox label="Keep what is left unused for later months" checked={carry} onChange={(e) => setCarry(e.target.checked)} />
            </div>
            {carry ? (
              <Field label="For how many months">
                <Input type="number" min={1} max={24} step={1} value={months} onChange={(e) => setMonths(e.target.value)} />
              </Field>
            ) : null}
          </>
        ) : null}
        <div className="sm:col-span-2">
          <Field label={line ? "Why it changes" : "Note"} required={!!line}>
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
        {line ? <div className="text-[12px] text-muted sm:col-span-2">Now: {limitWords(was, money)}. The old setting stays in the history; the whole of the month it starts is measured against the new one.</div> : null}
      </div>
    </Modal>
  );
}

function KeepLonger({ line, onClose }: { line: LimitLine; onClose: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  const lots = line.month?.lots ?? [];
  const [from, setFrom] = React.useState(lots[0]?.from ?? "");
  const lot = lots.find((l) => l.from === from) ?? lots[0];
  const [until, setUntil] = React.useState(lot ? addMonths(lot.expires, 1) : "");
  const [reason, setReason] = React.useState("");
  const [busy, go] = React.useTransition();
  return (
    <Modal
      open
      onClose={onClose}
      width={480}
      title={`Keep an unused amount longer: ${line.department}, ${line.category}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || reason.trim().length < 3}
            onClick={() =>
              go(async () => {
                const r = await run(extendCarry({ department: line.department, categoryCode: line.categoryCode, fromMonth: from, toMonth: until, reason }));
                if (r.ok) {
                  onClose();
                  router.refresh();
                }
              })
            }
          >
            Keep it
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3">
        <Field label="Amount left over">
          <Select value={from} onChange={(e) => setFrom(e.target.value)}>
            {lots.map((l) => (
              <option key={l.from} value={l.from}>
                {money(l.leftPaise)} from {monthLabel(l.from)}, usable to the end of {monthLabel(l.expires)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Usable to the end of">
          <Input type="month" value={until} onChange={(e) => setUntil(e.target.value)} />
        </Field>
        <Field label="Why" required>
          <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

function History({ line, onClose }: { line: LimitLine; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} width={520} title={`${line.department}, ${line.category}: every setting`} footer={<Button onClick={onClose}>Close</Button>}>
      {[...line.history].reverse().map((h) => (
        <div key={`${h.effectiveFrom}|${h.setAt}`} className="border-b border-divider py-2 text-[13px] text-body last:border-b-0">
          <b className="text-ink">From {monthLabel(h.effectiveFrom)}:</b> {limitWords(h, money)}
          <div className="text-[12px] text-muted">
            {h.by ?? "Someone"}, {shortDate(h.on)}
            {h.reason ? ` — ${h.reason}` : ""}
          </div>
        </div>
      ))}
    </Modal>
  );
}
