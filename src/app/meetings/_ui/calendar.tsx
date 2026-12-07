"use client";

import Link from "next/link";
import { addDaysIso, durationLabel, endTime } from "@/lib/meetings/rules";
import type { MeetingRow } from "@/lib/meetings/service";
import { dayMonth, PageHead } from "./kit";
import { NewMeetingButton, useMeetingsUI } from "./meetings-ui";

/* A week, Monday first, an hour to 48px. Sunday shows only when something happened on it;
   a meeting with no time sits in the strip under the day's name. */

const TONE = {
  needs_review: ["#ece6ff", "#6835fb", "#2a1080"],
  reading: ["#eef0fb", "#343e96", "#1e2660"],
  failed: ["#fcebea", "#b3261e", "#6b1510"],
  reviewed: ["#e7f4ec", "#1d7a45", "#0f4527"],
} as const;

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

export function CalendarScreen({ monday, today, thisMonday, rows }: { monday: string; today: string; thisMonday: string; rows: MeetingRow[] }) {
  const { openMeeting } = useMeetingsUI();
  const sunday = addDaysIso(monday, 6);
  const days = Array.from({ length: rows.some((m) => m.heldOn === sunday) ? 7 : 6 }, (_, i) => addDaysIso(monday, i));
  const timed = rows.filter((m) => m.startsAt);
  const first = Math.min(9, ...timed.map((m) => Math.floor(toMin(m.startsAt!) / 60)));
  const last = Math.max(19, ...timed.map((m) => Math.ceil((toMin(m.startsAt!) + (m.durationMin ?? 30)) / 60)));
  const hours = Array.from({ length: Math.min(24, last) - first }, (_, i) => first + i);
  const H = 48;
  const untimed = rows.some((m) => !m.startsAt);
  const label = `${dayMonth(monday)} – ${dayMonth(days[days.length - 1])} ${monday.slice(0, 4)}`;

  return (
    <>
      <PageHead title="Calendar" sub={`${label} · times in IST`}>
        <div style={{ display: "flex", gap: 6 }}>
          <Link className="btn sm" href={`/meetings/calendar?week=${addDaysIso(monday, -7)}`} scroll={false}>
            ‹ Previous
          </Link>
          <Link className="btn sm" href="/meetings/calendar" scroll={false} aria-current={monday === thisMonday ? "page" : undefined} style={monday === thisMonday ? { background: "#f1ecff", borderColor: "#dcd1fc", color: "#5223e0" } : undefined}>
            This week
          </Link>
          <Link className="btn sm" href={`/meetings/calendar?week=${addDaysIso(monday, 7)}`} scroll={false}>
            Next ›
          </Link>
        </div>
        <NewMeetingButton />
      </PageHead>
      <div className="card" style={{ overflowX: "auto" }}>
        <div style={{ display: "grid", gridTemplateColumns: `56px repeat(${days.length},minmax(130px,1fr))`, minWidth: 860 }}>
          <div style={{ background: "#0f1b33", borderTopLeftRadius: 9 }} />
          {days.map((d, i) => (
            <div key={d} style={{ background: "#0f1b33", color: d === today ? "#ff7a59" : "#fff", padding: "10px 12px", display: "flex", alignItems: "baseline", ...(i === days.length - 1 ? { borderTopRightRadius: 9 } : {}) }}>
              <span style={{ fontSize: 11, letterSpacing: ".05em", textTransform: "uppercase", fontWeight: 700 }}>{new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short" }).format(new Date(`${d}T00:00:00Z`))}</span>
              <span style={{ fontSize: 16, fontWeight: 700, marginLeft: 6 }}>{Number(d.slice(8, 10))}</span>
            </div>
          ))}
          {untimed ? (
            <>
              <div style={{ fontSize: 10.5, color: "#9aa5ba", padding: "6px 8px", textAlign: "right", borderRight: "1px solid #e8edf4", borderBottom: "1px solid #e8edf4" }}>No time</div>
              {days.map((d) => (
                <div key={d} style={{ padding: 4, display: "grid", gap: 4, borderRight: "1px solid #e8edf4", borderBottom: "1px solid #e8edf4", alignContent: "start" }}>
                  {rows
                    .filter((m) => m.heldOn === d && !m.startsAt)
                    .map((m) => {
                      const t = TONE[m.state];
                      return (
                        <button key={m.id} className="calb" onClick={() => openMeeting(m.id)} style={{ position: "static", background: t[0], color: t[2], boxShadow: `inset 3px 0 0 ${t[1]}` }}>
                          <span style={{ display: "block", fontWeight: 600 }}>{m.title}</span>
                        </button>
                      );
                    })}
                </div>
              ))}
            </>
          ) : null}
          <div style={{ position: "relative", height: hours.length * H, borderRight: "1px solid #e8edf4" }}>
            {hours.map((h, i) => (
              <div key={h} style={{ position: "absolute", top: i * H + 2, right: 8, fontSize: 11, color: "#9aa5ba", fontFamily: "'Geist Mono',monospace" }}>
                {String(h).padStart(2, "0")}:00
              </div>
            ))}
          </div>
          {days.map((d) => (
            <div key={d} style={{ position: "relative", height: hours.length * H, borderRight: "1px solid #e8edf4", backgroundImage: "linear-gradient(#eef2f7 1px,transparent 1px)", backgroundSize: `100% ${H}px`, ...(d === today ? { backgroundColor: "#fbfaff" } : {}) }}>
              {timed
                .filter((m) => m.heldOn === d)
                .map((m) => {
                  const t = TONE[m.state];
                  const top = ((toMin(m.startsAt!) - first * 60) / 60) * H + 1;
                  const h = Math.max(((m.durationMin ?? 30) / 60) * H - 2, 30);
                  return (
                    <button key={m.id} className="calb" onClick={() => openMeeting(m.id)} title={m.title} style={{ top, height: h, background: t[0], color: t[2], boxShadow: `inset 3px 0 0 ${t[1]}` }}>
                      <span style={{ display: "block", fontWeight: 600 }}>{m.title}</span>
                      <span style={{ display: "block", opacity: 0.85 }}>
                        {m.startsAt}
                        {m.durationMin ? `–${endTime(m.startsAt!, m.durationMin)} · ${durationLabel(m.durationMin)}` : ""}
                      </span>
                    </button>
                  );
                })}
            </div>
          ))}
        </div>
      </div>
      <div style={{ display: "flex", gap: 16, marginTop: 10, fontSize: 12, color: "#5e6b85" }}>
        {[
          ["Needs review", TONE.needs_review],
          ["Reviewed", TONE.reviewed],
          ["AI reading", TONE.reading],
          ["Couldn't read", TONE.failed],
        ].map(([l, t]) => (
          <span key={l as string}>
            <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 3, background: (t as readonly string[])[0], borderLeft: `3px solid ${(t as readonly string[])[1]}`, marginRight: 6, verticalAlign: -1 }} />
            {l as string}
          </span>
        ))}
        {!rows.length ? <span style={{ marginLeft: "auto" }}>No meetings this week.</span> : null}
      </div>
    </>
  );
}
