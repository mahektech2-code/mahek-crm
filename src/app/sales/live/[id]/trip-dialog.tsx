"use client";

import * as React from "react";
import { Modal } from "@/components/ui/modal";
import { cx } from "@/components/ui/primitives";
import { SalesIcon } from "@/components/console/icons";
import { plural } from "@/components/console/words";
import { metresWords, minutesWords } from "@/lib/engines/salesman-day";
import { hopMode, pointSpeeds } from "@/lib/engines/trip-motion";
import type { PhoneReading } from "@/lib/engines/phone-day";
import type { TrackPoint } from "@/lib/services/sales-service";
import type { TripFact } from "@/lib/services/salesman-day-service";
import { APP_TIMEZONE } from "@/lib/business-date";
import { downloadCsv, toCsv } from "@/lib/csv";
import { hm } from "./phone-strip";

/* ---------------------------------------------------------------------------
 * ONE TRIP, opened from its line in the timeline: how long it took and how far,
 * Ola's own time for the same two ends, how fast he went and where he went over
 * the limit, how he moved, and every point it was drawn from.
 *
 * Ola's ROUTE is asked for when the window opens (`/api/sales/live/trip-route`),
 * never before — it is one cached request, and most trips are never opened.
 * The window is keyed on the trip, so moving to the next one starts fresh.
 * ------------------------------------------------------------------------- */

const ACTIVITY_WORD: Record<string, string> = {
  in_vehicle: "In a vehicle",
  on_bicycle: "On a bicycle",
  walking: "Walking",
  running: "Running",
  still: "Still",
};

function hms(at: Date): string {
  return at.toLocaleTimeString("en-GB", { timeZone: APP_TIMEZONE, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** The reading in force at an instant: the latest taken at or before it. */
function readingAt(readings: PhoneReading[], ms: number): PhoneReading | null {
  let found: PhoneReading | null = null;
  for (const r of readings) {
    if (r.at.getTime() > ms) break;
    found = r;
  }
  return found;
}

function signalWords(r: PhoneReading | null): string {
  if (!r) return "—";
  if (r.network === "none") return "None";
  if (r.network === "wifi") return "Wi-Fi";
  const parts = [r.cellGen, r.signalLevel != null ? `${r.signalLevel} of 4` : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : "—";
}

function batteryWordsAt(r: PhoneReading | null): string {
  if (!r || r.batteryPercent == null) return "—";
  return r.batteryCharging ? `Charging ${r.batteryPercent}%` : `${r.batteryPercent}%`;
}

export function TripDialog({
  open,
  onClose,
  name,
  dayWords,
  salesmanId,
  day,
  trip,
  points,
  readings,
  speedLimitKmh,
  speedingMinSeconds,
  maxAccuracyM,
  onPrev,
  onNext,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  dayWords: string;
  salesmanId: string;
  day: string;
  trip: TripFact;
  points: TrackPoint[];
  readings: PhoneReading[];
  speedLimitKmh: number;
  speedingMinSeconds: number;
  maxAccuracyM: number;
  onPrev: (() => void) | null;
  onNext: (() => void) | null;
}) {
  const [ola, setOla] = React.useState<{ state: "loading" | "none" | "ready"; path: [number, number][] }>({
    state: "loading",
    path: [],
  });
  React.useEffect(() => {
    if (!open || trip.mode !== "vehicle") return;
    let gone = false;
    fetch(`/api/sales/live/trip-route?salesmanId=${encodeURIComponent(salesmanId)}&day=${day}&trip=${trip.index}`)
      .then((r) => (r.ok ? r.json() : { path: null }))
      .then((body: { path: [number, number][] | null }) => {
        if (!gone) setOla(body.path?.length ? { state: "ready", path: body.path } : { state: "none", path: [] });
      })
      .catch(() => {
        if (!gone) setOla({ state: "none", path: [] });
      });
    return () => {
      gone = true;
    };
  }, [open, salesmanId, day, trip.index, trip.mode]);

  const speeds = React.useMemo(() => pointSpeeds(points, maxAccuracyM), [points, maxAccuracyM]);
  const [onlyNotable, setOnlyNotable] = React.useState(true);

  const tookMinutes = (trip.endAt.getTime() - trip.startAt.getTime()) / 60_000;
  const movingMinutes = trip.vehicleMinutes + trip.footMinutes;
  const modeWord = trip.mode === "vehicle" ? "by vehicle" : trip.mode === "foot" ? "on foot" : "";
  const spellMinutes = trip.speeding.reduce((n, s) => n + s.seconds, 0) / 60;

  const rows = points.map((p, i) => {
    const kmh = speeds[i] ?? null;
    const reading = readingAt(readings, p.at.getTime());
    const over = kmh !== null && kmh > speedLimitKmh;
    const stopped = kmh !== null && kmh < 1.5;
    return { p, kmh, reading, over, stopped, mode: p.activity ? ACTIVITY_WORD[p.activity] ?? p.activity : null };
  });
  const shownRows = onlyNotable ? rows.filter((r, i) => r.over || r.stopped || i === 0 || i === rows.length - 1) : rows;

  const exportCsv = () =>
    downloadCsv(
      `trip-${trip.index}-${name.replace(/\s+/g, "-").toLowerCase()}.csv`,
      toCsv(
        ["Time", "Speed km/h", "Moving", "GPS accuracy m", "Latitude", "Longitude", "Battery", "Signal"],
        rows.map((r) => [
          hms(r.p.at),
          r.kmh != null ? Math.round(r.kmh) : "",
          r.mode ?? hopMode(r.p.activity, r.kmh),
          r.p.accuracyM ?? "",
          r.p.lat.toFixed(5),
          r.p.lng.toFixed(5),
          batteryWordsAt(r.reading),
          signalWords(r.reading),
        ]),
      ),
    );

  return (
    <Modal open={open} onClose={onClose} title={null} width={1160}>
      <div className="-mx-6 -my-5">
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div>
            <h2 className="text-[18px] font-semibold text-heading">
              Trip {trip.index}
              {modeWord ? ` · ${modeWord}` : ""} · {metresWords(trip.metres)}
            </h2>
            <p className="mt-1 text-[13px] text-muted">
              {name} · {dayWords} · {hm(trip.startAt)} – {hm(trip.endAt)}
            </p>
          </div>
          <div className="flex flex-none gap-2">
            <button type="button" onClick={onPrev ?? undefined} disabled={!onPrev} className={NAV}>
              ‹ Trip {trip.index - 1 > 0 ? trip.index - 1 : ""}
            </button>
            <button type="button" onClick={onNext ?? undefined} disabled={!onNext} className={NAV}>
              Trip {trip.index + 1} ›
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="inline-flex size-9 cursor-pointer items-center justify-center rounded-[8px] border border-line text-body hover:bg-canvas"
            >
              <SalesIcon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="grid grid-cols-5 border-b border-line">
          <Tile
            label="Took"
            value={minutesWords(tookMinutes)}
            foot={`${minutesWords(movingMinutes)} moving · ${minutesWords(trip.stillMinutes)} standing`}
          />
          <Tile label="Distance" value={metresWords(trip.metres)} foot="From the GPS trail" />
          {trip.ola ? (
            <Tile
              label="Ola expects"
              tone={trip.ola.slower ? "danger" : undefined}
              value={`${minutesWords(trip.ola.expectedSeconds / 60)} · ${metresWords(trip.ola.expectedMetres)}`}
              foot={
                trip.ola.extraSeconds > 60
                  ? `He took ${minutesWords(trip.ola.extraSeconds / 60)} longer${
                      trip.ola.extraMetres > 500 ? ` and went ${metresWords(trip.ola.extraMetres)} further` : ""
                    }`
                  : "About Ola's time"
              }
            />
          ) : (
            <Tile
              label="Ola expects"
              value="—"
              foot={trip.mode === "vehicle" ? "Ola had no time for this trip" : "Not checked on foot"}
            />
          )}
          <Tile
            label="Speed"
            value={trip.avgKmh != null ? `${Math.round(trip.avgKmh)} km/h average` : "—"}
            foot={trip.topKmh != null ? `Top ${Math.round(trip.topKmh)} km/h at ${hm(trip.topAt)}` : "No speed recorded"}
          />
          <Tile
            label="Speeding"
            tone={trip.speeding.length ? "warn" : undefined}
            value={trip.speeding.length ? `${plural(trip.speeding.length, "time")} · ${minutesWords(spellMinutes)}` : "None"}
            foot={`Over ${speedLimitKmh} km/h for ${speedingMinSeconds} s or more`}
            last
          />
        </div>

        <div className="grid grid-cols-2 gap-4 px-6 py-4">
          <section className="overflow-hidden rounded-[10px] border border-line">
            <div className="border-b border-divider px-3.5 py-2.5 text-[13px] font-semibold text-heading">
              His route{trip.mode === "vehicle" ? " and Ola's" : ""}
            </div>
            <RoutePicture points={points} olaPath={ola.path} speeding={trip.speeding} />
            <p className="px-3.5 py-2.5 text-[12px] text-muted">
              {trip.mode !== "vehicle"
                ? "Ola is only asked about trips made by vehicle."
                : ola.state === "loading"
                  ? "Asking Ola for its route…"
                  : ola.state === "none"
                    ? "Ola had no route for these two ends."
                    : "Ola's time is for its own fastest road route at that hour, from his first point to his last. A yardstick, not proof of a detour."}
            </p>
          </section>

          <section className="flex flex-col overflow-hidden rounded-[10px] border border-line">
            <div className="border-b border-divider px-3.5 py-2.5 text-[13px] font-semibold text-heading">Speed along the trip</div>
            <SpeedChart points={points} speeds={speeds} limit={speedLimitKmh} trip={trip} />
            <div className="mx-3.5 mt-3 text-[12px] text-muted">How he moved</div>
            <ModeBar trip={trip} />
            <p className="px-3.5 pt-2.5 pb-3 text-[12px] text-muted">
              From the phone&rsquo;s own motion sensor, checked against the speed: nobody walks at 25 km/h.
            </p>
          </section>
        </div>

        <div className="flex items-center justify-between px-6 pb-2">
          <h3 className="text-[15px] font-semibold text-heading">Speeding</h3>
          <span className="text-[12px] text-muted">
            Counted when over {speedLimitKmh} km/h for {speedingMinSeconds} seconds or more
          </span>
        </div>
        <div className="overflow-x-auto px-6 pb-4">
          {trip.speeding.length ? (
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  {["From", "To", "For", "Top speed", "Average", "Where", "Phone"].map((h) => (
                    <th key={h} className={TH}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {trip.speeding.map((s) => {
                  const r = readingAt(readings, s.startAt.getTime());
                  return (
                    <tr key={s.startAt.getTime()} className="border-b border-divider bg-warn-soft">
                      <td className={TD}>{hms(s.startAt)}</td>
                      <td className={TD}>{hms(s.endAt)}</td>
                      <td className={TD}>{s.seconds >= 60 ? `${Math.floor(s.seconds / 60)} min ${Math.round(s.seconds % 60)} s` : `${Math.round(s.seconds)} s`}</td>
                      <td className={cx(TD, "font-semibold text-warn-ink")}>{Math.round(s.topKmh)} km/h</td>
                      <td className={TD}>{Math.round(s.avgKmh)} km/h</td>
                      <td className={TD}>
                        <a href={`https://www.google.com/maps?q=${s.lat},${s.lng}`} target="_blank" rel="noopener noreferrer">
                          See where
                        </a>
                      </td>
                      <td className={TD}>
                        {r ? [r.dnd ? "Do Not Disturb" : r.ringer === "silent" ? "Silent" : r.ringer === "vibrate" ? "Vibrate" : r.ringer ? "Ringing" : null, r.batteryCharging ? "charging" : null].filter(Boolean).join(" · ") || "—" : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="rounded-[8px] border border-line px-3 py-3 text-[13px] text-muted">No speeding on this trip.</p>
          )}
        </div>

        <div className="flex items-center justify-between px-6 pb-2">
          <h3 className="text-[15px] font-semibold text-heading">Every point on this trip</h3>
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-1.5 text-[13px] text-body">
              <input type="checkbox" checked={onlyNotable} onChange={(e) => setOnlyNotable(e.target.checked)} />
              Only speeding and stops
            </label>
            <button type="button" onClick={exportCsv} className={NAV}>
              Export CSV
            </button>
          </div>
        </div>
        <div className="overflow-x-auto px-6 pb-5">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                {["Time", "Speed", "Moving", "GPS accuracy", "Position", "Battery", "Signal"].map((h) => (
                  <th key={h} className={TH}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shownRows.map((r) => (
                <tr key={r.p.at.getTime()} className={cx("border-b border-divider", r.over ? "bg-warn-soft" : "")}>
                  <td className={cx(TD, "tabular-nums")}>{hms(r.p.at)}</td>
                  <td className={cx(TD, "tabular-nums", r.over ? "font-semibold text-warn-ink" : "")}>
                    {r.kmh != null ? `${Math.round(r.kmh)} km/h` : "—"}
                  </td>
                  <td className={TD}>{r.mode ?? "—"}</td>
                  <td className={cx(TD, "tabular-nums")}>{r.p.accuracyM != null ? `${r.p.accuracyM} m` : "—"}</td>
                  <td className={cx(TD, "tabular-nums")}>
                    {r.p.lat.toFixed(4)}, {r.p.lng.toFixed(4)}
                  </td>
                  <td className={TD}>{batteryWordsAt(r.reading)}</td>
                  <td className={TD}>{signalWords(r.reading)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[12px] text-muted">
            {shownRows.length.toLocaleString("en-IN")} of {rows.length.toLocaleString("en-IN")} points shown.
            {onlyNotable ? " Untick to see every point." : ""}
          </p>
        </div>
      </div>
    </Modal>
  );
}

const NAV =
  "inline-flex h-9 cursor-pointer items-center rounded-[8px] border border-line bg-surface px-3 text-[13px] font-medium text-body hover:bg-canvas disabled:cursor-not-allowed disabled:text-faint";
const TH = "bg-ink px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-white";
const TD = "px-3 py-2 whitespace-nowrap";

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
      <div className={cx("mt-0.5 text-[18px] font-semibold", tone ? "" : "text-heading")}>{value}</div>
      <div className={cx("mt-0.5 text-[12px]", tone ? "" : "text-muted")}>{foot}</div>
    </div>
  );
}

/** His trail and Ola's route, projected flat onto one box — no map tiles, just the two shapes. */
function RoutePicture({
  points,
  olaPath,
  speeding,
}: {
  points: TrackPoint[];
  olaPath: [number, number][];
  speeding: TripFact["speeding"];
}) {
  const W = 520;
  const H = 250;
  const all: [number, number][] = [...points.map((p) => [p.lat, p.lng] as [number, number]), ...olaPath];
  if (all.length < 2) return <div className="h-[250px] bg-[#EEF1EA]" />;
  const lats = all.map((p) => p[0]);
  const lngs = all.map((p) => p[1]);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const spanX = Math.max(1e-6, (maxLng - minLng) * k);
  const spanY = Math.max(1e-6, maxLat - minLat);
  const scale = Math.min((W - 40) / spanX, (H - 40) / spanY);
  const ox = (W - spanX * scale) / 2;
  const oy = (H - spanY * scale) / 2;
  const xy = (lat: number, lng: number) => `${(ox + (lng - minLng) * k * scale).toFixed(1)},${(oy + (maxLat - lat) * scale).toFixed(1)}`;
  const his = points.map((p) => xy(p.lat, p.lng)).join(" ");
  const theirs = olaPath.map(([lat, lng]) => xy(lat, lng)).join(" ");
  const spells = speeding.map((s) =>
    points
      .filter((p) => p.at.getTime() >= s.startAt.getTime() && p.at.getTime() <= s.endAt.getTime())
      .map((p) => xy(p.lat, p.lng))
      .join(" "),
  );
  const first = points[0];
  const last = points[points.length - 1];
  return (
    <div className="relative bg-[#EEF1EA]">
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-[250px] w-full" role="img" aria-label="His trail, with Ola's route and the speeding stretches">
        {theirs ? <polyline points={theirs} fill="none" stroke="#B3261E" strokeWidth={3} strokeDasharray="2 7" strokeLinecap="round" /> : null}
        <polyline points={his} fill="none" stroke="#6835FB" strokeWidth={4} strokeLinejoin="round" strokeLinecap="round" />
        {spells.map((p, i) => (p ? <polyline key={i} points={p} fill="none" stroke="#FF7A59" strokeWidth={6} strokeLinecap="round" /> : null))}
        {first ? <circle cx={xy(first.lat, first.lng).split(",")[0]} cy={xy(first.lat, first.lng).split(",")[1]} r={6} fill="#1D7A45" /> : null}
        {last ? <circle cx={xy(last.lat, last.lng).split(",")[0]} cy={xy(last.lat, last.lng).split(",")[1]} r={6} fill="#1A1E28" /> : null}
      </svg>
      <div className="absolute bottom-2.5 left-3 flex flex-col gap-1 rounded-[6px] border border-line bg-surface px-2 py-1.5 text-[12px]">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-1 w-4 bg-brand" /> His trail
        </span>
        {theirs ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 border-t-[3px] border-dotted border-danger" /> Ola&rsquo;s route
          </span>
        ) : null}
        {spells.some(Boolean) ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-1 w-4 bg-coral" /> Speeding
          </span>
        ) : null}
      </div>
    </div>
  );
}

function SpeedChart({
  points,
  speeds,
  limit,
  trip,
}: {
  points: TrackPoint[];
  speeds: (number | null)[];
  limit: number;
  trip: TripFact;
}) {
  const startMs = trip.startAt.getTime();
  const span = Math.max(1, trip.endAt.getTime() - startMs);
  const top = Math.max(limit + 20, Math.ceil(((trip.topKmh ?? 0) + 10) / 10) * 10);
  const x = (ms: number) => (((ms - startMs) / span) * 650).toFixed(1);
  const y = (kmh: number) => (100 - (kmh / top) * 100).toFixed(1);
  const line = points
    .map((p, i) => (speeds[i] != null ? `${x(p.at.getTime())},${y(speeds[i]!)}` : null))
    .filter(Boolean)
    .join(" ");
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => startMs + f * span);
  return (
    <>
      <div className="relative mx-3.5 mt-3 ml-11 h-[190px]">
        <span className="absolute -top-1.5 -left-10 text-[11px] text-faint">{top}</span>
        <span className="absolute -left-10 text-[11px] font-semibold text-danger" style={{ top: `calc(${y(limit)}% - 6px)` }}>
          {limit}
        </span>
        <span className="absolute -bottom-1.5 -left-10 text-[11px] text-faint">0</span>
        {trip.speeding.map((s) => (
          <div
            key={s.startAt.getTime()}
            className="absolute top-0 bottom-0 bg-warn-soft"
            style={{
              left: `${((s.startAt.getTime() - startMs) / span) * 100}%`,
              width: `${Math.max(0.5, ((s.endAt.getTime() - s.startAt.getTime()) / span) * 100)}%`,
            }}
          />
        ))}
        <div className="absolute right-0 left-0 border-t-[1.5px] border-dashed border-danger" style={{ top: `${y(limit)}%` }} />
        <svg viewBox="0 0 650 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full" aria-hidden>
          <polyline points={line} fill="none" stroke="#6835FB" strokeWidth={2} vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      <div className="mx-3.5 mt-1.5 ml-11 flex justify-between text-[11px] text-faint tabular-nums">
        {ticks.map((t) => (
          <span key={t}>{hm(t)}</span>
        ))}
      </div>
    </>
  );
}

function ModeBar({ trip }: { trip: TripFact }) {
  const total = Math.max(0.01, trip.vehicleMinutes + trip.footMinutes + trip.stillMinutes);
  const parts = [
    { minutes: trip.vehicleMinutes, label: "In a vehicle", colour: "bg-brand" },
    { minutes: trip.footMinutes, label: "On foot", colour: "bg-success" },
    { minutes: trip.stillMinutes, label: "Still", colour: "bg-faint" },
  ].filter((p) => p.minutes >= 0.5);
  return (
    <div className="mx-3.5 mt-1.5 flex h-[22px] overflow-hidden rounded-[6px] text-[11px] font-semibold text-white">
      {parts.map((p) => {
        const share = (p.minutes / total) * 100;
        return (
          <div
            key={p.label}
            className={cx("flex items-center overflow-hidden px-2 whitespace-nowrap", p.colour)}
            style={{ width: `${share}%` }}
            title={`${p.label} · ${minutesWords(p.minutes)}`}
          >
            {share > 18 ? `${p.label} · ${minutesWords(p.minutes)}` : share > 8 ? minutesWords(p.minutes) : ""}
          </div>
        );
      })}
    </div>
  );
}
