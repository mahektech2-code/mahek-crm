"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  MetricStrip,
  PageHeader,
  Progress,
  SlowPayerBadge,
  cx,
} from "@/components/ui/primitives";
import { ConfirmDialog, FilterPills, RowMenu } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { Icon } from "@/components/shell/icons";
import { HintTip } from "@/components/ui/hint-tip";
import type { DiscountAuthorityInput } from "@/lib/price-list-views";
import { CallPanel } from "@/components/crm/call-panel-lazy";
import {
  type CallTarget,
  type ProductOption,
  type QuickNoteOption,
  type ScriptOption,
} from "@/components/crm/call-panel";
import { rebuildQueue, requestDeactivation, skipQueueItem } from "@/lib/actions/crm";
import { customerStatusLabel, money, phoneDisplay, shortDateWithYear } from "@/lib/format";
import { statusTone } from "@/lib/customer-status";

type Reason = { kind: string; label: string; weight: number };

type Row = {
  customerId: string;
  name: string;
  contactPerson: string | null;
  phone: string;
  score: number;
  /** Every reason the customer qualified, strongest first. */
  reasons: Reason[];
  daysSinceContact: number | null;
  outstanding: number;
  kind: "lead" | "customer";
  /** Active, or gone quiet past twice their own cycle. */
  status: "active" | "inactive" | "deactivated" | "lost" | "dead";
  /** Somebody has already asked for this one, and a manager has yet to decide. */
  deactivationRequested: boolean;
  statusWord?: string | null;
  slowPayer: boolean;
  lastOrderDate: string | null;
  lastNote: string | null;
  hasComplaint: boolean;
  /** Whose call it is. Null where the record answers to nobody. */
  assignedToName: string | null;
};

type Suppressed = { customerId: string; name: string; reason: string };

type Filter =
  | "all"
  | "orders"
  | "complaints"
  | "reminders"
  | "checkins"
  | "leads"
  | "inactive"
  | "retry";

/** The same set as `Filter`, in a form a URL parameter can be checked against. */
const FILTERS: Filter[] = [
  "all",
  "orders",
  "complaints",
  "reminders",
  "checkins",
  "leads",
  "inactive",
  "retry",
];

/** The engine's own reason kinds — nothing here invents a category. */
const REASON_TONE: Record<string, "danger" | "warn" | "brand" | "neutral"> = {
  paymentOverdue: "danger",
  reminderOverdue: "danger",
  reminderDueToday: "warn",
  orderOverdueFullCycle: "danger",
  // Muted on purpose. Red is for a debt or a promise broken; somebody who
  // stopped buying eight months ago is not an emergency, and drawing them like
  // one teaches the eye to skip the colour.
  orderLongOverdue: "neutral",
  orderDue: "brand",
  routineCall: "brand",
  checkInOverdue: "warn",
  checkInDue: "neutral",
  unreachable: "warn",
  noAnswerRetry: "neutral",
  orderStatus: "neutral",
};

const REMINDER_KINDS = ["reminderOverdue", "reminderDueToday"];
const ORDER_KINDS = ["orderOverdueFullCycle", "orderDue", "routineCall"];
const CHECKIN_KINDS = ["checkInOverdue", "checkInDue"];
const RETRY_KINDS = ["noAnswerRetry", "unreachable"];

export function QueueScreen({
  day,
  scopeLabel,
  showAssignee,
  rows,
  suppressed,
  progress,
  carriedOver,
  snapshotHour,
  callTargets,
  activity,
  categories,
  quickNotes,
  singleSelectOutcomes,
  maxComplaintImages,
  searchEnabled,
  searchMinChars,
  userName,
  products,
  scripts,
  discountAuthority,
  gstBp,
  useListForOrderValue,
}: {
  /**
   * The business day, from the server. A date is shown with its year only when
   * that year is not the current one, and "current" has to come from the
   * working day rather than from `new Date()` — the clock may not be read
   * during render.
   */
  day: string;
  scopeLabel: string;
  /** Team view: every row belongs to somebody, so every row says who. */
  showAssignee: boolean;
  rows: Row[];
  suppressed: Suppressed[];
  progress: { worked: number; total: number; percent: number };
  carriedOver: number | null;
  snapshotHour: number;
  callTargets: Record<string, CallTarget>;
  /** Complaint categories, from configuration rather than a constant. */
  categories: Array<{ value: string; label: string }>;
  quickNotes: QuickNoteOption[];
  singleSelectOutcomes: string[];
  maxComplaintImages: number;
  /** products.searchOnOrderForms — checked here as well as in the API. */
  searchEnabled: boolean;
  searchMinChars: number;
  /** The signed-in telecaller, for script placeholders. */
  userName: string;
  products: ProductOption[];
  /**
   * What this telecaller may take off a price on their own, and the GST the
   * lines are grossed up by. Resolved on the server: a ceiling that only
   * exists in a browser is a ceiling a posted payload walks past, and the
   * save re-checks it regardless.
   */
  discountAuthority: DiscountAuthorityInput;
  gstBp: number;
  /** `pricing.useListForOrderValue` — off, the rates are reference only. */
  useListForOrderValue: boolean;
  scripts: ScriptOption[];
  activity: {
    connected: number;
    attempted: number;
    missed: number;
    orders: number;
    orderValue: number;
    connectRate: number;
  };
}) {
  const router = useRouter();
  const { run } = useToast();

  // The dashboard's "customers gone quiet" tile lands here on its own filter,
  // so the count it showed and the list it opens are the same set. Read once
  // as the initial state rather than held in sync with the URL — the pills are
  // the authority after the first render, and a filter that snapped back on
  // every navigation would fight the person clicking them.
  const params = useSearchParams();
  const initialFilter = params.get("filter");
  const [filter, setFilter] = React.useState<Filter>(
    FILTERS.includes(initialFilter as Filter) ? (initialFilter as Filter) : "all",
  );
  const [selectedRaw, setSelected] = React.useState(0);
  /*
   * ?customer= OPENS THE PANEL, which is what makes the Reminders screen's
   * Call button a call rather than a navigation.
   *
   * Read once as initial state, exactly as the filter above is: the panel is
   * the authority afterwards, and a modal that reopened itself every time the
   * URL was still on the screen would fight the person closing it.
   *
   * The customer need not be on today's list. `callTargets` carries one for
   * them either way — see the page — because the promise is kept by ringing
   * them whether or not the queue happened to rank them today.
   */
  const [openId, setOpenId] = React.useState<string | null>(
    params.get("customer"),
  );
  const [heldOpen, setHeldOpen] = React.useState(false);
  const [skipping, setSkipping] = React.useState<Row | null>(null);
  const [deactivating, setDeactivating] = React.useState<Row | null>(null);
  const [busy, setBusy] = React.useState(false);

  // The queue is computed on request: a customer who has been called today is
  // simply no longer a candidate, so there is no "worked" row state to hold.
  const hasAny = (r: Row, kinds: string[]) =>
    r.reasons.some((x) => kinds.includes(x.kind));

  const visibleRef = React.useMemo(() => {
    switch (filter) {
      case "orders":
        return rows.filter((r) => hasAny(r, ORDER_KINDS));
      case "complaints":
        return rows.filter((r) => r.hasComplaint);
      case "reminders":
        return rows.filter((r) => hasAny(r, REMINDER_KINDS));
      case "retry":
        return rows.filter((r) => hasAny(r, RETRY_KINDS));
      case "checkins":
        return rows.filter((r) => hasAny(r, CHECKIN_KINDS));
      case "leads":
        return rows.filter((r) => r.kind === "lead");
      case "inactive":
        return rows.filter((r) => r.status === "inactive");
      default:
        return rows;
    }
  }, [rows, filter]);

  const visible = visibleRef;

  /*
   * THE SEVEN COUNTS, IN ONE PASS, MEMOISED.
   *
   * They were seven `rows.filter(...).length` calls written inline in the pill
   * list, so they ran on EVERY render — and this screen re-renders constantly:
   * j and k move the selection, opening the call panel sets state, every
   * keystroke inside it sets more. Each pass walks the whole queue and each
   * `hasAny` walks that row's reasons, so a manager's list of several hundred
   * was doing thousands of array scans per keypress to produce numbers that
   * had not changed.
   *
   * The counts only change when `rows` does, which is when the server hands
   * down a new queue. One pass, one dependency, and the pills cost nothing on
   * the keyboard path the whole screen is built around.
   */
  const counts = React.useMemo(() => {
    const n = {
      all: rows.length,
      reminders: 0,
      retry: 0,
      orders: 0,
      checkins: 0,
      leads: 0,
      inactive: 0,
      complaints: 0,
    };
    for (const r of rows) {
      /* One walk of this row's reasons rather than five — `hasAny` re-reads
         them per kind list, and a row with eight reasons was being walked
         forty times. */
      const kinds = new Set(r.reasons.map((x) => x.kind));
      if (REMINDER_KINDS.some((k) => kinds.has(k))) n.reminders++;
      if (RETRY_KINDS.some((k) => kinds.has(k))) n.retry++;
      if (ORDER_KINDS.some((k) => kinds.has(k))) n.orders++;
      if (CHECKIN_KINDS.some((k) => kinds.has(k))) n.checkins++;
      if (r.kind === "lead") n.leads++;
      if (r.status === "inactive") n.inactive++;
      if (r.hasComplaint) n.complaints++;
    }
    return n;
  }, [rows]);
  const selected = Math.min(selectedRaw, Math.max(0, visible.length - 1));

  // j / k / Enter — the whole queue can be worked without touching the mouse.
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.isContentEditable)
      ) {
        return;
      }
      if (openId) return;

      if (e.key === "j") {
        e.preventDefault();
        setSelected((s) => Math.min(s + 1, visible.length - 1));
      } else if (e.key === "k") {
        e.preventDefault();
        setSelected((s) => Math.max(s - 1, 0));
      } else if (e.key === "Enter" && visible[selected]) {
        e.preventDefault();
        setOpenId(visible[selected].customerId);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [visible, selected, openId]);

  const openTarget = openId ? (callTargets[openId] ?? null) : null;
  // Where the open customer sits in the list, so the modal's Previous/Next
  // walk the queue in the order it is shown rather than in save order.
  const openIndex = visible.findIndex((r) => r.customerId === openId);
  const hasPrevious = openIndex > 0;
  const hasNext = openIndex !== -1 && openIndex < visible.length - 1;

  function goTo(index: number) {
    const row = visible[index];
    if (!row) return;
    setOpenId(row.customerId);
    setSelected(index);
  }

  function advance() {
    /*
     * After a save the worked row drops out, so stepping forward means the
     * same index rather than the next one — the next customer has slid up into
     * the place the worked one left.
     *
     * WHICH of the two applies is decided by looking, not assumed. The save
     * revalidates immediately but the advance now happens when the telecaller
     * dismisses the "what happens next" dialog, which may be several seconds
     * later — so by then the row is usually already gone and `openIndex` is
     * -1. Reading `openIndex + 1` in that state gave 0, `hasNext` was false,
     * and the drawer simply shut on a queue with fifty rows left in it.
     */
    const next = openIndex >= 0 ? openIndex + 1 : selected;
    if (visible[next]) goTo(next);
    else setOpenId(null);
  }

  return (
    <div className="w-full min-w-0 px-6 pt-6 pb-10">
      <PageHeader
        title="Call Log"
        subtitle={`${scopeLabel} · Worked top to bottom. The first row is your next call - log an inbound call or an order that arrived without one from any row.`}
        actions={
          <>
            <Button
              variant="secondary"
              disabled={busy}
              title="The queue is recomputed on every load - this just re-reads it"
              onClick={async () => {
                setBusy(true);
                // `finally`: `run` re-throws, and the refresh belongs with the
                // call that succeeded rather than after one that did not.
                try {
                  await run(rebuildQueue());
                  router.refresh();
                } finally {
                  setBusy(false);
                }
              }}
            >
              Re-prioritise
            </Button>
            <Button
              variant="primary"
              disabled={!visible.length}
              title={
                visible.length
                  ? "Open the selected row"
                  : "Nothing left in this filter"
              }
              onClick={() =>
                visible[selected] && setOpenId(visible[selected].customerId)
              }
            >
              {visible[selected]
                ? `Call ${visible[selected].name}`
                : "Queue clear"}
            </Button>
          </>
        }
      />

      <Card className="mb-4 flex items-center gap-5 px-5 py-3.5">
        <span className="text-lg font-semibold text-ink">
          {progress.worked} of {progress.total} worked
        </span>
        <Progress value={progress.percent} className="max-w-[320px] flex-1" />
        <span className="text-[13px] font-medium text-body">
          {progress.percent}%
        </span>
        <span className="h-5 w-px bg-divider" />
        <span className="text-[13px] text-muted">
          {carriedOver === null
            ? "Computed fresh on every load from the current state of the book"
            : `${carriedOver} ${carriedOver === 1 ? "row" : "rows"} carried over from the previous working day · list settles at ${hourLabel(snapshotHour)}`}
        </span>
      </Card>

      <MetricStrip
        metrics={[
          {
            label: "Connected today",
            value: String(activity.connected),
            sub: `of ${activity.attempted} attempted`,
          },
          { label: "Connect rate", value: `${activity.connectRate}%` },
          {
            label: "Missed",
            value: String(activity.missed),
            tone: activity.missed > 5 ? "danger" : "ink",
          },
          { label: "Orders today", value: String(activity.orders) },
          { label: "Booked today", value: money(activity.orderValue) },
        ]}
      />

      <div className="mb-3 flex items-center gap-2">
        <FilterPills
          value={filter}
          onChange={setFilter}
          options={[
            { key: "all", label: "To work", count: counts.all },
            {
              key: "reminders",
              label: "Reminder due",
              count: counts.reminders,
            },
            {
              key: "retry",
              label: "No answer",
              count: counts.retry,
            },
            {
              key: "orders",
              label: "Due to reorder",
              count: counts.orders,
            },
            {
              key: "checkins",
              label: "Check-in due",
              count: counts.checkins,
            },
            {
              key: "leads",
              label: "Leads",
              count: counts.leads,
            },
            {
              key: "inactive",
              label: "Inactive",
              count: counts.inactive,
            },
            {
              key: "complaints",
              label: "Has complaint",
              count: counts.complaints,
            },
          ]}
        />
        <span className="flex-1" />
        {/* The keys are said once, behind the ⓘ — a line read every visit
            stops being read on the second. */}
        <HintTip text="j / k to move · Enter to open the call panel" />
      </div>

      {suppressed.length ? (
        <Card className="mb-3">
          <div className="flex items-center gap-2 pr-4">
          <button
            onClick={() => setHeldOpen((o) => !o)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-4 py-2.5 text-left"
          >
            <Icon
              name="chevron"
              size={16}
              className={cx(
                "text-muted transition-transform",
                heldOpen && "rotate-90",
              )}
            />
            <span className="text-sm text-muted">
              {suppressed.length} customer{suppressed.length === 1 ? "" : "s"}{" "}
              held back today
            </span>
          </button>
          <HintTip text="Nothing disappears silently — open this if somebody is missing." />
          </div>
          {heldOpen ? (
            <div className="border-t border-divider py-1 pr-4 pl-10">
              {suppressed.map((h) => (
                <div
                  key={h.customerId}
                  className="flex items-center gap-3 border-b border-canvas py-1.5 last:border-0"
                >
                  <Link
                    href={`/crm/customers/${h.customerId}`}
                    // Every held-back row is visible at once when this panel
                    // is open, so the default prefetch renders every one of
                    // their customer pages on the one shared vCPU this app
                    // runs on. Nobody opens most of them.
                    prefetch={false}
                    className="w-[260px] text-sm text-body"
                  >
                    {h.name}
                  </Link>
                  <span className="text-[13px] text-muted">{h.reason}</span>
                </div>
              ))}
            </div>
          ) : null}
        </Card>
      ) : null}

      <Card className="overflow-hidden">
        {visible.length ? (
          visible.map((r, i) => (
            <div
              key={r.customerId}
              onClick={() => {
                // One click opens the call, the way the payment worklist does.
                // The row still becomes the selection, so j/k carries on from
                // wherever the mouse left off.
                setSelected(i);
                setOpenId(r.customerId);
              }}
              className={cx(
                "flex cursor-pointer items-center gap-4 border-b border-divider px-5 py-3 last:border-0",
                i === selected ? "bg-brand-soft/50" : "hover:bg-canvas",
              )}
            >
              <div className="min-w-0 flex-1">
                {/* WRAPS, and the name does not shrink.
                    A Badge sets `whitespace-nowrap`, so on a row carrying a
                    long reason the only thing that could give was the name —
                    and "Navkar Tradres (Tungar Phata)" came out stacked four
                    lines high beside a one-line neighbour. The reason is the
                    part that varies in length, so the reason is the part that
                    moves to the next line. */}
                <div className="flex flex-wrap items-center gap-2.5">
                  <Link
                    href={`/crm/customers/${r.customerId}`}
                    onClick={(e) => e.stopPropagation()}
                    // Every row on the list is visible at once, so the
                    // default prefetch renders every customer's page on the
                    // one shared vCPU this app runs on — a burst of full
                    // server renders on every visit to the Call Log, for
                    // pages almost nobody clicks into from here.
                    prefetch={false}
                    className="shrink-0 text-sm font-medium text-ink no-underline"
                  >
                    {r.name}
                  </Link>
                  {/* Two overdue reminders are two reasons of the same kind,
                      each naming its own note, so the kind alone is not a key. */}
                  {r.reasons.map((reason, ri) => (
                    <Badge
                      key={`${reason.kind}:${ri}`}
                      tone={REASON_TONE[reason.kind] ?? "neutral"}
                      /* A reminder's label carries the note the telecaller
                         typed, so it is as long as somebody felt like being —
                         and a Badge does not wrap. One of them ran out over
                         the Assigned to and Outstanding columns and off the
                         edge of the screen, taking "Slow payer" with it.
                         Capped at the row and cut short, with the whole thing
                         on hover; nothing is lost, because the note is printed
                         in full two lines below. */
                      className="max-w-full truncate"
                      title={reason.label}
                    >
                      {reason.label}
                    </Badge>
                  ))}
                  {r.kind === "lead" ? <Badge tone="brand">Lead</Badge> : null}
                  {/* Which conversation this is. Since the Inactive Watch went,
                      these customers are worked from here — and the reason
                      badges say they are overdue without saying how far past
                      the point of ordinary chasing they are.

                      NOT ON A LEAD, unless it actually carries the mark.
                      `evaluateInactivity` returns "No order history" for
                      anybody who has never ordered, so a lead is never
                      assessed and its status sits at the column default —
                      "Lead · Active" was that default drawn as a finding,
                      beside a line reading "never ordered, never contacted".
                      Active is earned by buying and then not stopping, which
                      is not a thing a lead has had the chance to do. */}
                  {r.kind === "customer" || r.status === "inactive" ? (
                    <Badge tone={statusTone(customerStatusLabel(r))}>{customerStatusLabel(r)}</Badge>
                  ) : null}
                  {r.slowPayer ? <SlowPayerBadge /> : null}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-[13px] text-muted">
                  <span>{r.contactPerson}</span>
                  <span>·</span>
                  <span>{phoneDisplay(r.phone)}</span>
                  <span>·</span>
                  <span>
                    Last order{" "}
                    {r.lastOrderDate ? shortDateWithYear(r.lastOrderDate, day) : "never"}
                  </span>
                  <span>·</span>
                  <span>
                    {r.daysSinceContact === null
                      ? "Never contacted"
                      : `Contacted ${r.daysSinceContact}d ago`}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-[13px] text-muted">
                  {r.lastNote ? `Last note: ${r.lastNote}` : "No notes yet"}
                </div>
              </div>

              {showAssignee ? (
                <div className="w-[140px] flex-none">
                  <div className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                    Assigned to
                  </div>
                  <div
                    className={cx(
                      "truncate text-sm",
                      r.assignedToName ? "text-ink" : "text-muted",
                    )}
                    title={r.assignedToName ?? undefined}
                  >
                    {/* Unassigned is said, not left blank: a call nobody owns
                        is the one a manager most needs to see on this list. */}
                    {r.assignedToName ?? "Unassigned"}
                  </div>
                </div>
              ) : null}

              <div className="w-[120px] flex-none text-right">
                <div className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                  Outstanding
                </div>
                <div
                  className={cx(
                    "text-sm font-medium",
                    r.outstanding > 0 ? "text-danger" : "text-ink",
                  )}
                >
                  {money(r.outstanding)}
                </div>
              </div>

              <div className="flex flex-none items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenId(r.customerId);
                  }}
                >
                  Call
                </Button>
                <RowMenu
                  items={[
                    {
                      label: "Open customer record",
                      onSelect: () =>
                        router.push(`/crm/customers/${r.customerId}`),
                    },
                    {
                      label: "Send WhatsApp instead",
                      onSelect: () =>
                        router.push(`/crm/whatsapp?customer=${r.customerId}`),
                    },
                    {
                      label: "See their bills",
                      onSelect: () =>
                        router.push(`/crm/bills?customer=${r.customerId}`),
                    },
                    {
                      label: "Skip for today",
                      destructive: true,
                      onSelect: () => setSkipping(r),
                    },
                    {
                      // The same request the customer list raises, on the
                      // screen where the telecaller learns the shop has
                      // closed. One action, so a manager decides them all in
                      // one place whichever screen they were asked from.
                      label: r.deactivationRequested
                        ? "Deactivation already requested"
                        : "Request deactivation",
                      destructive: true,
                      disabled: r.deactivationRequested,
                      title: r.deactivationRequested
                        ? "Asked for already - a manager has yet to decide"
                        : undefined,
                      onSelect: () => setDeactivating(r),
                    },
                  ]}
                />
              </div>
            </div>
          ))
        ) : filter === "all" ? (
          <EmptyState
            icon={<Icon name="check" size={24} className="text-success" />}
            title="Queue cleared for today"
            body="Every customer due today has been worked, the ones gone quiet among them. Suggested next work: the payment follow-up list."
            action={
              <Link
                href="/crm/payments"
                className="inline-flex h-9 items-center rounded-[4px] border border-brand bg-brand px-4 text-sm font-medium text-white no-underline hover:bg-brand-hover hover:no-underline"
              >
                Open payment follow-up
              </Link>
            }
          />
        ) : (
          <EmptyState
            title="Nothing in the log matches that filter"
            body="Clear it to see everyone still to work today."
          />
        )}
      </Card>

      <CallPanel
        target={openTarget}
        customerId={openTarget?.customerId}
        discountAuthority={discountAuthority}
        gstBp={gstBp}
        useListForOrderValue={useListForOrderValue}
        complaintCategories={categories}
        quickNotes={quickNotes}
        singleSelectOutcomes={singleSelectOutcomes}
        maxComplaintImages={maxComplaintImages}
        searchEnabled={searchEnabled}
        searchMinChars={searchMinChars}
        userName={userName}
        products={products}
        scripts={scripts}
        hasNext={hasNext}
        hasPrevious={hasPrevious}
        onPrevious={() => goTo(openIndex - 1)}
        onNext={() => goTo(openIndex + 1)}
        position={
          openIndex >= 0
            ? `Customer ${openIndex + 1} of ${visible.length}`
            : undefined
        }
        queueTotal={progress.worked}
        queueComplete={visible.length === 0}
        onClose={() => setOpenId(null)}
        onSaved={(advanceNext) => {
          if (advanceNext) advance();
        }}
      />

      <ConfirmDialog
        open={Boolean(skipping)}
        title={`Skip ${skipping?.name ?? ""} for today?`}
        body="They stay in the book and come back tomorrow. The reason is kept on the record so nobody wonders why the queue got shorter."
        confirmLabel="Skip for today"
        needsReason
        reasonLabel="Why are you skipping"
        onClose={() => setSkipping(null)}
        onConfirm={async (reason) => {
          if (!skipping) return;
          await run(skipQueueItem(skipping.customerId, reason));
          router.refresh();
        }}
      />

      <ConfirmDialog
        open={Boolean(deactivating)}
        title={`Request deactivation for ${deactivating?.name ?? ""}?`}
        body="They stay visible and stay on your list until a manager approves it. The reason is kept on the record either way."
        confirmLabel="Request deactivation"
        destructive
        needsReason
        reasonLabel="Why should they be deactivated"
        onClose={() => setDeactivating(null)}
        onConfirm={async (reason) => {
          if (!deactivating) return;
          await run(requestDeactivation([deactivating.customerId], reason));
          router.refresh();
        }}
      />
    </div>
  );
}

/** "8 am" / "8:30 am" — the hour a telecaller would actually say. */
function hourLabel(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h} ${hour < 12 ? "am" : "pm"}`;
}
