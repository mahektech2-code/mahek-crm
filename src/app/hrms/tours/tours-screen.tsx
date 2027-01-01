"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Badge,
  Button,
  Card,
  cx,
  EmptyState,
  Field,
  Input,
  PaiseInput,
  Select,
  Textarea,
} from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { uploadPublishFile } from "@/app/sales/publish-upload";
import {
  cancelTourAction,
  editTourAction,
  previewPastTourAction,
  savePastTourAction,
  scheduleTourAction,
} from "@/lib/actions/hrms-tours";
import { addDays, type BusinessDate } from "@/lib/business-date";
import type { Result } from "@/lib/result";
import { tourDates } from "@/lib/engines/tour-schedule";
import type { Preview, SchedulerData, TourListRow, TourStatus } from "@/lib/hrms/services/tour-scheduler";

/* ---------------------------------------------------------------------------
 * HRMS → TOURS. The list, and one dialog for scheduling, editing and adding a
 * past tour, in the order the Salesman App's own request form asks in.
 * ------------------------------------------------------------------------- */

const dayLabel = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const monthLabel = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const d = (iso: string) => dayLabel.format(new Date(`${iso}T00:00:00Z`));
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

const TONE: Record<TourStatus, "neutral" | "brand" | "success" | "warn" | "danger"> = {
  Scheduled: "brand",
  "On tour": "success",
  Completed: "neutral",
  "Waiting approval": "warn",
  Rejected: "danger",
  Cancelled: "danger",
  Declined: "danger",
};

type Form = { mode: "new" | "edit" | "past"; tour: TourListRow | null };

export function ToursScreen({ data }: { data: SchedulerData }) {
  const [who, setWho] = React.useState("");
  const [month, setMonth] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [form, setForm] = React.useState<Form | null>(null);
  const [cancelling, setCancelling] = React.useState<TourListRow | null>(null);

  const months = [...new Set(data.tours.map((t) => t.from.slice(0, 7)))].sort().reverse();
  const rows = data.tours.filter(
    (t) => (!who || t.userId === who) && (!month || t.from.startsWith(month)) && (!status || t.status === status),
  );
  const modeName = (key: string | null) => data.modes.find((m) => m.key === key)?.name ?? key ?? "—";

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select aria-label="Salesman" value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">All salesmen</option>
          {data.salesmen.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
          <option value="">All months</option>
          {months.map((m) => (
            <option key={m} value={m}>
              {monthLabel.format(new Date(`${m}-01T00:00:00Z`))}
            </option>
          ))}
        </Select>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {Object.keys(TONE).map((s) => (
            <option key={s}>{s}</option>
          ))}
        </Select>
        <div className="ml-auto flex gap-2">
          <Button onClick={() => setForm({ mode: "past", tour: null })}>Add past tour</Button>
          <Button variant="primary" onClick={() => setForm({ mode: "new", tour: null })}>
            Schedule tour
          </Button>
        </div>
      </div>

      <Card className="overflow-x-auto">
        {rows.length === 0 ? (
          <EmptyState
            title={data.tours.length ? "No tour matches these filters" : "No tours yet"}
            body={data.tours.length ? "Change a filter to see more." : "Schedule one and the salesman is told in the Salesman App."}
          />
        ) : (
          <table className="w-full min-w-[820px] text-[13px]">
            <thead>
              <tr className="bg-ink text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase">
                {["Salesman", "Dates", "Cities", "Travel", "Advance", "Status", ""].map((h) => (
                  <th key={h} className="px-3 py-2.5">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const open = t.status === "Scheduled" || t.status === "On tour";
                return (
                  <tr key={t.id} className="border-t border-line align-top">
                    <td className="px-3 py-2.5 font-semibold text-ink">{t.name}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {d(t.from)} – {d(t.to)}
                    </td>
                    <td className="px-3 py-2.5">
                      {t.cities.join(", ")}
                      {t.purpose ? <div className="text-muted">{t.purpose}</div> : null}
                    </td>
                    <td className="px-3 py-2.5">{modeName(t.travelMode)}</td>
                    <td className="px-3 py-2.5">{t.advancePaise ? rupees(t.advancePaise) : "—"}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone={TONE[t.status]}>{t.status}</Badge>
                      {t.note ? <div className="mt-1 text-muted">{t.note}</div> : null}
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <Link href={`/hrms/tours/${t.id}`} className="mr-2 font-semibold text-brand">
                        Times & expenses
                      </Link>
                      {open && !t.past ? (
                        <Button size="sm" onClick={() => setForm({ mode: "edit", tour: t })}>
                          Edit
                        </Button>
                      ) : null}{" "}
                      {open || (t.past && t.status === "Completed") ? (
                        <Button size="sm" variant="danger" onClick={() => setCancelling(t)}>
                          Cancel
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>

      {form ? (
        <TourForm key={`${form.mode}-${form.tour?.id ?? "new"}`} form={form} data={data} onClose={() => setForm(null)} />
      ) : null}
      {cancelling ? <CancelDialog key={cancelling.id} tour={cancelling} onClose={() => setCancelling(null)} /> : null}
    </>
  );
}

function CancelDialog({ tour, onClose }: { tour: TourListRow; onClose: () => void }) {
  const [reason, setReason] = React.useState("");
  const [busy, start] = React.useTransition();
  const toast = useToast();
  const router = useRouter();
  return (
    <Modal
      open
      onClose={onClose}
      title={`Cancel ${tour.name}'s tour`}
      footer={
        <>
          <Button onClick={onClose}>Keep it</Button>
          <Button
            variant="danger"
            disabled={busy || !reason.trim()}
            title={reason.trim() ? undefined : "Write the reason first"}
            onClick={() =>
              start(async () => {
                const r = await toast.run(cancelTourAction(tour.id, reason));
                if (r.ok) {
                  onClose();
                  router.refresh();
                }
              })
            }
          >
            Cancel tour
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[13px] text-body">
        {d(tour.from)} – {d(tour.to)}, {tour.cities.join(", ")}.
        {tour.started ? " He has already started it. Tour meals stop counting and are worked out from his punches instead." : ""}
      </p>
      <Field label="Reason" required>
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}

type Proof = { id: string; name: string };
type Extra = { travel: number | null; travelProof: Proof | null; hotel: number | null; hotelProof: Proof | null };
const NO_EXTRA: Extra = { travel: null, travelProof: null, hotel: null, hotelProof: null };

function TourForm({ form, data, onClose }: { form: Form; data: SchedulerData; onClose: () => void }) {
  const t = form.tour;
  const past = form.mode === "past";
  const toast = useToast();
  const router = useRouter();
  const [busy, start] = React.useTransition();

  const [userId, setUserId] = React.useState(t?.userId ?? "");
  const yesterday = addDays(data.today as BusinessDate, -1);
  const [from, setFrom] = React.useState<string>(t?.from ?? (past ? yesterday : data.today));
  const [to, setTo] = React.useState<string>(t?.to ?? (past ? yesterday : data.today));
  const [cities, setCities] = React.useState<string[]>(t?.cities ?? []);
  /* By date; a date nobody touched takes the next day's town. "" is no night halt. */
  const [halts, setHalts] = React.useState<Record<string, string>>(() =>
    t ? Object.fromEntries(tourDates(t.from, t.to, 31).slice(0, -1).map((day) => [day, t.nights.find((n) => n.date === day)?.city ?? ""])) : {},
  );
  const [travelMode, setTravelMode] = React.useState<string | null>(t?.travelMode ?? null);
  const [advance, setAdvance] = React.useState<number | null>(t?.advancePaise ?? null);
  const [purpose, setPurpose] = React.useState(t?.purpose ?? "");
  const [leftAt, setLeftAt] = React.useState("");
  const [backAt, setBackAt] = React.useState("");
  const [lateReason, setLateReason] = React.useState("");
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [extras, setExtras] = React.useState<Record<string, Extra>>({});
  const [uploading, setUploading] = React.useState(false);

  const dates = from && to && to >= from ? tourDates(from, to, 31) : [];
  const haltFor = (day: string, k: number) =>
    halts[day] ?? (cities.length ? cities[Math.min(cities.length - 1, Math.floor(((k + 1) * cities.length) / dates.length))] : "");

  /* Anything that changes the money makes the preview stale. */
  const changed = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPreview(null);
  };

  const input = () => ({
    userId,
    from,
    to,
    cities,
    nights: dates.slice(0, -1).map((date, k) => ({ date, city: haltFor(date, k) })).filter((n) => n.city),
    travelMode,
    advancePaise: advance,
    purpose,
  });
  const pastInput = () => ({
    ...input(),
    leftAt,
    backAt,
    lateReason,
    extras: dates.map((date) => {
      const x = extras[date] ?? NO_EXTRA;
      return {
        date,
        travelPaise: x.travel,
        travelProofId: x.travelProof?.id ?? null,
        hotelPaise: x.hotel,
        hotelProofId: x.hotelProof?.id ?? null,
      };
    }),
  });

  const save = () =>
    start(async () => {
      const r = await toast.run<Result<unknown>>(
        past ? savePastTourAction(pastInput()) : t ? editTourAction(t.id, input()) : scheduleTourAction(input()),
      );
      if (r.ok) {
        onClose();
        router.refresh();
      }
    });
  const showPreview = () =>
    start(async () => {
      const r = await previewPastTourAction(pastInput());
      if (r.ok) setPreview(r.data);
      else toast.push(r.error, "error");
    });

  const attach = async (date: string, which: "travelProof" | "hotelProof", file: File) => {
    setUploading(true);
    const r = await uploadPublishFile(file, undefined, "/api/hrms/tour-proof");
    setUploading(false);
    if (!r.ok) return toast.push(r.error, "error");
    setExtras((all) => ({ ...all, [date]: { ...(all[date] ?? NO_EXTRA), [which]: { id: r.data.id, name: file.name } } }));
  };
  const setAmount = (date: string, which: "travel" | "hotel", paise: number | null) =>
    setExtras((all) => ({ ...all, [date]: { ...(all[date] ?? NO_EXTRA), [which]: paise } }));

  const total = preview
    ? preview.days.reduce(
        (sum, day) => sum + Math.max(0, day.mealsPaise - day.alreadyPaise) + (extras[day.date]?.travel ?? 0) + (extras[day.date]?.hotel ?? 0),
        0,
      )
    : 0;

  return (
    <Modal
      open
      onClose={onClose}
      width={past ? 760 : 560}
      title={past ? "Add past tour" : t ? "Edit tour" : "Schedule tour"}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {past ? (
            <Button variant={preview ? "secondary" : "primary"} disabled={busy} onClick={showPreview}>
              Preview the money
            </Button>
          ) : null}
          <Button
            variant="primary"
            disabled={busy || uploading || (past && !preview)}
            title={past && !preview ? "Preview the money first" : undefined}
            onClick={save}
          >
            {past ? "Save past tour" : t ? "Save changes" : "Schedule tour"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <Field label="Salesman" required>
          <Select value={userId} disabled={!!t} title={t ? "Cancel this tour to give it to someone else" : undefined} onChange={(e) => changed(setUserId)(e.target.value)} className="w-full">
            <option value="">Pick…</option>
            {data.salesmen.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="From" required>
            <Input
              type="date"
              value={from}
              disabled={!!t?.started}
              title={t?.started ? "He has already started it" : undefined}
              max={past ? yesterday : undefined}
              min={past ? undefined : data.today}
              onChange={(e) => {
                const next = e.target.value;
                changed(setFrom)(next);
                if (to < next) setTo(next);
              }}
            />
          </Field>
          <Field label="To" required>
            <Input type="date" value={to} min={from} max={past ? yesterday : undefined} onChange={(e) => changed(setTo)(e.target.value)} />
          </Field>
        </div>
        {past ? (
          <>
            <p className="text-[12.5px] text-muted">
              A past tour can be added up to {data.pastDays} days after he came back.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Left home at" required>
                <Input type="time" value={leftAt} onChange={(e) => changed(setLeftAt)(e.target.value)} />
              </Field>
              <Field label="Came back at" required>
                <Input type="time" value={backAt} onChange={(e) => changed(setBackAt)(e.target.value)} />
              </Field>
            </div>
          </>
        ) : null}

        <Field label="Cities" required group>
          <Select
            aria-label="Add a city"
            value=""
            className="w-full"
            onChange={(e) => e.target.value && changed(setCities)([...cities, e.target.value])}
          >
            <option value="">{cities.length ? "Add another city…" : "Pick a city…"}</option>
            {data.cities
              .filter((c) => !cities.includes(c))
              .map((c) => (
                <option key={c}>{c}</option>
              ))}
          </Select>
          {cities.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {cities.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Remove ${c}`}
                  onClick={() => changed(setCities)(cities.filter((x) => x !== c))}
                  className="rounded-control border border-line bg-surface px-2 py-1 text-[12.5px] text-ink hover:border-brand"
                >
                  {c} ✕
                </button>
              ))}
            </div>
          ) : null}
        </Field>
        <Field label="Why" required>
          <Textarea rows={2} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
        </Field>

        {dates.length > 1 && cities.length ? (
          <Field label="Night halts" group>
            <div className="grid gap-1.5">
              {dates.slice(0, -1).map((date, k) => (
                <div key={date} className="flex items-center gap-2">
                  <span className="w-16 shrink-0 text-[13px] text-body">{d(date)}</span>
                  <Select aria-label={`Night of ${d(date)}`} value={haltFor(date, k)} onChange={(e) => changed(setHalts)({ ...halts, [date]: e.target.value })} className="flex-1">
                    <option value="">No night halt</option>
                    {cities.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </Select>
                </div>
              ))}
            </div>
          </Field>
        ) : null}

        <Field label="How is he travelling" required={past} group>
          <div className="flex flex-wrap gap-1.5">
            {data.modes.map((m) => (
              <button
                key={m.key}
                type="button"
                aria-pressed={travelMode === m.key}
                onClick={() => changed(setTravelMode)(travelMode === m.key ? null : m.key)}
                className={cx(
                  "rounded-control border px-2.5 py-1.5 text-[13px]",
                  travelMode === m.key ? "border-brand bg-brand text-white" : "border-line bg-surface text-body",
                )}
              >
                {m.name}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Advance" optional>
          <PaiseInput paise={advance} onPaise={setAdvance} placeholder="₹" className="h-8.5 w-full rounded-control border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand" />
        </Field>
        {past ? (
          <Field label="Why is it being added late" required>
            <Textarea rows={2} value={lateReason} onChange={(e) => setLateReason(e.target.value)} />
          </Field>
        ) : null}

        {preview ? (
          <div className="rounded-control border border-line">
            {preview.mealsOff ? (
              <p className="border-b border-line px-3 py-2 text-[12.5px] text-warn">
                Tour meals are not switched on for some of these days (Admin Console → tour meals from), so those days keep the meals their punches earned.
              </p>
            ) : null}
            {preview.monthPaid ? (
              <p className="border-b border-line px-3 py-2 text-[12.5px] text-warn">
                Expenses for this month are already paid. Old amounts stay as they are; the difference shows as still to pay.
              </p>
            ) : null}
            {preview.days.map((day) => {
              const x = extras[day.date] ?? NO_EXTRA;
              return (
                <div key={day.date} className="border-b border-line px-3 py-2.5 text-[13px]">
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <b className="w-16 text-ink">{d(day.date)}</b>
                    <span>
                      Meals {rupees(day.mealsPaise)} <span className="text-muted">({day.mealsWhat})</span>
                    </span>
                    {day.alreadyPaise ? <span className="text-muted">{rupees(day.alreadyPaise)} already counted</span> : null}
                    <span>{day.km ? `${day.km} km, ${rupees(day.travelOnRecordPaise)}` : day.needsAmount ? <span className="text-warn">No meter or GPS record</span> : null}</span>
                    {day.night ? <span className="text-muted">Night in {day.night}</span> : null}
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <Amount
                      label={day.needsAmount ? "Fare or KM money (0 if none)" : "Fare not on record"}
                      paise={x.travel}
                      proof={x.travelProof}
                      onPaise={(p) => setAmount(day.date, "travel", p)}
                      onFile={(f) => attach(day.date, "travelProof", f)}
                    />
                    <Amount
                      label="Hotel bill"
                      paise={x.hotel}
                      proof={x.hotelProof}
                      onPaise={(p) => setAmount(day.date, "hotel", p)}
                      onFile={(f) => attach(day.date, "hotelProof", f)}
                    />
                  </div>
                </div>
              );
            })}
            <div className="flex justify-between px-3 py-2.5 text-[13px] font-semibold text-ink">
              <span>Adds to his expenses</span>
              <span>{rupees(total)}</span>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function Amount({
  label,
  paise,
  proof,
  onPaise,
  onFile,
}: {
  label: string;
  paise: number | null;
  proof: Proof | null;
  onPaise: (paise: number | null) => void;
  onFile: (file: File) => void;
}) {
  return (
    <div>
      <label className="block text-[12px] text-muted">
        {label}
        <PaiseInput paise={paise} onPaise={onPaise} placeholder="₹" className="mt-1 block h-8.5 w-full rounded-control border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand" />
      </label>
      {paise ? (
        <label className={cx("mt-1 block text-[12px]", proof ? "text-body" : "text-warn")}>
          {proof ? `Proof: ${proof.name}` : "Proof needed (photo or PDF)"}
          <input
            type="file"
            accept="image/*,application/pdf"
            className="mt-1 block w-full text-[12px]"
            onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
          />
        </label>
      ) : null}
    </div>
  );
}
