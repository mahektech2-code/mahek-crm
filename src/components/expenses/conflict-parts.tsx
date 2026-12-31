"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, Card, cx, Field, Select, Textarea } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { actOnConflict, draftConflictMessage, handConflict, raiseConflict, replyConflict, settleConflict, type ConflictTo } from "@/lib/actions/expense-conflicts";
import { CONFLICT_ACTIONS, CONFLICT_KINDS, type ConflictKind, type ConflictProposal } from "@/lib/engines/expense-ai";
import { clock, money, shortDate } from "@/lib/format";
import type { ConflictView } from "@/lib/services/expense-matches-service";
import { AiNote } from "./ai-note";

export type Person = { id: string; name: string };
export type Seat = "accounts" | "founder" | "person";

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2.5 text-[12.8px] text-body align-top";
const TONE: Record<string, "warn" | "danger" | "neutral"> = { amount: "warn", no_bill: "warn", unknown: "danger", twice: "danger", payee: "danger" };

const target = (v: string): ConflictTo | null => (v === "accounts" || v === "founders" || v === "enterer" ? { who: v } : v ? { who: "person", userId: v } : null);

/** Who settles it: a side, whoever entered the expense, or anybody by name. */
function WhoSelect({ value, onChange, enterer, people, label }: { value: string; onChange: (v: string) => void; enterer?: boolean; people: Person[]; label: string }) {
  return (
    <Select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose…</option>
      {enterer ? <option value="enterer">Whoever entered the expense</option> : null}
      <option value="accounts">Accounts</option>
      <option value="founders">Founders</option>
      {people.length ? (
        <optgroup label="A person">
          {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </optgroup>
      ) : null}
    </Select>
  );
}

export function RaiseConflict({ paymentKey, expenseId, title, people, start, close }: { paymentKey: string | null; expenseId: string | null; title: string; people: Person[]; start?: { kind?: ConflictKind; to?: string }; close: () => void }) {
  const router = useRouter();
  const { run, push } = useToast();
  const [kind, setKind] = React.useState<string>(start?.kind ?? (expenseId ? "" : "unknown"));
  const [to, setTo] = React.useState(start?.to ?? (expenseId ? (paymentKey ? "enterer" : "accounts") : ""));
  const [message, setMessage] = React.useState("");
  const [written, setWritten] = React.useState(false);
  const [busy, go] = React.useTransition();
  const [writing, write] = React.useTransition();
  const draft = (k: string, who: string) => {
    const t = target(who);
    if (!k || !t) return;
    write(async () => {
      const r = await draftConflictMessage({ paymentKey, expenseId, kind: k, to: t });
      if (!r.ok) return push(r.error, "error");
      setMessage(r.data.message);
      setWritten(r.data.byModel);
    });
  };
  const sendTo = target(to);
  const missing = !kind ? "Say what is wrong." : !sendTo ? "Choose who settles it." : message.trim().length < 5 ? "Write what they should look at." : undefined;
  return (
    <Modal
      open
      onClose={close}
      width={560}
      title="Raise a conflict"
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || writing || !!missing}
            title={missing}
            onClick={() =>
              go(async () => {
                if (!sendTo) return;
                const r = await run(raiseConflict({ paymentKey, expenseId, kind, to: sendTo, message }));
                if (!r.ok) return;
                close();
                router.refresh();
              })
            }
          >
            {busy ? "Sending…" : "Send"}
          </Button>
        </>
      }
    >
      <p className="mt-0 mb-3 text-[13px] text-body">{title}</p>
      <div className="grid grid-cols-1 gap-3.5">
        <Field label="What is wrong" required>
          <Select value={kind} onChange={(e) => (setKind(e.target.value), !message.trim() && draft(e.target.value, to))}>
            <option value="">Choose…</option>
            {Object.entries(CONFLICT_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Select>
        </Field>
        <Field label="Who settles it" required>
          <WhoSelect label="Who settles it" value={to} onChange={(v) => (setTo(v), !message.trim() && draft(kind, v))} enterer={!!expenseId} people={people} />
        </Field>
        <Field label="Message" required>
          <Textarea rows={4} maxLength={2000} value={message} onChange={(e) => setMessage(e.target.value)} placeholder={writing ? "Writing…" : undefined} className={written ? "border-ai-line bg-ai-soft/40" : undefined} />
        </Field>
        <div className="flex items-center gap-2 text-[12.5px] text-muted">
          <Button size="sm" disabled={writing || !kind || !sendTo} title={!kind || !sendTo ? "Choose what is wrong and who settles it first." : undefined} onClick={() => draft(kind, to)}>
            {writing ? "Writing…" : message ? "Write it again" : "Write it for me"}
          </Button>
          {written ? <span className="text-ai">Written by AI. Change anything before sending.</span> : null}
        </div>
      </div>
    </Modal>
  );
}

/** One conflict: what was said, what AI thinks, and the ways out this person has. */
export function ConflictPanel({ c, seat, viewerId, people }: { c: ConflictView; seat: Seat; viewerId: string; people: Person[] }) {
  const router = useRouter();
  const { run } = useToast();
  const [text, setText] = React.useState("");
  const [handing, setHanding] = React.useState(false);
  const [to, setTo] = React.useState("");
  const [busy, go] = React.useTransition();
  const open = c.status === "open";
  const proposal = c.proposal as ConflictProposal | null;
  const founders = c.withWho === "founders";
  const acts = open && seat === "accounts" && !founders;
  const settles = open && (seat === "founder" || acts || (c.raisedById === viewerId && !founders));
  const act = (p: () => Promise<{ ok: boolean; message?: string; error?: string }>) =>
    go(async () => {
      if (!(await run(p())).ok) return;
      setText("");
      setHanding(false);
      setTo("");
      router.refresh();
    });
  const said = text.trim();
  const both = !!c.paymentKey && !!c.expenseId;
  /* AI's choice leads; the rest follow it in the same order every time. */
  const ways = (["match", "difference", "correct", "tally"] as const)
    .filter((a) => (a === "match" || a === "difference" ? both : a === "correct" ? !!c.expenseId : !!c.paymentKey))
    .sort((a, b) => Number(b === proposal?.action) - Number(a === proposal?.action));
  const needs = { match: 0, difference: 5, correct: 3, tally: 5 };
  /* What somebody else last said is reason enough for a difference: Accounts add nothing by typing it again. */
  const answer = c.thread.filter((m) => m.kind === "message" && m.byId !== viewerId).at(-1);
  const reasonFor = (a: (typeof ways)[number]) => said || (a === "difference" && answer ? `${answer.by ?? "Somebody"}: ${answer.body}`.slice(0, 280) : "");
  const sendTo = target(to);
  return (
    <Card className="min-w-0">
      <div className="border-b border-divider px-4 py-3">
        <h2 className="m-0 text-[15px] font-bold break-words text-ink">{c.kindLabel}: {money(c.amountPaise)}</h2>
        <div className="text-[12.5px] break-words text-muted">{[c.title, c.expenseNo].filter(Boolean).join(" · ")}</div>
      </div>
      <div className="px-4 py-3.5">
        {c.thread.map((m) =>
          m.kind === "event" ? (
            <p key={m.id} className="my-2 text-[12px] text-muted">{m.body}{m.by ? `, ${m.by}` : ""}, {shortDate(m.at)}</p>
          ) : (
            <div key={m.id} className="mb-3">
              <b className="text-[13px] text-ink">{m.by ?? "Somebody"}</b> <span className="text-[12px] text-muted">{shortDate(m.at)}, {clock(m.at)}</span>
              <p className="m-0 text-[13px] break-words whitespace-pre-wrap text-body">{m.body}</p>
            </div>
          ),
        )}
        {open ? (
          <>
            {proposal && seat !== "person" ? (
              <AiNote className="mb-3">
                <b>{CONFLICT_ACTIONS[proposal.action]}.</b> {proposal.text}
              </AiNote>
            ) : null}
            <Textarea rows={2} aria-label="Reply or reason" value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} placeholder={seat === "person" ? "Write your answer" : "Reply, or the reason for what you press below"} />
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant={seat === "person" ? "primary" : "secondary"} disabled={busy || said.length < 2} title={said.length < 2 ? "Write a reply first." : undefined} onClick={() => act(() => replyConflict(c.id, said))}>Send reply</Button>
              {seat !== "person" ? <Button disabled={busy} onClick={() => setHanding((v) => !v)}>Hand it to somebody</Button> : null}
              {settles ? <Button disabled={busy || said.length < 3} title={said.length < 3 ? "Write how it was settled first." : undefined} onClick={() => act(() => settleConflict(c.id, said))}>Mark settled</Button> : null}
            </div>
            {handing ? (
              <div className="mt-2.5 flex items-end gap-2 rounded-control bg-canvas p-2.5">
                <div className="min-w-0 flex-1"><WhoSelect label="Hand it to" value={to} onChange={setTo} enterer={!!c.expenseId} people={people} /></div>
                <Button variant="primary" disabled={busy || !sendTo} title={sendTo ? undefined : "Choose who it goes to."} onClick={() => sendTo && act(() => handConflict(c.id, sendTo, said))}>Hand over</Button>
              </div>
            ) : null}
            {acts && ways.length ? (
              <div className="mt-3 flex flex-col gap-2 border-t border-divider pt-3">
                {ways.map((a) => (
                  <Button key={a} variant={a === proposal?.action ? "primary" : "secondary"} disabled={busy || reasonFor(a).length < needs[a]} title={reasonFor(a).length < needs[a] ? "Write the reason in the box above first." : undefined} onClick={() => act(() => actOnConflict(c.id, a, reasonFor(a)))}>
                    {CONFLICT_ACTIONS[a]}
                  </Button>
                ))}
              </div>
            ) : open && seat === "accounts" && founders ? <p className="mt-3 mb-0 text-[12.5px] text-muted">It is with the founders. They settle it.</p> : null}
          </>
        ) : (
          <p className="m-0 text-[13px] text-success">Settled by {c.settledBy ?? "somebody"}{c.settledAt ? `, ${shortDate(c.settledAt)}` : ""}</p>
        )}
      </div>
    </Card>
  );
}

const waited = (since: Date | string, nowMs: number) => {
  const d = Math.floor((nowMs - new Date(since).getTime()) / 86_400_000);
  return d < 1 ? "Today" : `${d} day${d === 1 ? "" : "s"}`;
};

/** Accounts → Conflicts. */
export function ConflictsDesk({ rows, picked, viewerId, people, escalateDays, nowMs }: { rows: ConflictView[]; picked: string | null; viewerId: string; people: Person[]; escalateDays: number; nowMs: number }) {
  const [id, setId] = React.useState(picked);
  const [settled, setSettled] = React.useState(rows.find((r) => r.id === picked)?.status === "settled");
  const open = rows.filter((r) => r.status === "open");
  const shown = settled ? rows.filter((r) => r.status === "settled") : open;
  const c = shown.find((r) => r.id === id) ?? shown[0];
  return (
    <>
      <div className="mb-3 flex gap-1.5">
        {[false, true].map((s) => (
          <button key={String(s)} type="button" aria-pressed={settled === s} onClick={() => setSettled(s)} className={cx("rounded-full border px-3 py-1 text-[12.5px]", settled === s ? "border-brand bg-brand-soft font-semibold text-brand-deep" : "border-line bg-surface text-body")}>
            {s ? "Settled" : "Open"} · {s ? rows.length - open.length : open.length}
          </button>
        ))}
      </div>
      {c ? (
        <div className="grid grid-cols-1 items-start gap-3.5 lg:grid-cols-[8fr_5fr]">
          <Card className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead><tr><th className={th}>What</th><th className={cx(th, "text-right")}>Amount</th><th className={th}>What is wrong</th><th className={th}>With</th><th className={th}>Waiting</th></tr></thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id} className={r.id === c.id ? "bg-brand-soft" : "hover:bg-canvas"}>
                    <td className={cx(td, "max-w-[300px]")}>
                      <button type="button" aria-pressed={r.id === c.id} onClick={() => setId(r.id)} className="text-left font-[650] break-words text-ink hover:text-brand-deep">{r.title}</button>
                      {r.expenseNo && r.paymentKey ? <div className="text-[12px] text-muted">and {r.expenseNo}</div> : null}
                    </td>
                    <td className={cx(td, "text-right font-[650] whitespace-nowrap text-ink tabular-nums")}>{money(r.amountPaise)}</td>
                    <td className={td}><Badge tone={TONE[r.kind] ?? "neutral"}>{r.kindLabel}</Badge></td>
                    <td className={td}>{settled ? "" : r.withLabel}</td>
                    <td className={cx(td, "whitespace-nowrap")}>{settled ? `Settled ${r.settledAt ? shortDate(r.settledAt) : ""}` : waited(r.withSince, nowMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!settled && escalateDays > 0 ? <div className="px-3 py-2.5 text-[12px] text-muted">A conflict not settled in {escalateDays} day{escalateDays === 1 ? "" : "s"} goes to the founders.</div> : null}
          </Card>
          <ConflictPanel key={c.id} c={c} seat="accounts" viewerId={viewerId} people={people} />
        </div>
      ) : (
        <Card className="px-4 py-10 text-center text-[13px] text-muted">{settled ? "Nothing has been settled yet." : "No open conflicts."}</Card>
      )}
    </>
  );
}

/** My expenses: conflicts waiting on this person, and the ones they raised. */
export function MyConflicts({ rows, viewerId }: { rows: ConflictView[]; viewerId: string }) {
  if (!rows.length) return null;
  const mine = rows.filter((c) => c.withWho === "person" && c.assigneeId === viewerId);
  const raised = rows.filter((c) => !mine.includes(c));
  return (
    <section className="mb-3.5">
      {mine.length ? <h2 className="mt-0 mb-2 text-[15px] font-bold text-ink">Waiting for your answer</h2> : null}
      <div className="flex flex-col gap-3">{mine.map((c) => <ConflictPanel key={c.id} c={c} seat="person" viewerId={viewerId} people={[]} />)}</div>
      {raised.length ? (
        <details className="mt-2 text-[13px] text-body">
          <summary className="cursor-pointer">Conflicts you raised · {raised.length}</summary>
          <div className="mt-2 flex flex-col gap-3">{raised.map((c) => <ConflictPanel key={c.id} c={c} seat="person" viewerId={viewerId} people={[]} />)}</div>
        </details>
      ) : null}
    </section>
  );
}
