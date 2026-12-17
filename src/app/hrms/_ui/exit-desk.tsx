import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { fd, inr } from "@/lib/erp/ui";
import type { HrmsContext } from "@/lib/hrms/access";
import { hrmsLink } from "@/lib/hrms/registry";
import { exitDesk, type CheckItem, type ExitOpen } from "@/lib/hrms/services/exit-desk";
import type { FnfLine } from "@/lib/hrms/engines/exit";
import { DeskAction, DeskForm } from "./advances-actions";
import { DownloadStatement, type StatementDoc } from "./exit-download";

/* ---------------------------------------------------------------------------
 * EXITS & FULL AND FINAL (Dec 2026 canvas, "Exit") — People → Exits. The
 * exits under way as cards, the opened one's settlement statement (pay,
 * recover, and the bracketed lines SHOWN but never deducted), its net, where
 * it pays, and its checklist. HR prepares, management approves, accounts
 * pays — three people; every button is the Exits module's own action.
 * ------------------------------------------------------------------------- */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const bare = (p: number) => (inr(p) || "0").replace("₹", "");
const CARD = "rounded-[8px] border border-line bg-surface";
const TONE = { brand: "text-brand", info: "text-info", warn: "text-warn-ink", success: "text-success", muted: "text-muted" } as const;

function Check({ state }: { state: CheckItem["state"] }) {
  const cls = state === "done" ? "text-success" : state === "warn" ? "text-warn" : "text-line-strong";
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" className={cx("mt-px flex-none", cls)}>
      <circle cx="12" cy="12" r="9" />
      {state === "done" ? <path d="M8 12l3 3 5-6" /> : state === "warn" ? <path d="M12 7v6M12 16v.5" /> : null}
    </svg>
  );
}

function Table({ head, lines, total, totalLabel }: { head: string; lines: FnfLine[]; total: number; totalLabel: string }) {
  return (
    <table className="w-full border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
      <thead>
        <tr className="bg-ink text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase">
          <th scope="col" className="w-[64%] px-3 py-2.5">
            {head}
          </th>
          <th scope="col" className="w-[36%] px-3 py-2.5 text-right">
            ₹
          </th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => {
          const shown = l.kind === "shown";
          return (
            <tr key={l.key}>
              <td className="border-b border-divider px-3 py-2.5 text-body">
                {l.label}
                {l.key === "notice" && l.paise > 0 ? (
                  <div className="mt-[3px]">
                    <span className="inline-flex h-[18px] items-center rounded-[5px] bg-warn-soft px-2 text-[11px] font-semibold text-warn-ink">{l.note ?? "Not deducted"}</span>
                  </div>
                ) : l.note && l.key !== "notice" ? (
                  <div className="text-[12px] text-muted">{l.note}</div>
                ) : null}
              </td>
              <td className={cx("border-b border-divider px-3 py-2.5 text-right font-mono", shown ? "text-muted" : "text-body")}>
                {l.paise <= 0 ? "—" : shown ? `(${bare(l.paise)})` : bare(l.paise)}
              </td>
            </tr>
          );
        })}
      </tbody>
      <tfoot>
        <tr>
          <td className="border-t border-line-strong bg-canvas px-3 py-2.5 font-bold text-ink">{totalLabel}</td>
          <td className="border-t border-line-strong bg-canvas px-3 py-2.5 text-right font-mono font-bold text-ink">{bare(total)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function statementDoc(o: ExitOpen): StatementDoc {
  const lines = o.lines ?? [];
  const t = o.totals!;
  return {
    file: `${o.exitNo}-full-and-final.html`,
    title: `Full and final settlement · ${o.name} · ${o.code}`,
    head: [
      `${o.exitNo} · draft ${o.draftNo}`,
      `${o.kind} · notice ${fd(o.noticeOn)} · last working day ${fd(o.lastDay)}${o.noticeDays != null ? ` · served ${o.served} of ${o.noticeDays} notice days` : ""}`,
      `Pays: ${o.pays.when} · ${o.pays.how}`,
    ],
    pay: lines.filter((l) => l.kind === "pay" && l.paise > 0).map((l) => [l.note ? `${l.label} (${l.note})` : l.label, bare(l.paise)]),
    payTotal: bare(t.payablePaise),
    recover: lines
      .filter((l) => l.kind !== "pay" && (l.paise > 0 || l.key === "training"))
      .map((l) => [`${l.label}${l.note ? ` (${l.note})` : ""}`, l.paise <= 0 ? "—" : l.kind === "shown" ? `(${bare(l.paise)})` : bare(l.paise), l.kind === "shown"]),
    recoverTotal: bare(t.recoveredPaise),
    net: money(t.netPaise),
    foot: [
      "Amounts in brackets are shown, not deducted. Each needs its own basis — a signed policy, evidence and authorisation — before it can move into the total.",
      "Statutory documents are never held back for money owed.",
    ],
  };
}

export async function ExitDeskView({ ctx, sp }: { ctx: HrmsContext; sp: Record<string, string | undefined> }) {
  const d = await exitDesk(ctx, sp);
  const o = d.open;
  const pay = o?.lines?.filter((l) => l.kind === "pay") ?? [];
  const rec = o?.lines?.filter((l) => l.kind !== "pay" && (l.paise > 0 || l.key === "training" || l.key === "advance")) ?? [];
  const done = o ? o.checklist.filter((c) => c.state === "done").length : 0;
  const act = (id: string, extra: { label?: string; main?: boolean; link?: boolean } = {}) =>
    o ? <DeskAction screen="exits" recordId={o.id} actions={o.actions} id={id} {...extra} /> : null;

  return (
    <div className="flex flex-col gap-[18px]">
      <div className="flex flex-wrap items-center justify-end gap-2">{d.newForm ? <DeskForm form={d.newForm} label="Record a resignation" main /> : null}</div>

      <div className="flex flex-wrap gap-2.5">
        {d.cards.map((c) => (
          <Link
            key={c.id}
            href={hrmsLink("exits", { open: c.id, past: d.past ? "1" : null })}
            className={cx(
              "min-w-[240px] flex-1 rounded-[8px] border bg-surface px-3.5 py-3 text-body no-underline hover:no-underline",
              o?.id === c.id ? "border-brand ring-2 ring-brand-soft" : "border-line hover:border-line-strong",
            )}
          >
            <div className="text-[13.5px] font-semibold text-ink">{c.name}</div>
            <div className="text-[12px] text-muted">
              {c.line} · <span className={cx("font-semibold", TONE[c.stage.tone])}>{c.stage.label}</span>
            </div>
          </Link>
        ))}
        <Link
          href={d.past ? hrmsLink("exits") : hrmsLink("exits", { past: "1" })}
          className="min-w-[240px] flex-1 rounded-[8px] border border-line bg-surface px-3.5 py-3 text-body no-underline hover:border-line-strong hover:no-underline"
        >
          <div className="text-[13.5px] font-semibold text-ink">{d.past ? "Back to exits under way" : `Settled this year · ${d.settledYear.count}`}</div>
          <div className="text-[12px] text-muted">
            {d.settledYear.open ? `${d.settledYear.open} with an open undertaking · ${money(d.settledYear.duePaise)} due` : "No undertaking open"}
          </div>
        </Link>
      </div>

      {!o ? (
        <div className={cx(CARD, "px-4 py-3 text-[13px] text-muted")}>{d.past ? "No settled or cancelled exits yet." : "Nobody is leaving."}</div>
      ) : (
        <div className="flex flex-wrap items-start gap-[18px]">
          <section className={cx(CARD, "min-w-0 flex-[3_1_560px] p-[18px]")}>
            <div className="flex flex-wrap justify-between gap-3">
              <div>
                <div className="text-[12px] text-muted">
                  Settlement statement{o.lines ? ` · draft ${o.draftNo}` : " · not prepared yet"}
                  {o.status !== "Notice" ? ` · ${o.status.toLowerCase()}` : ""}
                </div>
                <h2 className="mt-0.5 text-[18px] font-semibold text-ink">
                  {o.name} · {o.code}
                </h2>
                <div className="mt-0.5 text-[13px] text-muted">
                  {o.kind} {fd(o.noticeOn)} · LWD {fd(o.lastDay)}
                  {o.noticeDays != null ? ` · served ${Math.min(o.served, o.noticeDays)} of ${o.noticeDays} notice days` : ""}
                  {o.grossPaise ? ` · gross ${money(o.grossPaise)}` : ""}
                </div>
              </div>
              <div className="text-right">
                <div className="text-[12px] text-muted">{o.status === "Settled" ? "Paid" : "Pays on"}</div>
                <div className="text-[15px] font-semibold text-ink">
                  {o.pays.when.replace(/^Paid /, "")} · {o.pays.how}
                </div>
                {o.status === "Notice" ? act("payEarlier", { label: "Pay earlier (needs Management)", link: true }) : null}
              </div>
            </div>

            {o.sentBackRemark ? <div className="mt-3 rounded-[7px] bg-warn-soft px-3 py-2 text-[13px] text-warn-ink">Sent back to HR: {o.sentBackRemark}</div> : null}

            {o.lines && o.totals ? (
              <>
                <div className="mt-4 flex flex-wrap gap-4">
                  <div className="min-w-0 flex-[1_1_300px]">
                    <Table head={`Payable to ${o.name.split(/\s+/)[0]}`} lines={pay} total={o.totals.payablePaise} totalLabel="Total payable" />
                  </div>
                  <div className="min-w-0 flex-[1_1_300px]">
                    <Table head="Recovered from it" lines={rec} total={o.totals.recoveredPaise} totalLabel="Total recovered" />
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-stretch gap-3">
                  <div className="flex-[1_1_220px] rounded-[8px] bg-ink px-4 py-3.5">
                    <div className="text-[12px] text-white/70">Net to pay</div>
                    <div className="mt-0.5 font-mono text-[26px] font-semibold text-white">{money(o.totals.netPaise)}</div>
                    <div className="text-[12px] text-white/70">
                      {o.shortfallPaise
                        ? o.undertaking
                          ? `Shortfall ${money(o.shortfallPaise)} — undertaking, ${money(o.undertaking.leftPaise)} due by ${fd(o.undertaking.dueOn)}`
                          : `Shortfall ${money(o.shortfallPaise)} — not asked of them unless they sign an undertaking`
                        : "Shortfall: none — no undertaking needed"}
                    </div>
                  </div>
                  <div className="flex-[2_1_320px] rounded-[8px] border border-divider bg-canvas px-4 py-3.5 text-[13px] leading-5 text-body">
                    Amounts in brackets are <b className="text-ink">shown, not deducted</b>. Each needs its own basis — a signed policy, evidence and authorisation — before it can move into the total. If recoveries
                    ever exceed what is payable, the gap becomes a written undertaking with due dates, tracked here.
                  </div>
                </div>
              </>
            ) : (
              <div className="mt-4 rounded-[8px] border border-divider bg-canvas px-4 py-3.5 text-[13px] text-body">
                HR prepares the statement: what is payable, what is recovered, and what is only shown. Unserved notice and training cost are shown, never deducted.
              </div>
            )}

            <div className="mt-4 flex flex-wrap gap-2">
              {o.lines && o.totals ? <DownloadStatement doc={statementDoc(o)} /> : null}
              {act("statement")}
              {act("sendBack")}
              {act("approve", { main: true })}
              {act("settle", { main: true })}
              {act("received")}
              {act("cancel")}
            </div>
          </section>

          <section className={cx(CARD, "min-w-0 flex-[2_1_340px] p-[18px]")}>
            <div className="flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-ink">Exit checklist</h2>
              <span className="text-[12px] text-muted">
                {done} of {o.checklist.length}
              </span>
            </div>
            <div className="mt-2">
              {o.checklist.map((c, i) => (
                <div key={c.key} className={cx("grid grid-cols-[20px_1fr_auto] items-start gap-2.5 py-[9px] text-[13px]", i < o.checklist.length - 1 && "border-b border-divider")}>
                  <Check state={c.state} />
                  <span className="text-ink">
                    {c.label}
                    {c.sub ? <div className="text-[12px] text-muted">{c.sub}</div> : null}
                  </span>
                  {c.act && o.actions.some((a) => a.id === c.act) ? (
                    act(c.act, { label: c.act === "damage" ? "Decide" : c.act === "signOff" ? "Switch off" : c.act === "acknowledge" ? "Record" : c.act === "statement" ? "Prepare" : "Tick", link: true })
                  ) : (
                    <span className="text-[12px] text-muted">{c.when}</span>
                  )}
                </div>
              ))}
            </div>
            <div className="mt-3 rounded-[8px] bg-info-soft p-3 text-[12.5px] leading-[18px] text-info">
              {o.letterOn ? <b>Experience letter issued {fd(o.letterOn)}.</b> : <b>Experience letter not recorded yet.</b>} Statutory documents are never held back for money owed.
              {!o.letterOn ? <div className="mt-1.5">{act("letter", { label: "Record it", link: true })}</div> : null}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
