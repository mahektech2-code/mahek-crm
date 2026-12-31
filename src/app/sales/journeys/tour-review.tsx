"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { decideApproval, setTourTripTimes } from "@/lib/actions/sales";
import type { TourReview } from "@/lib/services/journey-service";
import { money } from "@/lib/format";
import { policyAdvancePaise, tourRangeLabel, tourSpan } from "@/lib/tour-runs";
import { Drawer } from "@/components/ui/overlays";
import { PaiseInput, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { Banner, Button, Cell, HeadCell, ReasonModal, Row, Table } from "@/components/console/parts";
import { SalesIcon } from "@/components/console/icons";
import { plural } from "@/components/console/words";
import { TourTag } from "./tour-parts";

/**
 * REVIEW TOUR — one tour request, read against the days he planned, decided
 * here rather than on the generic Approvals queue: the dates, the nights, the
 * shops he picked each day and the advance the policy implies, beside what he
 * asked for. Approving goes through `decideApproval` — `approved` with the
 * advance, or `partially_approved` where the advance is less than he asked —
 * and Send back is a rejection with its reason. Held in the URL (`&tour=`), so
 * the Needs you list and the Propose days band both open it.
 */
export function TourReviewPanel({
  approvalId,
  review,
  askedLabel,
  closeHref,
}: {
  approvalId: string;
  review: TourReview;
  /** "asked 10 Dec, 19:40", spelled on the server. */
  askedLabel: string | null;
  closeHref: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const { tour, days, rates } = review;
  const span = tourSpan(tour.startDate, tour.endDate);
  const policy = policyAdvancePaise(span, rates);
  const asked = tour.estimatedCostPaise;
  const [typed, setAdvance] = React.useState<number | null>(policy ?? asked ?? null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [sendingBack, setSendingBack] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const decided = review.approvalState !== "pending";
  /* Once decided, the figure is what was approved: the policy one moves with the dates. */
  const advance = decided ? tour.advancePaise : typed;

  const close = React.useCallback(() => router.push(closeHref, { scroll: false }), [router, closeHref]);

  async function approve() {
    const pay = advance ?? 0;
    /* Less than he asked is an answer with a number in it — a part approval,
       which says why. The same or more, or nothing asked, is a yes. */
    const partial = asked != null && pay < asked && pay > 0;
    setBusy(true);
    setError(null);
    try {
      const result = await decideApproval({
        approvalId,
        decision: partial ? "partially_approved" : "approved",
        approvedAmountPaise: pay,
        note: partial
          ? `Advance ${money(pay)} of the ${money(asked)} asked${policy != null ? ` — the policy pays ${money(policy)}` : ""}.`
          : pay === 0
            ? "Approved with no advance."
            : `Advance ${money(pay)}.`,
      });
      if (!result.ok) return setError(result.error);
      toast.push(result.message ?? "Tour approved.");
      close();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function sendBack() {
    setBusy(true);
    setError(null);
    try {
      const result = await decideApproval({ approvalId, decision: "rejected", note: reason.trim() });
      if (!result.ok) return setError(result.error);
      toast.push(result.message ?? "Sent back.");
      setSendingBack(false);
      close();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer open onClose={close} width={600} label="Tour request">
      <div className="flex flex-none items-start justify-between gap-3 border-b border-line px-5 py-4">
        <span className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 flex-none items-center justify-center rounded-full bg-brand-soft text-[12px] font-semibold text-brand-hover">
            {tour.userInitials ?? tour.userName.slice(0, 2).toUpperCase()}
          </span>
          <span className="min-w-0">
            <span className="flex items-center gap-2 text-[16px] font-semibold text-ink">
              Tour request <TourTag />
            </span>
            <span className="block truncate text-[12px] text-muted">
              {[tour.userName, tour.proposedById ? "proposed from the office" : askedLabel].filter(Boolean).join(" · ")}
            </span>
          </span>
        </span>
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          className="flex h-7 w-7 flex-none cursor-pointer items-center justify-center rounded-control text-muted hover:bg-canvas hover:text-body"
        >
          <SalesIcon name="close" size={18} />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {error ? <Banner tone="danger" title="That did not save" body={error} /> : null}
        {decided ? (
          <Banner
            tone="warn"
            title="Already decided"
            body={`This tour was ${review.approvalState.replace(/_/g, " ")}. A second decision would erase the one he has already acted on.`}
          />
        ) : null}

        <div className="grid grid-cols-3 gap-2.5">
          <Fact label="Dates" value={tourRangeLabel(tour.startDate, tour.endDate)} />
          <Fact label="Away" value={`${plural(span.days, "day")} · ${plural(span.nights, "night")}`} />
          <Fact label="Travel" value={tour.travelModeLabel ?? tour.travelMode ?? "Not said"} />
        </div>

        <Table
          minWidth={520}
          head={
            <>
              <HeadCell width={90}>Day</HeadCell>
              <HeadCell>City</HeadCell>
              <HeadCell>Night</HeadCell>
              <HeadCell width={110} align="right">
                Shops picked
              </HeadCell>
            </>
          }
        >
          {days.map((d, i) => (
            <Row key={d.date} striped={i % 2 === 1}>
              <Cell className="text-ink">{dayLabel(d.date)}</Cell>
              <Cell>{d.cities.join(", ") || "—"}</Cell>
              <Cell>{d.night ?? "Home"}</Cell>
              <Cell align="right">{d.shops}</Cell>
            </Row>
          ))}
        </Table>

        <p className="rounded-[6px] bg-brand-soft px-4 py-2.5 text-[13px] text-brand-hover">
          {review.shops
            ? `${plural(review.shops, "shop")} picked from his book. ${review.staleShops} of them not visited in 60 days.`
            : "No shops picked on these days yet — he picks them once the days are agreed."}
        </p>

        {tour.purpose && !tour.proposedById ? (
          <p className="text-[13px] text-body">
            <span className="font-medium text-ink">Why: </span>
            {tour.purpose}
          </p>
        ) : null}

        {review.approvalState === "approved" || review.approvalState === "partially_approved" ? (
          <TripTimes tourId={tour.id} startedAt={tour.startedAt} endedAt={tour.endedAt} />
        ) : null}

        <div>
          <span className="mb-1.5 block text-[13px] font-semibold text-ink">Advance to pay</span>
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={cx(
                "flex h-10 min-w-[220px] flex-1 items-center rounded-control border bg-surface px-3 focus-within:border-brand",
                "border-line",
              )}
            >
              <span className="mr-1.5 text-muted">₹</span>
              <PaiseInput
                paise={advance}
                onPaise={setAdvance}
                disabled={decided || busy}
                aria-label="Advance to pay"
                className="min-w-0 flex-1 border-none bg-transparent text-[15px] font-semibold text-ink outline-none"
              />
            </span>
            <span className="text-[12px] text-muted">
              {[asked != null ? `He asked ${money(asked)}` : "He named no figure", policy != null ? `policy ${money(policy)}` : null]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
          {rates && policy != null ? (
            <p className="mt-1.5 text-[12px] text-muted">
              {plural(span.nights, "night")} × {money(rates.hotelPerNightPaise ?? 0)} hotel +{" "}
              {plural(span.days, "day")} × {money(rates.dailyPaise ?? 0)} meals. Paid by GPay; settled when the tour
              ends.
            </p>
          ) : (
            <p className="mt-1.5 text-[12px] text-muted">No expense policy prices this tour — type the advance.</p>
          )}
        </div>

        <p className="flex items-start gap-2 text-[13px] text-body">
          <span className="mt-0.5 flex-none text-brand">
            <SalesIcon name="tick" size={14} />
          </span>
          <span>
            <span className="font-semibold text-ink">Outstation mode for these {plural(span.days, "day")}.</span> His
            day may stay open overnight for night travel, and away from base is expected.
          </span>
        </p>
      </div>

      <div className="flex flex-none items-center justify-between gap-3 border-t border-line px-5 py-4">
        <Button
          disabled={decided || busy}
          title={decided ? "Already decided." : undefined}
          onClick={() => {
            setReason("");
            setSendingBack(true);
          }}
        >
          Send back
        </Button>
        <Button
          tone="primary"
          disabled={decided || busy}
          title={decided ? "Already decided." : undefined}
          onClick={() => void approve()}
        >
          {busy ? "Saving…" : advance ? `Approve tour · pay ${money(advance)}` : "Approve tour"}
        </Button>
      </div>

      <ReasonModal
        open={sendingBack}
        title="Send the tour back"
        subject={`${tour.userName} · ${tourRangeLabel(tour.startDate, tour.endDate)}`}
        fieldLabel="What should he change?"
        reason={reason}
        onReasonChange={setReason}
        confirmLabel="Send back"
        busy={busy}
        error={error}
        onClose={() => setSendingBack(false)}
        onConfirm={() => void sendBack()}
      />
    </Drawer>
  );
}

/** When he actually left and came back — what the tour's meals are worked out from. */
function TripTimes({ tourId, startedAt, endedAt }: { tourId: string; startedAt: string | null; endedAt: string | null }) {
  const router = useRouter();
  const toast = useToast();
  const [start, setStart] = React.useState(startedAt ?? "");
  const [end, setEnd] = React.useState(endedAt ?? "");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const unchanged = start === (startedAt ?? "") && end === (endedAt ?? "");

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const result = await setTourTripTimes({ tourId, startedAt: start, endedAt: end });
      if (!result.ok) return setError(result.error);
      toast.push(result.message ?? "Tour times saved.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const box = "h-10 w-full rounded-control border border-line bg-surface px-3 text-[14px] text-ink focus:border-brand";
  return (
    <div className="space-y-2 rounded-[6px] border border-line bg-surface p-3">
      <span className="block text-[13px] font-semibold text-ink">Actual tour times</span>
      {error ? <Banner tone="danger" title="That did not save" body={error} /> : null}
      <div className="grid grid-cols-2 gap-2.5">
        <label className="text-[12px] text-muted">
          Left
          <input type="datetime-local" className={box} value={start} disabled={busy} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="text-[12px] text-muted">
          Came back
          <input type="datetime-local" className={box} value={end} disabled={busy} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      <div className="flex items-center justify-between gap-3">
        <p className="text-[12px] text-muted">
          The tour starts on the day he left, and meals follow these times. Leave “Came back” blank while he is out.
        </p>
        <Button disabled={busy || unchanged} title={unchanged ? "Nothing changed." : undefined} onClick={() => void save()}>
          {busy ? "Saving…" : "Save times"}
        </Button>
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-[6px] border border-line bg-surface px-3 py-2">
      <div className="text-[11px] text-muted">{label}</div>
      <div className="text-[15px] font-semibold text-ink">{value}</div>
    </div>
  );
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Wed 16" — spelled by hand, as team-tab.tsx explains. */
function dayLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d}`;
}
