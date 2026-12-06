"use client";

import type { CSSProperties, ReactNode } from "react";
import { CONFIDENCE_LABEL, PRIORITY_LABEL, STATE_LABEL, type Confidence, type MeetingState, type Priority } from "@/lib/meetings/rules";

/* ---------------------------------------------------------------------------
 * The small pieces every Meetings screen and dialog draws — the badges, the
 * avatars, the file tags — so a state reads the same colour everywhere.
 * Dates arrive as ISO days and are drawn in words here, never re-zoned: a
 * meeting's day is the day it was held in India, stored as a date.
 * ------------------------------------------------------------------------- */

export const STATE_CLS: Record<MeetingState, string> = {
  reading: "bd b-ai",
  failed: "bd b-red",
  needs_review: "bd b-brand",
  reviewed: "bd b-ok",
};

export function StateBadge({ state, style }: { state: MeetingState; style?: CSSProperties }) {
  return (
    <span className={STATE_CLS[state]} style={style}>
      {state === "reading" ? <span className="spin" style={{ width: 10, height: 10, borderWidth: 1.5 }} aria-hidden /> : null}
      {STATE_LABEL[state]}
    </span>
  );
}

const PRIO_CLS: Record<string, string> = { urgent: "bd b-red", high: "bd b-red", normal: "bd b-mute", low: "bd b-info" };
export function PrioBadge({ priority }: { priority: string }) {
  return <span className={PRIO_CLS[priority] ?? "bd b-mute"}>{PRIORITY_LABEL[priority as Priority] ?? priority}</span>;
}

const CONF_CLS: Record<string, string> = { high: "bd b-ai", medium: "bd b-warn", low: "bd b-red" };
export function ConfBadge({ confidence }: { confidence: string }) {
  return <span className={CONF_CLS[confidence] ?? "bd b-mute"}>{CONFIDENCE_LABEL[confidence as Confidence] ?? confidence}</span>;
}

export const SUG_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: "Waiting for review", cls: "bd b-brand" },
  added: { label: "In Tasks", cls: "bd b-ok" },
  dismissed: { label: "Dismissed", cls: "bd b-mute" },
};

export function Av({ ini, title, small, guest, style }: { ini: string; title?: string; small?: boolean; guest?: boolean; style?: CSSProperties }) {
  return (
    <span className={`av${small ? " s" : ""}${guest ? " g" : ""}`} title={title} style={style}>
      {ini}
    </span>
  );
}

export function AvStack({ people, max = 5 }: { people: Array<{ name: string; initials: string; userId: string | null }>; max?: number }) {
  const shown = people.slice(0, max);
  return (
    <div style={{ display: "flex", paddingLeft: 6 }}>
      {shown.map((p, i) => (
        <Av key={`${p.name}-${i}`} ini={p.initials} title={p.name} guest={!p.userId} style={{ marginLeft: -6 }} />
      ))}
      {people.length > max ? <Av ini={`+${people.length - max}`} title={people.slice(max).map((p) => p.name).join(", ")} style={{ marginLeft: -6, background: "#eef2f7", color: "#5e6b85" }} /> : null}
    </div>
  );
}

const TAG: Record<string, string> = { PDF: "#b3261e", TXT: "#33415c", MD: "#2b5cbf", DOCX: "#2b5cbf", VTT: "#1d7a45", SRT: "#1d7a45", Pasted: "#5e6b85", IMG: "#8a5c05", Link: "#5223e0", CSV: "#1d7a45" };
export function FileTag({ kind }: { kind: string }) {
  return (
    <span className="mono" style={{ fontSize: 11, fontWeight: 600, padding: "2px 6px", borderRadius: 4, border: "1px solid #dce3ee", minWidth: 38, textAlign: "center", color: TAG[kind] ?? "#33415c", display: "inline-block" }}>
      {kind}
    </span>
  );
}

export function Sparkle({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 2l2.2 6.3L20.5 10l-6.3 2.2L12 18.5l-2.2-6.3L3.5 10l6.3-1.7z" />
    </svg>
  );
}

export function XIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

export function SearchIcon() {
  return (
    <svg style={{ position: "absolute", left: 10, top: 11, color: "#5e6b85" }} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

export function PageHead({ title, sub, eyebrow, children }: { title: string; sub?: ReactNode; eyebrow?: string; children?: ReactNode }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 12, marginBottom: 14 }}>
      <div style={{ flex: 1, minWidth: 280 }}>
        {eyebrow ? <div className="eb">{eyebrow}</div> : null}
        <h1 style={{ margin: eyebrow ? "2px 0 0" : 0, fontSize: 22, lineHeight: "28px", fontWeight: 700, letterSpacing: "-.02em", color: "#0f1b33" }}>{title}</h1>
        {sub ? <div style={{ fontSize: 13, color: "#5e6b85", marginTop: 2 }}>{sub}</div> : null}
      </div>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------ words for dates */

const utc = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const f = (iso: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...o }).format(utc(iso));

/** "Fri 5 Dec" */
export const dayShort = (iso: string) => f(iso, { weekday: "short", day: "numeric", month: "short" });
/** "Fri 5 Dec 2026" */
export const dayLong = (iso: string) => f(iso, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
/** "5 Dec" */
export const dayMonth = (iso: string) => f(iso, { day: "numeric", month: "short" });

/** "Fri 5 Dec, 11:00" — the time where it is known. */
export function whenShort(heldOn: string, startsAt: string | null) {
  return startsAt ? `${dayShort(heldOn)}, ${startsAt}` : dayShort(heldOn);
}

/** "Fri 5 Dec, 11:00" for a stored instant, in India. */
export function instantShort(isoInstant: string) {
  const d = new Date(isoInstant);
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" }).format(d);
  const t = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  return `${day}, ${t}`;
}

/** Due: "Today", "Tomorrow", "Mon 8 Dec" — and "Late · Wed 3 Dec" when past. */
export function dueWords(due: string, today: string) {
  if (due === today) return "Today";
  const t = utc(today).getTime();
  const d = utc(due).getTime();
  const days = Math.round((d - t) / 86_400_000);
  if (days === 1) return "Tomorrow";
  if (days < 0) return `Late · ${dayShort(due)}`;
  return dayShort(due);
}

export const fmtBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

export function pct(n: number, of: number) {
  return of > 0 ? Math.max(0, Math.min(100, Math.round((n / of) * 100))) : 0;
}
