"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, Callout, checkboxClass, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { markRecipient, openRecipientChat } from "@/lib/actions/studio-forward";
import { ForwardSend, NotArrived } from "./forward-send";
import type { ShareInfo } from "./forward-setup";
import { Pager } from "./pager";
import { BUCKETS, BUCKET_LABEL, STATUS_LABEL, bucketOf, pickable, type Bucket, type ForwardStatus, type SendStatus } from "@/lib/studio/domain/forward";

/* ---------------------------------------------------------------------------
 * WORKING THE LIST. Opening a chat is not sending, and a status here is only
 * what the person pressing it said — no delivery is ever claimed, because
 * nothing MahekOne can see could confirm one.
 * ------------------------------------------------------------------------- */

/** `send` is what is known about the company-number message to this person — never what the person marked. */
export type RunRow = { id: string; company: string; place: string; status: ForwardStatus; send?: { messageId: string; status: SendStatus; error: string | null } | null };

const TONE: Record<Bucket, "neutral" | "success" | "warn" | "danger"> = { left: "neutral", incomplete: "warn", sent: "success", failed: "danger", skipped: "neutral" };
const SEND_WORD: Record<SendStatus, string> = { pending: "Sending…", unknown: "Not confirmed — check first", sent: "Sent (WhatsApp)", delivered: "Delivered", read: "Read", failed: "Failed" };
const PAGE = 50;

export function ForwardRun({ title, imageUrl, rows, cancelled = false, forwardId, inbox = false, share = null }: { title: string; imageUrl: string; rows: RunRow[]; cancelled?: boolean; forwardId?: string; inbox?: boolean; /** A product share goes only as the approved template: there is no sending it by hand. */ share?: ShareInfo }) {
  const router = useRouter();
  const toast = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [tab, setTab] = useState<Bucket | "all">("all");
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const canSend = inbox && Boolean(forwardId) && !cancelled;

  const bucket = (r: RunRow) => bucketOf(r.status, r.send?.status ?? null);
  const may = (r: RunRow) => pickable(r.status, r.send?.status ?? null);
  const count = (b: Bucket) => rows.filter((r) => bucket(r) === b).length;
  const shown = tab === "all" ? rows : rows.filter((r) => bucket(r) === tab);
  const pageCount = Math.max(1, Math.ceil(shown.length / PAGE));
  const at = Math.min(page, pageCount);
  const onPage = shown.slice((at - 1) * PAGE, at * PAGE);
  /* "Select all" takes only those it is safe to send to; an opened chat is ticked by hand or not at all. */
  const safeOnPage = onPage.filter((r) => may(r) === "yes").map((r) => r.id);
  const allTicked = safeOnPage.length > 0 && safeOnPage.every((id) => picked.has(id));
  /* A tick on somebody who has since been sent to is dropped rather than carried into the next send. */
  const chosen = rows.filter((r) => picked.has(r.id) && may(r) !== "no");
  const opened = chosen.filter((r) => may(r) === "warn");
  const tick = (ids: string[], on: boolean) =>
    setPicked((cur) => {
      const next = new Set(cur);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  async function open(id: string, where: "studio" | "app") {
    setBusyId(id);
    const res = await openRecipientChat(id, where);
    setBusyId(null);
    if (!res.ok) return void toast.push(res.error, "error");
    window.open(res.data.href, "_blank", "noopener");
    router.refresh();
  }
  async function mark(id: string, status: ForwardStatus) {
    setBusyId(id);
    const res = await markRecipient(id, status);
    setBusyId(null);
    if (!res.ok) return void toast.push(res.error, "error");
    router.refresh();
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      <Card className="flex flex-col gap-3 p-4 lg:sticky lg:top-4 lg:self-start">
        {/* eslint-disable-next-line @next/next/no-img-element -- the uploaded poster */}
        <img src={imageUrl} alt={title} className="w-full rounded-control border border-line" />
        <a href={`${imageUrl}?download=1`} className="text-sm font-medium">
          Download the poster to attach
        </a>
        {canSend ? (
          <>
            {opened.length ? (
              <div className="rounded-control border border-warn-line bg-warn-soft p-3 text-[13px]" data-testid="opened-warning">
                <b>You already opened the chat of {opened.length === 1 ? opened[0]!.company : `${opened.length} of these people`}.</b> If you sent the picture there, sending now gives it to them twice.
              </div>
            ) : null}
            <ForwardSend forwardId={forwardId!} recipientIds={chosen.map((r) => r.id)} includeOpened={opened.length > 0} onSent={() => setPicked(new Set())} template={share ? (share.template ?? "—") : null} />
          </>
        ) : null}
        <div className="text-[13px] text-muted" data-testid="tally">
          {count("sent")} sent · {count("incomplete")} not confirmed · {count("failed")} not sent · {count("skipped")} skipped · {count("left")} not done yet · {rows.length} in all
        </div>
      </Card>
      <div className="flex flex-col gap-3">
        {cancelled ? (
          <Callout tone="warn">
            <span className="block">This forward was cancelled. Nobody left on it is offered a chat; what was already sent stays sent, and each person keeps the status you gave them.</span>
          </Callout>
        ) : null}
        {share ? (
          <Callout tone={inbox ? "info" : "warn"}>
            <span className="block">
              {inbox ? (
                <>
                  Tick who to share <b>{share.productName}</b> with and press <b>Share</b>. Each one goes from the company number as the approved template, with their own name. <b>Sent</b> means Kapso accepted it; Delivered, Read and a later failure appear as Kapso reports them. <b>Open WhatsApp chat</b> shows the chat once something was sent.
                </>
              ) : (
                <>Product Sharing sends through the WhatsApp Inbox, which you do not have, so it cannot be sent from here.</>
              )}
            </span>
          </Callout>
        ) : (
        <Callout tone="info">
          <span className="block">
            {inbox ? (
              <>
                <b>Open WhatsApp chat</b> opens their chat in the Studio Inbox. To send this picture yourself, use <b>WhatsApp app</b>, attach the download, then press <b>Mark sent</b>. “Marked sent” means you said you sent it.
              </>
            ) : (
              <>
                For each person: press <b>Open WhatsApp chat</b>, attach the poster you downloaded, send it, then press <b>Mark sent</b>. MahekOne cannot see whether WhatsApp delivered it, so “Marked sent” means you said you sent it.
              </>
            )}
          </span>
        </Callout>
        )}
        <div className="flex flex-wrap gap-2" role="tablist">
          {(["all", ...BUCKETS] as const).map((b) => (
            <button
              key={b}
              type="button"
              role="tab"
              aria-selected={tab === b}
              onClick={() => {
                setTab(b);
                setPage(1);
              }}
              className={cx("rounded-full border px-3 py-1 text-sm", tab === b ? "border-brand bg-brand-soft text-brand" : "border-line text-muted")}
            >
              {b === "all" ? "All" : BUCKET_LABEL[b]} ({b === "all" ? rows.length : count(b)})
            </button>
          ))}
        </div>
        <Card>
          {canSend ? (
            <div className="flex items-center justify-between border-b border-divider px-4 py-2.5 text-sm">
              <label className="flex items-center gap-2">
                <input type="checkbox" className={checkboxClass} checked={allTicked} disabled={!safeOnPage.length} onChange={(e) => tick(safeOnPage, e.target.checked)} />
                Select all on this page ({safeOnPage.length})
              </label>
              <span className="text-muted" data-testid="send-count">
                {chosen.length} ticked
              </span>
            </div>
          ) : null}
          {!onPage.length ? <p className="px-4 py-6 text-sm text-muted">Nobody under this tab.</p> : null}
          <ul className="divide-y divide-divider">
            {onPage.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5" data-status={r.status} data-bucket={bucket(r)}>
                {canSend ? <input type="checkbox" className={checkboxClass} aria-label={`Send to ${r.company}`} checked={picked.has(r.id) && may(r) !== "no"} disabled={may(r) === "no"} onChange={(e) => tick([r.id], e.target.checked)} /> : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-ink">{r.company}</span>
                  <span className="block truncate text-[12.5px] text-muted">{r.place || "—"}</span>
                  {r.send?.error && bucket(r) !== "sent" ? <span className="block text-[12.5px] text-danger">{r.send.error}</span> : null}
                </span>
                {r.send ? <Badge tone={r.send.status === "failed" || r.send.status === "unknown" ? "warn" : "brand"}>{SEND_WORD[r.send.status]}</Badge> : null}
                <Badge tone={TONE[bucket(r)]}>{r.status === "pending" ? BUCKET_LABEL[bucket(r)] : STATUS_LABEL[r.status]}</Badge>
                {r.send?.status === "unknown" && inbox ? <NotArrived messageId={r.send.messageId} /> : null}
                {cancelled ? null : share ? (
                  <>
                    {r.send && inbox ? (
                      <Button size="sm" variant="whatsapp" onClick={() => void open(r.id, "studio")} disabled={busyId === r.id}>
                        Open WhatsApp chat
                      </Button>
                    ) : null}
                    {r.status === "skipped" || (r.status === "sent" && r.send?.status === "unknown") ? (
                      <Button size="sm" variant="ghost" onClick={() => void mark(r.id, "pending")} disabled={busyId === r.id}>
                        Undo
                      </Button>
                    ) : bucket(r) === "sent" ? null : (
                      <>
                        {r.send?.status === "unknown" ? (
                          <Button size="sm" variant="primary" onClick={() => void mark(r.id, "sent")} disabled={busyId === r.id}>
                            It arrived
                          </Button>
                        ) : null}
                        {r.send && r.send.status !== "failed" ? null : (
                          <Button size="sm" variant="ghost" onClick={() => void mark(r.id, "skipped")} disabled={busyId === r.id}>
                            Skip
                          </Button>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <Button size="sm" variant="whatsapp" onClick={() => void open(r.id, "studio")} disabled={busyId === r.id || r.status === "skipped" || (r.status === "sent" && !r.send)}>
                      Open WhatsApp chat
                    </Button>
                    {inbox ? (
                      <Button size="sm" variant="ghost" onClick={() => void open(r.id, "app")} disabled={busyId === r.id || r.status === "skipped" || bucket(r) === "sent" || r.send?.status === "unknown"}>
                        WhatsApp app
                      </Button>
                    ) : null}
                    {r.status === "sent" || r.status === "skipped" ? (
                      <Button size="sm" variant="ghost" onClick={() => void mark(r.id, "pending")} disabled={busyId === r.id}>
                        Undo
                      </Button>
                    ) : bucket(r) === "sent" ? null : (
                      <>
                        <Button size="sm" variant="primary" onClick={() => void mark(r.id, "sent")} disabled={busyId === r.id}>
                          {r.send?.status === "unknown" ? "It arrived" : "Mark sent"}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void mark(r.id, "skipped")} disabled={busyId === r.id}>
                          Skip
                        </Button>
                      </>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
          <Pager page={at} pageCount={pageCount} onPage={setPage} />
        </Card>
      </div>
    </div>
  );
}
