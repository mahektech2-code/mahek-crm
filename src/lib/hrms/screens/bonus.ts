import "server-only";
import { desc, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsBonusAwards, hrmsBonusCycles, type HrmsBonusAward, type HrmsBonusCycle } from "@/db/schema";
import { inr, type ActionSpec, type FormSpec, type ListRow, type RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { text, today, type HrmsScreenModule, type Values } from "../server";
import { cycleStepRefusal, type CycleStatus, type CycleStep } from "../engines/bonus";
import { approveCycle, buildCycle, cycleTotal, cyclesNewestFirst, overrideFactor, payCycle, recalculateCycle, selectAwards, sendBackCycle, submitCycle } from "../services/bonus";
import { fdShort } from "../time";

/* ---------------------------------------------------------------------------
 * THE DIWALI BONUS (HRMS PRD §9), as HR sees it: the cycles — build one, send
 * it for approval, approve, pay — and the awards inside, where management
 * selects who is in and HR may set an attendance factor with a reason. The
 * acts and their rules are `services/bonus.ts`; these screens only draw them.
 * ------------------------------------------------------------------------- */

const money = (p: number) => inr(p) || "₹0";
const WORD: Record<CycleStatus, string> = { draft: "Draft", awaiting_owner: "With the Owner", approved: "Approved, to pay", paid: "Paid" };
const HR = "The bonus list is HR’s: it needs the HR power";

function cycleForm(): FormSpec {
  const year = Number(today().slice(0, 4));
  return {
    screen: "bonusCycles",
    id: "new",
    title: "Open a Diwali bonus",
    sub: "Lists everyone the scheme can include on Diwali’s date: not sales staff, not leavers, at least a month’s service. Management then selects who gets it.",
    submit: "Build the list",
    header: [
      { k: "year", l: "Festival year", t: "text", req: true },
      { k: "diwali", l: "Diwali’s date", t: "date", req: true, hint: "Service and attendance are counted up to this day." },
    ],
    init: { year: String(year), diwali: "" },
  };
}

function cycleActions(ctx: HrmsContext, c: HrmsBonusCycle, selected: number): ActionSpec[] {
  const people = { status: c.status as CycleStatus, preparedById: c.preparedById, approvedById: c.approvedById };
  const holds = (step: CycleStep): string | null => {
    const power = step === "build" || step === "select" || step === "submit" ? has(ctx, "hr") : step === "approve" || step === "sendBack" ? has(ctx, "payApprove") : has(ctx, "pay");
    if (!power) return step === "approve" || step === "sendBack" ? "The Owner approves: it needs the “Approve payroll” power" : step === "pay" ? "Accounts pays: it needs the “Pay salaries” power" : HR;
    return cycleStepRefusal(people, step, ctx.user.id);
  };
  const mk = (step: CycleStep, a: ActionSpec): ActionSpec => ({ ...a, why: holds(step) ?? undefined });
  const s = c.status as CycleStatus;
  const out: ActionSpec[] = [];
  if (s === "draft") {
    out.push(mk("submit", { id: "submit", l: "Send for approval", primary: true, confirm: selected ? `Send ${selected} people for approval? The list is fixed once it is with the Owner.` : "Nobody is selected yet" }));
    out.push(mk("select", { id: "recalculate", l: "Recalculate", confirm: "Work the list out again from today’s attendance? Your selections and overrides stay." }));
  }
  if (s === "awaiting_owner") {
    out.push(mk("approve", { id: "approve", l: "Approve", primary: true, confirm: `Approve ${c.cycleNo}? Accounts then pays it.` }));
    out.push(mk("sendBack", { id: "sendBack", l: "Send back", prompt: { title: "Send back to HR", submit: "Send back", fields: [{ k: "note", l: "What to change", t: "area", req: true }] } }));
  }
  if (s === "approved")
    out.push(mk("pay", { id: "pay", l: "Mark paid", primary: true, prompt: { title: "Pay the bonus", sub: "One payment reference and date for the whole cycle.", submit: "Mark paid", fields: [{ k: "utr", l: "UTR / reference", t: "text", req: true }, { k: "paidOn", l: "Paid on", t: "date", req: true }], init: { paidOn: today() } } }));
  return out;
}

export const bonusCycles: HrmsScreenModule = {
  key: "bonusCycles",
  async load(ctx) {
    const cycles = await cyclesNewestFirst();
    const awards = cycles.length ? await db.select().from(hrmsBonusAwards).where(inArray(hrmsBonusAwards.cycleId, cycles.map((c) => c.id))) : [];
    const rows: ListRow[] = cycles.map((c) => {
      const mine = awards.filter((a) => a.cycleId === c.id);
      const chosen = mine.filter((a) => a.selected);
      const total = cycleTotal(mine);
      const fields: RowField[] = [
        { l: "Diwali", v: fdShort(c.diwaliDate) },
        { l: "On the list", v: String(mine.length) },
        { l: "Selected", v: String(chosen.length) },
        { l: "Total to pay", v: money(total) },
        { l: "Prepared by", v: c.preparedByName },
        { l: "Approved by", v: c.approvedByName ?? "" },
        { l: "Paid", v: c.paidOn ? `${fdShort(c.paidOn)} · ${c.paidByName ?? ""} · UTR ${c.utr ?? ""}` : "" },
        { l: "History", v: c.history.map((h) => `${h.by}: ${h.act}${h.note ? ` — ${h.note}` : ""}`).join("\n"), der: true },
      ].filter((f) => f.v !== "");
      return { id: c.id, v: { no: c.cycleNo, year: c.year, diwali: c.diwaliDate, selected: chosen.length, total, status: WORD[c.status as CycleStatus] }, flags: [], title: `${c.cycleNo} · Diwali ${c.year}`, header: `${WORD[c.status as CycleStatus]} · ${chosen.length} selected · ${money(total)}`, fields, actions: cycleActions(ctx, c, chosen.length) };
    });
    return {
      spec: {
        screen: "bonusCycles",
        cols: [
          { k: "no", l: "Cycle", t: "b" },
          { k: "year", l: "Year", t: "t" },
          { k: "diwali", l: "Diwali", t: "d" },
          { k: "selected", l: "Selected", t: "n" },
          { k: "total", l: "Total", t: "m" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        sortDefault: ["year", -1],
        newForm: has(ctx, "hr") ? cycleForm() : undefined,
        newLabel: "Open a Diwali bonus",
        noDataLine: "No Diwali bonus has been opened. This is the company’s discretionary scheme — statutory bonus is separate and not part of it.",
      },
      rows,
    };
  },
  forms: {
    async new(ctx, h: Values) {
      return buildCycle(ctx, { year: Number(text(h.year)), diwali: text(h.diwali) ?? "" });
    },
  },
  actions: {
    async submit(ctx, id) {
      return submitCycle(ctx, id);
    },
    async recalculate(ctx, id) {
      return recalculateCycle(ctx, id);
    },
    async approve(ctx, id) {
      return approveCycle(ctx, id);
    },
    async sendBack(ctx, id, v: Values) {
      return sendBackCycle(ctx, id, text(v.note) ?? "");
    },
    async pay(ctx, id, v: Values) {
      return payCycle(ctx, id, { utr: text(v.utr) ?? "", paidOn: text(v.paidOn) ?? "" });
    },
  },
};

/* ---------------------------------------------------------------- awards */

function awardActions(ctx: HrmsContext, c: HrmsBonusCycle, a: HrmsBonusAward): ActionSpec[] {
  if (c.status !== "draft") return [];
  const why = has(ctx, "hr") ? undefined : HR;
  return [
    { id: a.selected ? "unselect" : "select", l: a.selected ? "Take off the list" : "Select", primary: !a.selected, why },
    {
      id: "override",
      l: "Set the attendance factor",
      why,
      prompt: {
        title: "Attendance factor",
        sub: `Attendance gave ${a.factorPct}%. Set another only with a reason; blank puts it back.`,
        submit: "Save",
        fields: [{ k: "pct", l: "Factor (%)", t: "text" }, { k: "reason", l: "Why", t: "area" }],
        init: { pct: a.factorOverridePct != null ? String(a.factorOverridePct) : "", reason: a.overrideReason ?? "" },
      },
    },
  ];
}

export const bonusAwards: HrmsScreenModule = {
  key: "bonusAwards",
  async load(ctx) {
    const cycles = await cyclesNewestFirst();
    const byCycle = new Map(cycles.map((c) => [c.id, c]));
    const awards = cycles.length ? await db.select().from(hrmsBonusAwards).where(inArray(hrmsBonusAwards.cycleId, cycles.map((c) => c.id))).orderBy(desc(hrmsBonusAwards.createdAt)) : [];
    const people = awards.length ? await db.select({ id: employees.id, name: employees.name, office: employees.officeName, code: employees.employeeCode }).from(employees).where(inArray(employees.id, awards.map((a) => a.employeeId))) : [];
    const who = new Map(people.map((p) => [p.id, p]));
    const rows: ListRow[] = awards.map((a) => {
      const c = byCycle.get(a.cycleId)!;
      const p = who.get(a.employeeId);
      const factor = a.factorOverridePct ?? a.factorPct;
      const fields: RowField[] = [
        { l: "Cycle", v: `${c.cycleNo} · Diwali ${c.year}` },
        { l: "One month’s gross", v: money(a.salaryPaise) },
        { l: "Service", v: `${a.serviceMonths} months → ${a.sharePct}% of a year` },
        { l: "Attendance factor", v: a.factorOverridePct != null ? `${a.factorOverridePct}% (set by HR; attendance gave ${a.factorPct}%)` : `${a.factorPct}%` },
        { l: "Why it was set", v: a.overrideReason ?? "" },
        { l: "Bonus", v: `${money(a.amountPaise)} = ${money(a.salaryPaise)} × ${a.sharePct}% × ${factor}%`, der: true },
        { l: "Selected", v: a.selected ? "Yes" : "No" },
      ].filter((f) => f.v !== "");
      return { id: a.id, v: { name: p?.name ?? "", office: p?.office ?? "", cycle: c.cycleNo, months: a.serviceMonths, factor, amount: a.amountPaise, selected: a.selected ? "Yes" : "No", status: WORD[c.status as CycleStatus] }, flags: a.selected ? [] : ["notSelected"], title: `${p?.name ?? ""} · ${c.cycleNo}`, header: `${a.selected ? "Selected" : "Not selected"} · ${money(a.amountPaise)}`, fields, actions: awardActions(ctx, c, a) };
    });
    return {
      spec: {
        screen: "bonusAwards",
        cols: [
          { k: "name", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "cycle", l: "Cycle", t: "t" },
          { k: "months", l: "Months", t: "n" },
          { k: "factor", l: "Attendance %", t: "n" },
          { k: "amount", l: "Bonus", t: "m" },
          { k: "selected", l: "Selected", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        chips: "cycle",
        sortDefault: ["name", 1],
        noDataLine: "Open a Diwali bonus on Cycles first; everyone the scheme can include appears here for management to select.",
      },
      rows,
    };
  },
  actions: {
    async select(ctx, id) {
      return selectAwards(ctx, [id], true);
    },
    async unselect(ctx, id) {
      return selectAwards(ctx, [id], false);
    },
    async override(ctx, id, v: Values) {
      return overrideFactor(ctx, id, { pct: v.pct ?? "", reason: v.reason ?? "" });
    },
  },
  bulk: {
    async select(ctx, ids) {
      return selectAwards(ctx, ids, true);
    },
    async unselect(ctx, ids) {
      return selectAwards(ctx, ids, false);
    },
  },
};
