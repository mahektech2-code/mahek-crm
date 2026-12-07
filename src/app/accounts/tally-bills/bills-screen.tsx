"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { money, shortDate, stamp } from "@/lib/format";
import { waitedText } from "@/lib/erp/engines/bill-request";
import { answerTallyBillAction, checkTallyBillAction, confirmBillAction, linkTallyItemAction, linkTallyPartyAction, sendBackBillAction, startBillAction, tallyBillPreviewAction } from "@/lib/actions/bill-requests";
import { HAND_REASONS, type HandReason, type TallyReach } from "@/lib/tally/manual-bill";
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

export function BillsScreen({ data, me, erp, today, inTally, reach, tabs }: { data: BillsToMake; me: string; erp: boolean; today: string; inTally: boolean; reach: TallyReach; tabs?: React.ReactNode }) {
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
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <h1 id="bills-to-make" className="text-2xl font-semibold text-ink">
          Bills to make in Tally
        </h1>
        <ReachChip reach={reach} />
      </div>
      <p className="mb-4 text-[13px] text-muted">
        {inTally
          ? "Orders the factory has asked to be billed. Press Confirm: create it in Tally with the next number, or — if Tally can’t be reached — make it there yourself and type its number. Until you confirm it the order is not billed."
          : "Orders the factory has asked to be billed. Press Start, make the bill in Tally, then Confirm it here with the invoice number — or let MahekOne create it in Tally from the dialog. Until you confirm it the order is not billed."}
      </p>
      {tabs}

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

type Preview = Extract<Awaited<ReturnType<typeof tallyBillPreviewAction>>, { ok: true }>["data"];

const REASONS: Array<{ code: HandReason; label: string }> = (["offline", "unlinked", "already", "other"] as const).map((code) => ({ code, label: HAND_REASONS[code] }));

/** How Tally looked on its last read, in a few words — on the list and in the dialog. Only a hint: Create asks Tally itself. */
export function ReachChip({ reach }: { reach: TallyReach }) {
  const at = reach.at ? stamp(reach.at) : null;
  const [tone, words] =
    reach.state === "online"
      ? (["bg-success-soft text-success", `Tally online · read ${at}`] as const)
      : reach.state === "offline"
        ? (["bg-danger-soft text-danger", `Tally offline since ${at}`] as const)
        : reach.state === "stale"
          ? (["bg-warn-soft text-warn-ink", `Tally last read ${at}`] as const)
          : (["bg-canvas text-muted", "Tally not read yet"] as const);
  return (
    <span className={cx("inline-block rounded-full px-2.5 py-0.5 text-[12px] font-medium whitespace-nowrap", tone)} title={reach.error ?? undefined}>
      ● {words}
    </span>
  );
}

/**
 * CONFIRM, TWO WAYS (docs/agents/tally.md, "Two ways to confirm"). Create in
 * Tally makes the voucher; Made it in Tally myself records one Accounts made
 * there. It opens on the tab the preview chose (`openingTab`), and on neither
 * while a send for this bill has no answer — then Check Tally, or the
 * person's own look at the office PC, settles it first. The PDF and what was
 * typed survive switching tabs.
 */
function ConfirmDialog({ rows, today, onClose, onSendBack, onDone }: { rows: BillToMake[]; today: string; onClose: () => void; onSendBack: () => void; onDone: () => void }) {
  const { run } = useToast();
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [previewErr, setPreviewErr] = React.useState("");
  const [reload, setReload] = React.useState(0);
  const ids = rows.map((r) => r.requestId).join(",");
  React.useEffect(() => {
    if (!ids) return;
    let live = true;
    tallyBillPreviewAction(ids.split(",")).then((res) => {
      if (!live) return;
      if (res.ok) {
        setPreview(res.data);
        setPreviewErr("");
      } else setPreviewErr(res.error);
    });
    return () => {
      live = false;
    };
  }, [ids, reload]);
  const first = rows[0];
  const found = rows.length === 1 ? first?.found : null;
  const [chosen, setChosen] = React.useState<"tally" | "hand" | null>(null);
  const [reasonChosen, setReasonChosen] = React.useState<HandReason | null>(null);
  const [other, setOther] = React.useState("");
  const [invoiceNo, setInvoiceNo] = React.useState(found?.number ?? "");
  const [invoiceDate, setInvoiceDate] = React.useState(found?.date ?? today);
  const [file, setFile] = React.useState<{ id: string; name: string } | null>(null);
  const [uploading, setUploading] = React.useState(false);
  const [upErr, setUpErr] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  if (!first) return null;
  const total = rows.reduce((s, r) => s + r.totalPaise, 0);
  const nos = rows.map((r) => r.orderNo).join(" + ");

  /* The tab: the person's choice, else the preview's; "settle" overrides both until the unanswered send is settled. */
  const opening = preview?.opening ?? null;
  const settle = opening?.tab === "settle";
  const mylac = !!preview?.mylac;
  const tab: "tally" | "hand" | null = settle || !opening ? null : mylac ? "hand" : (chosen ?? (opening.tab === "tally" ? "tally" : "hand"));
  const reason = reasonChosen ?? opening?.reason ?? null;
  const reasonNeeded = !!preview?.createDefault && !mylac;
  const missing = preview?.links ? (preview.links.party.ledger ? 0 : 1) + preview.links.items.filter((i) => i.problem).length : 0;
  const offline = preview?.reach.state === "offline";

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
    if (!tab) return;
    setSaving(true);
    try {
      const res = await run(
        confirmBillAction(rows.map((r) => r.requestId), {
          mode: tab,
          invoiceNo,
          invoiceDate,
          invoiceFile: file?.id ?? null,
          handReason: tab === "hand" ? reason : null,
          handReasonOther: tab === "hand" && reason === "other" ? other : null,
        }),
      );
      if (res.ok) return onDone();
      if (tab !== "tally") return;
      /* Tally out of reach: nothing was billed — the hand tab, everything kept, says why. */
      if (/could not be reached/.test(res.error)) {
        setChosen("hand");
        setReasonChosen("offline");
      }
      /* No answer mid-send, or a voucher standing in Tally alone: the preview now shows Check Tally. */
      if (/did not answer|WAS created in Tally/.test(res.error)) setReload((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }

  async function settleWith(p: Promise<{ ok: boolean }>) {
    setSaving(true);
    try {
      const res = await run(p as ReturnType<typeof checkTallyBillAction>);
      if (!res.ok) return;
      if (res.message?.startsWith("Not in Tally") || res.message?.startsWith("Noted")) setReload((n) => n + 1);
      else onDone();
    } finally {
      setSaving(false);
    }
  }

  const tabButton = (t: "tally" | "hand", title: string, sub: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === t}
      onClick={() => setChosen(t)}
      disabled={saving}
      className={cx("px-3.5 py-2.5 text-left font-semibold", tab === t ? (t === "tally" ? "bg-brand text-white" : "bg-ink text-white") : "bg-surface text-ink hover:bg-canvas")}
    >
      {title}
      <span className={cx("block text-[12px] font-normal", tab === t ? "opacity-90" : "text-muted")}>{sub}</span>
    </button>
  );

  return (
    <Modal
      open
      onClose={onClose}
      width={780}
      title={`Confirm the bill · order${rows.length === 1 ? "" : "s"} ${nos} · ${first.billingName}`}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button variant="dangerOutline" onClick={onSendBack} disabled={saving}>
            Send back to factory…
          </Button>
          <span className="inline-flex gap-2">
            <Button onClick={onClose} disabled={saving}>
              {settle ? "Close" : "Cancel"}
            </Button>
            {settle ? (
              <Button variant="primary" onClick={() => settleWith(checkTallyBillAction(rows.map((r) => r.requestId)))} disabled={saving}>
                {saving ? "Looking in Tally…" : "Check Tally"}
              </Button>
            ) : tab === "tally" ? (
              <Button
                variant="success"
                onClick={save}
                disabled={saving || uploading || missing > 0 || !!preview?.refusal}
                title={missing > 0 ? "Link the names above first, or make it in Tally by hand" : preview?.refusal ?? undefined}
              >
                {saving ? "Creating in Tally…" : offline ? "Try Create in Tally" : "Create in Tally & confirm"}
              </Button>
            ) : (
              <Button
                variant="success"
                onClick={save}
                disabled={saving || uploading || !tab || !invoiceNo.trim() || !invoiceDate || !!preview?.refusal || (reasonNeeded && !reason) || (reason === "other" && !other.trim())}
                title={!invoiceNo.trim() ? "Type the Tally invoice number" : reasonNeeded && !reason ? "Say why this one is made by hand" : undefined}
              >
                {saving ? "Confirming…" : "Confirm bill"}
              </Button>
            )}
          </span>
        </div>
      }
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-[13px] text-muted">
          Asked by {[...new Set(rows.map((r) => r.requestedBy ?? "the factory"))].join(", ")} · {stamp(first.requestedAt)}
          {rows.map((r) => r.note).filter(Boolean).length ? ` · “${rows.map((r) => r.note).filter(Boolean).join("; ")}”` : ""}
        </p>
        {preview ? <ReachChip reach={preview.reach} /> : null}
      </div>

      {!preview && !previewErr ? <p className="mb-3 text-[13px] text-muted">Looking at what this bill needs in Tally…</p> : null}
      {previewErr ? <p className="mb-3 text-[13px] text-danger">{previewErr}</p> : null}

      {settle && preview?.openSend ? (
        <SettleSend send={preview.openSend} busy={saving} onAnswer={(v) => settleWith(answerTallyBillAction(rows.map((r) => r.requestId), v))} />
      ) : null}

      {tab ? (
        <div role="tablist" aria-label="How this bill is made" className={cx("mb-3 grid overflow-hidden rounded-card border border-line-strong", mylac ? "grid-cols-1" : "grid-cols-2")}>
          {mylac ? null : tabButton("tally", "Create in Tally", "MahekOne makes the voucher with the next number")}
          {tabButton("hand", "Made it in Tally myself", "Type its number, attach the PDF")}
        </div>
      ) : null}
      {mylac && tab ? <p className="mb-3 text-[12.5px] text-muted">No GST on these lines, so this is a Mylac bill — not in this Tally company. Make it there and type its number.</p> : null}
      {tab === "hand" && offline && !mylac ? (
        <p className="mb-3 rounded-card border border-warn-line bg-warn-soft px-3.5 py-2.5 text-[13px] text-warn-ink">
          <b>Tally can’t be reached</b>{preview?.reach.at ? ` (offline since ${stamp(preview.reach.at)})` : ""}. Make the bill in Tally on the office PC and type its number here — billing doesn’t wait for the connection.
        </p>
      ) : null}

      <div className="overflow-hidden rounded-card border border-line">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr className="bg-ink text-left text-[12px] text-white">
              <th className="px-3 py-2 font-medium">{tab === "tally" ? "What goes in the voucher" : "What to bill in Tally"}</th>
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

      {preview?.refusal ? (
        <p className="mt-3 rounded-card border border-danger bg-danger-soft/40 px-4 py-2.5 text-[13px] text-danger">
          {preview.refusal} <span className="text-body">Neither way confirms this — send it back to the factory with the reason.</span>
        </p>
      ) : null}

      {tab === "tally" && preview?.links ? (
        <>
          <TallyNames links={preview.links} customerId={preview.customerId ?? ""} billingName={first.billingName} onLinked={() => setReload((n) => n + 1)} />
          {missing > 0 ? (
            <p className="mt-2 text-[12.5px] text-muted">
              Link {missing === 1 ? "it" : "them"} once and every later bill uses the link — or{" "}
              <button
                type="button"
                className="font-medium text-ink underline"
                onClick={() => {
                  setChosen("hand");
                  setReasonChosen("unlinked");
                }}
              >
                make this one in Tally by hand
              </button>
              .
            </p>
          ) : (
            <p className="mt-2 text-[12.5px] text-muted">It gets the next number in {preview.prefix}…, dated today.</p>
          )}
        </>
      ) : null}

      {tab === "hand" ? (
        <>
          {found ? (
            <div className="mt-3 rounded-card border-2 border-success bg-success-soft/50 px-4 py-2.5 text-[13px]">
              <b className="text-success">✓ Found in Tally</b> {found.number} · {shortDate(found.date)} · {found.party ?? first.billingName} · {money(found.amountPaise)}
              <div className="text-[12.5px] text-body">Same customer and total. The number and date below are filled in from it; check them before confirming.</div>
            </div>
          ) : null}
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="block text-[13px] font-medium text-ink">
              Tally invoice no.
              <input
                value={invoiceNo}
                onChange={(e) => setInvoiceNo(e.target.value)}
                placeholder={mylac || !preview ? "" : `${preview.prefix}2204, or just 2204`}
                className="mt-1 h-9 w-full rounded-control border border-line-strong bg-surface px-3 font-normal"
              />
            </label>
            <label className="block text-[13px] font-medium text-ink">
              Invoice date
              <input type="date" value={invoiceDate} max={today} onChange={(e) => setInvoiceDate(e.target.value)} className="mt-1 h-9 w-full rounded-control border border-line-strong bg-surface px-3 font-normal" />
            </label>
          </div>
          {preview?.handLimited && reason !== "already" && preview.reach.state !== "offline" ? (
            <p className="mt-3 rounded-control border border-line bg-canvas px-3 py-2 text-[12.5px] text-body">
              While Tally answers, only the Accounts manager records a bill made by hand — Confirm asks Tally first. If this bill is already in Tally, pick <b>Already made in Tally</b>.
            </p>
          ) : null}
          {reasonNeeded ? (
            <fieldset className="mt-3">
              <legend className="mb-1.5 text-[13px] font-medium text-ink">Why by hand this time</legend>
              <div className="flex flex-wrap gap-2">
                {REASONS.map((r) => (
                  <label key={r.code} className={cx("cursor-pointer rounded-full border px-3 py-1.5 text-[13px]", reason === r.code ? "border-brand bg-brand-soft text-brand-deep" : "border-line-strong text-body")}>
                    <input type="radio" name="hand-reason" className="sr-only" checked={reason === r.code} onChange={() => setReasonChosen(r.code)} />
                    {r.label}
                  </label>
                ))}
              </div>
              {reason === "other" ? (
                <input value={other} onChange={(e) => setOther(e.target.value)} placeholder="What happened" aria-label="The other reason" className="mt-2 h-9 w-full rounded-control border border-line-strong bg-surface px-3 text-[13px]" />
              ) : null}
            </fieldset>
          ) : null}
        </>
      ) : null}

      {tab ? (
        <label className="mt-3 block text-[13px] font-medium text-ink">
          Invoice PDF <span className="font-normal text-muted">({tab === "tally" ? "optional now — add it after the e-invoice is made in Tally" : "the checker needs it; it can be added later from the order"})</span>
          <span className="mt-1 flex h-12 cursor-pointer items-center gap-2.5 rounded-card border border-dashed border-line-strong bg-canvas px-3.5 font-normal text-body">
            {uploading ? "Uploading…" : file ? `✓ ${file.name}` : "Choose the Tally invoice PDF or a photo of it"}
            <input type="file" accept="application/pdf,image/*" className="sr-only" onChange={(e) => upload(e.target.files?.[0])} />
          </span>
          {upErr ? <span className="mt-1 block font-normal text-danger">{upErr}</span> : null}
        </label>
      ) : null}
      {tab ? (
        <p className="mt-3 text-[12.5px] text-muted">
          {tab === "tally" ? <>MahekOne creates the Sales voucher in Tally, then records it here. The e-invoice and e-way bill are still made in Tally. </> : <>Checked on Confirm: the number is on no other party’s bill and not held by a bill being created in Tally; the date is not after today. </>}
          After you confirm, the order shows <b className="text-success">Billed</b>, its amount is added to what {first.billingName} owes, and somebody else checks the invoice before the goods leave.
        </p>
      ) : null}
    </Modal>
  );
}

/** A send for this bill got no answer: settle it before either tab, so the bill is never made twice. */
function SettleSend({ send, busy, onAnswer }: { send: NonNullable<Preview["openSend"]>; busy: boolean; onAnswer: (v: "in" | "out") => void }) {
  const unanswered = send.status === "sending" || send.status === "unknown";
  return (
    <div className="mb-3 flex flex-col gap-3 text-[13px]">
      <div className="rounded-card border-2 border-danger bg-danger-soft/50 px-4 py-3">
        <b className="block text-[14px] text-danger">
          {unanswered ? `Sent ${send.number} to Tally at ${stamp(send.at)} — no answer came back.` : `${send.number} is in Tally for this bill, but not recorded here yet.`}
        </b>
        <span className="text-body">
          {unanswered
            ? "Tally may or may not have made it. Until that is settled this bill can’t be confirmed either way — a second voucher or a typed number could make the same bill twice."
            : "Check Tally records it under that number."}
        </span>
      </div>
      <p className="text-body">
        <b className="text-ink">Check Tally</b> reads Tally’s list now: if {send.number} is there, the bill is recorded with it; if not, the send made nothing and both ways open again.
      </p>
      {unanswered ? (
        <>
          <p className="text-body">
            <b className="text-ink">Tally still not answering?</b> Look on the office PC, then say what you saw — it is recorded with your name:
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            <Button disabled={busy} onClick={() => onAnswer("in")} className="h-auto! flex-col items-start! py-2.5 text-left">
              <b className="text-ink">It IS in Tally</b>
              <span className="text-[12px] font-normal text-muted">Record {send.number} on this bill</span>
            </Button>
            <Button disabled={busy} onClick={() => onAnswer("out")} className="h-auto! flex-col items-start! py-2.5 text-left">
              <b className="text-ink">It is NOT in Tally</b>
              <span className="text-[12px] font-normal text-muted">Free the number, then confirm either way</span>
            </Button>
          </div>
          <p className="text-[12.5px] text-muted">If a later read finds {send.number} after all, Accounts → Tally shows it as a voucher with no bill here.</p>
        </>
      ) : null}
    </div>
  );
}


/** The Tally names the voucher will carry, and a box to link each one that is missing — once, remembered for every bill after. */
function TallyNames({ links, customerId, billingName, onLinked }: { links: NonNullable<Preview["links"]>; customerId: string; billingName: string; onLinked: () => void }) {
  return (
    <div className="mt-3 rounded-card border border-line px-4 py-3 text-[13px]">
      <div className="mb-2 font-medium text-ink">In Tally this bill is made out as</div>
      <NameRow
        label={billingName}
        value={links.party.ledger}
        problem={links.party.ledger ? null : "not linked to a Tally party ledger"}
        suggestions={links.party.suggestions}
        save={(name) => linkTallyPartyAction(customerId, name)}
        onLinked={onLinked}
      />
      {links.items.map((i) => (
        <NameRow key={i.productId} label={i.productName} value={i.item} problem={i.problem} suggestions={i.suggestions} save={(name) => linkTallyItemAction(i.productId, name)} onLinked={onLinked} />
      ))}
      {links.company ? <div className="mt-2 text-[12px] text-muted">Names as Tally had them at its last read ({links.company}).</div> : null}
    </div>
  );
}

function NameRow({ label, value, problem, suggestions, save, onLinked }: { label: string; value: string | null; problem: string | null; suggestions: string[]; save: (name: string) => ReturnType<typeof linkTallyItemAction>; onLinked: () => void }) {
  const { run } = useToast();
  const [name, setName] = React.useState(suggestions[0] ?? "");
  const [busy, setBusy] = React.useState(false);
  const listId = React.useId();
  if (!problem)
    return (
      <div className="flex justify-between gap-3 border-t border-divider py-1.5 first:border-t-0">
        <span className="text-body">{label}</span>
        <span className="text-right text-ink">✓ {value}</span>
      </div>
    );
  return (
    <div className="border-t border-divider py-2 first:border-t-0">
      <div className="text-body">
        {label} — <span className="text-danger">{problem}</span>
      </div>
      <div className="mt-1 flex gap-2">
        <input list={listId} value={name} onChange={(e) => setName(e.target.value)} placeholder="Its exact name in Tally" className="h-8 flex-1 rounded-control border border-line-strong bg-surface px-2.5" />
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
        <Button
          disabled={busy || !name.trim()}
          onClick={async () => {
            setBusy(true);
            try {
              const res = await run(save(name));
              if (res.ok) onLinked();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Linking…" : "Link"}
        </Button>
      </div>
    </div>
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
