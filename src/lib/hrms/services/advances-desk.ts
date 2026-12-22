import "server-only";
import { and, desc, eq, inArray, gt } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsAdvanceRequests, hrmsAdvances, hrmsExits, hrmsSalaries, users, type HrmsAdvanceRequest } from "@/db/schema";
import { calendarDate } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { fd, inr, type ActionSpec, type FormSpec } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { today } from "../server";
import { monLabel, monthName, monthOf } from "../time";
import { allPeople, byId } from "./people";
import { cashHeldBy, type CashHeld } from "./erp-cash";
import { emiPlans } from "./advances-emi";
import { advanceOpen, bandIndex, capMultiple, emiFor, monthlyRecovery, monthsOfService, tierBands, type EmiPlan, type TierBand } from "../engines/advance";
import { advanceTotals } from "../screens/pay";
import { payDateOf } from "../engines/payroll";
import { payrollSetup, runDefaults } from "./payroll-runs";
import { advanceRequestActions, importOldForm, monthsAhead, sanctioned } from "../screens/advance-requests";

/* ---------------------------------------------------------------------------
 * THE SALARY ADVANCES DESK (Dec 2026 canvas, "Advances"). One read for the
 * HR / management / accounts desk: the four figures, the queue of requests,
 * the request opened with everything its cap calculator needs, and the
 * person's ledger — every advance, every salary deduction, every EMI change
 * and pause, with who, why and from when. The balance is derived exactly as
 * `advanceTotals` derives it, so the ledger's last line and the Advances
 * list's outstanding are the same number.
 * ------------------------------------------------------------------------- */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");

export type DeskFigures = {
  /** The salary month whose run the EMIs below go in. */
  month: string;
  /** "7 Jan" when there is one payroll cycle; else the month's runs. */
  runLabel: string;
  outstandingPaise: number;
  owingPeople: number;
  emiPaise: number;
  emiCount: number;
  paused: number;
  aboveCap: number;
  aboveCapNames: string[];
  pausedNames: string[];
};

export type QueueItem = { id: string; reqNo: string; name: string; amountPaise: number; status: string; appliedOn: string; onMe: boolean };

export type LedgerRow = { key: string; date: string; entry: string; sub?: string; badge?: "Paused"; amountPaise: number | null; balancePaise: number };

export type DeskStage = { label: string; state: "done" | "now" | "later"; you: boolean };

export type OpenRequest = {
  r: Pick<HrmsAdvanceRequest, "id" | "reqNo" | "appliedOn" | "status" | "amountPaise" | "sanctionedPaise" | "months" | "reason" | "emiPaise" | "firstMonth" | "authorisedOn" | "remark">;
  person: { id: string; name: string; first: string; code: string; office: string | null };
  monthlyPaise: number | null;
  months: number | null;
  band: number;
  /** What earlier advances still owe, and other requests still waiting: the cap covers both. */
  owedPaise: number;
  pendingOtherPaise: number;
  suggestedEmiPaise: number;
  firstMonthOpts: { v: string; l: string }[];
  emiNow: { emiPaise: number; paused: boolean; untilMonth: string | null } | null;
  stages: DeskStage[];
  /** HR may work the calculator into a verification: the request waits on HR and is not their own. */
  canVerify: boolean;
  verifyWhy?: string;
  authorisedBy: string | null;
  actions: ActionSpec[];
  ledger: LedgerRow[];
  emiAction: ActionSpec | null;
  /** Open ERP cash advances they hold — company cash to account for, never part of the salary-advance cap. */
  cashHeld: CashHeld[];
};

export type AdvanceDeskData = {
  figures: DeskFigures;
  queue: QueueItem[];
  open: OpenRequest | null;
  bands: TierBand[];
  importForm: FormSpec | null;
};

async function namesOf(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

const onDesk = (ctx: HrmsContext, status: string) => (status === "Requested" && has(ctx, "hr")) || (status === "Verified" && has(ctx, "payApprove")) || (status === "Approved" && has(ctx, "pay"));

function stagesOf(ctx: HrmsContext, status: string): DeskStage[] {
  const at = { Requested: 1, Verified: 2, Approved: 3, Paid: 4 }[status] ?? 0;
  const closed = !advanceOpen(status);
  return [
    { label: "Request", state: "done", you: false },
    { label: "HR verify", state: at > 1 ? "done" : at === 1 && !closed ? "now" : "later", you: has(ctx, "hr") },
    { label: "Management", state: at > 2 ? "done" : at === 2 ? "now" : "later", you: has(ctx, "payApprove") },
    { label: "Accounts pays", state: at > 3 ? "done" : at === 3 ? "now" : "later", you: has(ctx, "pay") },
  ];
}

function emiActionFor(ctx: HrmsContext, personId: string, name: string, owed: number, now: EmiPlan | null): ActionSpec | null {
  if (owed <= 0) return null;
  const from = monthOf(today());
  const opts = monthsAhead(from, 12).map((m) => `${monLabel(m)} salary · ${m}`);
  return {
    id: "emi",
    l: "Change EMI",
    why: !has(ctx, "payApprove") ? "Changing an EMI needs management (“Approve payroll”)" : personId === ctx.employee?.id ? "Your own EMI is changed by someone else" : undefined,
    prompt: {
      title: `Change ${name}’s EMI`,
      sub: `${money(owed)} still to recover.${now ? (now.paused ? " The EMI is paused now." : ` ${money(now.emiPaise)} a month now.`) : " No EMI is set: each salary recovers the whole balance."} Every change is kept on the ledger with who, why and from when.`,
      submit: "Save",
      init: { mode: "Change the EMI", emi: now && !now.paused ? String(now.emiPaise / 100) : "", from: opts[0], until: opts[0], reason: "" },
      fields: [
        { k: "mode", l: "Change", t: "select", req: true, opts: ["Change the EMI", "Pause"] },
        { k: "emi", l: "New monthly EMI (₹)", t: "num", min: 0, when: { k: "mode", eq: "Change the EMI" } },
        { k: "from", l: "From", t: "select", req: true, opts },
        { k: "until", l: "Paused until (last salary month)", t: "select", opts, when: { k: "mode", eq: "Pause" } },
        { k: "reason", l: "Why", t: "area", req: true },
      ],
    },
  };
}

/** One person's advances ledger, oldest first, with the running balance. */
export async function advanceLedger(employeeId: string, plans: EmiPlan[]): Promise<LedgerRow[]> {
  const [adv, sal, ex, emiRows] = await Promise.all([
    db.select().from(hrmsAdvances).where(eq(hrmsAdvances.employeeId, employeeId)),
    db
      .select({ id: hrmsSalaries.id, month: hrmsSalaries.month, date: hrmsSalaries.salaryDate, amount: hrmsSalaries.advanceDeductionPaise })
      .from(hrmsSalaries)
      .where(and(eq(hrmsSalaries.employeeId, employeeId), gt(hrmsSalaries.advanceDeductionPaise, 0))),
    db
      .select({ id: hrmsExits.id, paidOn: hrmsExits.paidOn, settledAt: hrmsExits.settledAt, amount: hrmsExits.advanceRecoveredPaise })
      .from(hrmsExits)
      .where(and(eq(hrmsExits.employeeId, employeeId), eq(hrmsExits.status, "Settled"), gt(hrmsExits.advanceRecoveredPaise, 0))),
    import("./advances-emi").then((m) => m.emiRowsOf(employeeId)),
  ]);
  const names = await namesOf(emiRows.map((r) => r.createdById));
  type Ev = Omit<LedgerRow, "balancePaise"> & { order: number };
  const ev: Ev[] = [];
  for (const a of adv)
    ev.push(
      a.kind === "opening"
        ? { key: a.id, date: a.date, entry: "Opening balance", sub: "migrated from the old register", amountPaise: a.amountPaise, order: 0 }
        : { key: a.id, date: a.date, entry: "Disbursed", sub: a.remark ?? undefined, amountPaise: a.amountPaise, order: 1 },
    );
  for (const s of sal) {
    const plan = emiFor(plans, s.month);
    ev.push({ key: s.id, date: s.date, entry: plan && !plan.paused && plan.emiPaise === s.amount ? "EMI" : "Recovered from salary", sub: `${monLabel(s.month)} salary`, amountPaise: -s.amount, order: 2 });
  }
  for (const x of ex) ev.push({ key: x.id, date: x.paidOn ?? calendarDate(x.settledAt ?? new Date()), entry: "Recovered in full and final", amountPaise: -x.amount, order: 2 });
  for (const p of emiRows) {
    const by = names.get(p.createdById ?? "") ?? "";
    const date = calendarDate(p.createdAt);
    if (p.paused)
      ev.push({ key: p.id, date, entry: "EMI paused", badge: "Paused", sub: `${by} · ${p.reason} · ${monLabel(p.fromMonth)}${p.untilMonth && p.untilMonth !== p.fromMonth ? ` to ${monLabel(p.untilMonth)}` : ""} salary`, amountPaise: 0, order: 3 });
    else if (p.requestId) ev.push({ key: p.id, date, entry: `EMI set at ${money(p.emiPaise)}`, sub: `from the ${monLabel(p.fromMonth)} salary`, amountPaise: null, order: 3 });
    else ev.push({ key: p.id, date, entry: `EMI ${money(p.emiPaise)}`, sub: `${by} · ${p.reason} · from the ${monLabel(p.fromMonth)} salary`, amountPaise: null, order: 3 });
  }
  ev.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);
  let bal = 0;
  return ev.map((e) => {
    bal += e.amountPaise ?? 0;
    return { key: e.key, date: e.date, entry: e.entry, sub: e.sub, badge: e.badge, amountPaise: e.amountPaise, balancePaise: bal };
  });
}

export async function advanceDesk(ctx: HrmsContext, sp: Record<string, string | undefined>): Promise<AdvanceDeskData> {
  const t = today();
  const month = monthOf(t);
  const [cfg, people, totals, plans, requests, monthSalaries, setup] = await Promise.all([
    getConfig(),
    allPeople(),
    advanceTotals(),
    emiPlans(),
    db.select().from(hrmsAdvanceRequests).orderBy(desc(hrmsAdvanceRequests.appliedOn), desc(hrmsAdvanceRequests.createdAt)),
    db.select({ emp: hrmsSalaries.employeeId, amount: hrmsSalaries.advanceDeductionPaise }).from(hrmsSalaries).where(eq(hrmsSalaries.month, month)),
    payrollSetup(),
  ]);
  const pb = byId(people);
  const tiers = cfg["hrms.advance.capTiers"];
  const bands = tierBands(tiers);
  const owedOf = (id: string) => Math.max(0, (totals.given.get(id) ?? 0) - (totals.deducted.get(id) ?? 0));
  const owing = [...totals.given.keys()].filter((id) => owedOf(id) > 0);
  const pay = owing.length || sp.req
    ? await db
        .select({ id: employees.id, joined: employees.dateOfJoining, net: employees.netSalaryPaise, conv: employees.conveyancePaise, other: employees.otherSalaryPaise })
        .from(employees)
        .where(inArray(employees.id, [...new Set([...owing, ...requests.map((r) => r.employeeId)])]))
    : [];
  const payOf = new Map(pay.map((e) => [e.id, { joined: e.joined, monthly: e.net == null ? null : e.net + (e.conv ?? 0) + (e.other ?? 0) }]));
  const salaryDone = new Map(monthSalaries.map((s) => [s.emp, s.amount]));

  /* -------------------------------------------------------------- figures */
  /* What the month's payroll run will recover is the run's OWN default
     (`runDefaults`), so this figure and the run cannot disagree. */
  const defaults = await runDefaults(owing, month);
  const runLabel = setup.cycles.length === 1 ? fd(payDateOf(setup.cycles[0], month)) : `${monthName(month)} salary`;
  const f: DeskFigures = { month, runLabel, outstandingPaise: 0, owingPeople: 0, emiPaise: 0, emiCount: 0, paused: 0, aboveCap: 0, aboveCapNames: [], pausedNames: [] };
  for (const id of owing) {
    const owed = owedOf(id);
    const name = pb.get(id)?.name ?? "";
    f.outstandingPaise += owed;
    f.owingPeople += 1;
    const plan = emiFor(plans.get(id) ?? [], month);
    if (plan?.paused) {
      f.paused += 1;
      f.pausedNames.push(name);
    }
    const done = salaryDone.get(id);
    const ded = done != null ? done : (defaults.emi.get(id) ?? 0);
    if (ded > 0) {
      f.emiPaise += ded;
      f.emiCount += 1;
    }
    const p = payOf.get(id);
    if (p?.monthly) {
      const m = monthsOfService(p.joined, t);
      const cap = m == null ? 0 : Math.round(p.monthly * capMultiple(m, tiers));
      if (m != null && owed >= cap) {
        f.aboveCap += 1;
        f.aboveCapNames.push(name);
      }
    }
  }

  /* ---------------------------------------------------------------- queue */
  const openRows = requests.filter((r) => advanceOpen(r.status));
  const queue: QueueItem[] = openRows
    .map((r) => ({
      id: r.id,
      reqNo: r.reqNo,
      name: pb.get(r.employeeId)?.name ?? "",
      amountPaise: sanctioned(r),
      status: r.status,
      appliedOn: r.appliedOn,
      onMe: onDesk(ctx, r.status) && r.employeeId !== ctx.employee?.id,
    }))
    .sort((a, b) => Number(b.onMe) - Number(a.onMe) || a.appliedOn.localeCompare(b.appliedOn));
  const chosen = requests.find((r) => r.id === sp.req) ?? openRows.find((r) => r.id === queue[0]?.id) ?? null;

  /* ------------------------------------------------------- the opened one */
  let open: OpenRequest | null = null;
  if (chosen) {
    const p = pb.get(chosen.employeeId);
    const pp = payOf.get(chosen.employeeId);
    const months = pp ? monthsOfService(pp.joined, t) : null;
    const myPlans = plans.get(chosen.employeeId) ?? [];
    const now = emiFor(myPlans, month);
    const owed = owedOf(chosen.employeeId);
    const cashHeld = (await cashHeldBy([chosen.employeeId])).get(chosen.employeeId) ?? [];
    const pendingOther = requests.filter((r) => r.employeeId === chosen.employeeId && r.id !== chosen.id && advanceOpen(r.status)).reduce((a, r) => a + sanctioned(r), 0);
    const own = chosen.employeeId === ctx.employee?.id;
    const names = await namesOf([chosen.authorisedById]);
    const suggested = (now && !now.paused ? now.emiPaise : 0) + monthlyRecovery(sanctioned(chosen), chosen.months);
    const name = p?.name ?? "";
    open = {
      r: chosen,
      person: { id: chosen.employeeId, name, first: name.split(/\s+/)[0] ?? name, code: p?.code ?? "", office: p?.office ?? null },
      monthlyPaise: pp?.monthly ?? null,
      months,
      band: months == null ? 0 : bandIndex(months, bands),
      owedPaise: owed,
      pendingOtherPaise: pendingOther,
      suggestedEmiPaise: chosen.emiPaise ?? suggested,
      firstMonthOpts: monthsAhead(month, 4).map((m) => ({ v: `${monLabel(m)} salary · ${m}`, l: `${monthName(m)} salary` })),
      emiNow: now ? { emiPaise: now.emiPaise, paused: now.paused, untilMonth: now.untilMonth } : null,
      stages: stagesOf(ctx, chosen.status),
      canVerify: chosen.status === "Requested" && has(ctx, "hr") && !own,
      verifyWhy: chosen.status !== "Requested" ? undefined : !has(ctx, "hr") ? "HR verifies this request" : own ? "Your own request is verified by someone else" : undefined,
      authorisedBy: names.get(chosen.authorisedById ?? "") ?? null,
      actions: advanceRequestActions(ctx, chosen),
      ledger: await advanceLedger(chosen.employeeId, myPlans),
      emiAction: emiActionFor(ctx, chosen.employeeId, name.split(/\s+/)[0] ?? name, owed, now),
      cashHeld,
    };
  }

  return { figures: f, queue, open, bands, importForm: has(ctx, "advance") ? importOldForm() : null };
}
