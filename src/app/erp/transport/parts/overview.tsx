"use client";

import { NavLink } from "@/components/shell/nav-link";
import { erpLink } from "@/lib/erp/registry";
import { CardGrid } from "@/components/ui/card-grid";
import { Card, cx, buttonClass, Input } from "@/components/ui/primitives";
import { Badge } from "../../_ui/badge";
import { gridHeadClass, LinkButton, SubTitle } from "../../_ui/look";
import { erpLogisticsReopen } from "@/lib/actions/erp-logistics";
import { suspiciousDates } from "@/lib/erp/engines/delivery-estimate";
import { AT_TRANSPORT_STUCK_DAYS, atTransportDay, callDue, daysBetween, runningLate, shortDay } from "@/lib/erp/engines/logistics";
import type { Consignment } from "@/lib/erp/logistics";
import { BillRef, byLr, CallLink, DuePill, Empty, plural, ReasonDialog, StageStrip, sumPackages, useAct, lrLabel } from "./common";
import { useState } from "react";
import { ErpImpactDialog } from "../../_ui/impact-confirm";

/**
 * THE DAY ON ONE SCREEN. The four steps of the flow as a pipeline — each a
 * count and a link to its tab — then the calls owed today and what needs
 * somebody's attention: a problem on the road, a lorry running late, a bill
 * sitting at the transporter with no LR, a message nobody has sent.
 */
export function Overview({
  rows,
  lrsWaiting,
  messagesWaiting,
  today,
}: {
  rows: Consignment[];
  lrsWaiting: number;
  messagesWaiting: number;
  today: string;
}) {
  const toT = rows.filter((c) => c.phase === "toTransport");
  const lrP = rows.filter((c) => c.phase === "lrPending");
  const road = rows.filter((c) => c.phase === "onRoad");
  const roadGroups = byLr(road);
  const doneWeek = rows.filter((c) => c.phase === "delivered" && c.deliveredOn && daysBetween(c.deliveredOn, today) < 7);
  const calls = roadGroups.filter((g) => g.bills.some((c) => callDue({ reminderDate: c.nextCallOn, materialStage: c.stage }, today)));
  const issues = roadGroups.filter((g) => g.bills.some((c) => c.issue));
  const late = roadGroups.filter((g) => !g.bills.some((c) => c.issue) && g.bills.some((c) => runningLate(c, today)));
  const stuck = lrP.filter((c) => c.atTransportAt && daysBetween(atTransportDay(c.atTransportAt), today) >= AT_TRANSPORT_STUCK_DAYS);
  /* The PRD asks for the vehicle at dispatch; a recent bill without one cannot go on a trip or carry its share of the transport cost. */
  const noVehicle = rows.filter((c) => c.phase !== "delivered" && !c.vehicleNo && c.billDate && daysBetween(c.billDate, today) <= 3);
  const dueToday = toT.filter((c) => c.transportDueOn && c.transportDueOn <= today);

  const steps = [
    { n: "1", l: "Going to the transporter", v: toT.length, sub: dueToday.length ? `${dueToday.length} due today or late` : `${sumPackages(toT) ?? "—"} boxes`, href: erpLink("toTransport"), tone: dueToday.length ? "warn" : undefined },
    { n: "2", l: "Waiting for the LR", v: lrP.length, sub: lrsWaiting ? `${plural(lrsWaiting, "LR")} uploaded to attach` : "No uploaded LR waiting to attach", href: erpLink("pendingLr"), tone: lrsWaiting ? "brand" : undefined },
    { n: "3", l: "On the road", v: roadGroups.length, sub: `${plural(road.length, "bill")} · ${calls.length} call${calls.length === 1 ? "" : "s"} due`, href: erpLink("trackLr"), tone: calls.length ? "warn" : undefined },
    { n: "4", l: "Delivered this week", v: doneWeek.length, sub: "bills received by the party", href: erpLink("delivered"), tone: "success" },
  ] as const;

  return (
    <div className="space-y-5">
      <CardGrid min={200} gap="gap-3">
        {steps.map((s, i) => (
          <NavLink key={s.n} href={s.href} className="group relative no-underline hover:no-underline">
            <Card className={cx("h-full rounded-[10px] px-4 py-3.5 transition-colors group-hover:border-line-strong", s.tone === "warn" && "border-warn/60", s.tone === "brand" && "border-brand/50")}>
              <div className="text-meta text-muted">{s.l}</div>
              <div className={cx("mt-1 text-3xl leading-9 font-bold tracking-tight tabular-nums", s.tone === "warn" && s.v ? "text-warn-ink" : s.tone === "success" && s.v ? "text-success" : "text-ink")}>{s.v}</div>
              <div className={cx("text-xs", s.tone === "warn" ? "text-warn-ink" : s.tone === "brand" ? "text-brand-hover" : "text-muted")}>{s.sub}</div>
            </Card>
            {i < steps.length - 1 ? <span className="absolute top-1/2 -right-3 z-1 hidden -translate-y-1/2 text-muted xl:block">›</span> : null}
          </NavLink>
        ))}
      </CardGrid>

      <CardGrid min={380} className="items-start">
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-divider px-4 py-3">
            <div>
              <SubTitle className="mb-0">Calls to make today</SubTitle>
              <div className="text-meta text-muted">Ring the transporter, then update the LR.</div>
            </div>
            <NavLink href={erpLink("trackLr", { filter: "calls" })} className={buttonClass({ size: "sm" })}>
              Open
            </NavLink>
          </div>
          {calls.length ? (
            calls.slice(0, 12).map((g) => {
              const c = g.bills[0];
              return (
                <div key={g.key} className="flex items-center gap-3 border-b border-divider px-4 py-2.5 text-sm last:border-0">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-ink">
                      {lrLabel(c.lrNo)} · {c.party}
                    </div>
                    <div className="truncate text-meta text-muted">
                      {c.transporter ?? "—"} · {c.lastEventNote ?? "no update yet"}
                    </div>
                  </div>
                  <StageStrip stage={c.stage} compact />
                  <DuePill day={c.nextCallOn} today={today} />
                  <CallLink phone={c.transporterPhone} name={c.transporter} />
                </div>
              );
            })
          ) : (
            <Empty>No call is owed today.</Empty>
          )}
        </Card>

        <Card className="overflow-hidden">
          <div className="border-b border-divider px-4 py-3">
            <SubTitle className="mb-0">Needs attention</SubTitle>
            <div className="text-meta text-muted">What is not moving as it should.</div>
          </div>
          <Attention label="Problems on the road" tone="danger" href={erpLink("trackLr", { filter: "issue" })} items={issues.map((g) => ({ key: g.key, main: `${lrLabel(g.bills[0].lrNo)} · ${g.bills[0].party}`, sub: `${g.bills.find((b) => b.issue)?.issue}${g.bills.find((b) => b.issue)?.issueNote ? ` — ${g.bills.find((b) => b.issue)?.issueNote}` : ""}` }))} />
          <Attention label="Running late" tone="warn" href={erpLink("trackLr", { filter: "late" })} items={late.map((g) => ({ key: g.key, main: `${lrLabel(g.bills[0].lrNo)} · ${g.bills[0].party}`, sub: `Expected ${shortDay(g.bills[0].expectedOn!)}` }))} />
          <Attention label={`At the transporter ${AT_TRANSPORT_STUCK_DAYS}+ days with no LR`} tone="warn" href={erpLink("pendingLr")} items={stuck.map((c) => ({ key: c.id, main: `${c.billNo ?? `Order ${c.orderNo}`} · ${c.party}`, sub: `${c.transporter ?? "—"} since ${shortDay(atTransportDay(c.atTransportAt!))}` }))} />
          <Attention
            label="Left in the last 3 days with no vehicle recorded"
            tone="warn"
            href={erpLink("freight")}
            items={noVehicle.map((c) => ({ key: c.id, main: `${c.billNo ?? `Order ${c.orderNo}`} · ${c.party}`, sub: `${c.transporter ?? "No transporter"} · no transport bill can be split onto it without a vehicle` }))}
          />
          <Attention label="Customer messages to send by hand" tone="warn" href={erpLink("lrMessages")} items={messagesWaiting ? [{ key: "m", main: plural(messagesWaiting, "message"), sub: "Open WhatsApp from the Customer messages tab and mark each sent." }] : []} />
          {!issues.length && !late.length && !stuck.length && !messagesWaiting && !noVehicle.length ? <Empty>Nothing needs attention.</Empty> : null}
        </Card>
      </CardGrid>
    </div>
  );
}

function Attention({ label, tone, href, items }: { label: string; tone: "danger" | "warn"; href: string; items: { key: string; main: string; sub: string }[] }) {
  if (!items.length) return null;
  return (
    <div className="border-b border-divider px-4 py-2.5 last:border-0">
      <NavLink href={href} className="flex items-center gap-2 text-meta font-medium text-ink no-underline">
        <Badge label={String(items.length)} tone={tone} /> {label} ›
      </NavLink>
      <div className="mt-1 space-y-0.5">
        {items.slice(0, 4).map((i) => (
          <div key={i.key} className="truncate text-meta">
            <span className="text-body">{i.main}</span> <span className="text-muted">· {i.sub}</span>
          </div>
        ))}
        {items.length > 4 ? <div className="text-meta text-muted">and {items.length - 4} more</div> : null}
      </div>
    </div>
  );
}

/** Closed in the last weeks: how long each took, who signed, and the way back for a mistake. */
export function Delivered({ rows, canWrite, maxDays }: { rows: Consignment[]; canWrite: boolean; maxDays: number }) {
  const { pending } = useAct();
  const [reopen, setReopen] = useState<Consignment | null>(null);
  /* The reason is asked first, then what reopening touches, with the order number typed. */
  const [reopenImpact, setReopenImpact] = useState<{ c: Consignment; reason: string } | null>(null);
  /* The same search as On the road, plus who signed and the proof — what somebody asking "did X arrive?" has in hand. */
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const sorted = [...rows].sort((a, b) => (b.deliveredOn ?? "").localeCompare(a.deliveredOn ?? ""));
  const shown = needle
    ? sorted.filter((c) => [c.lrNo, c.billNo, c.party, c.deliveryParty, c.transporter, String(c.orderNo), c.area, c.destination, c.dispatchedFrom, c.receivedBy, c.deliveryProof, c.deliveredBy].some((x) => x?.toLowerCase().includes(needle)))
    : sorted;
  const took = sorted.filter((c) => c.deliveredOn && c.billDate).map((c) => daysBetween(c.billDate!, c.deliveredOn!));
  const avg = took.length ? Math.round((took.reduce((a, b) => a + b, 0) / took.length) * 10) / 10 : null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {sorted.length ? (
          <div className="text-meta text-muted">
            {needle ? `${shown.length} of ` : ""}
            {plural(sorted.length, "bill")} delivered in the last 45 days{avg != null ? ` · ${avg} days from dispatch to delivery on average` : ""}.
          </div>
        ) : null}
        <span className="ml-auto w-[260px]">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search LR, bill, party, transporter, city" aria-label="Search LR, bill, party, transporter, city" />
        </span>
      </div>
      <Card className="overflow-clip">
        <div className={cx("grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_76px_76px_44px_minmax(0,1fr)_64px] gap-3 px-4 py-2", gridHeadClass)}>
          <span>Bill</span>
          <span>Party</span>
          <span>LR</span>
          <span>Transporter</span>
          <span>Left</span>
          <span>Delivered</span>
          <span>Days</span>
          <span>Received by · proof</span>
          <span />
        </div>
        {shown.length ? (
          shown.map((c) => (
            <div key={c.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_76px_76px_44px_minmax(0,1fr)_64px] items-center gap-3 border-b border-divider px-4 py-2 text-sm last:border-0">
              <BillRef c={c} />
              <span className="min-w-0">
                <span className="block truncate">{c.party}</span>
                {suspiciousDates(c, maxDays) ? <span className="block text-2xs font-medium text-warn-ink">{suspiciousDates(c, maxDays)}</span> : null}
              </span>
              <span className="truncate font-mono text-meta">{c.lrNo ?? "—"}</span>
              <span className="truncate text-meta">{c.transporter ?? "—"}</span>
              <span className="text-meta">{c.billDate ? shortDay(c.billDate) : "—"}</span>
              <span className="text-meta">{c.deliveredOn ? shortDay(c.deliveredOn) : "—"}</span>
              <span className="tabular-nums">{c.deliveredOn && c.billDate ? daysBetween(c.billDate, c.deliveredOn) : "—"}</span>
              <span className="min-w-0 text-meta" title={[c.deliveryProof ? `Proof: ${c.deliveryProof}` : null, c.deliveredBy ? `Confirmed by ${c.deliveredBy}` : null].filter(Boolean).join(" · ") || undefined}>
                <span className="block truncate">{c.receivedBy ?? "—"}</span>
                {c.deliveryProof || c.deliveredBy ? <span className="block truncate text-2xs text-muted">{[c.deliveryProof, c.deliveredBy ? `by ${c.deliveredBy}` : null].filter(Boolean).join(" · ")}</span> : null}
              </span>
              <span className="text-right">
                {canWrite ? (
                  <LinkButton tone="muted" className="text-meta" onClick={() => setReopen(c)}>
                    Reopen
                  </LinkButton>
                ) : null}
              </span>
            </div>
          ))
        ) : (
          <Empty>{sorted.length ? "Nothing matches." : "Nothing delivered in the last 45 days."}</Empty>
        )}
      </Card>
      <ReasonDialog
        key={reopen?.id ?? ""}
        open={!!reopen}
        title={reopen ? `Reopen ${reopen.billNo ?? `order ${reopen.orderNo}`}?` : ""}
        body="It goes back on the road with a call due today. The customer is not messaged."
        placeholder="Why — e.g. closed by mistake, party says not received"
        keepLabel="Keep it closed"
        confirmLabel="Reopen"
        pending={pending}
        onClose={() => setReopen(null)}
        onConfirm={(reason) => {
          if (!reopen) return;
          setReopenImpact({ c: reopen, reason });
          setReopen(null);
        }}
      />
      {reopenImpact ? (
        <ErpImpactDialog
          kind="erp-delivery-reopen"
          id={reopenImpact.c.id}
          confirmLabel="Reopen"
          onClose={() => setReopenImpact(null)}
          act={(confirmation) => erpLogisticsReopen(reopenImpact.c.id, reopenImpact.reason, confirmation)}
        />
      ) : null}
    </div>
  );
}
