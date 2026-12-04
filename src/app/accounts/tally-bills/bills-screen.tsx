"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { money, shortDate, stamp } from "@/lib/format";
import { waitedText } from "@/lib/erp/engines/bill-request";
import { confirmBillAction, sendBackBillAction, startBillAction } from "@/lib/actions/bill-requests";
import type { BillToMake, BillsToMake } from "@/lib/services/bill-request-service";

/* ---------------------------------------------------------------------------
 * Bills to make in Tally — the screen. Start says "I am making it", so two
 * people never make one bill; Confirm bill takes the Tally invoice number,
 * date and PDF; Send back returns it to the factory with a reason. Found
 * means MahekOne's last read of Tally already holds a bill that is plainly
 * this one, and fills the number in.
 * ------------------------------------------------------------------------- */

type Chip = "all" | "toMake" | "making" | "found";

const th = "border-b border-line px-3 py-2.5 text-left text-[11px] font-medium tracking-[0.04em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-3 align-top text-[13px]";

const TONE_TEXT = { ok: "text-muted", warn: "text-warn-ink", late: "text-danger" } as const;

/** The order in the ERP, for somebody who holds it. */
const orderHref = (orderNo: number) => `/erp/orders?view=billRequested&q=${orderNo}`;

export function BillsScreen({ data, me, erp, today }: { data: BillsToMake; me: string; erp: boolean; today: string }) {
  const router = useRouter();
  const { run } = useToast();
  const [chip, setChip] = React.useState<Chip>("all");
  const [q, setQ] = React.useState("");
  const [confirming, setConfirming] = React.useState<string[] | null>(null);
  const [sending, setSending] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);

  const rows = data.rows;
  const byId = new Map(rows.map((r) => [r.requestId, r]));
  const toMake = rows.filter((r) => r.status === "requested");
  const making = rows.filter((r) => r.status === "in_progress");
  const found = rows.filter((r) => r.found);
  const oldest = rows[0] ?? null;
  const needle = q.trim().toLowerCase();
  const shown = rows.filter(
    (r) =>
      (chip === "all" || (chip === "toMake" && r.status === "requested") || (chip === "making" && r.status === "in_progress") || (chip === "found" && !!r.found)) &&
      (!needle || r.billingName.toLowerCase().includes(needle) || String(r.orderNo).includes(needle)),
  );

  async function start(ids: string[]) {
    setBusy(ids.join(","));
    try {
      if ((await run(startBillAction(ids))).ok) router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="mx-auto w-full max-w-(--container-measure) px-6 pt-6 pb-10" aria-labelledby="bills-to-make">
      <h1 id="bills-to-make" className="mb-1 text-2xl font-semibold text-ink">
        Bills to make in Tally
      </h1>
      <p className="mb-4 text-[13px] text-muted">
        Orders the factory has asked to be billed. Press Start, make the bill in Tally, then Confirm it here with the invoice number. Until you confirm it the order is not billed.
      </p>

      <div className="mb-4 grid grid-cols-2 overflow-hidden rounded-card border border-line bg-surface sm:grid-cols-4">
        <Figure label="To make" value={String(toMake.length)} sub={toMake.length ? "nobody has started" : "nothing waiting"} />
        <Figure label="Being made" value={String(making.length)} sub={making.filter((r) => r.startedById === me).length ? `${making.filter((r) => r.startedById === me).length} by you` : "in Tally now"} />
        <Figure
          label="Oldest waiting"
          value={oldest ? oldest.waited : "—"}
          sub={oldest ? `order ${oldest.orderNo} · ${oldest.billingName}` : "none"}
          tone={oldest?.tone}
        />
        <Figure label="Found in Tally" value={String(found.length)} sub={data.tallyReadAt ? `Tally read ${stamp(data.tallyReadAt)}` : "Tally not read yet"} />
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(
          [
            ["all", `All · ${rows.length}`],
            ["toMake", `To make · ${toMake.length}`],
            ["making", `Being made · ${making.length}`],
            ["found", `Found in Tally · ${found.length}`],
          ] as [Chip, string][]
        ).map(([k, l]) => (
          <button
            key={k}
            type="button"
            onClick={() => setChip(k)}
            className={cx("h-8 cursor-pointer rounded-full border px-3.5 text-[13px]", chip === k ? "border-ink bg-ink text-white" : "border-line-strong bg-surface text-body hover:bg-canvas")}
          >
            {l}
          </button>
        ))}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search customer or order"
          aria-label="Search customer or order"
          className="ml-1 h-8 w-64 rounded-control border border-line-strong bg-surface px-3 text-[13px]"
        />
      </div>

      <div className="overflow-x-auto rounded-card border border-line bg-surface">
        <table className="w-full min-w-[980px] border-collapse">
          <thead>
            <tr>
              <th className={th}>Order</th>
              <th className={th}>Customer</th>
              <th className={cx(th, "text-right")}>Lines</th>
              <th className={cx(th, "text-right")}>Bill total</th>
              <th className={th}>Asked</th>
              <th className={th}>In Tally</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-[13px] text-muted">
                  {rows.length ? "Nothing matches that." : "No bill is waiting. The factory's requests appear here the moment they are made."}
                </td>
              </tr>
            ) : (
              shown.map((r) => {
                const mine = r.status === "in_progress" && r.startedById === me;
                const theirs = r.status === "in_progress" && !mine;
                const together = r.together.filter((id) => byId.has(id));
                return (
                  <tr key={r.requestId} className={cx(theirs && "bg-canvas/60")}>
                    <td className={cx(td, "font-semibold")}>
                      {erp ? (
                        <Link href={orderHref(r.orderNo)} className="text-ink hover:text-brand" title="Open the order in the ERP">
                          {r.orderNo}
                        </Link>
                      ) : (
                        r.orderNo
                      )}
                    </td>
                    <td className={td}>
                      <Link href={`/accounts/ledger?customer=${r.billingId}`} className="font-medium text-ink hover:text-brand" title="The customer's account">
                        {r.billingName}
                      </Link>
                      <div className="text-muted">{[r.city, r.transporter, r.dispatchOn ? `dispatch ${r.dispatchOn === today ? "today" : shortDate(r.dispatchOn)}` : null].filter(Boolean).join(" · ")}</div>
                      {r.note ? <div className="mt-0.5 text-body">“{r.note}”</div> : null}
                      {together.length ? <div className="mt-0.5 text-brand">Same customer, same day: order{together.length === 1 ? "" : "s"} {together.map((id) => byId.get(id)!.orderNo).join(", ")} can go on one bill</div> : null}
                      {r.blockers.length ? <div className="mt-0.5 text-danger">Changed since it was asked: needs {r.blockers.join("; ")}. Send it back.</div> : null}
                    </td>
                    <td className={cx(td, "text-right tabular-nums")}>{r.lines.length}</td>
                    <td className={cx(td, "text-right font-medium tabular-nums")}>{money(r.totalPaise)}</td>
                    <td className={td}>
                      <div>{stamp(r.requestedAt)}</div>
                      <div className={TONE_TEXT[r.tone]}>
                        {r.requestedBy ?? "—"} · waiting {waitedText(r.waitedMinutes)}
                      </div>
                    </td>
                    <td className={td}>
                      {r.found ? (
                        <Pill tone="success">Found: {r.found.number}</Pill>
                      ) : mine ? (
                        <Pill tone="brand">You are making it</Pill>
                      ) : theirs ? (
                        <Pill tone="brand">{r.startedBy ?? "Somebody"} is making it</Pill>
                      ) : (
                        <Pill tone="muted">Not in Tally yet</Pill>
                      )}
                      <div className="mt-1 text-muted">{r.found ? "same customer and total" : r.startedAt ? `since ${stamp(r.startedAt)}` : ""}</div>
                    </td>
                    <td className={cx(td, "text-right whitespace-nowrap")}>
                      {theirs ? (
                        <span className="text-[12.5px] text-muted" title="Only the person making it confirms or sends it back">
                          {r.startedBy ?? "Somebody else"} has it
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          {r.status === "requested" && !r.found ? (
                            <Button size="sm" disabled={busy != null} onClick={() => start([r.requestId])} title="Tell everyone you are making this bill in Tally">
                              Start
                            </Button>
                          ) : null}
                          {together.length && r.status === "requested" ? (
                            <Button size="sm" disabled={busy != null} onClick={() => setConfirming([r.requestId, ...together])} title="Make one Tally bill for these orders">
                              Bill together
                            </Button>
                          ) : null}
                          {mine || r.found ? (
                            <Button size="sm" variant="success" onClick={() => setConfirming([r.requestId])}>
                              Confirm bill
                            </Button>
                          ) : null}
                          {mine || r.status === "requested" ? (
                            <Button size="sm" variant="dangerOutline" onClick={() => setSending([r.requestId])} title="Something is wrong with the order: return it to the factory with a reason">
                              Send back
                            </Button>
                          ) : null}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
        <p className="px-4 py-3 text-[12.5px] text-muted">
          <b className="text-body">Start</b> tells everyone you are making it, so two people never make the same bill. <b className="text-body">Found</b> means MahekOne already sees this bill in Tally: check it and confirm. Use{" "}
          <b className="text-body">Send back</b> if something is wrong (rate, customer, GST) and say why. A request turns amber after {waitedText(data.amberMinutes)} and red after {waitedText(Math.max(data.redMinutes, data.amberMinutes))}.
        </p>
      </div>

      {confirming ? (
        <ConfirmDialog
          key={confirming.join(",")}
          rows={confirming.map((id) => byId.get(id)).filter((r): r is BillToMake => !!r)}
          today={today}
          onClose={() => setConfirming(null)}
          onSendBack={() => {
            setSending(confirming);
            setConfirming(null);
          }}
          onDone={() => {
            setConfirming(null);
            router.refresh();
          }}
        />
      ) : null}
      {sending ? (
        <SendBackDialog
          key={sending.join(",")}
          rows={sending.map((id) => byId.get(id)).filter((r): r is BillToMake => !!r)}
          onClose={() => setSending(null)}
          onDone={() => {
            setSending(null);
            router.refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function Figure({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "ok" | "warn" | "late" }) {
  return (
    <div className="border-r border-b border-line px-4 py-3 last:border-r-0 sm:border-b-0">
      <div className="text-[12px] text-muted">{label}</div>
      <div className={cx("mt-0.5 text-2xl font-semibold tabular-nums", tone === "late" ? "text-danger" : tone === "warn" ? "text-warn-ink" : "text-ink")}>{value}</div>
      <div className="truncate text-[12px] text-muted">{sub}</div>
    </div>
  );
}

function Pill({ tone, children }: { tone: "success" | "brand" | "muted"; children: React.ReactNode }) {
  const c = tone === "success" ? "bg-success-soft text-success" : tone === "brand" ? "bg-brand-soft text-brand-hover" : "bg-canvas text-muted";
  return <span className={cx("inline-block rounded-full px-2.5 py-0.5 text-[12.5px] font-medium", c)}>{children}</span>;
}

function ConfirmDialog({ rows, today, onClose, onSendBack, onDone }: { rows: BillToMake[]; today: string; onClose: () => void; onSendBack: () => void; onDone: () => void }) {
  const { run } = useToast();
  const first = rows[0];
  const found = rows.length === 1 ? first?.found : null;
  const [invoiceNo, setInvoiceNo] = React.useState(found?.number ?? "");
  const [invoiceDate, setInvoiceDate] = React.useState(found?.date ?? today);
  const [file, setFile] = React.useState<{ id: string; name: string } | null>(null);
  const [uploading, setUploading] = React.useState(false);
  const [upErr, setUpErr] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  if (!first) return null;
  const total = rows.reduce((s, r) => s + r.totalPaise, 0);
  const nos = rows.map((r) => r.orderNo).join(" + ");

  async function upload(f: File | undefined) {
    if (!f) return;
    setUploading(true);
    setUpErr("");
    try {
      const body = new FormData();
      body.set("file", f);
      const res = await fetch("/api/accounts/invoice-files", { method: "POST", body });
      const j = (await res.json()) as { id?: string; error?: string };
      if (!res.ok || !j.id) throw new Error(j.error || "Upload failed");
      setFile({ id: j.id, name: f.name });
    } catch (e) {
      setUpErr(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const ok = await run(confirmBillAction(rows.map((r) => r.requestId), { invoiceNo, invoiceDate, invoiceFile: file?.id ?? null }));
      if (ok.ok) onDone();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      width={760}
      title={`Confirm the Tally bill · order${rows.length === 1 ? "" : "s"} ${nos} · ${first.billingName}`}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button variant="dangerOutline" onClick={onSendBack} disabled={saving}>
            Send back to factory…
          </Button>
          <span className="inline-flex gap-2">
            <Button onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button variant="success" onClick={save} disabled={saving || uploading || !invoiceNo.trim() || !invoiceDate}>
              {saving ? "Confirming…" : "Confirm bill"}
            </Button>
          </span>
        </div>
      }
    >
      <p className="mb-3 text-[13px] text-muted">
        Asked by {[...new Set(rows.map((r) => r.requestedBy ?? "the factory"))].join(", ")} · {stamp(first.requestedAt)}
        {rows.map((r) => r.note).filter(Boolean).length ? ` · “${rows.map((r) => r.note).filter(Boolean).join("; ")}”` : ""}
      </p>
      <div className="overflow-hidden rounded-card border border-line">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr className="bg-ink text-left text-[12px] text-white">
              <th className="px-3 py-2 font-medium">What to bill in Tally</th>
              <th className="px-3 py-2 text-right font-medium">Cans</th>
              <th className="px-3 py-2 text-right font-medium">Rate</th>
              <th className="px-3 py-2 text-right font-medium">Disc.</th>
              <th className="px-3 py-2 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) =>
              r.lines.map((l, i) => (
                <tr key={`${r.requestId}-${i}`} className="border-t border-divider">
                  <td className="px-3 py-1.5">
                    {rows.length > 1 && i === 0 ? <span className="mr-1.5 text-muted">#{r.orderNo}</span> : null}
                    {l.sku}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{l.qty}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{l.ratePaise == null ? "—" : money(l.ratePaise)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{l.discountBp ? `${l.discountBp / 100}%` : ""}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{money(l.amountPaise)}</td>
                </tr>
              )),
            )}
            <tr className="border-t border-divider text-muted">
              <td colSpan={4} className="px-3 py-1.5 text-right">
                Before GST · GST · round off
              </td>
              <td className="px-3 py-1.5 text-right tabular-nums">
                {money(rows.reduce((s, r) => s + r.beforeGstPaise, 0))} · {money(rows.reduce((s, r) => s + r.gstPaise, 0))} · {money(rows.reduce((s, r) => s + r.roundOffPaise, 0))}
              </td>
            </tr>
            <tr className="border-t border-divider font-semibold text-ink">
              <td colSpan={4} className="px-3 py-2 text-right">
                Bill total{rows.length > 1 ? " (each order rounded on its own)" : ""}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{money(total)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {found ? (
        <div className="mt-3 rounded-card border-2 border-success bg-success-soft/50 px-4 py-2.5 text-[13px]">
          <b className="text-success">✓ Found in Tally</b> {found.number} · {shortDate(found.date)} · {found.party ?? first.billingName} · {money(found.amountPaise)}
          <div className="text-[12.5px] text-body">Same customer and total. The number and date below are filled in from it; check them before confirming.</div>
        </div>
      ) : null}

      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="block text-[13px] font-medium text-ink">
          Tally invoice no.
          <input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} className="mt-1 h-9 w-full rounded-control border border-line-strong bg-surface px-3 font-normal" />
        </label>
        <label className="block text-[13px] font-medium text-ink">
          Invoice date
          <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className="mt-1 h-9 w-full rounded-control border border-line-strong bg-surface px-3 font-normal" />
        </label>
      </div>
      <label className="mt-3 block text-[13px] font-medium text-ink">
        Invoice PDF <span className="font-normal text-muted">(the checker needs it; it can be added later from the order)</span>
        <span className="mt-1 flex h-12 cursor-pointer items-center gap-2.5 rounded-card border border-dashed border-line-strong bg-canvas px-3.5 font-normal text-body">
          {uploading ? "Uploading…" : file ? `✓ ${file.name}` : "Choose the Tally invoice PDF or a photo of it"}
          <input type="file" accept="application/pdf,image/*" className="sr-only" onChange={(e) => upload(e.target.files?.[0])} />
        </span>
        {upErr ? <span className="mt-1 block font-normal text-danger">{upErr}</span> : null}
      </label>
      <p className="mt-3 text-[12.5px] text-muted">
        After you confirm, the order shows <b className="text-success">Billed</b>, its amount is added to what {first.billingName} owes, and somebody else checks the invoice before the goods leave.
      </p>
    </Modal>
  );
}

function SendBackDialog({ rows, onClose, onDone }: { rows: BillToMake[]; onClose: () => void; onDone: () => void }) {
  const { run } = useToast();
  const [reason, setReason] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const nos = rows.map((r) => r.orderNo).join(", ");
  async function save() {
    setSaving(true);
    try {
      const res = await run(sendBackBillAction(rows.map((r) => r.requestId), reason));
      if (res.ok) onDone();
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={`Send back to the factory · order${rows.length === 1 ? "" : "s"} ${nos}`}
      footer={
        <>
          <Button onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="danger" onClick={save} disabled={saving || !reason.trim()}>
            {saving ? "Sending…" : "Send back"}
          </Button>
        </>
      }
    >
      <p className="mb-2 text-[13px] text-muted">The order goes back to Ready to bill with your reason. Whoever asked is told, fixes it, and requests the bill again.</p>
      <label className="block text-[13px] font-medium text-ink">
        What needs fixing
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          placeholder="e.g. Rate for Primer 4 L is old — use the December price list"
          className="mt-1 w-full rounded-control border border-line-strong bg-surface px-3 py-2 font-normal"
        />
      </label>
    </Modal>
  );
}
