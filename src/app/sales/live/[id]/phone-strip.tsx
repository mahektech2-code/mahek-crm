"use client";

import * as React from "react";
import { APP_TIMEZONE } from "@/lib/business-date";
import { minutesWords } from "@/lib/engines/salesman-day";
import type { PhoneDaySummary, PhoneReading, SignalClass, SoundClass, Stretch } from "@/lib/engines/phone-day";
import { plural } from "@/components/console/words";

/* ---------------------------------------------------------------------------
 * "PHONE TODAY" — the battery as a line, the signal and the sound as two bands,
 * on one time axis with the day's trail, so "why did the trail stop at two" and
 * "why did nobody pick up at noon" are answered by looking rather than asking.
 *
 * The lanes are drawn twice — small on the day screen and large in the window
 * with every reading — and are one component so the two cannot disagree.
 * Every colour that must be told apart differs in lightness as well as hue.
 * ------------------------------------------------------------------------- */

export const SIGNAL_COLOUR: Record<Exclude<SignalClass, "unknown">, string> = {
  good: "#C9D8F5",
  weak: "#F5D98A",
  none: "#B3261E",
};

export const SOUND_COLOUR: Record<Exclude<SoundClass, "unknown">, string> = {
  ring: "#E3E6EC",
  silent: "#8A5C05",
  dnd: "#5C3D03",
};

export function hm(at: Date | number | null | undefined): string {
  if (at == null) return "—";
  return new Date(at).toLocaleTimeString("en-GB", { timeZone: APP_TIMEZONE, hour: "2-digit", minute: "2-digit" });
}

/** The axis: whole hours either side of the day. */
export function dayAxis(fromMs: number, toMs: number): { startMs: number; endMs: number; ticks: number[] } {
  const H = 3_600_000;
  /* IST is a whole number of hours and a half off UTC, so round in IST. */
  const offset = 5.5 * H;
  const startMs = Math.floor((fromMs + offset) / H) * H - offset;
  const endMs = Math.max(startMs + H, Math.ceil((toMs + offset) / H) * H - offset);
  const ticks: number[] = [];
  for (let t = startMs; t <= endMs; t += H) ticks.push(t);
  return { startMs, endMs, ticks };
}

const pct = (ms: number, a: { startMs: number; endMs: number }) =>
  Math.max(0, Math.min(100, ((ms - a.startMs) / (a.endMs - a.startMs)) * 100));

function Band<V extends string>({
  stretches,
  colours,
  label,
  axis,
  height,
  textOn,
}: {
  stretches: Stretch<V>[];
  colours: Partial<Record<V, string>>;
  label: (s: Stretch<V>) => string | null;
  axis: { startMs: number; endMs: number };
  height: number;
  /** Which values are dark enough to carry white text. */
  textOn: V[];
}) {
  return (
    <div className="relative overflow-hidden rounded-[6px] bg-canvas" style={{ height }}>
      {stretches.map((s, i) => {
        const left = pct(s.startAt.getTime(), axis);
        const width = Math.max(0.3, pct(s.endAt.getTime(), axis) - left);
        const colour = colours[s.value];
        if (!colour) return null;
        const text = width > 7 && textOn.includes(s.value) ? label(s) : null;
        return (
          <div
            key={i}
            title={`${label(s) ?? s.value} · ${hm(s.startAt)}–${hm(s.endAt)}`}
            className="absolute top-0 bottom-0 flex items-center justify-center overflow-hidden text-[11px] font-semibold whitespace-nowrap text-white"
            style={{ left: `${left}%`, width: `${width}%`, background: colour }}
          >
            {text}
          </div>
        );
      })}
    </div>
  );
}

export function PhoneLanes({
  readings,
  summary,
  axis,
  holdMs,
  lowPercent,
  batteryHeight,
  bandHeight = 22,
}: {
  readings: PhoneReading[];
  summary: PhoneDaySummary;
  axis: { startMs: number; endMs: number; ticks: number[] };
  holdMs: number;
  lowPercent: number;
  batteryHeight: number;
  bandHeight?: number;
}) {
  /* The battery as lines broken wherever the readings are — a gap in the
     readings is not a straight drain between its two ends. */
  const lines: string[] = [];
  let current: string[] = [];
  let prevMs: number | null = null;
  for (const r of readings) {
    if (r.batteryPercent === null) continue;
    const t = r.at.getTime();
    if (prevMs !== null && t - prevMs > holdMs && current.length) {
      lines.push(current.join(" "));
      current = [];
    }
    current.push(`${(pct(t, axis) * 10).toFixed(1)},${100 - r.batteryPercent}`);
    prevMs = t;
  }
  if (current.length) lines.push(current.join(" "));

  const last = summary.last;
  let projection: string | null = null;
  if (summary.emptyAt && last?.batteryPercent != null) {
    const lastMs = last.at.getTime();
    const toMs = Math.min(axis.endMs, summary.emptyAt.getTime());
    if (toMs > lastMs) {
      const left = last.batteryPercent * (1 - (toMs - lastMs) / (summary.emptyAt.getTime() - lastMs));
      projection = `${(pct(lastMs, axis) * 10).toFixed(1)},${100 - last.batteryPercent} ${(pct(toMs, axis) * 10).toFixed(1)},${100 - left}`;
    }
  }

  const tags: { ms: number; text: string; tone: string; percent: number }[] = [];
  if (summary.first?.batteryPercent != null) {
    tags.push({ ms: summary.first.at.getTime(), text: `${summary.first.batteryPercent}%`, tone: "text-body", percent: summary.first.batteryPercent });
  }
  if (summary.lowest && summary.lowest.at.getTime() !== summary.first?.at.getTime()) {
    tags.push({
      ms: summary.lowest.at.getTime(),
      text: `${summary.lowest.percent}%`,
      tone: summary.lowest.percent <= lowPercent ? "text-danger" : "text-body",
      percent: summary.lowest.percent,
    });
  }
  if (last?.batteryPercent != null && last.at.getTime() !== summary.lowest?.at.getTime()) {
    tags.push({ ms: last.at.getTime(), text: `${last.batteryPercent}%`, tone: "text-body", percent: last.batteryPercent });
  }

  const label = "text-[12px] text-muted";
  return (
    <div className="grid grid-cols-[90px_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
      <div className={label}>Battery</div>
      <div className="relative rounded-[6px] bg-canvas" style={{ height: batteryHeight }}>
        {summary.charges.map((c, i) => {
          const left = pct(c.startAt.getTime(), axis);
          const right = pct((c.endAt ?? summary.last?.at ?? c.startAt).getTime(), axis);
          return (
            <div
              key={i}
              className="absolute top-0 bottom-0 bg-success-soft"
              style={{ left: `${left}%`, width: `${Math.max(0.5, right - left)}%` }}
              title={`Charging ${hm(c.startAt)}–${c.endAt ? hm(c.endAt) : "still"}`}
            >
              {right - left > 6 ? <span className="absolute top-1 left-1 text-[11px] font-medium text-success">Charging</span> : null}
            </div>
          );
        })}
        <div className="absolute right-0 left-0 border-t border-dashed border-line-strong" style={{ top: `${100 - lowPercent}%` }} />
        <span className="absolute right-1.5 text-[11px] text-muted" style={{ top: `calc(${100 - lowPercent}% - 15px)` }}>
          {lowPercent}% low
        </span>
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full" aria-hidden>
          {lines.map((points, i) => (
            <polyline key={i} points={points} fill="none" stroke="#6835FB" strokeWidth={2.5} vectorEffect="non-scaling-stroke" />
          ))}
          {projection ? (
            <polyline points={projection} fill="none" stroke="#6835FB" strokeWidth={2} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          ) : null}
        </svg>
        {tags.map((t, i) => (
          <span
            key={i}
            className={`absolute text-[11px] font-semibold ${t.tone}`}
            style={{
              left: `min(calc(${pct(t.ms, axis)}% + 4px), calc(100% - 34px))`,
              top: `clamp(2px, calc(${100 - t.percent}% - 16px), calc(100% - 16px))`,
            }}
          >
            {t.text}
          </span>
        ))}
      </div>

      <div className={label}>Signal</div>
      <Band
        stretches={summary.signal}
        colours={SIGNAL_COLOUR}
        label={(s) => (s.value === "none" ? `No signal ${minutesWords(s.minutes)}` : s.value === "weak" ? "Weak" : "Good")}
        axis={axis}
        height={bandHeight}
        textOn={["none"]}
      />

      <div className={label}>Sound</div>
      <Band
        stretches={summary.sound}
        colours={SOUND_COLOUR}
        label={(s) =>
          s.value === "silent" ? `Silent ${minutesWords(s.minutes)}` : s.value === "dnd" ? "DND" : "Ringing"
        }
        axis={axis}
        height={bandHeight}
        textOn={["silent", "dnd"]}
      />

      <div />
      <div className="relative h-4 text-[11px] text-faint tabular-nums">
        {axis.ticks.map((t, i) => (
          <span
            key={t}
            className="absolute"
            style={{
              left: `${pct(t, axis)}%`,
              transform: i === 0 ? "none" : i === axis.ticks.length - 1 ? "translateX(-100%)" : "translateX(-50%)",
            }}
          >
            {hm(t)}
          </span>
        ))}
      </div>
    </div>
  );
}

function Swatch({ colour, children }: { colour: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-block size-2.5 rounded-[2px]" style={{ background: colour }} />
      {children}
    </span>
  );
}

export function PhoneLegend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-muted">
      <Swatch colour={SIGNAL_COLOUR.good}>4G / 5G / Wi-Fi</Swatch>
      <Swatch colour={SIGNAL_COLOUR.weak}>2G / weak</Swatch>
      <Swatch colour={SIGNAL_COLOUR.none}>No signal</Swatch>
      <Swatch colour={SOUND_COLOUR.ring}>Ringing</Swatch>
      <Swatch colour={SOUND_COLOUR.silent}>Silent or vibrate</Swatch>
      <Swatch colour={SOUND_COLOUR.dnd}>Do Not Disturb</Swatch>
      <span>Dashed line = where the battery is heading</span>
    </div>
  );
}

export function PhoneStrip({
  readings,
  summary,
  axis,
  holdMs,
  lowPercent,
  onOpen,
}: {
  readings: PhoneReading[];
  summary: PhoneDaySummary;
  axis: { startMs: number; endMs: number; ticks: number[] };
  holdMs: number;
  lowPercent: number;
  onOpen: () => void;
}) {
  return (
    <section className="flex-none rounded-[10px] border border-line bg-surface px-4 pt-3.5 pb-3 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h2 className="text-[15px] font-semibold text-heading">Phone today</h2>
          <span className="text-[12px] text-muted">Read every minute while he is punched in — nothing after punch-out</span>
        </div>
        <button
          type="button"
          onClick={onOpen}
          disabled={!readings.length}
          title={readings.length ? undefined : "The phone has not sent a reading for this day yet"}
          className="inline-flex h-8 cursor-pointer items-center rounded-[8px] border border-line bg-surface px-3 text-[13px] font-medium text-body hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-50"
        >
          See every reading ({readings.length.toLocaleString("en-IN")}) →
        </button>
      </div>
      {readings.length ? (
        <>
          <div className="mt-3">
            <PhoneLanes
              readings={readings}
              summary={summary}
              axis={axis}
              holdMs={holdMs}
              lowPercent={lowPercent}
              batteryHeight={72}
            />
          </div>
          <div className="mt-2.5">
            <PhoneLegend />
          </div>
        </>
      ) : (
        <p className="mt-2 text-[13px] text-muted">
          No readings from his phone for this day. Battery history starts the day this was deployed; signal and sound
          need the latest app.
        </p>
      )}
    </section>
  );
}

/** One line for the header: how long the battery lasts, or that it is charging. */
export function batteryWords(summary: PhoneDaySummary): string | null {
  const last = summary.last;
  if (!last || last.batteryPercent === null) return null;
  if (last.batteryCharging) return "charging";
  if (summary.emptyAt) return `lasts until about ${hm(summary.emptyAt)}`;
  return null;
}

export function lateWords(summary: PhoneDaySummary): string | null {
  return summary.late ? `${plural(summary.late, "reading")} arrived late, after the signal came back` : null;
}
