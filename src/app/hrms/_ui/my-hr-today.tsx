"use client";

import Link from "next/link";
import { useWorkday } from "@/components/workday/workday-context";
import { OFF_DAY_WORDS } from "@/components/workday/format";
import { nowHM } from "@/lib/hrms/time";

/**
 * MY HR's "Today" tile, the navy one. It reads the workday clock — the same
 * state the header's timer and the day card read — so punching in or out
 * changes it at once, with the office's closing time from the person's
 * working hours. A day held by the field app, or anybody the clock does not
 * run for, falls back on the register's row the server read.
 *
 * No "within grace": a day is never late (engines/attendance.ts, "NO LATE,
 * NO GRACE"), so only the office hours are said.
 */
const wall = (ms: number) => nowHM(new Date(ms));

export function MyHrToday({ fallback, href }: { fallback: { checkIn: string | null; checkOut: string | null; field: boolean }; href: string }) {
  const w = useWorkday();
  let label = "Today";
  let value: string;
  let sub: string;
  const s = w?.state;
  if (s && s.subject && !s.onHandset) {
    const first = s.sessions[0]?.in ?? null;
    const last = s.sessions[s.sessions.length - 1]?.out ?? null;
    if (s.phase === "none") {
      value = s.offDay ? (s.holidayName ?? OFF_DAY_WORDS[s.offDay] ?? "Day off") : "Not punched in";
      sub = s.offDay ? "Hours you work count as extra" : s.officialIn ? `Office from ${s.officialIn}${s.officialOut ? ` · out by ${s.officialOut}` : ""}` : "Punch in from the day card";
    } else if (s.phase === "done" || s.phase === "auto_out") {
      value = first && last ? `${wall(first)} – ${wall(last)}` : "Punched out";
      sub = s.phase === "auto_out" ? "The clock closed the day" : "Punched out for today";
    } else {
      value = first ? `In ${wall(first)}` : "Working";
      sub = [s.phase === "working" ? "Working now" : "On a break", s.officialOut ? `out by ${s.officialOut}` : null].filter(Boolean).join(" · ");
    }
  } else {
    const t = fallback;
    if (t.field) label = "Today · field app";
    value = t.checkIn ? (t.checkOut ? `${t.checkIn} – ${t.checkOut}` : `In ${t.checkIn}`) : "Not punched in";
    sub = t.field ? "Punched on the field app" : t.checkIn && !t.checkOut ? "Working now" : t.checkOut ? "Punched out for today" : "Your attendance this month";
  }
  return (
    <Link href={href} className="block rounded-[8px] border border-heading bg-heading px-4 py-3.5 no-underline hover:no-underline hover:opacity-95">
      <div className="text-[12px] text-faint">{label}</div>
      <div className="mt-1 font-mono text-[24px] font-semibold tabular-nums text-brand-lime">{value}</div>
      <div className="truncate text-[12px] text-faint">{sub}</div>
    </Link>
  );
}
