"use client";

import * as React from "react";
import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/overlays";
import { SalesIcon } from "@/components/console/icons";
import { HubActions, useInLeadHub } from "@/components/leads/hub/hub-context";
import { HintTip } from "@/components/ui/hint-tip";
import { CardGrid } from "@/components/ui/card-grid";

/* ---------------------------------------------------------------------------
 * The pieces every Sales Dashboard screen is built from.
 *
 * THEY ARE DRAWN IN THE ERP'S LANGUAGE (Nov 2026): figure cards, a navy
 * table head, 8px cards, sentence-case badges and the shared buttons' marker
 * classes, so `styles/v4-theme.css` draws this app exactly as it draws the
 * ERP and the CRM. They are still a separate file because they are a separate
 * app — Accounts' own parts carry an aging strip and a pager that mean
 * nothing here — but there is one look, not two.
 * ------------------------------------------------------------------------- */

export function ScreenHeader({
  title,
  subtitle,
  subtitleShown = false,
  actions,
  entity = false,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Keep the subtitle written in the v4 look — for a FACT, not an
   *  explanation. See `PageHeader`. */
  subtitleShown?: boolean;
  actions?: React.ReactNode;
  /**
   * The title names a RECORD — a lead, a sample, an appointment — rather than
   * the screen. Inside the Leads frame it is kept: the frame can say which
   * desk somebody is on, never which shop.
   */
  entity?: boolean;
}) {
  /* Inside the CRM's Leads frame the frame names the screen; only the
     actions are this header's to draw. */
  const inHub = useInLeadHub();
  /* The v4 look puts an explanation behind an ⓘ by the title (`ui-hint`). */
  const tip = typeof subtitle === "string" && !subtitleShown && !entity ? subtitle : null;
  if (inHub && !entity) {
    return actions ? <HubActions>{actions}</HubActions> : null;
  }
  return (
    <div className="mb-4 flex items-start justify-between gap-4">
      <div className="min-w-0">
        {/*
          24/30, which is what the design uses on 23 of its 24 screens. It was
          28/34 here — a size the design uses nowhere. Today's greeting is the
          one exception at 26/32, and it sets its own; the console has one
          heading size and this is it.
        */}
        <h1 className="flex items-center gap-2 text-2xl leading-[30px] font-semibold text-ink">
          <span className="min-w-0">{title}</span>
          {tip ? <HintTip text={tip} className="ui-hint-tip hidden" /> : null}
        </h1>
        {subtitle ? (
          <p className={cx("mt-1 max-w-[760px] text-[13px] leading-[18px] text-pretty text-muted", tip ? "ui-hint" : null)}>
            {subtitle}
          </p>
        ) : null}
      </div>
      {actions ? <div className="flex flex-none gap-2 print:hidden">{actions}</div> : null}
    </div>
  );
}

export type Metric = {
  label: string;
  value: string;
  sub?: string;
  tone?: "danger" | "warn" | "success";
};

/**
 * A row of figures, not cards. They mean something side by side — visits
 * against orders against money — and a grid of boxes puts a border between
 * numbers that only read together.
 */
export function MetricRow({ metrics }: { metrics: Metric[] }) {
  /*
   * THE ERP'S FIGURE CARDS. Each figure is its own card with a tone dot
   * beside its label — the shape every ERP list opens on — laid out by
   * `CardGrid` so four cards are four at 1280 and do not stretch at 1920.
   */
  return (
    <CardGrid min={176} gap="gap-3" className="mb-4">
      {metrics.map((m) => (
        <div key={m.label} className="flex min-w-0 flex-col gap-1 rounded-card border border-line bg-surface px-4 pt-3.5 pb-3">
          <span className="flex min-w-0 items-center gap-2 text-meta font-semibold text-muted">
            <span
              className={cx(
                "h-1.75 w-1.75 flex-none rounded-full",
                m.tone === "danger"
                  ? "bg-danger"
                  : m.tone === "warn"
                    ? "bg-warn"
                    : m.tone === "success"
                      ? "bg-success"
                      : "bg-ink",
              )}
            />
            <span className="truncate">{m.label}</span>
          </span>
          <span
            className={cx(
              "truncate text-2xl leading-7.5 font-bold tracking-tight tabular-nums",
              m.tone === "danger"
                ? "text-danger"
                : m.tone === "warn"
                  ? "text-warn-ink"
                  : m.tone === "success"
                    ? "text-success"
                    : "text-ink",
            )}
          >
            {m.value}
          </span>
          {m.sub ? <span className="truncate text-xs text-muted">{m.sub}</span> : null}
        </div>
      ))}
    </CardGrid>
  );
}

export function Banner({
  tone,
  title,
  body,
  action,
  fact = false,
}: {
  tone: "warn" | "danger" | "info";
  title: string;
  body?: React.ReactNode;
  action?: React.ReactNode;
  /** The body is the fact itself (a reason somebody wrote), never an explanation. */
  fact?: boolean;
}) {
  /* In the Leads frame a banner says its fact and leaves out the paragraph
     explaining it. A body that carries data — markup, or a short line — stays. */
  const inHub = useInLeadHub();
  const explains = typeof body === "string" && body.length > 90 && !fact;
  const skin = {
    warn: "border-warn bg-warn-soft",
    danger: "border-danger bg-danger-soft",
    info: "border-info bg-info-soft",
  }[tone];

  return (
    <div
      className={cx(
        "mb-4 flex items-start justify-between gap-4 rounded-card border-l-[3px] px-4 py-3",
        skin,
      )}
    >
      <div className="min-w-0">
        <div className="text-sm font-semibold text-ink">{title}</div>
        {body && !(inHub && explains) ? (
          <div className="mt-0.5 text-[13px] text-pretty text-body">{body}</div>
        ) : null}
      </div>
      {action ? <div className="flex-none">{action}</div> : null}
    </div>
  );
}

/**
 * The design's filter row: chips, one of them on.
 *
 * They are links rather than buttons because each is a different view of the
 * same screen and deserves its own URL — a manager who has filtered to what is
 * overdue should be able to send that to somebody.
 */
export function FilterChips({
  options,
  current,
}: {
  /*
   * Each option carries its own href rather than the row taking a function to
   * build one. A function cannot be passed from a server component to a client
   * one — and a link is data, not behaviour.
   */
  options: Array<{ key: string; label: string; href: string; count?: number }>;
  current: string;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-1.5">
      {options.map((o) => {
        const on = o.key === current;
        return (
          <a
            key={o.key}
            href={o.href}
            className={cx(
              "inline-flex h-8 items-center gap-1.5 rounded-control border px-3 text-[13px] whitespace-nowrap no-underline hover:no-underline",
              on
                ? "border-brand bg-brand-soft font-semibold text-brand-hover"
                : "border-line-strong bg-surface font-medium text-ink hover:bg-canvas",
            )}
          >
            {o.label}
            {o.count != null ? (
              <span className={cx("tabular-nums", on ? "" : "text-muted")}>{o.count}</span>
            ) : null}
          </a>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------- table */

export function Table({
  minWidth,
  head,
  children,
  chrome = true,
}: {
  minWidth: number;
  head: React.ReactNode;
  children: React.ReactNode;
  /**
   * Whether the table draws its own box.
   *
   * Off where the table sits INSIDE one — a filter bar above it and a pager
   * below it belong to the same panel, and a table carrying its own border
   * there draws a second line through the middle of one card. It is a prop
   * rather than a second component because everything else about the two is
   * identical, and two table components is how two screens come to have two
   * row heights.
   */
  chrome?: boolean;
}) {
  return (
    /*
     * A BOX THAT SCROLLS HAS TO BE REACHABLE FROM A KEYBOARD.
     *
     * At the narrow end of the desktop range a fourteen-column table is wider
     * than the space beside the sidebar, so this box scrolls — that is the
     * design and it is right. What was missing is that a scrollable region
     * with nothing focusable inside its overflow can only be scrolled with a
     * mouse: `tabIndex` is what makes the arrow keys work, and the label is
     * what tells a screen reader that the region moves. Both are the standard
     * treatment for a scroll container, and neither draws anything.
     */
    <div
      tabIndex={0}
      role="region"
      aria-label="Table, scrolls sideways"
      className={cx(
        "min-w-0 overflow-auto",
        chrome ? "rounded-card border border-line bg-surface" : "bg-surface",
      )}
    >
      <table style={{ minWidth }} className="w-full table-fixed border-collapse">
        <thead>
          <tr>{head}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function HeadCell({
  align = "left",
  width,
  /** For a pinned column — see `pinnedHead`. Everything else styles itself. */
  className,
  children,
}: {
  align?: "left" | "right";
  width?: number;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <th
      style={width ? { width, minWidth: width } : undefined}
      className={cx(
        "sticky top-0 z-2 h-8.5 border-b border-line bg-canvas px-4 text-[11px] font-medium tracking-[0.04em] whitespace-nowrap text-muted uppercase",
        align === "right" ? "text-right" : "text-left",
        className,
      )}
    >
      {children}
    </th>
  );
}

/**
 * A HEAD CELL THAT SORTS, and it looks like one before it is pressed.
 *
 * The arrow is drawn faint on every sortable column and solid on the one in
 * force — a control that only appears on hover is a control most people never
 * discover, and a table where three of nine columns sort has to say which
 * three without being asked.
 *
 * It takes an `href` rather than a handler because these tables are server
 * components: a sort is a URL here, exactly as a filter chip is, so it can be
 * bookmarked and sent to somebody.
 */
export function SortHead({
  align = "left",
  width,
  href,
  active,
  dir,
  children,
}: {
  align?: "left" | "right";
  width?: number;
  href: string;
  /** True on the column currently in force. */
  active: boolean;
  dir: "asc" | "desc";
  children?: React.ReactNode;
}) {
  return (
    <th
      style={width ? { width, minWidth: width } : undefined}
      className={cx(
        "sticky top-0 z-2 h-8.5 border-b border-line bg-canvas px-4 text-[11px] font-medium tracking-[0.04em] whitespace-nowrap uppercase",
        active ? "text-body" : "text-muted",
        align === "right" ? "text-right" : "text-left",
      )}
      aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <Link
        href={href}
        scroll={false}
        title={active ? "Sort the other way" : "Sort by this column"}
        className={cx(
          "inline-flex items-center gap-1 tracking-[0.04em] uppercase no-underline hover:text-ink hover:no-underline",
          active ? "text-body" : "text-muted",
        )}
      >
        {align === "right" ? <Arrow active={active} dir={dir} /> : null}
        {children}
        {align === "right" ? null : <Arrow active={active} dir={dir} />}
      </Link>
    </th>
  );
}

function Arrow({ active, dir }: { active: boolean; dir: "asc" | "desc" }) {
  return (
    <span
      aria-hidden
      className={cx("text-[9px] leading-none", active ? "text-brand-hover" : "text-line-strong")}
    >
      {active && dir === "asc" ? "\u25B2" : "\u25BC"}
    </span>
  );
}

export function Cell({
  align = "left",
  className,
  colSpan,
  truncate,
  title,
  onClick,
  children,
}: {
  align?: "left" | "right";
  className?: string;
  colSpan?: number;
  truncate?: number;
  title?: string;
  /** For a cell that holds its own interactive control (a `RowMenu`, say) on
   * a row that is itself clickable — stops the row's own click firing too. */
  onClick?: (e: React.MouseEvent) => void;
  children?: React.ReactNode;
}) {
  return (
    <td
      colSpan={colSpan}
      /* The hover text is offered whenever the cell holds a plain string, not
       * only where a width was passed. */
      title={title ?? (typeof children === "string" ? children : undefined)}
      style={truncate ? { maxWidth: truncate, width: truncate } : undefined}
      onClick={onClick}
      className={cx(
        /*
         * WRAPS BY DEFAULT, and it has to.
         *
         * The table is `table-fixed`, so a column is exactly as wide as its
         * `HeadCell` says. Holding its line, a value longer than its column did
         * not widen the column: it PAINTED OVER the cell beside it. A lead
         * source of "Mahek EMP 2.0 shop master" landed across the Potential
         * column and turned "Not estimated" into illegible overlap. Cutting it
         * off with "…" stopped that and hid the value, so it goes to the next
         * line. `truncate` now only sets an explicit width.
         */
        "px-4 py-2.5 align-middle text-sm whitespace-normal break-words text-body",
        align === "right" ? "text-right tabular-nums" : "text-left",
        className,
      )}
    >
      {children}
    </td>
  );
}

export function Row({
  striped,
  selected,
  joined,
  onClick,
  children,
}: {
  striped: boolean;
  selected?: boolean;
  /** The next row continues this one, so no rule is drawn between them. */
  joined?: boolean;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  return (
    <tr
      onClick={onClick}
      className={cx(
        "border-divider border-l-[3px] last:border-b-0",
        joined ? "" : "border-b",
        selected
          ? "border-l-brand bg-brand-soft"
          : cx("border-l-transparent", striped ? "bg-canvas" : "bg-surface"),
        onClick ? "cursor-pointer" : "",
      )}
    >
      {children}
    </tr>
  );
}

/**
 * THE NAME IN THE FIRST COLUMN, WHICH IS THE WAY IN.
 *
 * Twelve screens here drew their subject as `font-medium text-ink
 * no-underline` — black, undecorated, indistinguishable from the eleven values
 * beside it. It IS a link, and on a table where nothing else is clickable
 * there is no way to find that out except by mousing over every cell in the
 * row. "There is no option to open their details" is what somebody reported
 * about the team list, and they were reading the screen correctly.
 *
 * It stays INK rather than becoming brand-coloured, because a first column of
 * purple on every row of every table is a page that shouts, and the name is
 * the thing being read rather than an action being offered. What carries the
 * affordance is the hover — the underline and the colour arrive together under
 * the pointer — which is the convention a table row already teaches.
 */
export function EntityLink({
  href,
  title,
  children,
}: {
  href: string;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      title={title}
      className="font-medium text-ink no-underline decoration-from-font underline-offset-2 hover:text-brand hover:underline"
    >
      {children}
    </Link>
  );
}

export function Pill({
  tone = "neutral",
  children,
}: {
  tone?: "danger" | "warn" | "success" | "brand" | "neutral";
  children: React.ReactNode;
}) {
  const skin = {
    danger: "bg-danger-soft text-danger",
    warn: "bg-warn-soft text-warn-ink",
    success: "bg-success-soft text-success",
    brand: "bg-brand-soft text-brand-hover",
    neutral: "bg-divider text-body",
  }[tone];

  return (
    <span
      className={cx(
        // `ui-badge` is what the v4 sheet draws as the ERP's badge: 22px,
        // a 5px corner, sentence case.
        "ui-badge inline-flex items-center rounded-[5px] px-2 py-[3px] text-xs leading-[14px] font-semibold whitespace-nowrap",
        skin,
      )}
    >
      {children}
    </span>
  );
}

/**
 * The `···` row menu, from the design's own `this.rowMenu(id, items)` — one
 * popover pattern, reused on every table here (Performance, Journeys, Visits,
 * Leads, Territory) rather than a fourth or fifth copy of the same
 * open-state-plus-outside-click code.
 */
export type RowMenuItem = {
  label: string;
  /**
   * Exactly one of these. `href` is a plain navigation — the common case for
   * a menu built by a SERVER component, which cannot hand a client-side
   * closure to `run` (a Server Component may not pass a function prop to a
   * Client Component). `run` is for a screen that already has client-side
   * state to act on.
   */
  href?: string;
  run?: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Shown on hover — a disabled item has to say why. */
  title?: string;
};

/**
 * A LABEL TURNS IT INTO A DROPDOWN OF BUTTONS, which is the other shape the
 * same popover is wanted in.
 *
 * A `···` on the end of a row is right where the actions belong to THAT row
 * and there is no room to say so. Above a table it is the wrong control: a bar
 * offering four buttons at once is four things to read before pressing one,
 * and the same four behind a named button are one. Rather than a second
 * popover with its own open state, its own outside-click and its own way of
 * being clipped by a `Card`'s overflow, the trigger is a parameter.
 */
export function RowMenu({
  items,
  label,
  title,
}: {
  items: RowMenuItem[];
  /** Absent draws the `···`. Given, draws a named button with a chevron. */
  label?: string;
  title?: string;
}) {
  const [open, setOpen] = React.useState(false);
  /* Fixed to the viewport, positioned from the trigger's own measured
   * rect — not `absolute` inside the row. Every table here sits in an
   * `overflow-auto` wrapper for horizontal scroll, and this menu's trigger is
   * usually the LAST column: an absolutely-positioned popover anchored to it
   * gets clipped by that same overflow the moment the table is wider than the
   * screen, which is the ordinary case, not the edge one. */
  const [pos, setPos] = React.useState<{ top: number; right: number } | null>(null);
  const triggerRef = React.useRef<HTMLSpanElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    function onClick(e: MouseEvent) {
      if (
        menuRef.current?.contains(e.target as Node) ||
        triggerRef.current?.contains(e.target as Node)
      ) {
        return;
      }
      setOpen(false);
    }
    function onScroll() {
      setOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    // Any scroll (the table's own horizontal one included) invalidates the
    // measured position — closing is simpler and more honest than a menu
    // that has drifted off its trigger.
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onClick);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  function toggle(e: React.MouseEvent) {
    e.stopPropagation();
    setOpen((wasOpen) => {
      if (!wasOpen && triggerRef.current) {
        const r = triggerRef.current.getBoundingClientRect();
        setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
      }
      return !wasOpen;
    });
  }

  return (
    <>
      <span
        data-print="hide"
        ref={triggerRef}
        onClick={toggle}
        role={label ? "button" : undefined}
        aria-haspopup={label ? "menu" : undefined}
        aria-expanded={label ? open : undefined}
        title={title ?? "Actions"}
        className={
          label
            ? "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[4px] border border-line bg-surface px-3 text-[13px] text-body hover:bg-canvas"
            : "inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[4px] text-muted hover:bg-canvas hover:text-body"
        }
      >
        {label ? (
          <>
            <span>{label}</span>
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={"flex-none text-muted transition-transform " + (open ? "rotate-180" : "")}
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </>
        ) : (
          <SalesIcon name="dots" size={16} />
        )}
      </span>
      {open && pos ? (
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          style={{ position: "fixed", top: pos.top, right: pos.right }}
          className="z-50 w-[200px] rounded-card border border-line bg-surface py-1 text-left shadow-pop"
        >
          {items.map((it, i) => {
            const itemClass = cx(
              "block w-full cursor-pointer px-3 py-2 text-left text-[13px] no-underline disabled:cursor-not-allowed disabled:opacity-45 hover:no-underline",
              it.danger ? "text-danger hover:bg-danger-soft" : "text-body hover:bg-canvas",
            );
            if (it.href) {
              return it.disabled ? (
                <span key={i} title={it.title} className={cx(itemClass, "cursor-not-allowed opacity-45")}>
                  {it.label}
                </span>
              ) : (
                <Link key={i} href={it.href} title={it.title} className={itemClass} onClick={() => setOpen(false)}>
                  {it.label}
                </Link>
              );
            }
            return (
              <button
                key={i}
                type="button"
                disabled={it.disabled}
                title={it.title}
                onClick={() => {
                  if (it.disabled || !it.run) return;
                  setOpen(false);
                  it.run();
                }}
                className={itemClass}
              >
                {it.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

export function Empty({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  const inHub = useInLeadHub();
  return (
    <div className="rounded-card border border-line bg-surface px-6 py-14 text-center">
      <div className="text-lg font-semibold text-ink">{title}</div>
      {inHub ? null : (
        <p className="mx-auto mt-1.5 max-w-[480px] text-[15px] text-pretty text-muted">{body}</p>
      )}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ buttons */

export function Button({
  tone = "default",
  size = "md",
  type = "button",
  disabled,
  title,
  onClick,
  children,
}: {
  /**
   * The four the design actually draws, plus `strong`.
   *
   * `default` and `strong` are both white buttons and differ only in border —
   * #DDE1E8 for the ordinary one that sits beside a table, #C2C8D2 for the one
   * that sits in a page header next to a primary and has to hold its own
   * against it. The design uses each ten and four times respectively; reading
   * them as one control lost the distinction on every header.
   */
  tone?: "default" | "strong" | "primary" | "danger" | "quiet";
  size?: "sm" | "md";
  type?: "button" | "submit";
  disabled?: boolean;
  /** Always present on a disabled control — a dead button has to say why. */
  title?: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  const skin = {
    default: "border border-line bg-surface text-body hover:bg-canvas",
    strong: "border border-line-strong bg-surface text-body hover:bg-canvas",
    /*
     * A border of its OWN colour, not a transparent one — the design draws
     * `1px solid #6835FB` on the fill, so a primary and the secondary beside it
     * are the same height to the pixel. A transparent border is the same box
     * model, so this is about the hover: fading the whole control to 90% takes
     * the white label with it. The design darkens the fill and leaves the text
     * alone.
     */
    primary: "border border-brand bg-brand text-white hover:bg-brand-hover",
    danger: "border border-danger bg-surface text-danger hover:bg-danger-soft",
    quiet: "border border-transparent bg-transparent text-muted hover:bg-canvas hover:text-body",
  }[tone];

  /*
   * A primary is wider than a secondary at the same height — 16px against 14px
   * — because a filled button needs more room around its label to read as
   * deliberate. Both were 12px here, which is the design's SMALL padding.
   */
  const pad = size === "sm" ? "px-3" : tone === "primary" ? "px-4" : "px-3.5";
  /* The shared buttons' marker classes, so the v4 sheet draws these as it
     draws every other button in the ERP and the CRM. */
  const marker = tone === "primary" ? "ui-btn ui-btn-primary" : tone === "quiet" ? "ui-btn" : tone === "danger" ? "ui-btn ui-btn-danger" : "ui-btn ui-btn-secondary";

  return (
    <button
      type={type}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={cx(
        marker,
        "inline-flex flex-none cursor-pointer items-center justify-center gap-1.5 rounded-control font-semibold whitespace-nowrap transition-colors duration-100",
        // 36px and 30px, the design's two heights. They were 34 and 28.
        size === "sm" ? "h-[30px] text-[13px]" : "h-9 text-sm",
        pad,
        skin,
        disabled ? "cursor-not-allowed opacity-50" : "",
      )}
    >
      {children}
    </button>
  );
}

/**
 * A destructive one-liner, confirmed with a REQUIRED reason — the design's
 * own `askReason(...)`. State (the typed reason, busy, error) stays with the
 * caller, the same way `approvals-screen.tsx` and `leads-screen.tsx` already
 * own their modal state; this only renders the shared shape.
 */
export function ReasonModal({
  open,
  title,
  subject,
  subjectDetail,
  fieldLabel,
  reason,
  onReasonChange,
  confirmLabel,
  danger = true,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  subject?: React.ReactNode;
  subjectDetail?: React.ReactNode;
  fieldLabel: string;
  reason: string;
  onReasonChange: (value: string) => void;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal open={open} onClose={onClose} title={title} width={460}>
      {open ? (
        <>
          {subject ? (
            <div className="mb-3 rounded-[6px] border border-line bg-canvas px-3 py-2.5 text-[13px]">
              <div className="font-medium text-ink">{subject}</div>
              {subjectDetail ? <div className="text-muted">{subjectDetail}</div> : null}
            </div>
          ) : null}
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-ink">{fieldLabel}</span>
            <textarea
              value={reason}
              onChange={(e) => onReasonChange(e.target.value)}
              rows={3}
              autoFocus
              className="w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand"
            />
          </label>
          {error ? <p className="mt-2 text-[13px] text-danger">{error}</p> : null}
          <div className="mt-4 flex justify-end gap-2">
            <Button tone="quiet" onClick={onClose}>
              Cancel
            </Button>
            <Button
              tone={danger ? "danger" : "primary"}
              disabled={busy || !reason.trim()}
              title={!reason.trim() ? "Say why — this is what a manager reads later." : undefined}
              onClick={onConfirm}
            >
              {busy ? "Saving…" : confirmLabel}
            </Button>
          </div>
        </>
      ) : null}
    </Modal>
  );
}

/* ---------------------------------------------------------------- wording */

/*
 * Re-exported from `words.ts`, which is NOT a client module.
 *
 * They used to be defined here, and a server component calling one got
 * "Attempted to call plural() from the server" — a 500 at request time that no
 * type check sees. Server screens should import from `../words` directly;
 * these keep the client screens that already import them working.
 */
export {
  plural,
  waitingWords,
  label,
  APPROVAL_LABEL,
  VISIT_OUTCOME_LABEL,
  LEAVE_LABEL,
} from "@/components/console/words";
