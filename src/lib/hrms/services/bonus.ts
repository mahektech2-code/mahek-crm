import "server-only";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsBonusAwards, hrmsBonusCycles, hrmsExits, type HrmsBonusCycle } from "@/db/schema";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import { has, type HrmsContext } from "../access";
import { attendanceFactor, bonusAmount, cycleStepRefusal, eligibility, serviceShare, windowMonths, type CycleStatus, type CycleStep } from "../engines/bonus";
import { pointKind } from "../engines/performance";
import { hrmsAudit, hrmsId, nextSeries, today, inTx } from "../server";
import { countsFor } from "../screens/pay";
import { daysIn } from "../time";

/* ---------------------------------------------------------------------------
 * THE DIWALI BONUS (HRMS PRD §9): build a cycle, let management select who is
 * in it, the Owner approves, accounts pays. The rules — who is eligible, the
 * amount, who may take which step — are `engines/bonus.ts`; this wires them to
 * the people and their attendance. Statutory bonus is not here.
 * ------------------------------------------------------------------------- */

const NEEDS = {
  hr: "The bonus list is HR’s: it needs the HR power",
  owner: "The Owner approves a bonus cycle: it needs the “Approve payroll” power",
  pay: "Accounts pays a bonus cycle: it needs the “Pay salaries” power",
};
const stamp = () => new Date();

/** One audit code per step, spelled out: the audit log's wording test reads them. */
const AUDIT: Record<CycleStep, string> = {
  build: "hrms.bonus.build",
  select: "hrms.bonus.select",
  submit: "hrms.bonus.submit",
  approve: "hrms.bonus.approve",
  sendBack: "hrms.bonus.sendBack",
  pay: "hrms.bonus.pay",
};
const note = (ctx: HrmsContext, c: HrmsBonusCycle, act: string, text = "") => [...c.history, { at: stamp().toISOString(), by: ctx.user.name, act, note: text }];

const holdsFor = (ctx: HrmsContext, step: CycleStep): string | null => {
  if (step === "build" || step === "select" || step === "submit") return has(ctx, "hr") ? null : NEEDS.hr;
  if (step === "approve" || step === "sendBack") return has(ctx, "payApprove") ? null : NEEDS.owner;
  return has(ctx, "pay") ? null : NEEDS.pay;
};

export async function cycleById(id: string) {
  const [c] = await db.select().from(hrmsBonusCycles).where(eq(hrmsBonusCycles.id, id));
  return c;
}
export const cyclesNewestFirst = () => db.select().from(hrmsBonusCycles).orderBy(desc(hrmsBonusCycles.year));
export const awardsOf = (cycleId: string) => db.select().from(hrmsBonusAwards).where(eq(hrmsBonusAwards.cycleId, cycleId)).orderBy(asc(hrmsBonusAwards.createdAt));

function refusal(ctx: HrmsContext, c: HrmsBonusCycle | undefined, step: CycleStep): Result | null {
  if (!c) return err("That bonus cycle no longer exists.", "not_found");
  const power = holdsFor(ctx, step);
  if (power) return err(power, "not_permitted");
  const why = cycleStepRefusal({ status: c.status as CycleStatus, preparedById: c.preparedById, approvedById: c.approvedById }, step, ctx.user.id);
  return why ? err(why, "not_permitted") : null;
}

/** What each employee's list line says: months of service, their gross, the share, and the attendance factor. */
async function figuresFor(diwali: string) {
  const people = await db
    .select({ id: employees.id, name: employees.name, office: employees.officeName, joined: employees.dateOfJoining, salary: employees.netSalaryPaise, dept: employees.department, status: employees.status, left: employees.dateOfLeaving })
    .from(employees);
  const open = await db.select({ employeeId: hrmsExits.employeeId, lastDay: hrmsExits.lastDay }).from(hrmsExits).where(eq(hrmsExits.status, "Notice"));
  const exitDay = new Map(open.map((e) => [e.employeeId, e.lastDay]));
  const kept: { p: (typeof people)[number]; months: number }[] = [];
  const left = { sales: 0, ended: 0, leaving: 0, young: 0, noSalary: 0 };
  for (const p of people) {
    const leavingOn = [p.left, exitDay.get(p.id) ?? null].filter((x): x is string => !!x).sort()[0] ?? null;
    const e = eligibility({ joined: p.joined, diwali, sales: pointKind(p.dept) === "Sales", active: p.status === "active", leavingOn });
    if (!e.eligible) {
      if (p.status !== "active") left.ended += 1;
      else if (/Sales/.test(e.reason)) left.sales += 1;
      else if (/before Diwali/.test(e.reason)) left.leaving += 1;
      else left.young += 1;
      continue;
    }
    if (!p.salary) {
      left.noSalary += 1;
      continue;
    }
    kept.push({ p, months: e.months });
  }
  /* Attendance over the months of service in the window, as payroll counted them. */
  const pairs = kept.flatMap(({ p, months }) => windowMonths(diwali, Math.min(months, 12), p.joined).map((month) => ({ employeeId: p.id, office: p.office ?? null, month })));
  const counts = pairs.length ? await countsFor(pairs) : new Map();
  return {
    left,
    rows: kept.map(({ p, months }) => {
      const win = windowMonths(diwali, Math.min(months, 12), p.joined).map((month) => {
        const c = counts.get(`${p.id}|${month}`);
        const first = p.joined && p.joined.slice(0, 7) === month ? Number(p.joined.slice(8, 10)) : 1;
        const days = daysIn(month) - first + 1;
        const paidDays = c ? c.fullDays + c.halfDays / 2 + c.officialHolidays + c.paidLeave - c.holidaysInsideLeave : 0;
        return { paidDays, days };
      });
      return { employeeId: p.id, name: p.name, months, salaryPaise: p.salary as number, factorPct: attendanceFactor(win) };
    }),
  };
}

/** The wording of who was left out, for the message HR reads after building. */
function leftOut(l: { sales: number; ended: number; leaving: number; young: number; noSalary: number }): string {
  const bits = [l.sales && `${l.sales} sales`, l.young && `${l.young} under a month`, l.leaving && `${l.leaving} leaving before Diwali`, l.noSalary && `${l.noSalary} with no salary on record`].filter(Boolean);
  return bits.length ? ` Left out: ${bits.join(", ")}.` : "";
}

/* ------------------------------------------------------------------ acts */

export async function buildCycle(ctx: HrmsContext, x: { year: number; diwali: string }): Promise<Result> {
  const power = holdsFor(ctx, "build");
  if (power) return err(power, "not_permitted");
  if (!Number.isInteger(x.year) || x.year < 2000 || x.year > 2100) return fieldErr("year", "Enter the festival year");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(x.diwali)) return fieldErr("diwali", "Enter Diwali’s date");
  if (x.diwali.slice(0, 4) !== String(x.year)) return fieldErr("diwali", "Diwali falls in the year you chose");
  const [dupe] = await db.select({ id: hrmsBonusCycles.id }).from(hrmsBonusCycles).where(eq(hrmsBonusCycles.year, x.year));
  if (dupe) return fieldErr("year", `There is already a Diwali bonus for ${x.year}.`);
  const f = await figuresFor(x.diwali);
  if (!f.rows.length) return err(`Nobody is eligible for Diwali on ${x.diwali}.${leftOut(f.left)}`, "rule_violation");
  const id = hrmsId("hbon");
  const box = { no: "" };
  const res = await inTx(async (tx) => {
    box.no = `BON-${String(await nextSeries(tx, "bonus")).padStart(4, "0")}`;
    await tx.insert(hrmsBonusCycles).values({ id, cycleNo: box.no, year: x.year, diwaliDate: x.diwali, preparedById: ctx.user.id, preparedByName: ctx.user.name, history: [{ at: stamp().toISOString(), by: ctx.user.name, act: "Built", note: `${f.rows.length} eligible` }] });
    await tx.insert(hrmsBonusAwards).values(
      f.rows.map((r) => ({ id: hrmsId("hbaw"), cycleId: id, employeeId: r.employeeId, serviceMonths: r.months, salaryPaise: r.salaryPaise, sharePct: serviceShare(r.months), factorPct: r.factorPct, amountPaise: bonusAmount({ salaryPaise: r.salaryPaise, months: r.months, factorPct: r.factorPct }) })),
    );
    return ok({ id });
  });
  if (!res.ok) return res;
  await hrmsAudit(ctx, "hrms.bonus.build", "hrms_bonus_cycles", id, null, { year: x.year, diwali: x.diwali, eligible: f.rows.length });
  return okVoid(`${box.no} · ${f.rows.length} people are eligible. Choose who management selects.${leftOut(f.left)}`);
}

/** Works the list out again from today's attendance and records — only while it is still a draft. */
export async function recalculateCycle(ctx: HrmsContext, id: string): Promise<Result> {
  const c = await cycleById(id);
  const why = refusal(ctx, c, "select");
  if (why) return why;
  const f = await figuresFor(c!.diwaliDate);
  const have = await awardsOf(id);
  const by = new Map(f.rows.map((r) => [r.employeeId, r]));
  let moved = 0;
  for (const a of have) {
    const r = by.get(a.employeeId);
    if (!r) continue;
    const factor = a.factorOverridePct ?? r.factorPct;
    const amount = bonusAmount({ salaryPaise: r.salaryPaise, months: r.months, factorPct: factor });
    if (amount !== a.amountPaise || r.factorPct !== a.factorPct || r.salaryPaise !== a.salaryPaise) moved += 1;
    await db.update(hrmsBonusAwards).set({ serviceMonths: r.months, salaryPaise: r.salaryPaise, sharePct: serviceShare(r.months), factorPct: r.factorPct, amountPaise: amount }).where(eq(hrmsBonusAwards.id, a.id));
  }
  await db.update(hrmsBonusCycles).set({ history: note(ctx, c!, "Recalculated", `${moved} changed`), updatedAt: stamp() }).where(eq(hrmsBonusCycles.id, id));
  await hrmsAudit(ctx, "hrms.bonus.recalculate", "hrms_bonus_cycles", id, null, { moved });
  return okVoid(moved ? `${moved} line${moved === 1 ? "" : "s"} changed` : "Nothing has changed since it was built");
}

export async function selectAwards(ctx: HrmsContext, awardIds: string[], selected: boolean): Promise<Result> {
  if (!awardIds.length) return err("Pick who to select.");
  const rows = await db.select().from(hrmsBonusAwards).where(inArray(hrmsBonusAwards.id, awardIds));
  const cycles = new Set(rows.map((r) => r.cycleId));
  if (cycles.size !== 1) return err("Select within one cycle at a time.");
  const c = await cycleById([...cycles][0]);
  const why = refusal(ctx, c, "select");
  if (why) return why;
  await db.update(hrmsBonusAwards).set({ selected }).where(inArray(hrmsBonusAwards.id, rows.map((r) => r.id)));
  await hrmsAudit(ctx, selected ? "hrms.bonus.select" : "hrms.bonus.unselect", "hrms_bonus_cycles", c!.id, null, { count: rows.length });
  return okVoid(`${rows.length} ${selected ? "selected" : "taken off the list"}`);
}

export async function overrideFactor(ctx: HrmsContext, awardId: string, x: { pct: string; reason: string }): Promise<Result> {
  const [a] = await db.select().from(hrmsBonusAwards).where(eq(hrmsBonusAwards.id, awardId));
  if (!a) return err("That line no longer exists.", "not_found");
  const c = await cycleById(a.cycleId);
  const why = refusal(ctx, c, "select");
  if (why) return why;
  const blank = !x.pct.trim();
  const pct = blank ? null : Number(x.pct);
  if (!blank && (!Number.isFinite(pct!) || pct! < 0 || pct! > 100)) return fieldErr("pct", "A percentage between 0 and 100");
  if (!blank && !x.reason.trim()) return fieldErr("reason", "Say why the factor is not what attendance gave");
  const factor = pct ?? a.factorPct;
  await db
    .update(hrmsBonusAwards)
    .set({ factorOverridePct: pct, overrideReason: blank ? null : x.reason.trim(), amountPaise: bonusAmount({ salaryPaise: a.salaryPaise, months: a.serviceMonths, factorPct: factor }) })
    .where(eq(hrmsBonusAwards.id, awardId));
  await hrmsAudit(ctx, "hrms.bonus.override", "hrms_bonus_awards", awardId, { factor: a.factorOverridePct ?? a.factorPct }, { factor, reason: x.reason.trim() || null });
  return okVoid(blank ? "Back to what attendance gave" : `Factor set to ${pct}%`);
}

async function moveCycle(ctx: HrmsContext, id: string, step: CycleStep, to: CycleStatus, act: string, set: Partial<typeof hrmsBonusCycles.$inferInsert>, text = ""): Promise<Result> {
  const c = await cycleById(id);
  const why = refusal(ctx, c, step);
  if (why) return why;
  const done = await db
    .update(hrmsBonusCycles)
    .set({ status: to, ...set, history: note(ctx, c!, act, text), updatedAt: stamp() })
    .where(and(eq(hrmsBonusCycles.id, id), eq(hrmsBonusCycles.status, c!.status)))
    .returning({ id: hrmsBonusCycles.id });
  if (!done.length) return err("Someone else changed this at the same time. Reload and try again.");
  await hrmsAudit(ctx, AUDIT[step], "hrms_bonus_cycles", id, { status: c!.status }, { status: to, note: text || null });
  return okVoid(`${c!.cycleNo} ${act.toLowerCase()}`);
}

export async function submitCycle(ctx: HrmsContext, id: string): Promise<Result> {
  const c = await cycleById(id);
  const why = refusal(ctx, c, "submit");
  if (why) return why;
  const chosen = (await awardsOf(id)).filter((a) => a.selected);
  if (!chosen.length) return err("Select at least one person before sending it for approval.", "rule_violation");
  return moveCycle(ctx, id, "submit", "awaiting_owner", "Sent for approval", {}, `${chosen.length} selected`);
}
export const approveCycle = (ctx: HrmsContext, id: string) => moveCycle(ctx, id, "approve", "approved", "Approved", { approvedById: ctx.user.id, approvedByName: ctx.user.name, approvedAt: stamp() });
export async function sendBackCycle(ctx: HrmsContext, id: string, text: string): Promise<Result> {
  if (!text.trim()) return fieldErr("note", "Say what to change");
  return moveCycle(ctx, id, "sendBack", "draft", "Sent back", { approvedById: null, approvedByName: null, approvedAt: null }, text.trim());
}
export async function payCycle(ctx: HrmsContext, id: string, x: { utr: string; paidOn: string }): Promise<Result> {
  if (!x.utr.trim()) return fieldErr("utr", "Enter the payment UTR number");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(x.paidOn)) return fieldErr("paidOn", "Enter a valid payment date");
  if (x.paidOn > today()) return fieldErr("paidOn", "The payment date can’t be in the future");
  return moveCycle(ctx, id, "pay", "paid", "Paid", { paidById: ctx.user.id, paidByName: ctx.user.name, paidOn: x.paidOn, utr: x.utr.trim() }, `UTR ${x.utr.trim()}`);
}

export const cycleTotal = (awards: { selected: boolean; amountPaise: number }[]) => awards.filter((a) => a.selected).reduce((s, a) => s + a.amountPaise, 0);
