import "server-only";
import { and, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, hrmsAttendance, hrmsAttendanceDecisions, hrmsAttendanceGrace, hrmsAttendanceLocks, hrmsLeaveCredits, hrmsLeaveDayChanges, hrmsLeaveRequests, type HrmsAttendanceGrace } from "@/db/schema";
import { confirmImpact } from "@/lib/impact/registry";
import { recomputeAttendanceVerdicts } from "@/lib/services/attendance-verdict-service";
import { readConfirmation } from "@/lib/impact/types";
import { parseCsv } from "@/lib/csv";
import { getConfig } from "@/lib/config/store";
import { stamp } from "@/lib/format";
import type { Result } from "@/lib/result";
import type { ActionSpec, ColSpec, Contact, FormSpec, ListRow, RowField, ToolSpec } from "@/lib/erp/ui";
import { has, managesFor, scopeOf, type HrmsContext, type Scope } from "../access";
import { hrmsAudit, hrmsId, inTx, refuse, stampLine, text, today, fieldErr, okVoid, err, ok, type HrmsScreenModule, type ScreenQuery } from "../server";
import { allPeople, byId, isActive, markableStaff, staffInReach, timingMap, visibleIds, type Person } from "../services/people";
import { approvedLeave, attendanceByIds, attendanceCfg, attendanceRows, closeFieldDay, fieldLeave, holidays, homeTimesFor, isFieldDay, type DayRow, type HomeTimes } from "../services/attendance";
import { closeGrace, graceHistory } from "../services/attendance-grace";
import { graceSpan, typedMinutes, verdictWith, type GraceDay } from "../grace";
import { tellEmployees, tellPowerHolders } from "../services/notify";
import { daysReturned, isLeaveDayChoice, LEAVE_DAY_WORDS } from "../engines/leave-day";
import { minutesBetween, timeRemark } from "../engines/attendance";
import { holidayApplies } from "../engines/leave";
import { addDaysISO, distanceLabel, hm, tmin, weekdayOf, fdShort, datesBetween, nowHM, daysIn, monthOf } from "../time";
import { hrmsLink } from "../registry";
import {
  correctionLine,
  correctionsFor,
  lockRefusal,
  monthLock,
  monthWords,
  OFF_DAY_WORDS,
  openWords,
  recordCorrection,
  registerMonth,
  type Correction,
  type OffDayChoice,
} from "../services/attendance-register";
import type { HrmsExtras } from "../extras";

/* ---------------------------------------------------------------------------
 * Attendance (spec §6): the register, pending check-outs, absentees and the
 * attendance chart. One record per employee per day; every figure a day
 * carries comes from `engines/attendance.ts` through the attendance service,
 * so the register, the monthly report and payroll agree about it.
 * ------------------------------------------------------------------------- */

/** Who a list shows for this person, and the scopes they may switch between. */
export function scopeFor(ctx: HrmsContext, q: ScreenQuery, ...widening: Parameters<typeof scopeOf>[1][]): { scope: Scope; options: Scope[] } {
  const widest = scopeOf(ctx, ...widening);
  const options: Scope[] = widest === "all" ? (ctx.isHead || ctx.team.size ? ["mine", "team", "all"] : ["mine", "all"]) : widest === "team" ? ["mine", "team"] : ["mine"];
  const want = q.scope as Scope | undefined;
  return { scope: want && options.includes(want) ? want : widest, options };
}

const COLS: ColSpec[] = [
  { k: "date", l: "Date", t: "d" },
  { k: "emp", l: "Employee", t: "b" },
  { k: "office", l: "Office", t: "t" },
  { k: "in", l: "Check-in", t: "t", sub: "inNote" },
  { k: "out", l: "Check-out", t: "t", sub: "outNote" },
  { k: "dur", l: "Duration", t: "t" },
  { k: "late", l: "Office start", t: "t" },
  { k: "workDay", l: "Day", t: "s", sub: "grace" },
  { k: "current", l: "Status", t: "s" },
  { k: "pct", l: "Working %", t: "n", u: "%" },
  { k: "distance", l: "Distance", t: "t" },
  { k: "f", l: "Flags", t: "f" },
];

function flagsOf(r: DayRow, t: string): string[] {
  const f: string[] = [];
  if (!r.checkOut && r.date !== t) f.push("noOut");
  if (!r.checkOut && r.date === t) f.push("working");
  if (r.fig.workDay === "Half Day") f.push("halfDay");
  if (r.method === "qr") f.push("qr");
  if (r.method === "officer") f.push("marked");
  if (r.method === "field") f.push("fieldApp");
  return f;
}

/* ------------------------------------------------------------- grace time */

type GraceRules = { reasons: string[]; presentMin: number; halfMin: number };

async function graceRules(): Promise<GraceRules> {
  const [c, cfg] = await Promise.all([getConfig(), attendanceCfg()]);
  return { reasons: c["hrms.attendance.graceReasons"].split(",").map((x) => x.trim()).filter(Boolean), presentMin: cfg.presentMin ?? 0, halfMin: cfg.halfMin ?? 0 };
}

const graceDay = (r: DayRow, rules: GraceRules): GraceDay => ({
  workedMin: r.fig.workedMin ?? 0,
  graceMin: r.graceMin,
  presentMin: r.presentMin ?? rules.presentMin,
  halfMin: r.halfMin ?? rules.halfMin,
});

/** Why grace cannot go on this day, in the words the button and the refusal share. */
function graceRefusal(ctx: HrmsContext, r: DayRow): string | null {
  if (r.offDay) return "A day off is never counted Absent, so it takes no grace";
  if (!r.checkOut) return "Check out first";
  if (r.employeeId === ctx.employee?.id) return "Somebody else adds grace to your own days";
  return null;
}

function graceFields(rules: GraceRules) {
  return [
    { k: "hours", l: "Hours", t: "num" as const, sec: "Grace time", inline: true, big: true, min: 0, untagged: true },
    { k: "mins", l: "Minutes", t: "num" as const, sec: "Grace time", inline: true, big: true, min: 0, untagged: true },
    { k: "reason", l: "Reason", t: "select" as const, req: true, opts: rules.reasons },
    { k: "note", l: "Note", t: "area" as const, req: true, mic: true },
  ];
}

function graceActions(ctx: HrmsContext, r: DayRow, rules: GraceRules, live: HrmsAttendanceGrace | undefined): ActionSpec[] {
  if (!has(ctx, "editAtt") || r.offDay) return [];
  const why = graceRefusal(ctx, r);
  const a: ActionSpec[] = [
    {
      id: "grace",
      l: live ? "Edit grace time" : "Add grace time",
      why: why ?? undefined,
      prompt: {
        title: live ? "Edit grace time" : "Add grace time",
        sub: `${fdShort(r.date)} · ${r.checkIn} – ${r.checkOut ?? "…"}. The punches are not changed.`,
        submit: "Save grace",
        init: live ? { hours: String(Math.floor(live.minutes / 60)), mins: String(live.minutes % 60), reason: live.reason, note: live.note } : {},
        fields: graceFields(rules),
        preview: { kind: "grace", days: { [r.id]: graceDay(r, rules) }, ids: [r.id] },
      },
    },
  ];
  if (live) a.push({ id: "removeGrace", l: "Remove grace time", why: why ?? undefined, confirm: `Remove the ${graceSpan(live.minutes)} grace time from ${fdShort(r.date)}? The day is judged on the hours worked again.` });
  return a;
}

/** The day's grace, and what it replaced, as the record lists them. */
function graceRecord(r: DayRow, rows: HrmsAttendanceGrace[]): RowField[] {
  const mine = rows.filter((g) => g.employeeId === r.employeeId && g.date === r.date);
  const live = mine.find((g) => !g.removedAt);
  const earlier = mine.filter((g) => g.removedAt);
  return [
    ...(live
      ? [
          { l: "Grace time", v: graceSpan(live.minutes) },
          { l: "Counted time", v: hm((r.fig.workedMin ?? 0) + live.minutes), der: true },
          { l: "Grace reason", v: live.reason },
          { l: "Grace note", v: live.note },
          { l: "Grace added by", v: `${live.createdByName ?? "—"} · ${stamp(live.createdAt)}`, der: true },
        ]
      : []),
    ...earlier.map((g, i) => ({
      l: earlier.length > 1 ? `Earlier grace ${i + 1}` : "Earlier grace",
      v: `${graceSpan(g.minutes)} · ${g.reason} · ${g.note} · by ${g.createdByName ?? "—"} ${stamp(g.createdAt)}, replaced or removed by ${g.removedByName ?? "—"} ${stamp(g.removedAt)}`,
      der: true,
    })),
  ];
}

/**
 * One grace on one day or many. Every day is judged on its own: what cannot
 * take it is skipped and counted, and a single day is refused in words. One
 * notification goes to the HRMS administrators for the whole act.
 */
async function applyGrace(ctx: HrmsContext, ids: string[], v: Record<string, string>): Promise<Result> {
  if (!has(ctx, "editAtt")) return err("Only someone who can edit attendance can add grace time", "not_permitted");
  const rules = await graceRules();
  const minutes = typedMinutes(v.hours, v.mins);
  if (minutes == null) return fieldErr("hours", "Enter whole hours and minutes");
  if (minutes < 1) return fieldErr("mins", "Enter the grace time");
  if (minutes > 1440) return fieldErr("hours", "Grace time cannot be more than one full day");
  const reason = text(v.reason);
  if (!reason || !rules.reasons.includes(reason)) return fieldErr("reason", "Pick a reason from the list");
  const note = text(v.note);
  if (!note) return fieldErr("note", "Write a note");

  const rows = await attendanceByIds(ids);
  if (!rows.length) return err("That day no longer exists.", "not_found");
  const take: DayRow[] = [];
  let why = "";
  for (const r of rows) {
    const no = graceRefusal(ctx, r) ?? (await lockRefusal([r.date]));
    if (no) why = no;
    else take.push(r);
  }
  if (!take.length) return err(why);

  const by = { id: ctx.user.id, name: ctx.user.name };
  const done = await inTx(async (tx) => {
    for (const r of take) {
      await closeGrace(tx, r.employeeId, r.date, by);
      await tx.insert(hrmsAttendanceGrace).values({ id: hrmsId("hgrc"), employeeId: r.employeeId, date: r.date, minutes, reason, note, createdById: by.id, createdByName: by.name });
    }
    return okVoid("");
  });
  if (!done.ok) return done;

  const people = byId(await allPeople());
  const changes = take.map((r) => {
    const d = graceDay(r, rules);
    return { r, name: people.get(r.employeeId)?.name ?? "an employee", was: verdictWith(d, d.graceMin), now: verdictWith(d, minutes), had: r.graceMin };
  });
  for (const c of changes)
    await hrmsAudit(ctx, "hrms.attendance.grace", "hrms_attendance", c.r.id, { graceMin: c.had }, { graceMin: minutes, reason, note, employeeId: c.r.employeeId, date: c.r.date });
  const moved = changes.filter((c) => c.was !== c.now).length;
  const one = changes.length === 1 ? changes[0] : null;
  const verb = one?.had ? "changed grace to" : "added";
  const who = one ? `${one.name} · ${fdShort(one.r.date)}` : `${changes.length} days (${changes.slice(0, 3).map((c) => c.name).join(", ")}${changes.length > 3 ? ` +${changes.length - 3}` : ""})`;
  await tellPowerHolders("hrms.attendance.grace", "admins", ctx.user.id, "admin", {
    title: `${ctx.user.name} ${verb} ${graceSpan(minutes)}${one?.had ? "" : " grace"} for ${who}`,
    body: `${one ? `${one.was} → ${one.now}` : `${moved} of ${changes.length} days change`} · ${reason}: ${note}`,
    kind: "warn",
    href: hrmsLink("attendance", { scope: "all", ...(one ? { emp: one.r.employeeId, from: one.r.date } : {}) }),
  });
  const skipped = rows.length - take.length;
  return okVoid(
    one
      ? `${graceSpan(minutes)} grace saved for ${one.name} · ${one.was} → ${one.now}`
      : `${graceSpan(minutes)} grace saved for ${changes.length} days · ${moved} changed${skipped ? ` · ${skipped} skipped` : ""}`,
  );
}

function officerOutAction(ctx: HrmsContext, r: DayRow): ActionSpec {
  return {
    id: "officerOut",
    l: "Check out on their behalf",
    why: has(ctx, "checkoutStaff") ? undefined : "Only a department head or someone who can check out other people can do this",
    prompt: {
      title: "Check out on their behalf",
      sub: `${fdShort(r.date)} · checked in ${r.checkIn}`,
      submit: "Check out",
      init: { out: r.officialOut ?? "" },
      fields: [
        { k: "out", l: "Check-out time", t: "time", req: true },
        { k: "remark", l: "Remark", t: "text" },
      ],
    },
  };
}

function actionsFor(ctx: HrmsContext, r: DayRow, t: string): ActionSpec[] {
  /* A handset day is the field app's record: corrected there, by the person or
     on the Sales Dashboard's attendance screen, never written over from here.
     Grace is not a correction of it — it is HRMS's own allowance. */
  const own = r.employeeId === ctx.employee?.id;
  const a: ActionSpec[] = [];
  /* The one thing done from here: a punch-out somebody forgot. Past days only
     — the phone does not pull this, so closing today's would leave him
     working on a day the office calls closed. */
  if (isFieldDay(r)) return !r.checkOut && !own && r.date < t ? [officerOutAction(ctx, r)] : [];
  if (!r.checkOut && own) {
    if (r.date === t) a.push({ id: "goHome", l: "Check out", primary: true, href: "/hrms" });
    else
      a.push({
        id: "checkOutLate",
        l: "Check out",
        primary: true,
        prompt: {
          title: `Check out for ${fdShort(r.date)}`,
          sub: `You checked in at ${r.checkIn} and never checked out.`,
          submit: "Check out",
          fields: [
            { k: "out", l: "Check-out time", t: "time", req: true },
            { k: "remark", l: "Remark", t: "text", req: true },
          ],
        },
      });
  }
  if (!r.checkOut && !own) a.push(officerOutAction(ctx, r));
  if (has(ctx, "editAtt"))
    a.push({
      id: "setIn",
      l: "Set check-in time",
      prompt: {
        title: "Set check-in time",
        submit: "Save time",
        init: { in: r.checkIn },
        fields: [
          { k: "in", l: "Check-in time", t: "time", req: true },
          { k: "remark", l: "Remark", t: "text", req: true },
        ],
      },
    });
  if (has(ctx, "editAtt") || has(ctx, "checkoutStaff") || own)
    a.push({
      id: "remark",
      l: "Remark",
      prompt: { title: "Remark", submit: "Save remark", init: { remark: r.remark ?? "" }, fields: [{ k: "remark", l: "Remark", t: "area", req: true }] },
    });
  if (r.method === "qr" && has(ctx, "admin") && !r.editHelp) a.push({ id: "editHelp", l: "Edit help" });
  /* The day feeds payroll and carries its photographs: the impact modal says so. */
  if (has(ctx, "editAtt")) a.push({ id: "delete", l: "Delete", impact: { kind: "hrms-attendance-day", id: r.id } });
  return a;
}

export function attendanceRow(
  ctx: HrmsContext,
  r: DayRow,
  p: Person | undefined,
  t: string,
  corrections: Correction[] = [],
  grace?: { rules: GraceRules; rows: HrmsAttendanceGrace[] },
  /** A salesman's day on the Everyone list: home times stand in the two columns. */
  home?: HomeTimes,
): ListRow {
  const name = p?.name ?? "";
  /* A recorded punch is never lost: the day carries the time everybody reads,
     and every change made to it is listed here beside what it said before. */
  const mine = corrections.filter((c) => c.employeeId === r.employeeId && c.date === r.date);
  const fields: RowField[] = [
    { l: "Employee ID", v: p?.code ?? "" },
    { l: "Official in – out", v: r.officialIn ? `${r.officialIn} – ${r.officialOut ?? ""}` : "No timing set for this weekday" },
    { l: "Target duration", v: hm(r.targetMin), der: true },
    { l: "Breaks and time away", v: r.stoppageMin ? hm(r.stoppageMin) : "—" },
    /* The workday clock's stretches, where the day had more than one. */
    ...(Array.isArray(r.sessions) && r.sessions.length > 1
      ? [{ l: "Working stretches", v: r.sessions.map((x) => `${nowHM(new Date(x.in))}–${x.out ? nowHM(new Date(x.out)) : "now"}${x.end === "break" ? ` break${x.reason ? ` (${x.reason})` : ""}` : x.end === "idle" ? " no activity" : x.end === "auto_out" ? " closed automatically" : ""}`).join(" · ") }]
      : []),
    { l: "Working hours", v: hm(r.fig.workedMin), der: true },
    { l: "Working hour difference", v: hm(r.fig.differenceMin), der: true },
    { l: "Time remark", v: timeRemark(r.fig, name, r.method), der: true },
    ...(grace ? graceRecord(r, grace.rows) : []),
    /* The columns may be showing home times, so the punches are said here. */
    ...(home ? [{ l: "Punched in – out", v: `${r.checkIn} – ${r.checkOut ?? "…"}` }] : []),
    { l: "Remark", v: r.remark ?? "" },
    {
      l: "How it was recorded",
      v:
        r.method === "officer"
          ? `Marked by ${r.markedByName ?? "a department head"}`
          : r.method === "qr"
            ? `QR code ${r.checkInCode ?? ""}`
            : r.method === "import"
              ? "Imported"
              : r.method === "field"
                ? "On the field app — corrected there, or on the Sales Dashboard’s attendance screen"
                : "Location check",
    },
    { l: "Check-in photo", v: r.inPhotoId ? "Attached" : "None" },
    { l: "Check-out photo", v: r.outPhotoId ? "Attached" : "None" },
    ...(mine.length
      ? [
          { l: "As punched", v: `${mine[0].wasIn ?? "—"} – ${mine[0].wasOut ?? "—"}`, der: true },
          ...mine.map((c, i) => ({ l: mine.length > 1 ? `Correction ${i + 1}` : "Correction", v: correctionLine(c), der: true })),
        ]
      : []),
  ];
  const contacts: Contact[] = [];
  if (r.lat != null && r.lng != null) contacts.push({ l: "Check-in location", href: `https://maps.google.com/?q=${r.lat},${r.lng}` });
  /* A handset selfie is opened on the Sales Dashboard, under its own rule and
     its own 72-hour clock — not from here. */
  if (r.inPhotoId && !isFieldDay(r)) contacts.push({ l: "Check-in photo", href: `/api/attachments/${r.inPhotoId}` });
  if (r.outPhotoId && !isFieldDay(r)) contacts.push({ l: "Check-out photo", href: `/api/attachments/${r.outPhotoId}` });
  return {
    id: r.id,
    v: {
      date: r.date,
      emp: name,
      office: r.officeName,
      in: home?.left ?? r.checkIn,
      out: home?.back ?? r.checkOut ?? "",
      /* A punch standing in for a missing home time says so. */
      inNote: home && !home.left ? "punch" : "",
      outNote: home && !home.back && r.checkOut ? "punch" : "",
      dur: r.fig.durationMin == null ? (r.date === t ? "Working" : "No check-out") : hm(r.fig.durationMin),
      late: r.fig.lateTxt,
      workDay: r.fig.workDay,
      current: r.fig.current,
      pct: r.fig.pct,
      distance: r.method === "officer" ? "Marked by department head" : distanceLabel(r.distanceM),
      dayTab: r.date === t ? "Today" : "Earlier",
      grace: r.graceMin ? `+${graceSpan(r.graceMin)} grace` : "",
    },
    flags: flagsOf(r, t),
    title: `${name} · ${fdShort(r.date)}`,
    header: `${r.checkIn} – ${r.checkOut ?? "…"} · ${r.fig.current}`,
    fields,
    contacts,
    actions: [
      ...actionsFor(ctx, r, t),
      /* A handset day takes grace too: actionsFor offers it nothing else. */
      ...(grace ? graceActions(ctx, r, grace.rules, grace.rows.find((g) => !g.removedAt && g.employeeId === r.employeeId && g.date === r.date)) : []),
    ],
    by: stampLine(r.markedByName, r.createdAt),
  };
}

/** How far back the mark form can offer names: about two payroll months. */
const MARK_BACK_DAYS = 62;

/**
 * The Employee list follows the Date: each day offers who has no record on
 * THAT day. Built once for today, it hid anybody present today from every
 * earlier day they were absent.
 */
async function markForm(ctx: HrmsContext, people: Person[], t: string): Promise<FormSpec | undefined> {
  if (!has(ctx, "markStaff")) return undefined;
  const wide = has(ctx, "hr") || ctx.administrator;
  const staff = markableStaff(ctx, people, wide);
  const from = addDaysISO(t, -MARK_BACK_DAYS);
  const rows = await db
    .select({ employeeId: hrmsAttendance.employeeId, date: hrmsAttendance.date })
    .from(hrmsAttendance)
    .where(and(gte(hrmsAttendance.date, from), lte(hrmsAttendance.date, t)));
  const marked = new Set(rows.map((r) => `${r.employeeId}|${r.date}`));
  const byDate = Object.fromEntries(datesBetween(from, t).map((d) => [d, staff.filter((p) => !marked.has(`${p.id}|${d}`)).map(personOption)]));
  return {
    screen: "attendance",
    id: "mark",
    title: "Mark attendance for staff",
    sub: wide
      ? "Every active employee who is not yet marked on the chosen date."
      : "Field and other staff of your office who are not yet marked on the chosen date. A department head cannot be marked by someone else.",
    submit: "Mark attendance",
    init: { date: t, in: "09:30" },
    header: [
      { k: "emp", l: "Employee", t: "select", req: true, optsBy: { by: "date", map: byDate }, hint: `${wide ? "Active employees of every office" : "Only active field and other staff of your office"}, not yet marked for this date. Dates go back ${MARK_BACK_DAYS} days.` },
      { k: "date", l: "Date", t: "date", req: true },
      { k: "in", l: "Check-in time", t: "time", req: true },
      { k: "out", l: "Check-out time", t: "time" },
      { k: "stoppage", l: "Unplanned stoppage (min)", t: "num", min: 0 },
      /* HR's list spans offices, and the day is saved under the employee's own. */
      ...(wide ? [] : [{ k: "office", l: "Office", t: "text" as const, readOnly: true, def: ctx.employee?.office ?? "" }]),
      { k: "photo", l: "Photo", t: "photo" },
    ],
  };
}

/** Resolves "Name · CODE" from a select back to the person. */
export function personFrom(v: string | undefined, people: Person[]): Person | undefined {
  const code = String(v ?? "").split(" · ").pop();
  return people.find((p) => p.code === code) ?? people.find((p) => p.name === v);
}

export const personOption = (p: Person) => `${p.name} · ${p.code}`;

const importTools = (ctx: HrmsContext): ToolSpec[] =>
  has(ctx, "editAtt") || has(ctx, "import")
    ? [
        {
          id: "import",
          l: "Import CSV",
          prompt: {
            title: "Import attendance from CSV",
            sub: "Columns: Employee ID, Date (YYYY-MM-DD), Check In (HH:MM), Check Out (HH:MM), Remark. You see every row before anything is written.",
            submit: "Preview",
            fields: [{ k: "csv", l: "CSV file", t: "csv", req: true }],
          },
        },
      ]
    : [];

type ImportLine = { code: string; date: string; in: string; out: string; remark: string; error: string };

async function readImport(csvText: string): Promise<ImportLine[]> {
  const people = await allPeople();
  const byCode = new Map(people.map((p) => [p.code.toUpperCase(), p]));
  const rows = parseCsv(csvText);
  const pick = (r: Record<string, string>, ...keys: string[]) => {
    for (const k of Object.keys(r)) if (keys.some((x) => k.trim().toLowerCase() === x)) return String(r[k] ?? "").trim();
    return "";
  };
  return rows.map((r) => {
    const code = pick(r, "employee id", "emp id", "employee code");
    const date = pick(r, "date");
    const inT = pick(r, "check in", "in");
    const outT = pick(r, "check out", "out");
    let error = "";
    if (!byCode.get(code.toUpperCase())) error = `Unknown employee ID ${code || "(blank)"}`;
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) error = "Date must be YYYY-MM-DD";
    else if (tmin(inT) == null) error = "Check In must be a time like 09:30";
    else if (outT && minutesBetween(inT, outT) == null) error = `Check Out ${outT} must be after Check In ${inT}`;
    return { code, date, in: inT, out: outT, remark: pick(r, "remark"), error };
  });
}

const attendance: HrmsScreenModule = {
  key: "attendance",
  async load(ctx, q) {
    const cfg = await attendanceCfg();
    const t = today();
    const people = await allPeople();
    const { scope, options } = scopeFor(ctx, q, "hr", "editAtt");
    const visible = visibleIds(ctx, scope);
    /* One person's days, from the chart or the absentee list — only someone
       this person may see; anybody else is the ordinary list. */
    const one = q.emp && (!visible || visible.has(q.emp)) ? people.find((p) => p.id === q.emp) : undefined;
    const ids = one ? new Set([one.id]) : visible;
    const from = q.from ?? addDaysISO(t, -cfg.defaultWindowDays);
    const [rows, newForm, corr, rules, graces, homes] = await Promise.all([
      attendanceRows({ employeeIds: ids ? [...ids] : null, from, to: q.to }),
      markForm(ctx, people, t),
      correctionsFor(ids ? [...ids] : null, from, q.to ?? t),
      graceRules(),
      graceHistory({ employeeIds: ids ? [...ids] : null, from, to: q.to }),
      /* Salesmen's Left home / Back home, on the Everyone filter only. */
      scope === "all" ? homeTimesFor({ employeeIds: ids ? [...ids] : null, from, to: q.to }) : new Map<string, HomeTimes>(),
    ]);
    const pb = byId(people);
    const myPending = ctx.employee ? rows.filter((r) => r.employeeId === ctx.employee!.id && !r.checkOut && r.date < t).length : 0;
    const extras: HrmsExtras = {
      scope: { current: scope, options },
      period: { label: "", params: [{ k: "from", l: "From", v: from, type: "date" }] },
      ...(one
        ? { notice: { text: `Showing ${one.name}’s days only. Show everyone`, href: hrmsLink("attendance", { scope, from: q.from }) } }
        : myPending
          ? { notice: { text: `You have ${myPending} pending check-out${myPending > 1 ? "s" : ""} — they block that month’s salary`, href: hrmsLink("pendingOut") } }
          : {}),
    };
    return {
      spec: {
        screen: "attendance",
        cols: COLS,
        hidden: [],
        groups: ["date"],
        chips: "dayTab",
        sortDefault: ["date", -1],
        godownKey: "office",
        newForm,
        newLabel: "Mark attendance for staff",
        tools: importTools(ctx),
        ...(has(ctx, "editAtt")
          ? {
              bulk: [
                {
                  id: "grace",
                  l: "Add grace time",
                  prompt: {
                    title: "Add grace time",
                    sub: "The same grace goes on every ticked day, replacing any grace already there.",
                    submit: "Save grace",
                    fields: graceFields(rules),
                    preview: { kind: "grace" as const, ids: [], days: Object.fromEntries(rows.filter((r) => !graceRefusal(ctx, r)).map((r) => [r.id, graceDay(r, rules)])) },
                  },
                },
              ],
            }
          : {}),
        noDataLine: "No attendance in this window yet.",
        hrms: extras,
      },
      rows: rows.map((r) => attendanceRow(ctx, r, pb.get(r.employeeId), t, corr, { rules, rows: graces }, homes.get(`${r.employeeId}|${r.date}`))),
    };
  },
  bulk: {
    grace: applyGrace,
  },
  actions: {
    async grace(ctx, id, v) {
      return applyGrace(ctx, [id], v);
    },
    async removeGrace(ctx, id) {
      if (!has(ctx, "editAtt")) return err("Only someone who can edit attendance can remove grace time", "not_permitted");
      const [r] = await attendanceByIds([id]);
      if (!r) return err("That day no longer exists.", "not_found");
      const no = graceRefusal(ctx, r) ?? (await lockRefusal([r.date]));
      if (no) return err(no);
      const rules = await graceRules();
      const was = await db.transaction((tx) => closeGrace(tx, r.employeeId, r.date, { id: ctx.user.id, name: ctx.user.name }));
      if (!was) return err(`${fdShort(r.date)} has no grace time on it.`);
      const d = graceDay(r, rules);
      const change = `${verdictWith(d, was.minutes)} → ${verdictWith(d, 0)}`;
      const name = byId(await allPeople()).get(r.employeeId)?.name ?? "an employee";
      await hrmsAudit(ctx, "hrms.attendance.graceRemoved", "hrms_attendance", id, { graceMin: was.minutes, reason: was.reason, note: was.note, employeeId: r.employeeId, date: r.date }, { graceMin: 0 });
      await tellPowerHolders("hrms.attendance.grace", "admins", ctx.user.id, "admin", {
        title: `${ctx.user.name} removed ${graceSpan(was.minutes)} grace for ${name} · ${fdShort(r.date)}`,
        body: `${change} · it was added for ${was.reason}: ${was.note}`,
        kind: "warn",
        href: hrmsLink("attendance", { scope: "all", emp: r.employeeId, from: r.date }),
      });
      return okVoid(`Grace removed · ${change}`);
    },
    async checkOutLate(ctx, id, v) {
      const [r] = await db.select().from(hrmsAttendance).where(eq(hrmsAttendance.id, id));
      if (!r || r.employeeId !== ctx.employee?.id) return err("That day is not yours.", "not_permitted");
      if (r.checkOut) return err(`You already checked out at ${r.checkOut} on ${fdShort(r.date)}`);
      if (minutesBetween(r.checkIn, v.out) == null) return fieldErr("out", `Check-out must be after your check-in at ${r.checkIn}`);
      const locked = await lockRefusal([r.date]);
      if (locked) return err(locked);
      await db.transaction(async (tx) => {
        await tx.update(hrmsAttendance).set({ checkOut: v.out, remark: text(v.remark), updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAttendance.id, id));
        await recordCorrection(tx, {
          employeeId: r.employeeId,
          date: r.date,
          attendanceId: id,
          was: { in: r.checkIn, out: null },
          now: { in: r.checkIn, out: v.out },
          source: "self",
          reason: text(v.remark) ?? "Checked out late",
          askedBy: { id: ctx.user.id, name: ctx.user.name },
          approvedBy: null,
        });
      });
      await hrmsAudit(ctx, "hrms.attendance.checkOut", "hrms_attendance", id, { checkOut: null }, { checkOut: v.out });
      return okVoid(`Checked out for ${fdShort(r.date)} at ${v.out}`);
    },
    async officerOut(ctx, id, v) {
      if (!has(ctx, "checkoutStaff")) return err("Only a department head or someone who can check out other people can do this", "not_permitted");
      /* A handset day lives in the field app's table, not this one. */
      const field = isFieldDay({ id });
      const [r] = field ? await attendanceByIds([id]) : await db.select().from(hrmsAttendance).where(eq(hrmsAttendance.id, id));
      if (!r) return err("That day no longer exists.", "not_found");
      if (field && r.employeeId === ctx.employee?.id) return err("Somebody else has to check you out of a field day", "not_permitted");
      if (field && r.date >= today()) return err("He can still punch out on his phone today. Do this from tomorrow.");
      const reach = staffInReach(ctx, await allPeople(), "checkoutStaff");
      if (reach && !reach.has(r.employeeId)) return err("You can check out only your team and the staff of your office", "not_permitted");
      if (r.checkOut) return err(`Already checked out at ${r.checkOut} on ${fdShort(r.date)}`);
      if (minutesBetween(r.checkIn, v.out) == null) return fieldErr("out", `Check-out must be after the check-in at ${r.checkIn}`);
      const locked = await lockRefusal([r.date]);
      if (locked) return err(locked);
      const remark = text(v.remark) ?? `Checked out by ${ctx.user.name}`;
      const closed = await db.transaction(async (tx) => {
        if (field) {
          if (!(await closeFieldDay(tx, id, v.out, ctx.user.id))) return false;
        } else {
          await tx.update(hrmsAttendance).set({ checkOut: v.out, remark, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAttendance.id, id));
        }
        await recordCorrection(tx, {
          employeeId: r.employeeId,
          date: r.date,
          attendanceId: id,
          was: { in: r.checkIn, out: null },
          now: { in: r.checkIn, out: v.out },
          source: "officer",
          reason: remark,
          askedBy: { id: ctx.user.id, name: ctx.user.name },
          approvedBy: { id: ctx.user.id, name: ctx.user.name },
        });
        return true;
      });
      if (!closed) return fieldErr("out", "He punched in again after that time, or the day is already closed");
      /* The handset day's status and hours are a cache, rebuilt for that day. */
      if (field) await recomputeAttendanceVerdicts({ from: r.date, to: r.date });
      await hrmsAudit(ctx, "hrms.attendance.officerCheckOut", "hrms_attendance", id, null, { checkOut: v.out });
      return okVoid(`Checked out at ${v.out}`);
    },
    async setIn(ctx, id, v) {
      if (!has(ctx, "editAtt")) return err("Only someone who can edit attendance can set a check-in time", "not_permitted");
      if (tmin(v.in) == null) return fieldErr("in", "Enter the check-in time as HH:MM");
      const [r] = await db.select().from(hrmsAttendance).where(eq(hrmsAttendance.id, id));
      if (!r) return err("That day no longer exists.", "not_found");
      if (r.checkOut && minutesBetween(v.in, r.checkOut) == null) return fieldErr("in", `Check-in must be before the check-out at ${r.checkOut}`);
      const locked = await lockRefusal([r.date]);
      if (locked) return err(locked);
      await db.transaction(async (tx) => {
        await tx.update(hrmsAttendance).set({ checkIn: v.in, remark: text(v.remark), updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAttendance.id, id));
        await recordCorrection(tx, {
          employeeId: r.employeeId,
          date: r.date,
          attendanceId: id,
          was: { in: r.checkIn, out: r.checkOut },
          now: { in: v.in, out: r.checkOut },
          source: "hr",
          reason: text(v.remark) ?? "Check-in time set",
          askedBy: { id: ctx.user.id, name: ctx.user.name },
          approvedBy: { id: ctx.user.id, name: ctx.user.name },
        });
      });
      await hrmsAudit(ctx, "hrms.attendance.setIn", "hrms_attendance", id, { checkIn: r.checkIn }, { checkIn: v.in });
      return okVoid(`Check-in set to ${v.in}`);
    },
    async remark(ctx, id, v) {
      const [r] = await db.select().from(hrmsAttendance).where(eq(hrmsAttendance.id, id));
      if (!r) return err("That day no longer exists.", "not_found");
      if (!(has(ctx, "editAtt") || has(ctx, "checkoutStaff") || r.employeeId === ctx.employee?.id)) return err("You can add a remark only to your own days, unless you can edit attendance or check out staff", "not_permitted");
      if (r.employeeId !== ctx.employee?.id && !has(ctx, "editAtt")) {
        const reach = staffInReach(ctx, await allPeople(), "checkoutStaff");
        if (reach && !reach.has(r.employeeId)) return err("You can add a remark only to your team’s and your office’s days", "not_permitted");
      }
      await db.update(hrmsAttendance).set({ remark: text(v.remark), updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAttendance.id, id));
      await hrmsAudit(ctx, "hrms.attendance.remark", "hrms_attendance", id, { remark: r.remark }, { remark: text(v.remark) });
      return okVoid("Remark saved");
    },
    async editHelp(ctx, id) {
      if (!has(ctx, "admin")) return err("Only an HRMS administrator can switch on edit help", "not_permitted");
      await db.update(hrmsAttendance).set({ editHelp: true, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAttendance.id, id));
      await hrmsAudit(ctx, "hrms.attendance.editHelp", "hrms_attendance", id, { editHelp: false }, { editHelp: true });
      return okVoid("Edit help switched on for this day");
    },
    async delete(ctx, id, values) {
      if (!has(ctx, "editAtt")) return err("Only someone who can edit attendance can delete it", "not_permitted");
      const [r] = await db.select().from(hrmsAttendance).where(eq(hrmsAttendance.id, id));
      if (!r) return err("That day no longer exists.", "not_found");
      const locked = await lockRefusal([r.date]);
      if (locked) return err(locked);
      const refusal = await confirmImpact("hrms-attendance-day", id, readConfirmation(values));
      if (refusal) return refusal;
      await db.transaction(async (tx) => {
        await tx.delete(hrmsAttendance).where(eq(hrmsAttendance.id, id));
        /* Grace belongs to the day it was allowed on; a day entered again starts without it. */
        await closeGrace(tx, r.employeeId, r.date, { id: ctx.user.id, name: ctx.user.name });
        /* Removing is a status, never a delete (the attachment rule), and the
           day's photographs used to be left bound to a day that no longer
           exists: `canReadHrmsAttachment` looks the day up, so nobody could
           open them again, and the orphan sweep never reaches a bound file. */
        await tx
          .update(attachments)
          .set({ status: "removed", parentType: null, parentId: null, removedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(attachments.parentType, "hrms_attendance"), eq(attachments.parentId, id), ne(attachments.status, "removed")));
      });
      await hrmsAudit(ctx, "hrms.attendance.delete", "hrms_attendance", id, r, null);
      return okVoid("Attendance deleted");
    },
  },
  forms: {
    async mark(ctx, h) {
      if (!has(ctx, "markStaff")) return err("Only a department head or someone who marks attendance for staff can do this", "not_permitted");
      const people = await allPeople();
      const p = personFrom(h.emp, people);
      if (!p) return fieldErr("emp", "Pick a person from the list");
      const wide = has(ctx, "hr") || ctx.administrator;
      if (!markableStaff(ctx, people, wide).some((x) => x.id === p.id)) return fieldErr("emp", `${p.name} is not one of the staff you can mark`);
      const date = text(h.date);
      if (!date) return fieldErr("date", "Pick a date");
      if (date > today()) return fieldErr("date", `${fdShort(date)} is in the future`);
      const locked = await lockRefusal([date]);
      if (locked) return fieldErr("date", locked);
      if (tmin(h.in) == null) return fieldErr("in", "Enter the check-in time");
      if (h.out && minutesBetween(h.in, h.out) == null) return fieldErr("out", `Check-out must be after the check-in at ${h.in}`);
      const timings = await timingMap();
      const tm = timings.get(`${p.id}|${weekdayOf(date)}`);
      const id = hrmsId("hatt");
      const res = await inTx(async (tx) => {
        const [dupe] = await tx
          .select({ id: hrmsAttendance.id })
          .from(hrmsAttendance)
          .where(and(eq(hrmsAttendance.employeeId, p.id), eq(hrmsAttendance.date, date)));
        if (dupe) return refuse(fieldErr("emp", `${p.name} is already marked for ${fdShort(date)}`));
        await tx.insert(hrmsAttendance).values({
          id,
          employeeId: p.id,
          date,
          officeName: p.office,
          method: "officer",
          checkIn: h.in,
          checkOut: text(h.out),
          stoppageMin: Number(h.stoppage) || 0,
          officialIn: tm?.inTime ?? null,
          officialOut: tm?.outTime ?? null,
          targetMin: tm ? minutesBetween(tm.inTime, tm.outTime) : null,
          inPhotoId: text(h.photo),
          markedById: ctx.user.id,
          markedByName: ctx.user.name,
          reportToStamp: ctx.employee?.position ?? null,
          createdById: ctx.user.id,
        });
        if (h.photo) {
          const { bindHrmsFiles } = await import("../attachments");
          await bindHrmsFiles(tx, [h.photo], "hrms_attendance", id, ctx.user.id);
        }
        return okVoid(`Attendance marked for ${p.name}${h.out ? "" : ". Check them out at the end of the day."}`);
      });
      if (res.ok) await hrmsAudit(ctx, "hrms.attendance.mark", "hrms_attendance", id, null, { employee: p.code, date });
      return res;
    },
  },
  tools: {
    async import(ctx, v) {
      if (!(has(ctx, "editAtt") || has(ctx, "import"))) return err("Only someone who can import or edit attendance can do this", "not_permitted");
      const lines = await readImport(v.csv ?? "");
      if (!lines.length) return fieldErr("csv", "The file has no rows under its header.");
      const good = lines.filter((l) => !l.error).length;
      return ok({
        dialog: {
          title: "Import attendance from CSV",
          sub: `${good} rows ready · ${lines.length - good} with errors are skipped`,
          lines: lines.map((l, i) => ({
            text: `Row ${i + 2} · ${l.code} · ${l.date} · ${l.in}–${l.out || "…"}${l.error ? ` — ${l.error}` : ""}`,
            tone: l.error ? ("danger" as const) : undefined,
          })),
          next: good ? { tool: "importConfirm", label: `Import ${good} rows`, values: { csv: v.csv ?? "" } } : undefined,
        },
      });
    },
    async importConfirm(ctx, v) {
      if (!(has(ctx, "editAtt") || has(ctx, "import"))) return err("Only someone who can import or edit attendance can do this", "not_permitted");
      const lines = (await readImport(v.csv ?? "")).filter((l) => !l.error);
      const people = await allPeople();
      const byCode = new Map(people.map((p) => [p.code.toUpperCase(), p]));
      const timings = await timingMap();
      let added = 0;
      let skipped = 0;
      let locked = 0;
      const lockOf = new Map<string, boolean>();
      for (const l of lines) {
        const m = monthOf(l.date);
        if (!lockOf.has(m)) lockOf.set(m, !!(await lockRefusal([l.date])));
        if (lockOf.get(m)) {
          locked++;
          continue;
        }
        const p = byCode.get(l.code.toUpperCase())!;
        const tm = timings.get(`${p.id}|${weekdayOf(l.date)}`);
        const res = await db
          .insert(hrmsAttendance)
          .values({
            id: hrmsId("hatt"),
            employeeId: p.id,
            date: l.date,
            officeName: p.office,
            method: "import",
            checkIn: l.in,
            checkOut: l.out || null,
            officialIn: tm?.inTime ?? null,
            officialOut: tm?.outTime ?? null,
            targetMin: tm ? minutesBetween(tm.inTime, tm.outTime) : null,
            remark: l.remark || "Imported",
            markedById: ctx.user.id,
            markedByName: "Import",
            createdById: ctx.user.id,
          })
          .onConflictDoNothing()
          .returning({ id: hrmsAttendance.id });
        if (res.length) added++;
        else skipped++;
      }
      await hrmsAudit(ctx, "hrms.attendance.import", "hrms_attendance", null, null, { added, skipped, locked });
      return okVoid(`${added} rows imported${skipped ? ` · ${skipped} already had attendance that day` : ""}${locked ? ` · ${locked} in a month locked for payroll` : ""}`);
    },
  },
};

/**
 * An approved help request about a day — forgot to check in, checked in late,
 * forgot to check out, running late — written onto that day. Approving used to
 * stop at the request and say "set the check-in time on the attendance day",
 * which could not be done when the day did not exist: forgetting to check in
 * leaves no row to set a time on. Returns the sentence the approver is shown.
 */
export async function correctDayFromHelp(
  ctx: HrmsContext,
  x: { employeeId: string; date: string; inTime: string | null; outTime: string | null; type: string; reason?: string | null },
): Promise<string> {
  const [p] = (await allPeople()).filter((e) => e.id === x.employeeId);
  if (!p) return "the person’s record is gone, so attendance was not changed";
  const locked = await lockRefusal([x.date]);
  if (locked) return `attendance was not changed: ${locked}`;
  const note = `From help request: ${x.type}`;
  const asked = { id: null, name: p.name };
  const approved = { id: ctx.user.id, name: ctx.user.name };
  const [row] = await db.select().from(hrmsAttendance).where(and(eq(hrmsAttendance.employeeId, x.employeeId), eq(hrmsAttendance.date, x.date))).limit(1);
  if (row) {
    const set: Partial<typeof hrmsAttendance.$inferInsert> = {};
    const checkIn = x.inTime ?? row.checkIn;
    if (x.inTime && (!row.checkOut || minutesBetween(x.inTime, row.checkOut) != null)) set.checkIn = x.inTime;
    if (x.outTime && checkIn && minutesBetween(checkIn, x.outTime) != null) set.checkOut = x.outTime;
    if (!Object.keys(set).length) return "the times asked for do not fit that day’s attendance, so it was not changed";
    await db.transaction(async (tx) => {
      await tx
        .update(hrmsAttendance)
        .set({ ...set, remark: row.remark ? `${row.remark} · ${note}` : note, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(eq(hrmsAttendance.id, row.id));
      await recordCorrection(tx, {
        employeeId: x.employeeId,
        date: x.date,
        attendanceId: row.id,
        was: { in: row.checkIn, out: row.checkOut },
        now: { in: set.checkIn ?? row.checkIn, out: set.checkOut ?? row.checkOut },
        source: "help",
        reason: x.reason || note,
        askedBy: asked,
        approvedBy: approved,
      });
    });
    await hrmsAudit(ctx, "hrms.attendance.fromHelp", "hrms_attendance", row.id, { checkIn: row.checkIn, checkOut: row.checkOut }, set);
    return `${fdShort(x.date)} now reads ${set.checkIn ?? row.checkIn}–${set.checkOut ?? row.checkOut ?? "not checked out"}`;
  }
  if (!x.inTime) return `${p.name} has no attendance on ${fdShort(x.date)} to check out`;
  if (x.outTime && minutesBetween(x.inTime, x.outTime) == null) return "the check-out asked for is before the check-in, so attendance was not changed";
  const tm = (await timingMap()).get(`${p.id}|${weekdayOf(x.date)}`);
  const id = hrmsId("hatt");
  const inTime = x.inTime;
  await db.transaction(async (tx) => {
    await tx.insert(hrmsAttendance).values({
      id,
      employeeId: p.id,
      date: x.date,
      officeName: p.office,
      method: "officer",
      checkIn: inTime,
      checkOut: x.outTime,
      officialIn: tm?.inTime ?? null,
      officialOut: tm?.outTime ?? null,
      targetMin: tm ? minutesBetween(tm.inTime, tm.outTime) : null,
      remark: note,
      markedById: ctx.user.id,
      markedByName: ctx.user.name,
      reportToStamp: ctx.employee?.position ?? null,
      createdById: ctx.user.id,
    });
    /* No punch at all: the correction says the day was nothing before. */
    await recordCorrection(tx, {
      employeeId: p.id,
      date: x.date,
      attendanceId: id,
      was: { in: null, out: null },
      now: { in: inTime, out: x.outTime },
      source: "help",
      reason: x.reason || note,
      askedBy: asked,
      approvedBy: approved,
    });
  });
  await hrmsAudit(ctx, "hrms.attendance.fromHelp", "hrms_attendance", id, null, { employee: p.code, date: x.date, checkIn: x.inTime, checkOut: x.outTime });
  return `${fdShort(x.date)} is marked ${x.inTime}${x.outTime ? `–${x.outTime}` : ""}`;
}

const pendingOut: HrmsScreenModule = {
  key: "pendingOut",
  async load(ctx, q) {
    const t = today();
    const people = await allPeople();
    const { scope, options } = scopeFor(ctx, q, "hr", "editAtt", "checkoutStaff");
    const ids = visibleIds(ctx, scope);
    /* A head checks out the staff of their office as well as their team. */
    if (ids && scope === "team" && has(ctx, "checkoutStaff")) for (const id of staffInReach(ctx, people, "checkoutStaff") ?? []) ids.add(id);
    const rows = (await attendanceRows({ employeeIds: ids ? [...ids] : null })).filter((r) => !r.checkOut);
    const pb = byId(people);
    const oldest = rows.reduce((m, r) => (r.date < m ? r.date : m), t);
    const corr = await correctionsFor(ids ? [...ids] : null, oldest, t);
    return {
      spec: {
        screen: "pendingOut",
        cols: [
          { k: "date", l: "Date", t: "d" },
          { k: "emp", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "in", l: "Check-in", t: "t" },
          { k: "current", l: "Status", t: "s" },
          { k: "f", l: "Flags", t: "f" },
        ],
        hidden: [],
        groups: ["date"],
        sortDefault: ["date", -1],
        godownKey: "office",
        noDataLine: "Nobody has a check-in without a check-out.",
        hrms: { scope: { current: scope, options } },
      },
      rows: rows.map((r) => ({ ...attendanceRow(ctx, r, pb.get(r.employeeId), t, corr), flags: r.date === t ? ["working"] : ["noOut"] })),
    };
  },
  actions: attendance.actions,
};

const absentees: HrmsScreenModule = {
  key: "absentees",
  async load(ctx, q) {
    const t = today();
    const date = q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : t;
    /* It used to ignore who was asking and list the whole company to anybody
       holding Attendance. A head sees their team and the staff they mark. */
    const { scope, options } = scopeFor(ctx, q, "hr", "editAtt");
    const [people, day, hol, leave, week] = await Promise.all([
      allPeople(),
      attendanceRows({ from: date, to: date }),
      holidays(date, date),
      db.select().from(hrmsLeaveRequests),
      attendanceRows({ from: addDaysISO(date, -6), to: date }),
    ]);
    const present = new Set(day.map((d) => d.employeeId));
    /* Spec §6.6 / A52: any leave request covering the date excuses the day, whatever its status. */
    /* The field app's leave too, asked for or granted: a salesman whose leave
       is on the handset is away, not absent. A refused one does not excuse. */
    const field = await fieldLeave({ states: ["pending", "approved"], from: date, to: date });
    const onLeave = new Set([...leave, ...field].filter((l) => l.startDate <= date && l.endDate >= date).map((l) => l.employeeId));
    const ids = visibleIds(ctx, scope);
    if (ids && scope === "team" && has(ctx, "markStaff")) for (const id of staffInReach(ctx, people, "markStaff") ?? []) ids.add(id);
    const out = people.filter((p) => (!ids || ids.has(p.id)) && isActive(p) && !present.has(p.id) && !onLeave.has(p.id) && !hol.some((h) => holidayApplies(h, p.id, p.office)));
    const weekDates = datesBetween(addDaysISO(date, -6), date);
    return {
      spec: {
        screen: "absentees",
        cols: [
          { k: "emp", l: "Employee", t: "b" },
          { k: "code", l: "ID", t: "t" },
          { k: "office", l: "Office", t: "t" },
          { k: "position", l: "Position", t: "t" },
          { k: "count", l: "Days without attendance (7)", t: "n" },
        ],
        hidden: [],
        sortDefault: ["code", 1],
        godownKey: "office",
        readOnly: true,
        noDataLine: "Everybody is accounted for on this date.",
        hrms: {
          scope: { current: scope, options },
          period: { label: `Absent on ${fdShort(date)}`, params: [{ k: "date", l: "Date", v: date, type: "date" }] },
          notice: { text: "Pending check-outs are listed on their own screen", href: hrmsLink("pendingOut") },
        },
      },
      rows: out.map((p) => ({
        id: p.id,
        v: { emp: p.name, code: p.code, office: p.office, position: p.position, count: weekDates.filter((d) => !week.some((w) => w.employeeId === p.id && w.date === d)).length },
        flags: [],
        title: p.name,
        header: `${p.code} · ${p.position ?? ""} · ${p.office ?? ""}`,
        actions: [{ id: "open", l: "Open their days", href: hrmsLink("attendance", { scope, emp: p.id, from: addDaysISO(date, -30) }) }],
      })),
    };
  },
};

const attChart: HrmsScreenModule = {
  key: "attChart",
  async load(ctx) {
    const t = today();
    const from = addDaysISO(t, -29);
    const people = await allPeople();
    const ids = visibleIds(ctx, scopeOf(ctx, "hr", "editAtt"));
    const rows = await attendanceRows({ employeeIds: ids ? [...ids] : null, from, to: t });
    const pb = byId(people);
    const series = datesBetween(from, t).map((d) => ({ d, v: new Set(rows.filter((r) => r.date === d).map((r) => r.employeeId)).size }));
    const by = new Map<string, DayRow[]>();
    for (const r of rows) {
      const list = by.get(r.employeeId) ?? [];
      list.push(r);
      by.set(r.employeeId, list);
    }
    return {
      spec: {
        screen: "attChart",
        cols: [
          { k: "emp", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "count", l: "Days present (30)", t: "n" },
        ],
        hidden: [],
        sortDefault: ["count", -1],
        godownKey: "office",
        readOnly: true,
        noDataLine: "No attendance in the last 30 days.",
        hrms: { chart: { caption: "People present per day, last 30 days · dashed line is the trend", series } },
      },
      rows: [...by.entries()].map(([emp, rs]) => ({
        id: emp,
        v: { emp: pb.get(emp)?.name ?? "", office: pb.get(emp)?.office ?? "", count: rs.length },
        flags: [],
        title: pb.get(emp)?.name ?? "",
        actions: [{ id: "open", l: "Open their days", href: hrmsLink("attendance", { scope: "all", emp, from }) }],
      })),
    };
  },
};

/**
 * THE REGISTER (Dec 2026, the redesign canvas): HR's month, people × days,
 * drawn by `app/hrms/_ui/attendance-register.tsx` from
 * `services/attendance-register.ts`. This module is its writes — the monthly
 * lock and the decision on a day off somebody worked — and a plain list of
 * the month for anything that reads modules generically.
 */
export const canLockMonth = (ctx: HrmsContext) => has(ctx, "payroll") || has(ctx, "hr");
export const decidesOffDayFor = (ctx: HrmsContext, employeeId: string) =>
  employeeId !== ctx.employee?.id && (has(ctx, "hr") || has(ctx, "editAtt") || ctx.administrator || managesFor(ctx, employeeId));
/** A day worked on approved leave changes somebody's leave: HR alone, never their own. */
export const decidesLeaveDayFor = (ctx: HrmsContext, employeeId: string) => employeeId !== ctx.employee?.id && (ctx.administrator || ctx.granted.has("hr"));
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const lastOf = (month: string) => `${month}-${String(daysIn(month)).padStart(2, "0")}`;

const register: HrmsScreenModule = {
  key: "register",
  async load(ctx, q) {
    const t = today();
    const month = MONTH_RE.test(q.month ?? "") ? q.month! : t.slice(0, 7);
    const { scope, options } = scopeFor(ctx, q, "hr", "editAtt");
    const ids = visibleIds(ctx, scope);
    const people = (await allPeople()).filter((p) => !ids || ids.has(p.id));
    const m = await registerMonth(people, month, t);
    return {
      spec: {
        screen: "register",
        cols: [
          { k: "emp", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "paid", l: "Paid days", t: "n" },
          { k: "late", l: "Late", t: "n" },
        ],
        hidden: [],
        sortDefault: ["emp", 1],
        godownKey: "office",
        readOnly: true,
        noDataLine: "Nobody to show for this month.",
        hrms: { scope: { current: scope, options } },
      },
      rows: m.rows.map((r) => ({ id: r.id, v: { emp: r.name, office: r.office ?? "", paid: r.paid, late: r.late }, flags: [], title: r.name, actions: [] })),
    };
  },
  actions: {
    /** Close a month for payroll: nothing may be left to settle, anywhere in the company. */
    async lock(ctx, month) {
      if (!canLockMonth(ctx)) return err("Only HR or someone who prepares salaries can lock a month", "not_permitted");
      if (!MONTH_RE.test(month)) return err("Pick a month to lock.");
      const t = today();
      if (t < lastOf(month)) return err(`${monthWords(month)} can be locked from ${fdShort(lastOf(month))}, its last day.`);
      const current = await monthLock(month);
      if (current && !current.unlockedAt) return err(`${monthWords(month)} is already locked.`);
      const open = openWords(await registerMonth(await allPeople(), month, t));
      if (open.count) return err(`${open.words} in ${monthWords(month)} must be settled before it is locked.`);
      const at = new Date();
      await db
        .insert(hrmsAttendanceLocks)
        .values({ month, lockedAt: at, lockedById: ctx.user.id, lockedByName: ctx.user.name })
        .onConflictDoUpdate({
          target: hrmsAttendanceLocks.month,
          set: { lockedAt: at, lockedById: ctx.user.id, lockedByName: ctx.user.name, unlockedAt: null, unlockedById: null, unlockedByName: null, unlockNote: null },
        });
      await hrmsAudit(ctx, "hrms.attendance.lockMonth", "hrms_attendance_locks", month, current, { month, locked: true });
      return okVoid(`${monthWords(month)} is locked for payroll`);
    },
    /** Reopen a locked month — the HRMS administrator's, with the reason kept. */
    async unlock(ctx, month, v) {
      if (!has(ctx, "admin")) return err("Only an HRMS administrator can unlock a month", "not_permitted");
      const note = text(v.note);
      if (!note) return fieldErr("note", "Say why the month is being reopened");
      const current = await monthLock(month);
      if (!current || current.unlockedAt) return err(`${monthWords(month)} is not locked.`);
      await db
        .update(hrmsAttendanceLocks)
        .set({ unlockedAt: new Date(), unlockedById: ctx.user.id, unlockedByName: ctx.user.name, unlockNote: note })
        .where(eq(hrmsAttendanceLocks.month, month));
      await hrmsAudit(ctx, "hrms.attendance.unlockMonth", "hrms_attendance_locks", month, current, { month, locked: false, note });
      return okVoid(`${monthWords(month)} is open again · ${note}`);
    },
    /**
     * A day off somebody worked: a comp-off (one day credited to their paid
     * leave in that month), extra-day pay (for payroll), or neither. Decided
     * once, by their manager or HR — never by the person.
     */
    async decideOffDay(ctx, id, v) {
      const [employeeId, date] = id.split("|");
      if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return err("That day could not be found. Open it from the register again.", "not_found");
      if (!decidesOffDayFor(ctx, employeeId))
        return err(employeeId === ctx.employee?.id ? "Somebody else decides your own days off" : "Only their manager or HR can decide this", "not_permitted");
      const choice = v.choice as OffDayChoice;
      if (!(choice in OFF_DAY_WORDS)) return fieldErr("choice", "Choose comp-off, extra-day pay or no compensation");
      const locked = await lockRefusal([date]);
      if (locked) return err(locked);
      const person = (await allPeople()).find((p) => p.id === employeeId);
      if (!person) return err("That person’s record is gone.", "not_found");
      const t = today();
      const m = await registerMonth([person], monthOf(date), t);
      const cell = m.rows[0]?.cells.find((c) => c.date === date);
      if (!cell || cell.kind !== "extra") return err(`${person.name} did not work a day off on ${fdShort(date)}.`);
      if (date >= t) return err("Decide a day off worked once the day is over.");
      const did = await inTx(async (tx) => {
        const [already] = await tx
          .select({ id: hrmsAttendanceDecisions.id })
          .from(hrmsAttendanceDecisions)
          .where(and(eq(hrmsAttendanceDecisions.employeeId, employeeId), eq(hrmsAttendanceDecisions.date, date), eq(hrmsAttendanceDecisions.kind, "off_day")));
        if (already) return refuse(err(`${fdShort(date)} is already decided.`));
        let creditId: string | null = null;
        if (choice === "comp_off") {
          creditId = hrmsId("hlc");
          await tx.insert(hrmsLeaveCredits).values({ id: creditId, employeeId, month: monthOf(date), days: 1, source: "hand", createdById: ctx.user.id });
        }
        await tx.insert(hrmsAttendanceDecisions).values({
          id: hrmsId("hadc"),
          employeeId,
          date,
          kind: "off_day",
          choice,
          note: text(v.note),
          leaveCreditId: creditId,
          decidedById: ctx.user.id,
          decidedByName: ctx.user.name,
        });
        return okVoid(
          `${OFF_DAY_WORDS[choice]} for ${person.name} · ${fdShort(date)}${choice === "comp_off" ? " · a day of paid leave credited" : choice === "extra_pay" ? " · payroll adds the day" : ""}`,
        );
      });
      if (did.ok) await hrmsAudit(ctx, "hrms.attendance.offDay", "hrms_attendance_decisions", `${employeeId}|${date}`, null, { employee: person.code, date, choice, note: text(v.note) });
      return did;
    },
    /**
     * A day worked while on approved leave: the leave is cancelled or halved
     * for that day, or kept with a comp-off, extra-day pay or nothing. HR
     * alone, with a reason, and may change it later — every change is kept.
     * The leave request itself is never edited.
     */
    async decideLeaveDay(ctx, id, v) {
      const [employeeId, date] = id.split("|");
      if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return err("That day could not be found. Open it from the register again.", "not_found");
      if (!decidesLeaveDayFor(ctx, employeeId))
        return err(employeeId === ctx.employee?.id ? "Somebody else decides your own leave" : "Only HR can change an approved leave", "not_permitted");
      const choice = v.choice;
      if (!isLeaveDayChoice(choice)) return fieldErr("choice", "Choose what happens to the leave");
      const reason = text(v.reason);
      if (!reason) return fieldErr("reason", "Say why");
      const locked = await lockRefusal([date]);
      if (locked) return err(locked);
      const person = (await allPeople()).find((p) => p.id === employeeId);
      if (!person) return err("That person’s record is gone.", "not_found");
      if (date >= today()) return err("Decide this once the day is over.");
      const day = (await registerMonth([person], monthOf(date), today())).leaveDays.find((d) => d.date === date);
      if (!day?.leaveRef) return err(`${person.name} did not work on approved leave on ${fdShort(date)}.`);
      if (day.choice === choice) return err(`${fdShort(date)} is already “${LEAVE_DAY_WORDS[choice]}”.`);
      if (daysReturned(choice)) {
        const tm = (await timingMap()).get(`${employeeId}|${weekdayOf(date)}`);
        const need = tm?.halfMin ?? (await attendanceCfg()).halfMin ?? 0;
        if (day.workedMin == null || day.workedMin < need)
          return err(`${person.name} worked ${day.workedMin == null ? "an unfinished day" : hm(day.workedMin)} — at least ${hm(need)} is needed to give leave back.`);
      }
      const did = await inTx(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`hrms-leave-day:${employeeId}|${date}`}))`);
        const before = await tx
          .select()
          .from(hrmsAttendanceDecisions)
          .where(and(eq(hrmsAttendanceDecisions.employeeId, employeeId), eq(hrmsAttendanceDecisions.date, date), inArray(hrmsAttendanceDecisions.kind, ["off_day", "leave_day"])));
        const credit = before.find((d) => d.leaveCreditId)?.leaveCreditId ?? null;
        if (credit) {
          /* The comp-off can only come back while it is unspent. */
          const [credits, approved] = await Promise.all([
            tx.select({ month: hrmsLeaveCredits.month, days: hrmsLeaveCredits.days }).from(hrmsLeaveCredits).where(eq(hrmsLeaveCredits.employeeId, employeeId)),
            approvedLeave([employeeId]),
          ]);
          /* Not clamped at zero, and the leave this change gives back counts. */
          const month = monthOf(date);
          const left =
            credits.filter((c) => c.month === month).reduce((a, c) => a + Number(c.days), 0) -
            approved.filter((r) => monthOf(r.startDate) === month).reduce((a, r) => a + Number(r.paid ?? 0), 0);
          if (left - 1 + daysReturned(choice) < 0) return refuse(err("The comp-off given for this day is already used, so it cannot be taken back."));
          await tx.delete(hrmsLeaveCredits).where(eq(hrmsLeaveCredits.id, credit));
        }
        for (const d of before) await tx.delete(hrmsAttendanceDecisions).where(eq(hrmsAttendanceDecisions.id, d.id));
        let creditId: string | null = null;
        if (choice === "comp_off") {
          creditId = hrmsId("hlc");
          await tx.insert(hrmsLeaveCredits).values({ id: creditId, employeeId, month: monthOf(date), days: 1, source: "hand", createdById: ctx.user.id });
        }
        await tx.insert(hrmsAttendanceDecisions).values({
          id: hrmsId("hadc"),
          employeeId,
          date,
          kind: "leave_day",
          choice,
          note: reason,
          leaveCreditId: creditId,
          leaveRef: day.leaveRef,
          decidedById: ctx.user.id,
          decidedByName: ctx.user.name,
        });
        await tx.insert(hrmsLeaveDayChanges).values({
          id: hrmsId("hldc"),
          employeeId,
          date,
          leaveRef: day.leaveRef,
          fromChoice: day.choice,
          toChoice: choice,
          reason,
          changedById: ctx.user.id,
          changedByName: ctx.user.name,
        });
        return okVoid(`${LEAVE_DAY_WORDS[choice]} · ${person.name} · ${fdShort(date)}`);
      });
      if (!did.ok) return did;
      await hrmsAudit(ctx, "hrms.attendance.leaveDay", "hrms_attendance_decisions", `${employeeId}|${date}`, { choice: day.choice }, { employee: person.code, date, choice, reason });
      await tellEmployees("hrms.leave.decided", "employee", ctx.user.id, [employeeId], {
        title: `Your leave on ${fdShort(date)} was updated`,
        body: `${LEAVE_DAY_WORDS[choice]} · ${reason}`,
        href: hrmsLink("leave"),
        kind: "info",
      });
      return did;
    },
  },
};

export const ATTENDANCE_SCREENS: HrmsScreenModule[] = [attendance, pendingOut, absentees, attChart, register];
