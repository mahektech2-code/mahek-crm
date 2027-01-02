import "server-only";
import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsOffices, hrmsOfficeTimings, hrmsRefLists, hrmsStaffTimings } from "@/db/schema";
import type { HrmsContext, Scope } from "../access";
import { isHeadPosition } from "../access";
import { weeklyOffOn } from "../engines/weekly-off";
import { today } from "../server";
import { WEEKDAYS } from "../time";
import { weeklyOffMap } from "./attendance";

/* ---------------------------------------------------------------------------
 * The people every HRMS screen reads the same way: the employee directory,
 * who a head's team is, the offices, the weekly timings and the value lists.
 * ------------------------------------------------------------------------- */

export type Person = {
  id: string;
  code: string;
  name: string;
  office: string | null;
  position: string | null;
  positionType: string | null;
  reportsTo: string | null;
  status: string;
  dateOfLeaving: string | null;
  dateOfJoining: string | null;
  gender: string | null;
  email: string | null;
  area: string | null;
};

const PICK = {
  id: employees.id,
  code: employees.employeeCode,
  name: employees.name,
  office: employees.officeName,
  position: employees.position,
  positionType: employees.department,
  reportsTo: employees.reportsTo,
  status: employees.status,
  dateOfLeaving: employees.dateOfLeaving,
  dateOfJoining: employees.dateOfJoining,
  gender: employees.gender,
  email: employees.email,
  area: employees.areaAllocated,
};

/** Everybody, by name. Withdrawn sheet rows are kept: their history still needs a name. */
export async function allPeople(): Promise<Person[]> {
  return db.select(PICK).from(employees).orderBy(asc(employees.name));
}

export const isActive = (p: Person) => p.status === "active";
export const isSales = (p: Person) => /sales|field/i.test(p.positionType ?? "");
export const isFieldOrOther = (p: Person) => /sales|field|other/i.test(p.positionType ?? "");
export const isHead = (p: Person) => isHeadPosition(p.position);

/** A name → person map, for joining rows to names in memory. */
export function byId(people: Person[]): Map<string, Person> {
  return new Map(people.map((p) => [p.id, p]));
}

/**
 * Which employees a list shows for this person: the ids, or null for all.
 * `team` is my reports (`HrmsContext.team`: the org chart, with the Report To
 * job title for anybody the chart has not placed), plus me.
 */
export function visibleIds(ctx: HrmsContext, scope: Scope): Set<string> | null {
  if (scope === "all") return null;
  const me = ctx.employee?.id;
  const ids = new Set<string>(me ? [me] : []);
  if (scope === "team") for (const id of ctx.team) ids.add(id);
  return ids;
}

/**
 * Who somebody may mark attendance for (spec §6.5). `wide` (HR or an HRMS
 * administrator) is every active employee, any office, heads included; a head
 * is held to the field and other staff of their own office.
 */
export function markableStaff(ctx: HrmsContext, people: Person[], wide: boolean): Person[] {
  const office = ctx.employee?.office ?? null;
  return people.filter(
    (p) => isActive(p) && (wide || (!isHead(p) && (office == null || p.office === office) && isFieldOrOther(p))),
  );
}

/**
 * Whose day a head may act on — check out, remark on — when the power to do so
 * came with their position rather than a grant: their team and the staff of
 * their office they could mark. Null means anyone, for somebody granted the
 * power or HR's, or an HRMS administrator. The server checks this; a button
 * that is drawn only for the right rows is not a permission.
 */
export function staffInReach(ctx: HrmsContext, people: Person[], power: "checkoutStaff" | "markStaff"): Set<string> | null {
  if (ctx.administrator || ctx.granted.has(power) || ctx.granted.has("hr") || ctx.granted.has("editAtt")) return null;
  const ids = visibleIds(ctx, "team") ?? new Set<string>();
  for (const p of markableStaff(ctx, people, false)) ids.add(p.id);
  return ids;
}

export async function offices() {
  return db.select().from(hrmsOffices).orderBy(asc(hrmsOffices.name));
}

/**
 * Every timing in force, keyed "employeeId|Weekday": a person's own rows, and
 * for anybody with none, their office's week. Own rows replace the office's
 * week whole — a person given Monday to Friday is not also given the
 * office's Saturday.
 */
export async function timingMap(): Promise<Map<string, { inTime: string; outTime: string; presentMin: number | null; halfMin: number | null; filled?: boolean }>> {
  const [rows, officeRows] = await Promise.all([db.select().from(hrmsStaffTimings), db.select().from(hrmsOfficeTimings)]);
  const map = new Map<string, { inTime: string; outTime: string; presentMin: number | null; halfMin: number | null; filled?: boolean }>(rows.map((r) => [`${r.employeeId}|${r.weekday}`, { inTime: r.inTime, outTime: r.outTime, presentMin: r.presentMin, halfMin: r.halfMin }]));
  if (!officeRows.length) return fillWorkingDays(map);
  const own = new Set(rows.map((r) => r.employeeId));
  const [offs, people] = await Promise.all([
    db.select({ id: hrmsOffices.id, name: hrmsOffices.name }).from(hrmsOffices),
    db.select({ id: employees.id, office: employees.officeName }).from(employees),
  ]);
  const nameOf = new Map(offs.map((o) => [o.id, o.name]));
  const week = new Map<string, typeof officeRows>();
  for (const r of officeRows) {
    const n = nameOf.get(r.officeId);
    if (n) week.set(n, [...(week.get(n) ?? []), r]);
  }
  for (const p of people) {
    if (own.has(p.id) || !p.office) continue;
    for (const r of week.get(p.office) ?? []) map.set(`${p.id}|${r.weekday}`, { inTime: r.inTime, outTime: r.outTime, presentMin: r.presentMin, halfMin: r.halfMin });
  }
  return fillWorkingDays(map);
}

/**
 * Somebody whose weekly off moved works a weekday their hours never named (a
 * Thursday-off person on Sunday). That day takes the hours of another of their
 * days, marked `filled` so it never decides whether the day is worked.
 */
async function fillWorkingDays<T extends { filled?: boolean }>(map: Map<string, T>): Promise<Map<string, T>> {
  const now = today();
  for (const [id, history] of await weeklyOffMap()) {
    const off = weeklyOffOn(history, now);
    const own = WEEKDAYS.map((d) => map.get(`${id}|${d}`)).find(Boolean);
    if (!off || !own) continue;
    for (const d of WEEKDAYS) if (!off.includes(d) && !map.has(`${id}|${d}`)) map.set(`${id}|${d}`, { ...own, filled: true });
  }
  return map;
}

/** One office's week, Monday first; a weekday with no row is a week off. */
export async function officeWeek(officeId: string) {
  return db.select().from(hrmsOfficeTimings).where(eq(hrmsOfficeTimings.officeId, officeId));
}

/** One editable value list (spec §3), e.g. "Bank names". */
export async function refList(list: string): Promise<string[]> {
  const [r] = await db.select().from(hrmsRefLists).where(eq(hrmsRefLists.list, list)).limit(1);
  return r?.values ?? [];
}

export async function refLists(): Promise<Record<string, string[]>> {
  const rows = await db.select().from(hrmsRefLists);
  return Object.fromEntries(rows.map((r) => [r.list, r.values]));
}
