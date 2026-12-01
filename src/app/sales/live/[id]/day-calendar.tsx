"use client";

import * as React from "react";
import Link from "next/link";
import { monthGrid } from "@/lib/journey-days";
import { monthName, shiftMonth } from "@/components/ui/month";
import { cx } from "@/components/ui/primitives";
import { SalesIcon } from "@/components/console/icons";

/* ---------------------------------------------------------------------------
 * The day named between the two arrows, opening a month to jump anywhere in it.
 *
 * The arrows move one day; this is for "the Tuesday before last". Nothing after
 * today is offered, because nobody has walked a day that has not happened.
 * ------------------------------------------------------------------------- */

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

export function DayCalendar({
  day,
  today,
  base,
  label,
}: {
  day: string;
  today: string;
  /** The page's own address; today is this with no query. */
  base: string;
  label: string;
}) {
  const [open, setOpen] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div ref={root} className="relative flex border-x border-line">
      <button
        type="button"
        onClick={() => setOpen((on) => !on)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Pick a day"
        className="inline-flex h-[34px] min-w-[120px] cursor-pointer items-center justify-center gap-1.5 px-3 font-medium whitespace-nowrap text-ink hover:bg-canvas"
      >
        <SalesIcon name="cal" size={15} className="text-muted" />
        {label}
      </button>
      {open ? (
        <Month day={day} today={today} base={base} onPick={() => setOpen(false)} />
      ) : null}
    </div>
  );
}

/** Mounted only while open, so it always starts on the month being looked at. */
function Month({
  day,
  today,
  base,
  onPick,
}: {
  day: string;
  today: string;
  base: string;
  onPick: () => void;
}) {
  const [month, setMonth] = React.useState(day.slice(0, 7));
  const latest = month >= today.slice(0, 7);

  return (
    <div
      role="dialog"
      aria-label="Pick a day"
      className="absolute top-full right-0 z-40 mt-1.5 w-[272px] rounded-[10px] border border-line bg-surface p-3 shadow-[0_8px_24px_rgba(16,24,40,0.16)]"
    >
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => setMonth(shiftMonth(month, -1))}
          aria-label="The month before"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[6px] text-body hover:bg-canvas"
        >
          <SalesIcon name="chevron" size={16} className="rotate-180" />
        </button>
        <span className="text-[13px] font-semibold text-heading">{monthName(month)}</span>
        <button
          type="button"
          onClick={() => setMonth(shiftMonth(month, 1))}
          disabled={latest}
          aria-label="The month after"
          title={latest ? "There is nothing after this month yet" : undefined}
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[6px] text-body hover:bg-canvas disabled:cursor-default disabled:text-line-strong disabled:hover:bg-transparent"
        >
          <SalesIcon name="chevron" size={16} />
        </button>
      </div>

      <div className="mt-2 grid grid-cols-7 gap-0.5 text-center">
        {WEEKDAYS.map((w) => (
          <span key={w} className="py-1 text-[11px] font-medium text-muted">
            {w}
          </span>
        ))}
        {monthGrid(month).days.map((d) => {
          /* The neighbouring months' days hold their place and say nothing. */
          if (!d.startsWith(month)) return <span key={d} />;
          const number = Number(d.slice(8));
          const cell = "flex h-8 items-center justify-center rounded-[6px] text-[12px] tabular-nums";
          if (d > today) {
            return (
              <span key={d} className={cx(cell, "text-line-strong")}>
                {number}
              </span>
            );
          }
          return (
            <Link
              key={d}
              href={d === today ? base : `${base}?day=${d}`}
              prefetch={false}
              onClick={onPick}
              aria-current={d === day ? "date" : undefined}
              className={cx(
                cell,
                "no-underline hover:no-underline",
                d === day
                  ? "bg-brand font-semibold text-white"
                  : d === today
                    ? "border border-brand font-semibold text-brand hover:bg-brand-soft"
                    : "text-ink hover:bg-canvas",
              )}
            >
              {number}
            </Link>
          );
        })}
      </div>
    </div>
  );
}
