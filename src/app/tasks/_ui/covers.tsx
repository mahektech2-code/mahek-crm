"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BodyPortal } from "@/components/ui/body-portal";
import { APP_TIMEZONE } from "@/lib/business-date";
import { useBackdropClose, useEscape } from "@/components/ui/modal";
import { Badge, Button, PageHeader, cx, type Tone } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import {
  cancelCover,
  decideCover,
  endCoverNow,
  loadCoverDraft,
  loadCoverOptions,
  loadCoverPerson,
  saveCover,
  type CoverPersonData,
  type CoverWizardOptions,
} from "@/lib/actions/task-covers";
import {
  COVER_REASONS,
  COVER_REASON_LABEL,
  KIND_RULE_LABEL,
  addDays,
  coverProblems,
  coverTarget,
  daysInclusive,
  inCoverWindow,
  quickEnd,
  spanDays,
  type CoverOnEnd,
  type CoverPick,
  type CoverReason,
  type CoverRule,
  type CoverRuleKind,
  type CoverTaskFacts,
  type CoverTaskKind,
} from "@/lib/tasks/covers";
import type { CoverDetailView, CoverFigures, CoverListRow, CoverTab, UncoveredLeave } from "@/lib/tasks/cover-service";
import { TASK_APP_LABEL, type TaskApp } from "@/lib/tasks/rules";
import { AppChip, Avatar, FigureCard } from "./kit";

/* ---------------------------------------------------------------------------
 * COVERS — the list, one cover's page, the six-step popup that sets one up or
 * changes it, and "End early". What the popup previews is what the start
 * does: it asks `coverTarget` from lib/tasks/covers.ts, the same function the
 * server moves tasks with.
 * ------------------------------------------------------------------------- */

const first = (n: string) => n.split(/\s+/)[0] ?? n;
const utc = (d: string) => new Date(`${d}T00:00:00Z`);
const dayMonth = (d: string) => utc(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const wkDay = (d: string) => utc(d).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
const isSunday = (d: string) => utc(d).getUTCDay() === 0;
/** A stored instant's day, in India — never its UTC date. */
const instantDay = (at: string) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: APP_TIMEZONE });
const span = (s: string, e: string | null) => {
  if (!e) return `From ${dayMonth(s)}`;
  if (s === e) return dayMonth(s);
  const sameMonth = s.slice(0, 7) === e.slice(0, 7);
  return `${sameMonth ? Number(s.slice(8, 10)) : dayMonth(s)} – ${dayMonth(e)}`;
};
const lengthWords = (s: string, e: string | null) => {
  if (!e) return "No end date";
  const n = daysInclusive(s, e);
  if (n >= 170 && n <= 190) return "6 months";
  if (n >= 28 && n <= 31) return "1 month";
  return `${n} ${n === 1 ? "day" : "days"}`;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const appName = (app: string) => (app === "tasks" ? "Personal" : (TASK_APP_LABEL[app as TaskApp] ?? app));

const STATUS_BADGE: Record<string, { tone: Tone; words: (r: CoverListRow, today: string) => string }> = {
  active: { tone: "success", words: () => "Covering" },
  scheduled: { tone: "brand", words: (r, today) => `Starts in ${plural(daysInclusive(today, r.startsOn) - 1, "day")}` },
  ended: { tone: "neutral", words: (r) => (r.waiting ? "Waiting for you" : "Ended") },
  cancelled: { tone: "neutral", words: () => "Called off" },
};

/* ================================================================ list */

export function CoversScreen({
  rows,
  counts,
  tab,
  figures,
  uncovered,
  today,
}: {
  rows: CoverListRow[];
  counts: Record<CoverTab, number>;
  tab: CoverTab;
  figures: CoverFigures;
  uncovered: UncoveredLeave[];
  today: string;
}) {
  const [wizard, setWizard] = React.useState<{ key: number; preset?: { awayId: string; leaveId: string } } | null>(null);
  const open = (preset?: { awayId: string; leaveId: string }) => setWizard({ key: Date.now(), preset });
  const need = uncovered[0];
  const mostOpen = Math.max(1, figures.underCover + figures.doneSince);

  return (
    <div className="mx-auto flex w-full min-w-0 flex-col gap-4 px-6 pt-6 pb-14">
      <PageHeader
        title="Covers"
        subtitle="When somebody is away or busy elsewhere, their work goes to others for those dates, and comes back when the cover ends."
        actions={
          <Button variant="primary" onClick={() => open()}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
              <path d="M12 5v14M5 12h14" />
            </svg>
            New cover
          </Button>
        }
      />

      {need ? (
        <div className="flex flex-wrap items-center gap-3 rounded-card border border-[#f3dfa8] bg-warn-soft px-4 py-3">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="flex-none text-warn-ink" aria-hidden>
            <path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          </svg>
          <span className="min-w-[280px] flex-1 text-[13px] text-warn-ink">
            <b>{need.name}&apos;s leave was approved with nobody covering.</b> {span(need.startsOn, need.endsOn)} · {plural(need.due, "task")} fall due while they are away.
            {uncovered.length > 1 ? ` ${plural(uncovered.length - 1, "more leave")} also ${uncovered.length === 2 ? "needs" : "need"} a cover.` : ""}
          </span>
          <button
            onClick={() => open({ awayId: need.userId, leaveId: need.leaveId })}
            className="inline-flex h-8 cursor-pointer items-center rounded-control border border-[#f3dfa8] bg-surface px-3 text-[13px] font-semibold text-warn-ink hover:bg-canvas"
          >
            Choose a cover
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <FigureCard label="Covered now" value={plural(figures.coveredNow, "person", "people")} sub={figures.coveredNames.join(", ") || "Nobody is away"} pct={Math.min(100, figures.coveredNow * 10)} />
        <FigureCard label="Tasks under cover" value={figures.underCover} sub={`${figures.doneSince} done since they moved`} pct={(figures.underCover / mostOpen) * 100} tone="success" />
        <FigureCard
          label="Starting in 7 days"
          value={figures.startingSoon}
          sub={figures.startingUncovered ? `${figures.startingUncovered === 1 ? "One still needs" : `${figures.startingUncovered} still need`} a cover` : "All have a cover"}
          pct={Math.min(100, figures.startingSoon * 25)}
          tone="brand"
        />
        <FigureCard
          label="Late under cover"
          value={figures.late}
          sub={figures.late ? (figures.lateWith.length === 1 ? `${figures.late === 1 ? "With" : figures.late === 2 ? "Both with" : "All with"} ${figures.lateWith[0]}` : `With ${figures.lateWith.join(", ")}`) : "Nothing late"}
          pct={figures.underCover ? (figures.late / figures.underCover) * 100 : 0}
          tone="danger"
        />
      </div>

      <div role="tablist" className="flex gap-5 border-b border-line">
        {(
          [
            ["active", "Active"],
            ["upcoming", "Upcoming"],
            ["ended", "Ended"],
            ["all", "All"],
          ] as [CoverTab, string][]
        ).map(([k, label]) => (
          <Link
            key={k}
            role="tab"
            aria-selected={tab === k}
            href={k === "active" ? "/tasks/team/covers" : `/tasks/team/covers?tab=${k}`}
            className={cx(
              "-mb-px flex items-center gap-1.5 border-b-2 pt-1.5 pb-2.5 text-sm no-underline hover:no-underline",
              tab === k ? "border-brand font-semibold text-ink" : "border-transparent text-muted hover:text-body",
            )}
          >
            {label}
            <span className={cx("rounded-full px-1.5 text-[11px] leading-[18px] font-semibold", k === "upcoming" && uncovered.length ? "bg-warn-soft text-warn-ink" : "bg-divider text-body")}>
              {counts[k] + (k === "upcoming" || k === "all" ? uncovered.length : 0)}
            </span>
          </Link>
        ))}
      </div>

      <div className="overflow-x-auto rounded-card border border-line bg-surface">
        <table className="w-full min-w-[980px] border-separate border-spacing-0">
          <thead>
            <tr>
              {["Away", "Covered by", "Reason", "Dates", "Tasks", "When it ends", "Status"].map((h, i, all) => (
                <th
                  key={h}
                  className={cx(
                    "bg-[#0f1b33] px-3 py-2.5 text-left text-[11px] font-bold tracking-[.05em] whitespace-nowrap text-white uppercase",
                    i === 0 ? "rounded-tl-[7px]" : null,
                    i === all.length - 1 ? "rounded-tr-[7px]" : null,
                  )}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(tab === "upcoming" || tab === "all") &&
              uncovered.map((u) => (
                <tr key={u.leaveId} className="cursor-pointer hover:bg-[#f7f5fe]" onClick={() => open({ awayId: u.userId, leaveId: u.leaveId })}>
                  <Td>
                    <PersonCell name={u.name} sub="Leave approved" />
                  </Td>
                  <Td>
                    <span className="block font-medium text-ink">Nobody yet</span>
                    <span className="text-xs text-muted">{u.approvedOn ? `Leave approved ${dayMonth(u.approvedOn)}` : "Leave approved"}</span>
                  </Td>
                  <Td>
                    <Badge tone="brand" className="!bg-[#edf2fc] !text-[#2b5cbf]">
                      Leave
                    </Badge>
                    <span className="mt-1 block text-xs text-muted">HRMS leave {u.reqNo}</span>
                  </Td>
                  <Td nowrap>
                    <span className="block font-medium text-ink">{span(u.startsOn, u.endsOn)}</span>
                    <span className="text-xs text-muted">{lengthWords(u.startsOn, u.endsOn)}</span>
                  </Td>
                  <Td>
                    <span className="block font-semibold text-ink">{u.due} due</span>
                    <span className="text-xs text-muted">Nothing moves yet</span>
                  </Td>
                  <Td>—</Td>
                  <Td>
                    <Badge tone="warn">Needs a cover</Badge>
                  </Td>
                </tr>
              ))}
            {rows.map((r) => (
              <CoverRowView key={r.id} r={r} today={today} />
            ))}
            {!rows.length && !((tab === "upcoming" || tab === "all") && uncovered.length) ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-sm text-muted">
                  {tab === "active" ? "Nobody is covered right now." : tab === "upcoming" ? "No cover is waiting to start." : tab === "ended" ? "No cover has ended yet." : "No covers yet. Set one up with New cover."}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {wizard ? <CoverWizard key={wizard.key} onClose={() => setWizard(null)} preset={wizard.preset} /> : null}
    </div>
  );
}

function Td({ children, nowrap }: { children: React.ReactNode; nowrap?: boolean }) {
  return <td className={cx("border-t border-divider px-3 py-2.5 align-middle text-[13px] text-body", nowrap ? "whitespace-nowrap" : null)}>{children}</td>;
}

function PersonCell({ name, sub }: { name: string; sub: string }) {
  return (
    <span className="flex items-center gap-2.5">
      <Avatar name={name} size={28} />
      <span>
        <span className="block text-[13.5px] font-semibold text-ink">{name}</span>
        <span className="text-xs text-muted">{sub}</span>
      </span>
    </span>
  );
}

function CoverRowView({ r, today }: { r: CoverListRow; today: string }) {
  const router = useRouter();
  const href = `/tasks/team/covers/${r.id}`;
  const st = STATUS_BADGE[r.status];
  const covered = r.coveredBy.length === 1 ? r.coveredBy[0] : `${r.coveredBy[0]} + ${plural(r.coveredBy.length - 1, "other")}`;
  const ends =
    r.status === "ended" || r.status === "cancelled"
      ? r.status === "cancelled"
        ? "Called off"
        : r.waiting
          ? "Waiting for your decision"
          : r.onEnd === "keep"
            ? "Kept by the cover"
            : `Sent back ${r.endedAt ? instantDay(r.endedAt) : ""}`
      : r.onEnd === "back"
        ? `Unfinished back to ${first(r.awayName)}`
        : r.onEnd === "keep"
          ? `${r.coveredBy.length === 1 ? first(r.coveredBy[0]) : "The cover"} ${r.coveredBy.length === 1 ? "keeps" : "keep"} them`
          : "You decide on the last day";
  const days = r.status === "active" && r.dayN ? `${lengthWords(r.startsOn, r.endsOn)} · day ${r.dayN}` : lengthWords(r.startsOn, r.endsOn);
  const movedNote =
    r.status === "scheduled"
      ? `Move on ${dayMonth(r.startsOn)}`
      : r.status === "ended"
        ? `${r.done} done · ${r.moved - r.done} ${r.onEnd === "keep" ? "kept" : "sent back"}`
        : [r.routines ? plural(r.routines, "routine") : null, r.late ? `${r.late} late` : `${r.done} done`].filter(Boolean).join(" · ");
  return (
    <tr className="cursor-pointer hover:bg-[#f7f5fe]" onClick={() => router.push(href)}>
      <Td>
        <Link href={href} className="text-inherit no-underline hover:no-underline" onClick={(e) => e.stopPropagation()}>
          <PersonCell name={r.awayName} sub={r.awayRole} />
        </Link>
      </Td>
      <Td>
        <span className="block font-medium text-ink">{covered}</span>
        <span className="text-xs text-muted">{r.coveredBy.length > 1 ? "Chosen task by task" : "One person for all"}</span>
      </Td>
      <Td>
        <Badge className="!bg-[#edf2fc] !text-[#2b5cbf]">{r.reason === "other" && r.reasonNote ? r.reasonNote : COVER_REASON_LABEL[r.reason]}</Badge>
        <span className="mt-1 block text-xs text-muted">{r.leaveNo ? `HRMS leave ${r.leaveNo}` : "Set by hand"}</span>
      </Td>
      <Td nowrap>
        <span className="block font-medium text-ink">{span(r.startsOn, r.endsOn)}</span>
        <span className="text-xs text-muted">{days}</span>
      </Td>
      <Td>
        <span className="block font-semibold text-ink">{r.status === "scheduled" ? `${r.open || "—"} due` : plural(r.moved, "task")}</span>
        <span className={cx("text-xs", r.late && r.status === "active" ? "text-danger" : "text-muted")}>{movedNote}</span>
      </Td>
      <Td>{ends}</Td>
      <Td>
        <Badge tone={r.waiting ? "warn" : st.tone}>{st.words(r, today)}</Badge>
      </Td>
    </tr>
  );
}

/* ============================================================== detail */

export function CoverDetailScreen({ view, today }: { view: CoverDetailView; today: string }) {
  const { cover, counts } = view;
  const router = useRouter();
  const toast = useToast();
  const [wizard, setWizard] = React.useState<{ key: number; step: number } | null>(null);
  const [ending, setEnding] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const live = cover.status === "active" || cover.status === "scheduled";
  const total = cover.endsOn ? daysInclusive(cover.startsOn, cover.endsOn) : null;
  const dayN = cover.status === "active" ? Math.min(total ?? Infinity, daysInclusive(cover.startsOn, today)) : null;
  const waiting = cover.status === "ended" && !cover.settledAt && counts.open > 0;
  const back = cover.endsOn ? dayMonth(addDays(cover.endsOn, 1)) : null;

  const badge =
    cover.status === "active" ? (
      <Badge tone="success">Covering · day {dayN}{total ? ` of ${total}` : ""}</Badge>
    ) : cover.status === "scheduled" ? (
      <Badge tone="brand">Starts {dayMonth(cover.startsOn)}</Badge>
    ) : waiting ? (
      <Badge tone="warn">Ended · waiting for you</Badge>
    ) : (
      <Badge>{cover.status === "cancelled" ? "Called off" : "Ended"}</Badge>
    );

  const endWords =
    cover.onEnd === "back"
      ? back
        ? `unfinished tasks go back to ${first(view.awayName)} on ${back}`
        : `unfinished tasks go back to ${first(view.awayName)} when it ends`
      : cover.onEnd === "keep"
        ? "whoever has the tasks keeps them"
        : "you decide on the last day";

  const decide = async (choice: "back" | "keep") => {
    setBusy(true);
    const r = await toast.run(decideCover(cover.id, choice));
    setBusy(false);
    if (r.ok) router.refresh();
  };
  const callOff = async () => {
    setBusy(true);
    const r = await toast.run(cancelCover(cover.id));
    setBusy(false);
    if (r.ok) router.refresh();
  };

  const strip = spanDays(cover.startsOn, cover.endsOn, 31);
  const reason = cover.reason === "other" && cover.reasonNote ? cover.reasonNote : COVER_REASON_LABEL[cover.reason].toLowerCase();
  const moved = counts.moved;
  const peopleN = view.people.length;

  return (
    <div className="mx-auto flex w-full min-w-0 flex-col gap-4 px-6 pt-6 pb-14">
      <Link href="/tasks/team/covers" className="inline-flex items-center gap-1 text-[13px] font-medium">
        ‹ Covers
      </Link>
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-[360px] flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="m-0 text-[22px] leading-7 font-bold tracking-[-.02em] text-ink">
              {view.awayName} · {reason}
            </h1>
            {badge}
          </div>
          <div className="mt-1 text-[13px] text-muted">
            {view.leaveNo ? (
              <>
                HRMS leave{" "}
                <Link href={`/hrms/leave?q=${encodeURIComponent(view.leaveNo)}`}>{view.leaveNo}</Link> ·{" "}
              </>
            ) : null}
            {span(cover.startsOn, cover.endsOn)} · set up by {view.createdByName} on {instantDay(view.createdAt)}
            {live ? ` · ${endWords}` : cover.endNote ? ` · “${cover.endNote}”` : ""}
          </div>
        </div>
        {view.can.manage && live ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setWizard({ key: Date.now(), step: 2 })}>
              Change dates
            </Button>
            <Button variant="secondary" onClick={() => setWizard({ key: Date.now(), step: 4 })}>
              Change who gets what
            </Button>
            {cover.status === "scheduled" ? (
              <Button variant="dangerOutline" disabled={busy} onClick={callOff}>
                Call off
              </Button>
            ) : (
              <Button variant="dangerOutline" onClick={() => setEnding(Date.now())}>
                End early
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {waiting && view.can.manage ? (
        <div className="flex flex-wrap items-center gap-3 rounded-card border border-[#f3dfa8] bg-warn-soft px-4 py-3">
          <span className="min-w-[280px] flex-1 text-[13px] text-warn-ink">
            <b>The cover ended.</b> {plural(counts.open, "task")} {counts.open === 1 ? "is" : "are"} still open with the people covering. Send them back to {first(view.awayName)}, or let them keep them?
          </span>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => decide("back")}>
            Send back to {first(view.awayName)}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => decide("keep")}>
            They keep them
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-2 rounded-card border border-line bg-surface px-4 py-3.5">
        <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${strip.length},minmax(0,1fr))` }}>
          {strip.map((d) => {
            const past = d < today;
            const now = d === today;
            const off = isSunday(d);
            return (
              <div
                key={d}
                title={`${wkDay(d)} ${dayMonth(d)}`}
                className={cx(
                  "flex h-[26px] items-center justify-center rounded-[5px] text-[11.5px]",
                  now ? "bg-brand font-bold text-white" : past ? "bg-[#dcd1fc] font-medium text-[#4419c4]" : off ? "bg-canvas font-medium text-faint" : "bg-brand-soft font-medium text-brand-hover",
                )}
              >
                {Number(d.slice(8, 10))}
              </div>
            );
          })}
        </div>
        <div className="flex justify-between text-xs text-muted">
          <span>
            {wkDay(cover.startsOn)} {dayMonth(cover.startsOn)} · {cover.status === "scheduled" ? "starts" : "started"}
          </span>
          {today >= cover.startsOn && (!cover.endsOn || today <= cover.endsOn) ? (
            <span className="font-semibold text-brand-hover">
              Today · {wkDay(today)} {dayMonth(today)}
            </span>
          ) : null}
          <span>{cover.endsOn ? `${wkDay(cover.endsOn)} ${dayMonth(cover.endsOn)} · last day` : strip.length ? "no end date" : ""}</span>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <FigureCard
          label="Moved"
          value={cover.status === "active" ? `${moved} of ${moved + view.stayed}` : moved}
          sub={`${plural(peopleN, "person", "people")}${view.stayed ? ` · ${view.stayed} ${view.stayed === 1 ? "stays" : "stay"} with ${first(view.awayName)}` : ""}`}
          pct={moved + view.stayed ? (moved / (moved + view.stayed)) * 100 : 0}
        />
        <FigureCard label="Done under cover" value={counts.done} sub="Stay with whoever did them" pct={moved ? (counts.done / moved) * 100 : 0} tone="success" />
        <FigureCard
          label="Still open"
          value={counts.open}
          sub={cover.onEnd === "back" ? `Go back to ${first(view.awayName)}${back ? ` on ${back}` : ""}` : cover.onEnd === "keep" ? "Stay with the cover" : "You decide when it ends"}
          pct={moved ? (counts.open / moved) * 100 : 0}
          tone="brand"
        />
        <FigureCard
          label="Late"
          value={counts.late}
          sub={counts.late ? view.people.map((p) => ({ n: first(p.name), late: p.tasks.filter((t) => t.live && t.status !== "done" && t.status !== "missed" && t.dueDate < today).length })).filter((x) => x.late).map((x) => `${x.n} ${x.late}`).join(" · ") : "Nothing late"}
          pct={moved ? (counts.late / moved) * 100 : 0}
          tone="danger"
        />
      </div>

      <div className="flex flex-wrap items-start gap-4">
        <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-3">
          {view.people.map((p) => (
            <div key={p.id} className="overflow-hidden rounded-card border border-line bg-surface">
              <div className="flex items-center gap-2.5 border-b border-divider px-4 py-2.5">
                <Avatar name={p.name} size={26} />
                <b className="text-[13.5px] text-ink">{p.name}</b>
                <span className="text-xs text-muted">{p.how}</span>
                <span className="flex-1" />
                <span className="rounded-full bg-divider px-[7px] text-[11px] leading-[18px] font-semibold text-body">
                  {plural(p.tasks.length, "task")}
                  {p.done ? ` · ${p.done} done` : ""}
                </span>
              </div>
              {p.tasks.map((t) => (
                <CoverTaskLine key={t.taskId} t={t} today={today} awayFirst={first(view.awayName)} doer={first(p.name)} onEnd={cover.onEnd} live={live} />
              ))}
            </div>
          ))}
          {!view.people.length ? (
            <div className="rounded-card border border-line bg-surface px-5 py-8 text-center text-sm text-muted">
              {cover.status === "scheduled" ? `Nothing has moved yet. ${first(view.awayName)}'s tasks move on ${dayMonth(cover.startsOn)}.` : "No task moved under this cover."}
            </div>
          ) : null}
        </div>
        <aside className="flex max-w-[340px] flex-[1_1_300px] flex-col gap-3.5 rounded-card border border-line bg-surface p-4">
          <b className="text-sm text-ink">Activity</b>
          {view.log.map((l, i) => (
            <div key={i} className="flex gap-2.5">
              <span className="mt-1.5 h-[7px] w-[7px] flex-none rounded-full bg-brand" />
              <div>
                <div className="text-[13px] leading-[1.45] text-ink">{l.text}</div>
                <div className="mt-0.5 text-xs text-muted">{whenWords(l.at)}</div>
              </div>
            </div>
          ))}
          {cover.note ? (
            <div className="border-t border-divider pt-3">
              <div className="mb-1 text-xs font-semibold text-muted">Note for the people covering</div>
              <div className="text-[13px] leading-[1.45] text-body">“{cover.note}”</div>
            </div>
          ) : null}
        </aside>
      </div>

      {wizard ? (
        <CoverWizard
          key={wizard.key}
          editId={cover.id}
          startStep={wizard.step}
          onClose={() => setWizard(null)}
          onSaved={() => {
            setWizard(null);
            router.refresh();
          }}
        />
      ) : null}
      {ending ? <EndEarlyDialog key={ending} view={view} today={today} onClose={() => setEnding(0)} /> : null}
    </div>
  );
}

function whenWords(at: string) {
  const d = new Date(at);
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: APP_TIMEZONE })} · ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: APP_TIMEZONE })}`;
}

function CoverTaskLine({ t, today, awayFirst, doer, onEnd, live }: { t: CoverDetailView["people"][number]["tasks"][number]; today: string; awayFirst: string; doer: string; onEnd: CoverOnEnd; live: boolean }) {
  const done = t.status === "done";
  const late = !done && t.status !== "missed" && t.live && t.dueDate < today;
  const lateBy = late ? daysInclusive(t.dueDate, today) - 1 : 0;
  const status = done ? "Done" : t.status === "missed" ? "Missed" : late ? "Late" : t.status === "doing" ? "Doing" : t.status === "waiting" ? "Waiting" : t.outcome === "returned" ? "Sent back" : t.outcome === "kept" ? "Kept" : "Open";
  const tone: Tone = done ? "success" : late ? "danger" : t.status === "doing" ? "brand" : t.status === "waiting" ? "warn" : "neutral";
  const ends = done
    ? `stays with ${doer}`
    : !t.live
      ? t.outcome === "returned"
        ? `went back to ${awayFirst}`
        : t.outcome === "moved_on"
          ? "handed on"
          : `stays with ${doer}`
      : t.kind === "routine"
        ? "ends with the cover"
        : onEnd === "back" && live
          ? `back to ${awayFirst} if open`
          : onEnd === "keep"
            ? `stays with ${doer}`
            : "you decide at the end";
  const dueWord = t.dueDate === today ? "Today" : dayMonth(t.dueDate);
  const dueSub = done ? "done" : late ? `${plural(lateBy, "day")} late` : t.dueTime ? clock(t.dueTime) : utc(t.dueDate).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  return (
    <Link href={`/tasks?task=${t.taskId}`} className="grid grid-cols-[110px_minmax(0,1fr)_auto] items-center gap-4 border-t border-divider px-4 py-[11px] text-inherit no-underline first:border-t-0 hover:bg-[#f7f5fe] hover:no-underline">
      <div>
        <div className={cx("text-sm leading-[18px]", late ? "font-semibold text-danger" : done ? "font-medium text-success" : "font-medium text-ink")}>{dueWord}</div>
        <div className="text-xs text-muted">{dueSub}</div>
      </div>
      <div className="min-w-0">
        <div className={cx("truncate text-[15px] leading-5 font-medium", done ? "text-faint line-through" : "text-ink")}>{t.title}</div>
        <div className="mt-[3px] flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">
          <AppChip app={t.app as TaskApp} />
          {t.customerName ? <span className="font-medium text-brand">{t.customerName}</span> : null}
          <span>{t.kindWords}</span>
          <span className="text-faint">·</span>
          <span>{ends}</span>
        </div>
      </div>
      <Badge tone={tone}>{status}</Badge>
    </Link>
  );
}

function clock(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/* ============================================================= dialog shell */

function Dialog({ onClose, width, children, label }: { onClose: () => void; width: number; children: React.ReactNode; label: string }) {
  useEscape(onClose, true);
  const backdrop = useBackdropClose(onClose);
  return (
    <BodyPortal>
      <div {...backdrop} role="dialog" aria-modal="true" aria-label={label} className="animate-fade-in fixed inset-0 z-[70] flex items-center justify-center bg-[rgba(15,27,51,.4)] p-6">
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ width, maxWidth: "100%" }}
          className="flex max-h-[92vh] flex-col overflow-hidden rounded-[14px] bg-surface text-[13px] whitespace-normal text-body shadow-[0_24px_64px_rgba(15,27,51,.28)]"
        >
          {children}
        </div>
      </div>
    </BodyPortal>
  );
}

function CloseX({ onClose }: { onClose: () => void }) {
  return (
    <button aria-label="Close" onClick={onClose} className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-canvas">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    </button>
  );
}

const chip = (on: boolean) =>
  cx("h-8 cursor-pointer rounded-full px-3 text-[13px]", on ? "border border-brand bg-brand font-semibold text-white" : "border border-line-strong bg-surface text-body hover:bg-canvas");
const card = (on: boolean) =>
  cx("flex cursor-pointer items-center gap-2.5 rounded-[7px] px-3 py-2.5 text-left", on ? "border border-brand bg-[#f7f5fe] shadow-[0_0_0_3px_var(--color-brand-soft)]" : "border border-line bg-surface hover:border-line-strong");
const Dot = ({ on }: { on: boolean }) => <span className={cx("box-border block h-4 w-4 flex-none rounded-full bg-surface", on ? "border-[5px] border-brand" : "border-[1.5px] border-[#b8c2d3]")} />;
const Label = ({ children }: { children: React.ReactNode }) => <span className="text-[13px] font-semibold text-ink">{children}</span>;
const inputCls = "h-9 w-full rounded-[7px] border border-line-strong bg-surface px-3 text-sm text-ink outline-none focus:border-brand disabled:bg-canvas disabled:text-muted";

/* ============================================================== end early */

function EndEarlyDialog({ view, today, onClose }: { view: CoverDetailView; today: string; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const { cover } = view;
  const [lastDay, setLastDay] = React.useState(today < cover.startsOn ? cover.startsOn : addDays(today, 0));
  const [choice, setChoice] = React.useState<"back" | "keep">(cover.onEnd === "keep" ? "keep" : "back");
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const away = first(view.awayName);
  const endsNow = lastDay <= today;
  const save = async () => {
    setBusy(true);
    const r = await toast.run(endCoverNow(cover.id, { lastDay, choice, note: note.trim() || null }));
    setBusy(false);
    if (r.ok) {
      onClose();
      router.refresh();
    }
  };
  return (
    <Dialog onClose={onClose} width={520} label="End the cover early">
      <div className="flex items-start gap-3 px-5 pt-4 pb-3">
        <div className="flex-1">
          <h2 className="m-0 text-[17px] leading-[22px] font-bold text-ink">End {away}&apos;s cover early</h2>
          <div className="mt-0.5 text-xs text-muted">
            {span(cover.startsOn, cover.endsOn)} · {plural(view.counts.open, "task")} still open with {plural(view.people.length, "person", "people")}
          </div>
        </div>
        <CloseX onClose={onClose} />
      </div>
      <div className="flex flex-col gap-3.5 border-t border-divider px-5 py-4">
        <label className="flex flex-col gap-1.5">
          <Label>Last day of the cover</Label>
          <input type="date" className={inputCls} value={lastDay} min={cover.startsOn} max={cover.endsOn ?? undefined} onChange={(e) => setLastDay(e.target.value)} />
          <span className="text-xs text-muted">{endsNow ? "It ends now." : `It keeps running until the end of ${dayMonth(lastDay)}.`}</span>
        </label>
        <div className="flex flex-col gap-2">
          <Label>The unfinished tasks</Label>
          {(
            [
              ["back", `Send them back to ${away}`, "Done ones stay with whoever did them"],
              ["keep", "Whoever has them keeps them", "For a handover that is for good"],
            ] as const
          ).map(([k, t, s]) => (
            <button key={k} onClick={() => setChoice(k)} className={cx(card(choice === k), "items-start")}>
              <span className="mt-0.5">
                <Dot on={choice === k} />
              </span>
              <span>
                <b className="text-[13.5px] text-ink">{t}</b>
                <span className="mt-0.5 block text-xs text-muted">{s}</span>
              </span>
            </button>
          ))}
        </div>
        <label className="flex flex-col gap-1.5">
          <Label>
            Why <span className="font-normal text-muted">(optional)</span>
          </Label>
          <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder={`e.g. ${away} is back early`} />
        </label>
        <div className="text-xs text-muted">Everybody covering and {away} get a notification.</div>
      </div>
      <div className="flex items-center justify-end gap-2.5 border-t border-divider bg-canvas px-5 py-3">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="danger" disabled={busy} onClick={save}>
          {endsNow ? "End the cover" : `End on ${dayMonth(lastDay)}`}
        </Button>
      </div>
    </Dialog>
  );
}

/* ================================================================ wizard */

const KEEP = "__keep";
const STEP_LABELS = ["Who and why", "When", "Main cover", "Task by task", "While it runs", "Check and start"];
const STEP_OF: Record<string, number> = { awayId: 1, reason: 1, reasonNote: 1, hrmsLeaveId: 1, startsOn: 2, endsOn: 2, mainCoverId: 3, rules: 3, picks: 4, onEnd: 5 };
type SpanKey = "leave" | "7d" | "15d" | "1m" | "6m" | "open" | "custom";

type Row = CoverTaskFacts & { title: string; sub: string; customerName: string | null; due: string; late: boolean; kindWords: string; isRoutine: boolean };

export function CoverWizard({
  onClose,
  onSaved,
  editId,
  startStep = 1,
  preset,
}: {
  onClose: () => void;
  onSaved?: (id: string) => void;
  editId?: string;
  startStep?: number;
  preset?: { awayId: string; leaveId: string };
}) {
  const router = useRouter();
  const toast = useToast();
  const [opts, setOpts] = React.useState<CoverWizardOptions | null>(null);
  const [data, setData] = React.useState<CoverPersonData | null>(null);
  const [loadErr, setLoadErr] = React.useState<string | null>(null);
  const [step, setStep] = React.useState(startStep);
  const [editStatus, setEditStatus] = React.useState<string | null>(null);
  const [awayId, setAwayId] = React.useState(preset?.awayId ?? "");
  const [awayName, setAwayName] = React.useState("");
  const [leaveId, setLeaveId] = React.useState<string>(preset?.leaveId ?? "none");
  const [reason, setReason] = React.useState<CoverReason>("leave");
  const [reasonNote, setReasonNote] = React.useState("");
  const [note, setNote] = React.useState("");
  const [startsOn, setStartsOn] = React.useState("");
  const [endsOn, setEndsOn] = React.useState<string | null>(null);
  const [spanKey, setSpanKey] = React.useState<SpanKey>("custom");
  const [mainCoverId, setMain] = React.useState("");
  const [rules, setRules] = React.useState<CoverRule[]>([]);
  const [picks, setPicks] = React.useState<Map<string, string | null>>(new Map());
  const [moveLate, setMoveLate] = React.useState(true);
  const [redirectNew, setRedirectNew] = React.useState(true);
  const [followAuto, setFollowAuto] = React.useState(true);
  const [tellManager, setTellManager] = React.useState(true);
  const [onEnd, setOnEnd] = React.useState<CoverOnEnd>("back");
  const [filter, setFilter] = React.useState("all");
  const [sel, setSel] = React.useState<Set<string>>(new Set());
  const [bulkTo, setBulkTo] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const fetchPerson = React.useCallback(async (id: string, o: CoverWizardOptions, keepDates: boolean, leavePreset?: string) => {
    setData(null);
    const r = await loadCoverPerson(id).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "Couldn't load their tasks." }));
    if (!r.ok) return setLoadErr(r.error);
    setData(r.data);
    if (keepDates) return;
    const leave = r.data.leaves.find((l) => l.id === leavePreset) ?? r.data.leaves.find((l) => l.status === "Approved" && !l.covered);
    if (leave && leave.status === "Approved") {
      setLeaveId(leave.id);
      setReason("leave");
      setStartsOn(leave.startsOn < o.today ? o.today : leave.startsOn);
      setEndsOn(leave.endsOn < o.today ? o.today : leave.endsOn);
      setSpanKey("leave");
    } else {
      setLeaveId("none");
      setStartsOn(o.today);
      setEndsOn(quickEnd(o.today, "15d"));
      setSpanKey("15d");
    }
  }, []);

  React.useEffect(() => {
    let gone = false;
    (async () => {
      const r = await loadCoverOptions().catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "Couldn't load the people." }));
      if (gone) return;
      if (!r.ok) return setLoadErr(r.error);
      setOpts(r.data);
      if (editId) {
        const d = await loadCoverDraft(editId).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "Couldn't load the cover." }));
        if (gone) return;
        if (!d.ok) return setLoadErr(d.error);
        const v = d.data;
        setEditStatus(v.status);
        setAwayId(v.awayId);
        setAwayName(v.awayName);
        setLeaveId(v.hrmsLeaveId ?? "none");
        setReason(v.reason as CoverReason);
        setReasonNote(v.reasonNote ?? "");
        setNote(v.note ?? "");
        setStartsOn(v.startsOn);
        setEndsOn(v.endsOn);
        setSpanKey(v.hrmsLeaveId ? "leave" : v.endsOn ? "custom" : "open");
        setMain(v.mainCoverId);
        setRules(v.rules);
        setPicks(new Map(v.picks.map((p) => [`${p.refKind}:${p.refId}`, p.toId])));
        setMoveLate(v.moveLate);
        setRedirectNew(v.redirectNew);
        setFollowAuto(v.followAuto);
        setTellManager(v.tellManager);
        setOnEnd(v.onEnd as CoverOnEnd);
        await fetchPerson(v.awayId, r.data, true);
      } else if (preset?.awayId) {
        await fetchPerson(preset.awayId, r.data, false, preset.leaveId);
      } else if (r.data.away.length === 1) {
        setAwayId(r.data.away[0].id);
        await fetchPerson(r.data.away[0].id, r.data, false);
      }
    })();
    return () => {
      gone = true;
    };
  }, [editId, preset?.awayId, preset?.leaveId, fetchPerson]);

  const today = opts?.today ?? "";
  const awayPerson = opts?.away.find((p) => p.id === awayId) ?? opts?.people.find((p) => p.id === awayId);
  const awayLabel = awayPerson?.name ?? awayName ?? "";
  const awayFirst = first(awayLabel || "them");
  const people = (opts?.people ?? []).filter((p) => p.id !== awayId);
  const nameOf = (id: string | null) => (id === null ? `Keep with ${awayFirst}` : (opts?.people.find((p) => p.id === id)?.name ?? "—"));
  const editing = Boolean(editId);
  const running = editStatus === "active";

  /* The rows of the Task by task step: the tasks in the window (not a routine's day — those follow their routine) and each routine. */
  const win = { startsOn: startsOn || today, endsOn, moveLate };
  const rows: Row[] = React.useMemo(() => {
    if (!data) return [];
    const ts: Row[] = data.tasks
      .filter((t) => !t.routineId && inCoverWindow(win, t.dueDate))
      .map((t) => ({
        id: t.id,
        app: t.app,
        customerId: t.customerId,
        routineId: null,
        kind: t.kind,
        dueDate: t.dueDate,
        title: t.title,
        customerName: t.customerName,
        sub: t.customerName ?? appName(t.app),
        due: `${t.dueDate === today ? "Today" : dayMonth(t.dueDate)}${t.late ? " · late" : t.dueTime ? `, ${clock(t.dueTime).replace(":00", "")}` : ""}`,
        late: t.late,
        kindWords: t.givenBy,
        isRoutine: false,
      }));
    const rs: Row[] = data.routines.map((r) => ({
      id: r.id,
      app: r.app,
      customerId: null,
      routineId: r.id,
      kind: "routine" as CoverTaskKind,
      dueDate: startsOn || today,
      title: r.title,
      customerName: null,
      sub: r.schedule.toLowerCase(),
      due: r.schedule,
      late: false,
      kindWords: "Routine",
      isRoutine: true,
    }));
    return [...ts, ...rs];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, startsOn, endsOn, moveLate, today]);

  const pickList: CoverPick[] = [...picks].map(([k, toId]) => {
    const [refKind, refId] = k.split(":") as ["task" | "routine", string];
    return { refKind, refId, toId };
  });
  const routing = { mainCoverId, rules, picks: pickList };
  const keyOf = (r: Row) => `${r.isRoutine ? "routine" : "task"}:${r.id}`;
  const facts = (r: Row): CoverTaskFacts => (r.isRoutine ? { ...r, id: `routine-row:${r.id}` } : r);
  const targetOf = (r: Row) => coverTarget(routing, facts(r));
  const unpicked = (r: Row) => coverTarget({ ...routing, picks: pickList.filter((p) => `${p.refKind}:${p.refId}` !== keyOf(r)) }, facts(r));
  const ruleWords = (r: Row) => {
    const rule = rules.find((x) => coverTarget({ mainCoverId, rules: [x], picks: [] }, facts(r)).why === "rule");
    return rule ? (rule.kind === "app" ? "App rule" : rule.kind === "customer" ? "Customer rule" : rule.kind === "routine" ? "Routine rule" : "Kind rule") : "Rule";
  };

  const setPick = (r: Row, value: string) => {
    const to = value === KEEP ? null : value;
    const next = new Map(picks);
    const fallback = unpicked(r).toId;
    if (to === fallback) next.delete(keyOf(r));
    else next.set(keyOf(r), to);
    setPicks(next);
  };

  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const to = targetOf(r).toId;
    const k = to ?? KEEP;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const movedN = rows.length - (groups.get(KEEP)?.length ?? 0);
  const coveringN = [...groups.keys()].filter((k) => k !== KEEP).length;

  const input = {
    awayId,
    reason,
    reasonNote: reasonNote || null,
    note: note || null,
    hrmsLeaveId: leaveId === "none" ? null : leaveId,
    startsOn,
    endsOn,
    mainCoverId,
    moveLate,
    redirectNew,
    followAuto,
    tellManager,
    onEnd,
    rules,
    picks: pickList,
  };
  const problems = opts ? coverProblems(input, today, { editing: running }) : [];
  const problemAt = (s: number) => problems.find((p) => (STEP_OF[p.field] ?? 6) <= s);

  const go = (to: number) => {
    const p = to > step ? problemAt(to - 1) : undefined;
    if (p) {
      setStep(STEP_OF[p.field] ?? step);
      setError(p.message);
      return;
    }
    setError(null);
    setStep(to);
  };

  const save = async () => {
    const p = problems[0];
    if (p) {
      setStep(STEP_OF[p.field] ?? step);
      setError(p.message);
      return;
    }
    setBusy(true);
    const r = await toast.run(saveCover({ ...input, id: editId ?? null }));
    setBusy(false);
    if (!r.ok) {
      const f = r.fieldErrors?.[0]?.field;
      if (f && STEP_OF[f]) setStep(STEP_OF[f]);
      setError(r.error);
      return;
    }
    if (onSaved) onSaved(r.data.id);
    else {
      onClose();
      router.push(`/tasks/team/covers/${r.data.id}`);
    }
  };

  const pickSpan = (k: SpanKey) => {
    setSpanKey(k);
    const s = startsOn || today;
    if (k === "leave") {
      const l = data?.leaves.find((x) => x.id === leaveId);
      if (l) {
        if (!running) setStartsOn(l.startsOn < today ? today : l.startsOn);
        setEndsOn(l.endsOn);
      }
    } else if (k === "open") setEndsOn(null);
    else if (k !== "custom") setEndsOn(quickEnd(s, k));
  };

  const chooseLeave = (id: string) => {
    setLeaveId(id);
    const l = data?.leaves.find((x) => x.id === id);
    if (l) {
      setReason("leave");
      if (!running) setStartsOn(l.startsOn < today ? today : l.startsOn);
      setEndsOn(l.endsOn);
      setSpanKey("leave");
    } else if (spanKey === "leave") setSpanKey("custom");
  };

  const leave = data?.leaves.find((l) => l.id === leaveId);
  const crumb = awayLabel ? `${awayLabel} · ${(reason === "other" && reasonNote ? reasonNote : COVER_REASON_LABEL[reason]).toLowerCase()}${startsOn ? ` · ${span(startsOn, endsOn)}` : ""}` : "Choose who is away";
  const footer = step < 3 ? `Step ${step} of 6` : `${movedN} of ${rows.length} ${rows.length === 1 ? "task moves" : "tasks move"} · ${plural(coveringN, "person", "people")} covering`;

  return (
    <Dialog onClose={onClose} width={1000} label={editing ? "Change the cover" : "New cover"}>
      <div className="flex items-center gap-3 px-5 pt-4 pb-3.5">
        <div className="flex-1">
          <h2 className="m-0 text-[17px] leading-[22px] font-bold text-ink">{editing ? `Change ${awayFirst}'s cover` : "New cover"}</h2>
          <div className="mt-0.5 text-xs text-muted">{crumb}</div>
        </div>
        <CloseX onClose={onClose} />
      </div>
      <ol className="m-0 grid list-none grid-cols-6 gap-1.5 border-b border-divider px-5 pb-3.5">
        {STEP_LABELS.map((label, i) => {
          const n = i + 1;
          const on = n === step;
          const done = n < step;
          return (
            <li key={label}>
              <button onClick={() => go(n)} className={cx("flex w-full cursor-pointer flex-col items-start gap-0.5 border-0 bg-transparent p-0 text-left", on ? "font-semibold text-ink" : done ? "font-medium text-body" : "font-medium text-faint")}>
                <span className={cx("mb-1.5 block h-[3px] w-full rounded-full", on ? "bg-brand" : done ? "bg-success" : "bg-divider")} />
                <span className={cx("text-[11px] font-semibold", on ? "text-brand-hover" : done ? "text-success" : "text-faint")}>Step {n}</span>
                <span className="text-[13px]">{label}</span>
              </button>
            </li>
          );
        })}
      </ol>

      <div className="flex min-h-[460px] flex-1 flex-col gap-3.5 overflow-auto px-5 py-[18px]">
        {loadErr ? (
          <div className="rounded-[7px] bg-danger-soft px-3 py-2.5 text-danger">{loadErr}</div>
        ) : !opts ? (
          <div className="py-10 text-center text-muted">Loading…</div>
        ) : (
          <>
            {error ? <div className="rounded-[7px] bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</div> : null}

            {step === 1 ? (
              <div className="flex flex-col gap-3.5">
                <label className="flex flex-col gap-1.5">
                  <Label>Who is away</Label>
                  <span className={cx("relative flex h-11 items-center gap-2.5 rounded-[7px] px-3", awayId ? "border border-brand shadow-[0_0_0_3px_#e0d6fd]" : "border border-line-strong")}>
                    {awayId ? <Avatar name={awayLabel} size={26} /> : null}
                    <span className="flex-1 truncate text-sm font-medium text-ink">
                      {awayId ? (
                        <>
                          {awayLabel} <span className="font-normal text-muted">· {awayPerson?.role}</span>
                        </>
                      ) : (
                        <span className="font-normal text-muted">Choose somebody in your team…</span>
                      )}
                    </span>
                    {awayId && data ? (
                      <span className="text-xs text-muted">
                        {plural(data.tasks.length, "open task")} · {plural(data.routines.length, "routine")}
                      </span>
                    ) : null}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-muted" aria-hidden>
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                    <select
                      aria-label="Who is away"
                      disabled={editing}
                      value={awayId}
                      onChange={(e) => {
                        setAwayId(e.target.value);
                        setPicks(new Map());
                        setRules([]);
                        setMain("");
                        setError(null);
                        if (e.target.value) void fetchPerson(e.target.value, opts, false);
                      }}
                      className="absolute inset-0 cursor-pointer opacity-0 disabled:cursor-not-allowed"
                    >
                      <option value="">Choose…</option>
                      {opts.away.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {p.role} · {p.open} open
                        </option>
                      ))}
                    </select>
                  </span>
                  {!opts.away.length ? <span className="text-xs text-muted">Nobody reports to you, so there is nobody you can set a cover for.</span> : null}
                </label>

                {awayId ? (
                  <div className="flex flex-col gap-1.5">
                    <Label>Is this for a leave?</Label>
                    {data?.leaves.map((l) => {
                      const ok = l.status === "Approved" && (!l.covered || l.id === leaveId);
                      return (
                        <button key={l.id} disabled={!ok} onClick={() => chooseLeave(l.id)} className={cx(card(leaveId === l.id), !ok ? "cursor-not-allowed opacity-70" : null)}>
                          <Dot on={leaveId === l.id} />
                          <span className="flex-1">
                            <b className="text-[13.5px] text-ink">
                              {l.type} · {span(l.startsOn, l.endsOn)}
                            </b>
                            <span className="mt-0.5 block text-xs text-muted">
                              {l.reqNo} · {l.status === "Approved" ? `Approved${l.approvedOn ? ` on ${dayMonth(l.approvedOn)}` : ""} · ${plural(l.days, "day")}` : "Waiting for HR"}
                              {l.covered && l.id !== leaveId ? " · already covered" : ""}
                            </span>
                          </span>
                          <Badge tone={l.status === "Approved" ? "success" : "warn"}>{l.status === "Approved" ? "Approved" : "Pending"}</Badge>
                        </button>
                      );
                    })}
                    <button onClick={() => chooseLeave("none")} className={card(leaveId === "none")}>
                      <Dot on={leaveId === "none"} />
                      <span className="flex-1">
                        <b className="text-[13.5px] text-ink">Not a leave — I&apos;ll set the dates</b>
                        <span className="mt-0.5 block text-xs text-muted">Training, travel, a project, anything else</span>
                      </span>
                      <Badge>By hand</Badge>
                    </button>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2">
                  <Label>Why</Label>
                  <div className="flex flex-wrap gap-2">
                    {COVER_REASONS.map((r) => (
                      <button key={r.key} onClick={() => setReason(r.key)} className={chip(reason === r.key)}>
                        {r.label}
                      </button>
                    ))}
                  </div>
                  {reason === "other" ? <input className={inputCls} value={reasonNote} onChange={(e) => setReasonNote(e.target.value)} placeholder="Say what it is" /> : null}
                </div>

                <label className="flex flex-col gap-1.5">
                  <Label>
                    A line for the people covering <span className="font-normal text-muted">(optional)</span>
                  </Label>
                  <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder={endsOn ? `e.g. Back on ${dayMonth(addDays(endsOn, 1))}. Call me only for urgent orders.` : "e.g. Call me only for urgent orders."} />
                </label>
              </div>
            ) : null}

            {step === 2 ? (
              <WhenStep
                today={today}
                running={running}
                leave={leave ?? null}
                spanKey={spanKey}
                pickSpan={pickSpan}
                startsOn={startsOn}
                endsOn={endsOn}
                setStartsOn={(v) => {
                  setStartsOn(v);
                  if (spanKey !== "custom" && spanKey !== "open" && spanKey !== "leave") setEndsOn(quickEnd(v, spanKey));
                }}
                setEndsOn={(v) => {
                  setEndsOn(v);
                  setSpanKey("custom");
                }}
                tasks={data?.tasks ?? []}
              />
            ) : null}

            {step === 3 ? (
              <div className="flex flex-col gap-3">
                <Label>Main cover — everything goes here unless you say otherwise</Label>
                <div className="grid max-h-[300px] grid-cols-3 gap-2.5 overflow-auto p-1">
                  {people.map((p) => {
                    const most = Math.max(10, ...people.map((x) => x.open));
                    const pct = Math.round((p.open / most) * 100);
                    return (
                      <button key={p.id} onClick={() => setMain(p.id)} className={cx(card(mainCoverId === p.id), "flex-col items-start gap-1.5")}>
                        <span className="flex items-center gap-2">
                          <Avatar name={p.name} size={26} />
                          <b className="text-[13.5px] text-ink">{p.name}</b>
                        </span>
                        <span className="text-xs text-muted">
                          {p.role}
                          {p.apps.length ? ` · ${p.apps.filter((a) => a !== "admin").slice(0, 3).map(appName).join(", ")}` : ""}
                        </span>
                        <span className="block h-1 w-full overflow-hidden rounded-full bg-divider">
                          <i className={cx("block h-full", pct > 60 ? "bg-[#d9930d]" : "bg-success")} style={{ width: `${pct}%` }} />
                        </span>
                        <span className="text-xs text-body">
                          {p.open} open
                          {p.late ? ` · ${p.late} late` : ""}
                          {p.covering ? ` · covering ${first(p.covering)}` : ""}
                          {p.awayFrom ? ` · away from ${dayMonth(p.awayFrom)}` : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <span className="mt-1.5">
                  <Label>Rules — applied before you go task by task</Label>
                </span>
                {rules.map((r, i) => (
                  <RuleLine
                    key={i}
                    rule={r}
                    data={data}
                    rows={rows}
                    people={people}
                    awayFirst={awayFirst}
                    onChange={(nr) => setRules(rules.map((x, j) => (j === i ? nr : x)))}
                    onRemove={() => setRules(rules.filter((_, j) => j !== i))}
                  />
                ))}
                <button
                  onClick={() => setRules([...rules, { kind: "app", value: rows.find((r) => r.app !== "tasks")?.app ?? "crm", toId: people[0]?.id ?? null }])}
                  className="h-8 cursor-pointer self-start rounded-[7px] border border-dashed border-[#b8c2d3] bg-surface px-3 text-[13px] font-semibold text-brand-hover hover:bg-canvas"
                >
                  + Add a rule — by app, customer, routine or kind of task
                </button>
              </div>
            ) : null}

            {step === 4 ? (
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  {[
                    ["all", "All"],
                    ...[...new Set(rows.map((r) => r.app))].map((a) => [`app:${a}`, appName(a)]),
                    ...(rows.some((r) => r.isRoutine) ? [["routines", "Routines"]] : []),
                    ...(mainCoverId ? [["notmain", `Not to ${first(nameOf(mainCoverId))}`]] : []),
                  ].map(([k, label]) => (
                    <button key={k} onClick={() => setFilter(k)} className={chip(filter === k)}>
                      {label}
                    </button>
                  ))}
                  <span className="flex-1" />
                  <span className="text-xs text-muted">{sel.size} selected</span>
                  <select aria-label="Send selected to" value={bulkTo} onChange={(e) => setBulkTo(e.target.value)} className="h-8 rounded-[7px] border border-line-strong bg-surface px-2 text-[13px]">
                    <option value="">Send selected to…</option>
                    {people.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                    <option value={KEEP}>Keep with {awayFirst}</option>
                  </select>
                  <button
                    disabled={!bulkTo || !sel.size}
                    onClick={() => {
                      const next = new Map(picks);
                      for (const r of rows) {
                        if (!sel.has(keyOf(r))) continue;
                        const to = bulkTo === KEEP ? null : bulkTo;
                        if (to === unpicked(r).toId) next.delete(keyOf(r));
                        else next.set(keyOf(r), to);
                      }
                      setPicks(next);
                      setSel(new Set());
                      setBulkTo("");
                    }}
                    className="h-8 cursor-pointer rounded-[7px] border-0 bg-[#0f1b33] px-3 text-[13px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Apply
                  </button>
                </div>
                <div className="overflow-hidden rounded-card border border-line">
                  <table className="w-full border-separate border-spacing-0">
                    <thead>
                      <tr>
                        <th className="w-8 bg-[#0f1b33] px-2.5 py-[9px]">
                          {(() => {
                            const visible = rows.filter((r) => filterRow(r, filter, mainCoverId, targetOf));
                            const all = visible.length > 0 && visible.every((r) => sel.has(keyOf(r)));
                            return <input type="checkbox" aria-label="Select all" checked={all} onChange={() => setSel(all ? new Set() : new Set(visible.map(keyOf)))} />;
                          })()}
                        </th>
                        {["Task", "Due", "Goes to"].map((h) => (
                          <th key={h} className={cx("bg-[#0f1b33] px-2.5 py-[9px] text-left text-[11px] font-bold tracking-[.05em] text-white uppercase", h === "Goes to" ? "w-[290px]" : null)}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows
                        .filter((r) => filterRow(r, filter, mainCoverId, targetOf))
                        .map((r) => {
                          const t = targetOf(r);
                          const custom = picks.has(keyOf(r));
                          const why = t.why === "pick" ? "Your pick" : t.why === "rule" ? ruleWords(r) : "Main cover";
                          return (
                            <tr key={keyOf(r)} className={sel.has(keyOf(r)) ? "bg-[#f7f5fe]" : undefined}>
                              <td className="border-t border-divider px-2.5 py-2">
                                <input
                                  type="checkbox"
                                  aria-label="Select task"
                                  checked={sel.has(keyOf(r))}
                                  onChange={() => {
                                    const n = new Set(sel);
                                    if (n.has(keyOf(r))) n.delete(keyOf(r));
                                    else n.add(keyOf(r));
                                    setSel(n);
                                  }}
                                />
                              </td>
                              <td className="border-t border-divider px-2.5 py-2">
                                <div className="text-[13.5px] font-medium text-ink">{r.title}</div>
                                <div className="mt-[3px] flex items-center gap-1.5 text-xs text-muted">
                                  <AppChip app={r.app as TaskApp} />
                                  <span>{r.kindWords}</span>
                                  <span className="text-faint">·</span>
                                  <span>{r.sub}</span>
                                </div>
                              </td>
                              <td className={cx("border-t border-divider px-2.5 py-2 text-[13px] whitespace-nowrap", r.late ? "font-semibold text-danger" : "text-ink")}>{r.due}</td>
                              <td className="border-t border-divider px-2.5 py-2">
                                <div className="flex items-center gap-2">
                                  <select
                                    aria-label="Goes to"
                                    value={t.toId ?? KEEP}
                                    onChange={(e) => setPick(r, e.target.value)}
                                    className={cx("h-8 flex-1 rounded-[7px] bg-surface px-2 text-[13px] text-ink", custom ? "border border-brand font-semibold" : "border border-line-strong")}
                                  >
                                    {!t.toId || people.some((p) => p.id === t.toId) ? null : <option value={t.toId}>{nameOf(t.toId)}</option>}
                                    {people.map((p) => (
                                      <option key={p.id} value={p.id}>
                                        {p.name}
                                      </option>
                                    ))}
                                    <option value={KEEP}>Keep with {awayFirst}</option>
                                  </select>
                                  <Badge tone={why === "Main cover" ? "neutral" : why === "Your pick" ? "brand" : "warn"} className={why === "Main cover" ? "!text-muted" : undefined}>
                                    {why}
                                  </Badge>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      {!rows.length ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-sm text-muted">
                            {data ? `${awayFirst} has no open task due in these dates.` : "Loading…"}
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {step === 5 ? (
              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-2">
                  <Label>While it runs</Label>
                  {(
                    [
                      [moveLate, setMoveLate, "Late tasks move too", `${plural(data?.tasks.filter((t) => t.late).length ?? 0, "task")} already past their day`],
                      [redirectNew, setRedirectNew, `New tasks given to ${awayFirst} go to the main cover`, "Whoever gives one is told, and can pick somebody else"],
                      [followAuto, setFollowAuto, "Automatic tasks follow your choices", "Raised for whoever covers, back to the record's person when it ends"],
                      [tellManager, setTellManager, `Tell ${awayFirst}'s manager about late work`, "A nudge when a covered task goes late"],
                    ] as const
                  ).map(([on, set, t, s]) => (
                    <label key={t} className="flex cursor-pointer items-start gap-2.5 rounded-[7px] border border-line px-3 py-2.5">
                      <input type="checkbox" checked={on} onChange={() => set(!on)} className="mt-0.5 accent-brand" />
                      <span>
                        <b className="text-[13.5px] text-ink">{t}</b>
                        <span className="mt-0.5 block text-xs text-muted">{s}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <div className="flex flex-col gap-2">
                  <Label>When it ends</Label>
                  {(
                    [
                      ["back", `Send unfinished tasks back to ${awayFirst}`, "Done ones stay with whoever did them"],
                      ["keep", "Whoever has them keeps them", "For a handover that is for good"],
                      ["ask", "Ask me on the last day", endsOn ? `You're asked on ${dayMonth(addDays(endsOn, 1))} to decide` : "You're asked when you end it"],
                    ] as const
                  ).map(([k, t, s]) => (
                    <button key={k} onClick={() => setOnEnd(k)} className={cx(card(onEnd === k), "items-start")}>
                      <span className="mt-0.5">
                        <Dot on={onEnd === k} />
                      </span>
                      <span>
                        <b className="text-[13.5px] text-ink">{t}</b>
                        <span className="mt-0.5 block text-xs text-muted">{s}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {step === 6 ? (
              <div className="flex flex-col gap-3">
                <div className="rounded-card border border-divider bg-canvas px-3.5 py-3 text-sm leading-normal text-ink">
                  <b>{awayLabel}</b> is on <b>{(reason === "other" && reasonNote ? reasonNote : COVER_REASON_LABEL[reason]).toLowerCase()}</b>
                  {leave ? ` (${leave.reqNo})` : ""}, <b>{startsOn ? (endsOn ? span(startsOn, endsOn) : `from ${dayMonth(startsOn)}, no end date`) : ""}</b>. {movedN} of {awayFirst}&apos;s {rows.length} {rows.length === 1 ? "task moves" : "tasks move"} to {plural(coveringN, "person", "people")}.{" "}
                  {onEnd === "back" ? `Unfinished ones come back to ${awayFirst}${endsOn ? ` on ${dayMonth(addDays(endsOn, 1))}` : " when it ends"}.` : onEnd === "keep" ? "Whoever has them keeps them." : "You decide what happens to the unfinished ones when it ends."}
                  {startsOn > today ? ` Nothing moves until ${dayMonth(startsOn)}.` : ""}
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {[...groups].map(([k, list]) => (
                    <div key={k} className="flex flex-col gap-1.5 rounded-card border border-line px-3.5 py-3">
                      <div className="flex items-center gap-2">
                        <Avatar name={k === KEEP ? awayLabel : nameOf(k)} size={24} />
                        <b className="flex-1 text-[13.5px] text-ink">{k === KEEP ? `Stays with ${awayFirst}` : nameOf(k)}</b>
                        <span className="text-[13px] font-bold text-brand-hover">{plural(list.length, "task")}</span>
                      </div>
                      <div className="text-xs leading-normal text-muted">{list.map((r) => r.title).join(" · ")}</div>
                    </div>
                  ))}
                </div>
                <div className="text-xs text-muted">Each person gets one notification listing their tasks. Each task&apos;s Activity says it came in under this cover.</div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="flex items-center gap-2.5 border-t border-divider bg-canvas px-5 py-3">
        <span className="flex-1 text-[12.5px] text-body">{opts ? footer : ""}</span>
        {step > 1 ? (
          <Button variant="secondary" onClick={() => go(step - 1)}>
            Back
          </Button>
        ) : null}
        {step < 6 ? (
          <Button variant="primary" disabled={!opts || !awayId} onClick={() => go(step + 1)}>
            Next
          </Button>
        ) : (
          <Button variant="primary" disabled={busy || !opts} onClick={save}>
            {editing ? "Save changes" : startsOn > today ? "Set up cover" : "Start cover"}
          </Button>
        )}
      </div>
    </Dialog>
  );
}

function filterRow(r: Row, f: string, mainId: string, target: (r: Row) => { toId: string | null }) {
  if (f === "all") return true;
  if (f === "routines") return r.isRoutine;
  if (f === "notmain") return target(r).toId !== mainId;
  if (f.startsWith("app:")) return r.app === f.slice(4);
  return true;
}

function WhenStep({
  today,
  running,
  leave,
  spanKey,
  pickSpan,
  startsOn,
  endsOn,
  setStartsOn,
  setEndsOn,
  tasks,
}: {
  today: string;
  running: boolean;
  leave: CoverPersonData["leaves"][number] | null;
  spanKey: SpanKey;
  pickSpan: (k: SpanKey) => void;
  startsOn: string;
  endsOn: string | null;
  setStartsOn: (v: string) => void;
  setEndsOn: (v: string | null) => void;
  tasks: CoverPersonData["tasks"];
}) {
  const days = startsOn ? spanDays(startsOn, endsOn, endsOn ? 31 : 15) : [];
  const due = new Map<string, number>();
  for (const t of tasks) due.set(t.dueDate, (due.get(t.dueDate) ?? 0) + 1);
  const inside = tasks.filter((t) => t.dueDate >= startsOn && (!endsOn || t.dueDate <= endsOn)).length;
  const late = tasks.filter((t) => t.late).length;
  const all = endsOn && startsOn ? daysInclusive(startsOn, endsOn) : null;
  const working = all ? spanDays(startsOn, endsOn, 400).filter((d) => !isSunday(d)).length : null;
  const spans: [SpanKey, string][] = [...(leave ? ([["leave", "Same as the leave"]] as [SpanKey, string][]) : []), ["7d", "7 days"], ["15d", "15 days"], ["1m", "1 month"], ["6m", "6 months"], ["open", "No end date"]];
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap gap-2">
        {spans.map(([k, label]) => (
          <button key={k} onClick={() => pickSpan(k)} className={chip(spanKey === k)}>
            {label}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1.5">
          <Label>Starts</Label>
          <input type="date" className={inputCls} disabled={running} min={running ? undefined : today} value={startsOn} onChange={(e) => setStartsOn(e.target.value)} />
          {running ? <span className="text-xs text-muted">It has started, so its first day stays.</span> : null}
        </label>
        <label className="flex flex-col gap-1.5">
          <Label>Ends</Label>
          <input type="date" className={inputCls} min={startsOn} value={endsOn ?? ""} placeholder="No end date" onChange={(e) => setEndsOn(e.target.value || null)} />
          {!endsOn ? <span className="text-xs text-muted">No end date — it runs until somebody ends it.</span> : null}
        </label>
      </div>
      {days.length ? (
        <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${Math.min(days.length, 16)},minmax(0,1fr))` }}>
          {days.map((d) => {
            const off = isSunday(d);
            const n = due.get(d) ?? 0;
            return (
              <div key={d} className={cx("flex flex-col items-center gap-px rounded-[6px] py-1.5", off ? "bg-canvas text-faint" : "bg-brand-soft text-brand-hover")}>
                <span className="text-[10px]">{wkDay(d).slice(0, 1)}</span>
                <b className="text-[13px]">{Number(d.slice(8, 10))}</b>
                <span className="text-[10px]">{off && !n ? "off" : n ? `${n} due` : "—"}</span>
              </div>
            );
          })}
        </div>
      ) : null}
      {endsOn && all && all > 31 ? <span className="text-xs text-muted">Showing the first 31 days.</span> : null}
      <div className="flex flex-wrap gap-4 text-[13px] text-body">
        <span>
          <b className="text-ink">{all ? plural(all, "day") : "No end date"}</b>
          {working ? ` · ${working} working days` : ""}
        </span>
        <span>
          <b className="text-ink">{plural(inside, "task")}</b> fall due in them
        </span>
        <span>
          <b className="text-ink">{late}</b> already late
        </span>
      </div>
      {leave && spanKey === "leave" ? (
        <div className="rounded-[7px] bg-[#edf2fc] px-3 py-2.5 text-[12.5px] text-[#2b5cbf]">Linked to {leave.reqNo}: if HR changes or cancels the leave, these dates change with it, and you&apos;re told.</div>
      ) : null}
    </div>
  );
}

function RuleLine({
  rule,
  data,
  rows,
  people,
  awayFirst,
  onChange,
  onRemove,
}: {
  rule: CoverRule;
  data: CoverPersonData | null;
  rows: Row[];
  people: CoverWizardOptions["people"];
  awayFirst: string;
  onChange: (r: CoverRule) => void;
  onRemove: () => void;
}) {
  const apps = [...new Set([...(data?.tasks ?? []).map((t) => t.app), ...(data?.routines ?? []).map((r) => r.app)])];
  const values: { v: string; l: string }[] =
    rule.kind === "app"
      ? apps.map((a) => ({ v: a, l: appName(a) }))
      : rule.kind === "customer"
        ? (data?.customers ?? []).map((c) => ({ v: c.id, l: c.name }))
        : rule.kind === "routine"
          ? (data?.routines ?? []).map((r) => ({ v: r.id, l: r.title }))
          : (["auto", "routine", "assigned", "self"] as CoverTaskKind[]).map((k) => ({ v: k, l: KIND_RULE_LABEL[k] }));
  const n = rows.filter((r) => (rule.kind === "app" ? r.app === rule.value : rule.kind === "customer" ? r.customerId === rule.value : rule.kind === "routine" ? r.routineId === rule.value : r.kind === rule.value)).length;
  const box = "h-[30px] rounded-[7px] border border-line-strong bg-surface px-2 text-[13px] font-semibold text-ink";
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-[7px] border border-line px-2.5 py-2">
      <span className="text-[13px]">Every task</span>
      <select
        aria-label="Rule is about"
        className={box}
        value={rule.kind}
        onChange={(e) => {
          const kind = e.target.value as CoverRuleKind;
          const firstVal = kind === "app" ? apps[0] : kind === "customer" ? data?.customers[0]?.id : kind === "routine" ? data?.routines[0]?.id : "auto";
          onChange({ ...rule, kind, value: firstVal ?? "" });
        }}
      >
        <option value="app">in the app</option>
        <option value="customer">about the customer</option>
        <option value="routine">from the routine</option>
        <option value="kind">of the kind</option>
      </select>
      <select aria-label="Which" className={box} value={rule.value} onChange={(e) => onChange({ ...rule, value: e.target.value })}>
        {!values.length ? <option value="">Nothing to choose</option> : null}
        {values.map((v) => (
          <option key={v.v} value={v.v}>
            {v.l}
          </option>
        ))}
      </select>
      <span className="text-[13px]">goes to</span>
      <select aria-label="Goes to" className={box} value={rule.toId ?? KEEP} onChange={(e) => onChange({ ...rule, toId: e.target.value === KEEP ? null : e.target.value })}>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
        <option value={KEEP}>Keep with {awayFirst}</option>
      </select>
      <span className="flex-1" />
      <span className="text-xs text-muted">{plural(n, "task")}</span>
      <button aria-label="Remove rule" onClick={onRemove} className="cursor-pointer border-0 bg-transparent text-xs font-semibold text-danger">
        Remove
      </button>
    </div>
  );
}

/* ====================================================== My day banners */

export function CoveringBanner({ covers }: { covers: { coverId: string; awayName: string; endsOn: string | null; withMe: number; doneByMe: number; note: string | null; onEnd: CoverOnEnd }[] }) {
  if (!covers.length) return null;
  return (
    <div className="mb-4 flex flex-col gap-2">
      {covers.map((c) => (
        <div key={c.coverId} className="flex flex-wrap items-center gap-3 rounded-card border border-[#dcd1fc] bg-[#f7f5fe] px-4 py-3">
          <Avatar name={c.awayName} size={30} />
          <div className="min-w-[260px] flex-1">
            <div className="text-[13.5px] font-semibold text-ink">
              You&apos;re covering for {first(c.awayName)}
              {c.endsOn ? ` until ${dayMonth(c.endsOn)}` : ""}
            </div>
            <div className="text-[13px] text-body">
              {plural(c.withMe, "of their tasks is", "of their tasks are")} with you{c.doneByMe ? ` · ${c.doneByMe} done` : ""}.{" "}
              {c.onEnd === "back" ? `What you haven't finished goes back to ${first(c.awayName)} when the cover ends.` : c.onEnd === "keep" ? "You keep them after the cover ends." : ""}
              {c.note ? <span className="text-muted"> “{c.note}”</span> : null}
            </div>
          </div>
          <Link href={`/tasks/team/covers/${c.coverId}`} className="inline-flex h-8 items-center rounded-control border border-[#dcd1fc] bg-surface px-3 text-[13px] font-semibold text-brand-hover no-underline hover:no-underline">
            See the cover
          </Link>
        </div>
      ))}
    </div>
  );
}

export function WelcomeBackBanner({ back }: { back: { coverId: string; doneByOthers: number; doneBy: { name: string; n: number }[]; cameBack: number; kept: number; rows: { taskId: string; title: string; app: string; dueDate: string; dueTime: string | null; was: string; note: string | null }[] } }) {
  const [hidden, setHidden] = React.useState(false);
  if (hidden) return null;
  return (
    <div className="mb-4 overflow-hidden rounded-card border border-[#cfe9d8] bg-surface">
      <div className="flex flex-wrap items-center gap-3 bg-success-soft px-4 py-3">
        <span className="grid h-[30px] w-[30px] place-items-center rounded-full bg-success text-white">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
            <path d="m5 12 5 5L20 7" />
          </svg>
        </span>
        <div className="min-w-[260px] flex-1">
          <div className="text-[13.5px] font-semibold text-ink">Welcome back</div>
          <div className="text-[13px] text-body">
            While you were away {back.doneByOthers ? `${plural(back.doneByOthers, "task was", "tasks were")} done for you${back.doneBy.length ? ` (${back.doneBy.map((d) => `${d.name} ${d.n}`).join(", ")})` : ""}` : "nothing was closed for you"}. {plural(back.cameBack, "task")} came back to you
            {back.kept ? `; ${back.kept} stayed with whoever covered` : ""}.
          </div>
        </div>
        <Link href={`/tasks/team/covers/${back.coverId}`} className="text-[13px] font-semibold">
          What happened
        </Link>
        <button onClick={() => setHidden(true)} className="cursor-pointer border-0 bg-transparent text-[13px] text-muted">
          Hide
        </button>
      </div>
      {back.rows.length ? (
        <div>
          {back.rows.slice(0, 6).map((r) => (
            <Link key={r.taskId} href={`/tasks?task=${r.taskId}`} className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-4 border-t border-divider px-4 py-2.5 text-inherit no-underline hover:bg-[#f7f5fe] hover:no-underline">
              <span className="text-sm font-medium text-ink">{dayMonth(r.dueDate)}</span>
              <span className="min-w-0">
                <span className="block truncate text-[14px] font-medium text-ink">{r.title}</span>
                <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
                  <AppChip app={r.app as TaskApp} /> Back from {r.was}
                  {r.note ? <span className="truncate"> · “{r.note}”</span> : null}
                </span>
              </span>
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}

