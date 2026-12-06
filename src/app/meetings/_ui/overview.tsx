"use client";

import { CardGrid } from "@/components/ui/card-grid";
import { useEffect, useState } from "react";
import Link from "next/link";
import { periodDigest } from "@/lib/actions/meetings";
import { durationLabel } from "@/lib/meetings/rules";
import type { Overview, Period } from "@/lib/meetings/service";
import { AvStack, dayShort, pct, Sparkle, StateBadge } from "./kit";
import { OpenMeetingButton, useMeetingsUI } from "./meetings-ui";

const PERIOD_LABEL: Record<Period, string> = { week: "This week", last: "Last week", month: "This month" };
const IN_PERIOD: Record<Period, string> = { week: "this week", last: "last week", month: "this month" };

export function OverviewScreen({ o, period, today, greeting }: { o: Overview; period: Period; today: string; greeting: string }) {
  const { openAsk, openNew } = useMeetingsUI();
  const t = o.tiles;
  const reviewed = o.meetings.filter((m) => m.state === "reviewed").length;
  const tileDot = (c: string) => ({ width: 8, height: 8, borderRadius: 2, background: c, display: "inline-block" });
  const tiles = [
    { label: `Meetings ${IN_PERIOD[period]}`, value: t.meetings, note: `${reviewed} reviewed · ${t.needReview} need review`, color: "#0f1b33", fill: pct(reviewed, t.meetings), href: "/meetings/all" },
    { label: "Meetings needing review", value: t.needReview, note: "Each has suggestions nobody has decided", color: "#6835fb", fill: pct(t.needReview, t.meetings), href: "/meetings/all?show=review" },
    { label: "Suggestions waiting", value: t.waiting, note: `${t.waitingHigh} ${t.waitingHigh === 1 ? "is" : "are"} high priority`, color: "#d9930d", fill: pct(t.waiting, t.total), href: "/tasks/suggested" },
    { label: "Sent to Tasks", value: t.added, note: `${t.dismissed} dismissed so far`, color: "#1d7a45", fill: pct(t.added, t.total), href: "/tasks/suggested?tab=added" },
  ];
  const maxLoad = Math.max(1, ...o.load.map((l) => l.added + l.pending));

  return (
    <>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 12, marginBottom: 18 }}>
        <div style={{ flex: 1, minWidth: 280 }}>
          <h1 style={{ margin: 0, fontSize: 22, lineHeight: "28px", fontWeight: 700, letterSpacing: "-.02em", color: "#0f1b33" }}>{greeting}</h1>
          <div style={{ fontSize: 13, color: "#5e6b85", marginTop: 2 }}>
            {period === "month" ? o.range.label : `Week of ${o.range.label}`} · {t.meetings} meeting{t.meetings === 1 ? "" : "s"} logged, {t.waiting} suggested task{t.waiting === 1 ? "" : "s"} waiting for review
          </div>
        </div>
        <div className="seg" role="group" aria-label="Period">
          {(["week", "last", "month"] as Period[]).map((p) => (
            <Link key={p} href={p === "week" ? "/meetings" : `/meetings?period=${p}`} scroll={false} className={period === p ? "on" : ""} aria-current={period === p ? "page" : undefined}>
              {PERIOD_LABEL[p]}
            </Link>
          ))}
        </div>
      </div>

      <CardGrid min={210} gap="gap-3" className="mb-4">
        {tiles.map((k) => (
          <Link key={k.label} href={k.href} className="card" style={{ textAlign: "left", padding: "14px 16px 12px", display: "flex", flexDirection: "column", gap: 6, color: "inherit", textDecoration: "none" }}>
            <span style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600, color: "#5e6b85" }}>
              <span style={tileDot(k.color)} />
              {k.label}
              <span style={{ marginLeft: "auto", fontSize: 12, color: "#5223e0" }}>Open</span>
            </span>
            <span style={{ fontSize: 28, fontWeight: 700, letterSpacing: "-.02em", color: "#0f1b33", lineHeight: 1.1 }}>{k.value}</span>
            <span className="bar">
              <span style={{ width: `${k.fill}%`, background: k.color }} />
            </span>
            <span style={{ fontSize: 12, color: "#5e6b85" }}>{k.note}</span>
          </Link>
        ))}
      </CardGrid>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
        <div style={{ flex: "3 1 560px", minWidth: 0, display: "grid", gap: 16 }}>
          <section className="card">
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 16px", borderBottom: "1px solid #e8edf4" }}>
              <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#0f1b33", flex: 1 }}>Waiting for your review</h2>
              <Link className="btn sm" href="/tasks/suggested" style={{ textDecoration: "none" }}>
                Open the queue
              </Link>
            </div>
            {o.review.map((m) => (
              <div key={m.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 14, padding: "12px 16px", borderBottom: "1px solid #eef2f7" }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <OpenMeetingButton id={m.id} style={{ fontSize: 14, fontWeight: 600, color: "#0f1b33" }}>
                    {m.title}
                  </OpenMeetingButton>
                  <div style={{ fontSize: 12, color: "#5e6b85" }}>
                    <span className="mono">{m.ref}</span> · {dayShort(m.heldOn)}
                    {m.startsAt ? `, ${m.startsAt}` : ""} · {m.kindLabel}
                  </div>
                </div>
                <AvStack people={m.people} max={4} />
                <span className="bd b-brand">{m.pending} to review</span>
                <OpenMeetingButton id={m.id} tab="tasks" className="btn sm pri">
                  Review
                </OpenMeetingButton>
              </div>
            ))}
            {!o.review.length ? <div style={{ padding: "28px 16px", textAlign: "center", color: "#5e6b85" }}>Every meeting is reviewed. New suggestions land here.</div> : null}
          </section>
          <section className="card">
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 16px", borderBottom: "1px solid #e8edf4" }}>
              <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#0f1b33", flex: 1 }}>Decisions {IN_PERIOD[period]}</h2>
              <span className="bd b-ai">✦ From meeting summaries</span>
            </div>
            {o.decisions.map((d, i) => (
              <div key={i} style={{ display: "flex", gap: 12, padding: "10px 16px", borderBottom: "1px solid #eef2f7", alignItems: "baseline" }}>
                <span style={{ color: "#1d7a45", fontWeight: 700 }}>✓</span>
                <span style={{ flex: 1, color: "#0f1b33" }}>{d.text}</span>
                <OpenMeetingButton id={d.id} tab="summary" style={{ fontSize: 12, color: "#5223e0", whiteSpace: "nowrap", fontFamily: "'Geist Mono',monospace" }}>
                  {d.ref}
                </OpenMeetingButton>
              </div>
            ))}
            {!o.decisions.length ? <div style={{ padding: "24px 16px", textAlign: "center", color: "#5e6b85" }}>No decisions recorded {IN_PERIOD[period]}.</div> : null}
          </section>
        </div>
        <div style={{ flex: "2 1 340px", minWidth: 0, display: "grid", gap: 16 }}>
          <Digest key={`${period}-${o.meetings.length}-${t.added}`} period={period} onAsk={() => openAsk()} />
          <section className="card">
            <div style={{ padding: "14px 16px", borderBottom: "1px solid #e8edf4", display: "flex", alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#0f1b33", flex: 1 }}>Today · {dayShort(today)}</h2>
              <Link className="btn sm ghost" href="/meetings/calendar" style={{ textDecoration: "none" }}>
                Calendar
              </Link>
            </div>
            {o.today.map((m) => (
              <OpenMeetingButton key={m.id} id={m.id} style={{ display: "flex", gap: 12, width: "100%", borderBottom: "1px solid #eef2f7", background: "#fff", padding: "12px 16px" }}>
                <span className="mono" style={{ fontSize: 12, color: "#5e6b85", width: 44 }}>{m.startsAt ?? "—"}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontWeight: 600, color: "#0f1b33" }}>{m.title}</span>
                  <span style={{ display: "block", fontSize: 12, color: "#5e6b85" }}>{[m.place, m.durationMin ? durationLabel(m.durationMin) : null].filter(Boolean).join(" · ") || m.kindLabel}</span>
                </span>
                <StateBadge state={m.state} />
              </OpenMeetingButton>
            ))}
            {!o.today.length ? (
              <div style={{ padding: "22px 16px", textAlign: "center", color: "#5e6b85", fontSize: 13 }}>
                Nothing logged for today.{" "}
                <button className="btn sm" onClick={openNew} style={{ marginLeft: 6 }}>
                  Add a meeting
                </button>
              </div>
            ) : null}
          </section>
          <section className="card" style={{ padding: "14px 16px" }}>
            <div style={{ display: "flex", alignItems: "center", marginBottom: 10 }}>
              <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#0f1b33", flex: 1 }}>Who the tasks are for</h2>
              <Link className="btn sm ghost" href="/meetings/people" style={{ textDecoration: "none" }}>
                People
              </Link>
            </div>
            {o.load.map((p) => (
              <Link key={p.userId} href={`/tasks/suggested?person=${p.userId}&tab=all`} style={{ display: "grid", gridTemplateColumns: "96px minmax(0,1fr) 56px", gap: 10, alignItems: "center", padding: "5px 0", fontSize: 13, textDecoration: "none" }}>
                <span style={{ color: "#0f1b33", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name.split(" ")[0]}</span>
                <span className="bar">
                  <span style={{ width: `${pct(p.added, maxLoad)}%`, background: "#1d7a45" }} />
                  <span style={{ width: `${pct(p.pending, maxLoad)}%`, background: "#6835fb" }} />
                </span>
                <span style={{ textAlign: "right", color: "#5e6b85", fontSize: 12 }}>
                  {p.added}/{p.added + p.pending}
                </span>
              </Link>
            ))}
            {!o.load.length ? <div style={{ fontSize: 13, color: "#5e6b85" }}>No tasks suggested {IN_PERIOD[period]}.</div> : null}
            <div style={{ display: "flex", gap: 14, marginTop: 8, fontSize: 12, color: "#5e6b85" }}>
              <span>
                <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: "#1d7a45", marginRight: 5 }} />
                In Tasks
              </span>
              <span>
                <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: "#6835fb", marginRight: 5 }} />
                Waiting
              </span>
            </div>
          </section>
        </div>
      </div>
    </>
  );
}

function Digest({ period, onAsk }: { period: Period; onAsk: () => void }) {
  const [state, setState] = useState<{ text: string | null; reason?: string } | null>(null);
  useEffect(() => {
    let alive = true;
    periodDigest(period).then((r) => alive && setState(r.ok ? r.data : { text: null, reason: r.error }));
    return () => {
      alive = false;
    };
  }, [period]);
  return (
    <section className="aibox" style={{ padding: "14px 16px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700 }}>
        <Sparkle />
        The {period === "month" ? "month" : "week"} in meetings
        <span style={{ marginLeft: "auto", fontWeight: 500, fontSize: 12, color: "#4f5bc4" }}>AI digest</span>
      </div>
      <p style={{ margin: "8px 0 0", fontSize: 13.5, lineHeight: 1.6, color: "#2c3578" }}>
        {state == null ? (
          <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
            <span className="spin" /> Writing the digest…
          </span>
        ) : (
          (state.text ?? state.reason)
        )}
      </p>
      <button className="btn sm" onClick={onAsk} style={{ marginTop: 10, color: "#343e96", borderColor: "#dce0f6" }}>
        Ask a follow-up
      </button>
    </section>
  );
}
