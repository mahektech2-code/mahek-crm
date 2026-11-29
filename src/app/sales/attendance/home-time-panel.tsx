"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { APP_TIMEZONE } from "@/lib/business-date";
import { restoreHomeTime } from "@/lib/actions/sales";
import { Pill } from "@/components/console/parts";
import { useToast } from "@/components/ui/toast";
import {
  distanceWords,
  durationWords,
  homeFlags,
  unmeasuredWords,
  type HomeFacts,
} from "@/lib/home-time-labels";

/**
 * HOME TIME, at the top of the day check: what the trail proves about the
 * time he spent at home while punched in, and the one control that answers it
 * — counting it back, with a written reason, or leaving it deducted.
 *
 * Drawn from the roll-call's own row rather than fetched: the figures are
 * already on it, and the dialog re-renders with the row after a refresh.
 * docs/agents/home-time-and-field-integrity.md.
 */
export type HomePanelDay = HomeFacts & {
  dayId: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  homeLeftAt: string | null;
  homeBackAt: string | null;
  homeClosedAt: string | null;
  homeStartSeconds: number | null;
  homeEndSeconds: number | null;
  beyondNearHomeSeconds: number | null;
  homeRestoredByName: string | null;
  homeRestoreReason: string | null;
  regularisationReason: string | null;
  nearHomeKm: number;
  stillSeconds: number | null;
  vehicleSeconds: number | null;
  homeEvents: number | null;
};

export function HomeTimePanel({ day }: { day: HomePanelDay }) {
  const router = useRouter();
  const toast = useToast();
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const unmeasured = unmeasuredWords(day.homeMeasured);
  const flags = homeFlags(day);
  const deduct = day.homeDeductSeconds ?? 0;
  const restored = day.homeRestoredAt != null;

  async function decide(restore: boolean) {
    setBusy(true);
    const result = await restoreHomeTime({ dayId: day.dayId, restore, reason });
    setBusy(false);
    if (!result.ok) return toast.push(result.error, "error");
    toast.push(result.message ?? "Saved");
    setReason("");
    router.refresh();
  }

  return (
    <section className="mb-4 rounded-card border border-line bg-surface p-4" aria-label="Home time">
      <div className="mb-2 text-[11px] font-medium tracking-label text-muted uppercase">Home time, from the trail</div>

      {unmeasured ? (
        <p className="text-[13px] text-body">
          Not measured: {unmeasured}.
          {day.homeMeasured === "no_pin" ? " Set his pin on Home pins and his days are measured from then on." : null}
        </p>
      ) : (
        <>
          <ol className="mb-3 flex flex-wrap gap-x-6 gap-y-1 text-[13px] text-body">
            <li>Punched in <strong className="text-ink">{clock(day.checkInAt)}</strong></li>
            <li>
              Left home{" "}
              <strong className="text-ink">{day.homeLeftAt ? clock(day.homeLeftAt) : "not yet"}</strong>
              {day.homeLeftAt && day.checkInAt ? (
                <span className="text-muted"> · {durationWords((Date.parse(day.homeLeftAt) - Date.parse(day.checkInAt)) / 1000)} after</span>
              ) : null}
            </li>
            <li>Back home <strong className="text-ink">{day.homeBackAt ? clock(day.homeBackAt) : "not yet"}</strong></li>
            <li>
              {day.checkOutAt ? (
                <>Punched out <strong className="text-ink">{clock(day.checkOutAt)}</strong></>
              ) : day.homeClosedAt ? (
                <>Closed at home <strong className="text-ink">{clock(day.homeClosedAt)}</strong></>
              ) : (
                <span className="text-muted">Still open</span>
              )}
            </li>
          </ol>

          <div className="mb-3 grid grid-cols-2 gap-3 md:grid-cols-4">
            <Figure label="At home, morning" value={durationWords(day.homeStartSeconds)} />
            <Figure label="At home, evening" value={durationWords(day.homeEndSeconds)} />
            <Figure
              label={restored ? "Was deducted" : "Not counted"}
              value={durationWords(deduct)}
              tone={deduct && !restored ? "warn" : undefined}
              sub="past the grace"
            />
            <Figure
              label="Furthest from home"
              value={distanceWords(day.furthestFromHomeM)}
              tone={day.nearHome === "stayed_near" ? "danger" : undefined}
              sub={`${durationWords(day.beyondNearHomeSeconds)} past ${day.nearHomeKm} km`}
            />
          </div>
        </>
      )}

      {day.stillSeconds != null || day.vehicleSeconds != null || day.homeEvents != null ? (
        <p className="mb-3 text-[12px] text-muted">
          {day.vehicleSeconds != null ? `Moving in a vehicle ${durationWords(day.vehicleSeconds)}. ` : null}
          {day.stillSeconds != null ? `Still ${durationWords(day.stillSeconds)}. ` : null}
          {day.homeEvents != null ? `The phone itself reported crossing the home circle ${day.homeEvents} time${day.homeEvents === 1 ? "" : "s"}.` : null}
        </p>
      ) : null}

      {flags.length ? (
        <div className="mb-3 flex flex-wrap gap-1.5">
          {flags.map((f) => (
            <span key={f.word} title={f.title}>
              <Pill tone={f.tone === "danger" ? "danger" : f.tone === "success" ? "success" : f.tone === "warn" ? "warn" : "neutral"}>
                {f.word}
              </Pill>
            </span>
          ))}
        </div>
      ) : null}

      {restored ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
          <p className="text-[13px] text-body">
            Counted back by {day.homeRestoredByName ?? "a manager"}: “{day.homeRestoreReason}”
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide(false)}
            className="h-8.5 cursor-pointer rounded-control border border-line bg-surface px-3.5 text-[13px] font-medium text-ink hover:bg-canvas disabled:opacity-60"
          >
            Deduct it again
          </button>
        </div>
      ) : deduct > 0 ? (
        <div className="border-t border-divider pt-3">
          <h3 className="text-sm font-semibold text-heading">Count the home time back</h3>
          <p className="mt-0.5 mb-2 text-[13px] text-body">
            When he really was working from home, on customer calls or waiting for a delivery. The{" "}
            {durationWords(deduct)} is added back and the day is judged again. The trail and your reason stay on the day.
          </p>
          <label className="block text-[11px] font-medium tracking-label text-muted uppercase">
            Reason
            <textarea
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="mt-1 block w-full rounded-control border border-line-strong px-2.5 py-2 text-sm tracking-normal text-ink normal-case"
            />
          </label>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
            <span className="text-[12px] text-muted">
              {day.regularisationReason ? `He asked for a correction: “${day.regularisationReason}”` : null}
            </span>
            <button
              type="button"
              disabled={busy || reason.trim().length < 10}
              title={reason.trim().length < 10 ? "Write why it counts, at least a sentence" : undefined}
              onClick={() => void decide(true)}
              className="h-8.5 cursor-pointer rounded-control bg-brand px-3.5 text-[13px] font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-60"
            >
              Count {durationWords(deduct)} back
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function Figure({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "warn" | "danger" }) {
  const skin =
    tone === "warn" ? "border-warn-line bg-warn-soft text-warn-ink" : tone === "danger" ? "border-danger-soft bg-danger-soft text-danger" : "border-line";
  return (
    <div className={`flex flex-col gap-1 rounded-card border px-3.5 py-3 ${skin}`}>
      <span className={`text-[13px] font-semibold ${tone ? "" : "text-muted"}`}>{label}</span>
      <span className="text-xl font-semibold tabular-nums">{value}</span>
      {sub ? <span className={`text-[12px] ${tone ? "" : "text-muted"}`}>{sub}</span> : null}
    </div>
  );
}

function clock(at: string | null): string {
  if (!at) return "not yet";
  return new Intl.DateTimeFormat("en-GB", { timeZone: APP_TIMEZONE, hour: "2-digit", minute: "2-digit", hour12: false }).format(
    new Date(at),
  );
}
