"use client";

import * as React from "react";
import { Modal } from "@/components/ui/modal";
import { cx } from "@/components/ui/primitives";
import { SalesIcon } from "@/components/console/icons";
import { minutesWords } from "@/lib/engines/salesman-day";
import {
  changedReadings,
  signalClass,
  soundClass,
  type PhoneDaySummary,
  type PhoneReading,
  type ReadingField,
} from "@/lib/engines/phone-day";
import { downloadCsv, toCsv } from "@/lib/csv";
import { PhoneLanes, PhoneLegend, batteryWords, hm, lateWords } from "./phone-strip";

/* ---------------------------------------------------------------------------
 * EVERY READING THE PHONE TOOK, opened from "Phone today".
 *
 * "Only changes" is the default because a day is several hundred readings and
 * the dozen that matter are the ones where something changed; "Every minute"
 * is there for the manager who wants the raw record, and both export. The
 * "Reached office" column is what proves a dead zone: a reading taken at 14:02
 * and received at 14:48 was read with no signal and sent when it came back.
 * ------------------------------------------------------------------------- */

const RINGER_WORD: Record<string, string> = { normal: "Ringing", vibrate: "Vibrate", silent: "Silent" };
const NETWORK_WORD: Record<string, string> = { wifi: "Wi-Fi", cellular: "Mobile", none: "None" };
/** A reading that reached the office this long after it was taken is called late. */
const LATE_MS = 2 * 60_000;

type Row = { reading: PhoneReading; changed: ReadingField[] };

function rowTone(r: PhoneReading, lowPercent: number): string {
  if (signalClass(r) === "none") return "bg-danger-soft";
  if (r.batteryPercent !== null && r.batteryPercent <= lowPercent && r.batteryCharging !== true) return "bg-danger-soft";
  const sound = soundClass(r);
  if (sound === "silent" || sound === "dnd" || signalClass(r) === "weak") return "bg-warn-soft";
  return "";
}

export function PhoneReadingsDialog({
  open,
  onClose,
  name,
  dayWords,
  readings,
  summary,
  axis,
  holdMs,
  lowPercent,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  dayWords: string;
  readings: PhoneReading[];
  summary: PhoneDaySummary;
  axis: { startMs: number; endMs: number; ticks: number[] };
  holdMs: number;
  lowPercent: number;
}) {
  const [every, setEvery] = React.useState(false);
  const [problemsOnly, setProblemsOnly] = React.useState(false);

  const changes = React.useMemo(() => changedReadings(readings, lowPercent), [readings, lowPercent]);
  const all = React.useMemo<Row[]>(() => readings.map((reading) => ({ reading, changed: [] })), [readings]);
  const shown = (every ? all : changes).filter((r) => !problemsOnly || rowTone(r.reading, lowPercent) !== "");

  const exportCsv = () => {
    const rows = (every ? all : changes).map(({ reading: r }) => [
      hm(r.at),
      r.batteryPercent,
      r.batteryCharging == null ? "" : r.batteryCharging ? "Yes" : "No",
      r.network ? NETWORK_WORD[r.network] ?? r.network : "",
      r.cellGen ?? "",
      r.signalLevel ?? "",
      r.carrier ?? "",
      r.ringer ? RINGER_WORD[r.ringer] ?? r.ringer : "",
      r.dnd == null ? "" : r.dnd ? "On" : "Off",
      r.receivedAt ? hm(r.receivedAt) : "",
    ]);
    downloadCsv(
      `phone-readings-${name.replace(/\s+/g, "-").toLowerCase()}.csv`,
      toCsv(["Time", "Battery %", "Charging", "Data", "Network", "Signal (0-4)", "Carrier", "Sound", "Do Not Disturb", "Reached office"], rows),
    );
  };

  const last = summary.last;
  const noSignal = summary.signal.filter((s) => s.value === "none");
  const dndOn = summary.sound.length > 0 && summary.sound[summary.sound.length - 1]!.value === "dnd";
  const bold = (on: boolean) => (on ? "font-semibold text-ink" : "");

  return (
    <Modal open={open} onClose={onClose} title={null} width={1160}>
      <div className="-mx-6 -my-5">
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div>
            <h2 className="text-[18px] font-semibold text-heading">Phone today — {name}</h2>
            <p className="mt-1 text-[13px] text-muted">
              {dayWords} · read every minute from {hm(summary.first?.at)} · last reading {hm(last?.at)} · nothing is
              read after punch-out
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex size-9 flex-none cursor-pointer items-center justify-center rounded-[8px] border border-line text-body hover:bg-canvas"
          >
            <SalesIcon name="close" size={16} />
          </button>
        </header>

        <div className="grid grid-cols-4 border-b border-line">
          <Tile
            label="Battery"
            value={last?.batteryPercent != null ? `${last.batteryPercent}% ${last.batteryCharging ? "· charging" : "now"}` : "—"}
            foot={[
              summary.first?.batteryPercent != null ? `Started ${summary.first.batteryPercent}%` : null,
              summary.lowest ? `lowest ${summary.lowest.percent}% at ${hm(summary.lowest.at)}` : null,
              summary.charges.length
                ? `charged ${summary.charges.length === 1 ? "once" : `${summary.charges.length} times`}`
                : null,
              batteryWords(summary),
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          <Tile
            label="Signal"
            tone={summary.noSignalMinutes ? "danger" : undefined}
            value={summary.noSignalMinutes ? `No signal ${minutesWords(summary.noSignalMinutes)}` : "Signal all day"}
            foot={[
              noSignal.length ? noSignal.map((s) => `${hm(s.startAt)}–${hm(s.endAt)}`).join(", ") : null,
              summary.weakMinutes ? `weak for ${minutesWords(summary.weakMinutes)}` : null,
              summary.carriers.length ? `${summary.carriers.join(", ")}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          <Tile
            label="Sound"
            tone={summary.silentMinutes || summary.dndMinutes ? "warn" : undefined}
            value={
              summary.silentMinutes
                ? `Silent ${minutesWords(summary.silentMinutes)}`
                : summary.dndMinutes
                  ? `DND ${minutesWords(summary.dndMinutes)}`
                  : "Ringing all day"
            }
            foot={[
              summary.silentMinutes && summary.dndMinutes ? `Do Not Disturb ${minutesWords(summary.dndMinutes)}` : null,
              dndOn ? "Do Not Disturb still on" : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          <Tile
            label="Data"
            value={
              readings.some((r) => r.network === "wifi")
                ? readings.some((r) => r.network === "cellular")
                  ? "Mobile and Wi-Fi"
                  : "Wi-Fi"
                : "Mobile data"
            }
            foot={lateWords(summary) ?? "Every reading arrived as it was taken"}
            last
          />
        </div>

        <div className="px-6 pt-4 pb-1.5">
          <PhoneLanes
            readings={readings}
            summary={summary}
            axis={axis}
            holdMs={holdMs}
            lowPercent={lowPercent}
            batteryHeight={110}
          />
          <div className="mt-2.5">
            <PhoneLegend />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 px-6 py-3">
          <div className="inline-flex overflow-hidden rounded-[8px] border border-line" role="group" aria-label="Which readings">
            <button
              type="button"
              aria-pressed={!every}
              onClick={() => setEvery(false)}
              className={cx("h-8 cursor-pointer px-3 text-[13px]", !every ? "bg-brand-soft font-medium text-brand-hover" : "bg-surface text-body")}
            >
              Only changes ({changes.length})
            </button>
            <button
              type="button"
              aria-pressed={every}
              onClick={() => setEvery(true)}
              className={cx(
                "h-8 cursor-pointer border-l border-line px-3 text-[13px]",
                every ? "bg-brand-soft font-medium text-brand-hover" : "bg-surface text-body",
              )}
            >
              Every minute ({readings.length.toLocaleString("en-IN")})
            </button>
          </div>
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-1.5 text-[13px] text-body">
              <input type="checkbox" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} />
              Problems only
            </label>
            <button
              type="button"
              onClick={exportCsv}
              className="inline-flex h-8 cursor-pointer items-center rounded-[8px] border border-line bg-surface px-3 text-[13px] font-medium text-body hover:bg-canvas"
            >
              Export CSV
            </button>
          </div>
        </div>

        <div className="overflow-x-auto px-6 pb-5">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                {["Time", "Battery", "Charging", "Data", "Network", "Signal", "Carrier", "Sound", "Do Not Disturb", "Reached office"].map((h) => (
                  <th key={h} className="bg-ink px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-white">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(({ reading: r, changed }) => {
                const late = r.receivedAt && r.receivedAt.getTime() - r.at.getTime() > LATE_MS;
                const has = (f: ReadingField) => changed.includes(f);
                return (
                  <tr key={r.at.getTime()} className={cx("border-b border-divider", rowTone(r, lowPercent))}>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums">{hm(r.at)}</td>
                    <td className={cx("px-3 py-2 tabular-nums", bold(has("batteryPercent")))}>
                      {r.batteryPercent != null ? `${r.batteryPercent}%` : "—"}
                    </td>
                    <td className={cx("px-3 py-2", bold(has("batteryCharging")))}>
                      {r.batteryCharging == null ? "—" : r.batteryCharging ? "Yes" : "No"}
                    </td>
                    <td className={cx("px-3 py-2", bold(has("network")))}>
                      {r.network ? NETWORK_WORD[r.network] ?? r.network : "—"}
                    </td>
                    <td className={cx("px-3 py-2", bold(has("cellGen")))}>{r.network === "none" ? "—" : r.cellGen ?? "—"}</td>
                    <td className={cx("px-3 py-2 whitespace-nowrap", bold(has("signalLevel")))}>
                      {r.signalLevel != null ? `${r.signalLevel} of 4` : "—"}
                    </td>
                    <td className={cx("px-3 py-2", bold(has("carrier")))}>{r.network === "none" ? "—" : r.carrier ?? "—"}</td>
                    <td className={cx("px-3 py-2", bold(has("ringer")))}>{r.ringer ? RINGER_WORD[r.ringer] ?? r.ringer : "—"}</td>
                    <td className={cx("px-3 py-2", bold(has("dnd")))}>{r.dnd == null ? "—" : r.dnd ? "On" : "Off"}</td>
                    <td className={cx("px-3 py-2 whitespace-nowrap tabular-nums", late ? "text-danger" : "text-muted")}>
                      {r.receivedAt
                        ? late
                          ? `${hm(r.receivedAt)} · ${minutesWords((r.receivedAt.getTime() - r.at.getTime()) / 60_000)} late`
                          : hm(r.receivedAt)
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!shown.length ? <p className="py-6 text-center text-[13px] text-muted">Nothing to show with these filters.</p> : null}
          <p className="mt-2.5 text-[12px] text-muted">
            &ldquo;Only changes&rdquo; shows a row whenever something in it changed (bold), plus the first and last reading.
            Shaded rows are the ones a manager may want to ask about. With no signal the phone keeps reading and sends the
            readings once it is back online.
          </p>
        </div>
      </div>
    </Modal>
  );
}

function Tile({
  label,
  value,
  foot,
  tone,
  last,
}: {
  label: string;
  value: string;
  foot: string;
  tone?: "danger" | "warn";
  last?: boolean;
}) {
  return (
    <div
      className={cx(
        "px-5 py-3.5",
        last ? "" : "border-r border-divider",
        tone === "danger" ? "bg-danger-soft text-danger" : tone === "warn" ? "bg-warn-soft text-warn-ink" : "",
      )}
    >
      <div className={cx("text-[12px]", tone ? "" : "text-muted")}>{label}</div>
      <div className={cx("mt-0.5 text-[20px] font-semibold", tone ? "" : "text-heading")}>{value}</div>
      {foot ? <div className={cx("mt-0.5 text-[12px]", tone ? "" : "text-muted")}>{foot}</div> : null}
    </div>
  );
}
