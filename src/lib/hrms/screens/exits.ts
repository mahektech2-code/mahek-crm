import "server-only";
import { and, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsAdvanceRequests, hrmsAssetAssignments, hrmsExits, sessions, users, type HrmsExit } from "@/db/schema";
import { calendarDate } from "@/lib/business-date";
import { fdLong, inr, type ActionSpec, type FormSpec, type ListRow, type RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, inTx, nextSeries, okVoid, paise, refuse, rupeesField, stampLine, text, today, type HrmsScreenModule, type Values } from "../server";
import { allPeople, byId, isActive } from "../services/people";
import { cashHeldBy, cashTotal } from "../services/erp-cash";
import { advanceStanding } from "../services/advances";
import {
  CLEARANCE,
  EXIT_KINDS,
  advanceRecovered,
  damageLine,
  fnfTotals,
  noticeServed,
  regularPayMonth,
  settleBlockers,
  undertakingLeft,
  unservedNoticePaise,
  type Clearance,
  type DamageDecision,
  type FnfLine,
  type Undertaking,
} from "../engines/exit";
import { daysIn, monLabel, monthOf } from "../time";
import { personFrom, personOption } from "./attendance";
import { endEmploymentTx } from "./people";

/* ---------------------------------------------------------------------------
 * EXITS AND FULL AND FINAL (Dec 2026, PRD §14). People → Exits, the HR team's.
 *
 * HR records the notice, works through the clearance list and prepares the
 * statement; accounts (Pay salaries) pays it and settles — never the person
 * who prepared it. Company things are cleared from the asset register, not
 * ticked. Notice-period recovery and training cost are SHOWN on the
 * statement and never deducted: the PRD sends both for legal review first.
 * An experience letter is never held back for money owed; nothing here
 * touches one.
 *
 * Settling ends the employment the way Deactivate does, from the last day,
 * and what the statement recovered against advances is stored so the
 * advance balance stays derived (`advanceTotals`).
 *
 * THE CANVAS (Dec 2026, 0426): management (Approve payroll)
 * approves the statement between HR and accounts — never whoever prepared it
 * — and may bring the pay date forward; damage is SHOWN until HR decides it
 * (deduct with a signed authorisation, waive, or claim insurance); HR may
 * switch the sign-in off before the money moves, records the experience
 * letter (never held back for money owed) and the leaver's acknowledgement;
 * a shortfall may become a written undertaking, whose receipts count against
 * the advance first.
 * ------------------------------------------------------------------------- */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const toPaise = (s: string | undefined) => paise(String(s ?? "").replace(/[₹,\s]/g, "")) ?? 0;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function namesOf(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function assetsOut(employeeIds: string[]): Promise<Map<string, number>> {
  if (!employeeIds.length) return new Map();
  const rows = await db
    .select({ emp: hrmsAssetAssignments.employeeId, qty: hrmsAssetAssignments.qty })
    .from(hrmsAssetAssignments)
    .where(and(inArray(hrmsAssetAssignments.employeeId, employeeIds), ne(hrmsAssetAssignments.status, "Restored")));
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.emp, (out.get(r.emp) ?? 0) + r.qty);
  return out;
}

const fetchRow = async (id: string) => (await db.select().from(hrmsExits).where(eq(hrmsExits.id, id)))[0] ?? null;
const gone = () => err("That exit no longer exists.", "not_found");

function exitForm(people: Awaited<ReturnType<typeof allPeople>>): FormSpec {
  return {
    screen: "exits",
    id: "new",
    title: "Record a leaver",
    sub: "Notice, then clearance and the full and final. Their sign-in stays on until the settlement is paid.",
    submit: "Record",
    init: { noticeOn: today(), kind: "Resigned" },
    header: [
      { k: "emp", l: "Employee", t: "select", req: true, opts: people.filter(isActive).map(personOption) },
      { k: "kind", l: "Why they are leaving", t: "select", req: true, opts: [...EXIT_KINDS] },
      { k: "noticeOn", l: "Notice given on", t: "date", req: true },
      { k: "lastDay", l: "Last working day", t: "date", req: true },
      { k: "noticeDays", l: "Notice they owe (days)", t: "num", min: 0, hint: "From their letter or contract. Leave blank if none applies." },
      { k: "reason", l: "Notes", t: "area" },
    ],
  };
}

const isMgmt = (ctx: HrmsContext) => has(ctx, "payApprove");

/** The actions one exit offers this person — the desk's buttons are these, so the screen and the server cannot disagree. */
export function exitActions(ctx: HrmsContext, r: HrmsExit, out: number, monthlyPaise: number | null = null, cashOpen: { label: string; paise: number }[] = []): ActionSpec[] {
  const hr = has(ctx, "hr");
  const a: ActionSpec[] = [];
  if (r.status === "Settled") {
    if (!r.acknowledgedOn)
      a.push({
        id: "acknowledge",
        l: "Record acknowledgement",
        why: hr ? undefined : "The acknowledgement is recorded by HR",
        prompt: { title: "Their signed acknowledgement", sub: "The date they signed for the settlement.", submit: "Record", init: { on: today() }, fields: [{ k: "on", l: "Signed on", t: "date", req: true }] },
      });
    if (undertakingLeft(r.undertaking) > 0)
      a.push({
        id: "received",
        l: "Record a payment",
        why: has(ctx, "pay") ? undefined : "Payments in are recorded by accounts",
        prompt: {
          title: "Payment on the undertaking",
          sub: `${money(undertakingLeft(r.undertaking))} still due by ${fdLong(r.undertaking!.dueOn)}.`,
          submit: "Record",
          init: { on: today(), amount: String(undertakingLeft(r.undertaking) / 100) },
          fields: [
            { k: "amount", l: "Amount received (₹)", t: "num", req: true, min: 0 },
            { k: "on", l: "Received on", t: "date", req: true },
          ],
        },
      });
    if (!r.letterOn) a.push(letterAction(hr));
    return a;
  }
  if (r.status !== "Notice") return a;
  const c = (r.clearance ?? {}) as Clearance;
  const lines = r.lines ?? null;
  const get = (k: string) => lines?.find((l) => l.key === k);
  const rupees = (k: string) => (get(k) != null ? rupeesField(get(k)!.paise) : "");
  const served = noticeServed(r.noticeOn, r.lastDay);
  const suggest = unservedNoticePaise({ monthlyPaise, daysInMonth: daysIn(monthOf(r.lastDay)), noticeDays: r.noticeDays, served });
  a.push({
    id: "clear",
    l: "Clearance",
    why: hr ? undefined : "Clearance is HR's",
    prompt: {
      title: "Clearance",
      sub: out ? `${out} company thing${out === 1 ? " is" : "s are"} still with them — take them back on Assets first.` : "Company things: all returned, from the asset register.",
      submit: "Save",
      init: { ...Object.fromEntries(CLEARANCE.filter((x) => x.key !== "assets").map((x) => [x.key, c[x.key] ? "Yes" : "No"])), handoverTo: c.handover?.to ?? "" },
      fields: [
        ...CLEARANCE.filter((x) => x.key !== "assets").map((x) => ({ k: x.key, l: x.label, t: "select" as const, opts: ["Yes", "No"], req: true })),
        { k: "handoverTo", l: "Handed over to", t: "text" as const, hint: "Who took over their work." },
      ],
    },
  });
  a.push({
    id: "statement",
    l: lines ? "Edit statement" : "Prepare statement",
    primary: !lines,
    why: hr ? undefined : "The statement is prepared by HR",
    prompt: {
      title: "Full and final statement",
      sub: "Amounts in rupees. Unserved notice and training cost are shown to them but never deducted — both wait for legal review. Damage is shown until you decide it. Saving a new draft sends it to management again.",
      submit: "Save statement",
      init: {
        salary: rupees("salary"),
        salaryLabel: get("salary")?.label ?? `${monLabel(monthOf(r.lastDay))} salary, days worked`,
        leave: rupees("leave"),
        leaveDays: /(\d+(?:\.\d+)?) days?/.exec(get("leave")?.label ?? "")?.[1] ?? "",
        otherPay: rupees("otherPay"),
        otherPayLabel: get("otherPay")?.label ?? "",
        advance: rupees("advance"),
        damage: rupees("damage"),
        damageLabel: get("damage")?.label ?? "",
        otherRecover: rupees("otherRecover"),
        notice: get("notice") ? rupees("notice") : suggest.paise ? rupeesField(suggest.paise) : "",
        training: rupees("training"),
        trainingNote: get("training")?.note ?? "",
        note: lines?.find((l) => l.key === "salary")?.note ?? "",
      },
      fields: [
        { k: "salary", l: "Salary for days worked, not yet paid (₹)", t: "num", min: 0 },
        { k: "salaryLabel", l: "Salary line says", t: "text", hint: "e.g. “November salary, 30 days”." },
        { k: "note", l: "Under the salary line", t: "text", hint: "e.g. “after PF, ESIC, PT”." },
        { k: "leave", l: "Leave encashment (₹)", t: "num", min: 0 },
        { k: "leaveDays", l: "Leave days encashed", t: "num", min: 0 },
        { k: "otherPay", l: "Other dues to them — bonus, expenses (₹)", t: "num", min: 0 },
        { k: "otherPayLabel", l: "Other dues line says", t: "text", hint: "e.g. “Approved expense claims, 2”." },
        { k: "advance", l: "Salary advance to recover (₹)", t: "num", min: 0, hint: "Leave blank for everything still owed." },
        { k: "damage", l: "Damage or loss (₹) — shown until decided", t: "num", min: 0 },
        { k: "damageLabel", l: "Damage line says", t: "text", hint: "e.g. “Handset screen damage”." },
        { k: "otherRecover", l: "Other recovery (₹)", t: "num", min: 0 },
        {
          k: "notice",
          l: "Unserved notice — shown, not deducted (₹)",
          t: "num",
          min: 0,
          hint: suggest.days ? `${suggest.days} of ${r.noticeDays} notice days not served: ${money(suggest.paise)} at this month’s gross.` : "No unserved notice on record.",
        },
        { k: "training", l: "Training cost — shown, not deducted (₹)", t: "num", min: 0 },
        { k: "trainingNote", l: "Training cost note", t: "text", hint: "e.g. “no contract clause — left blank”." },
      ],
    },
  });
  const damage = get("damage");
  if (damage && damage.paise > 0)
    a.push({
      id: "damage",
      l: "Decide",
      why: hr ? undefined : "The damage is decided by HR",
      prompt: {
        title: `${damage.label} · ${money(damage.paise)}`,
        sub: "Deduct only with their signed authorisation. Waived or claimed on insurance, it stays on the statement and is not deducted.",
        submit: "Decide",
        init: { decision: damage.decision === "waive" ? "Waive" : damage.decision === "insurance" ? "Claim insurance" : damage.decision === "deduct" ? "Deduct — authorisation signed" : "" },
        fields: [
          { k: "decision", l: "Decision", t: "select", req: true, opts: ["Deduct — authorisation signed", "Waive", "Claim insurance"] },
          { k: "note", l: "Note", t: "text" },
        ],
      },
    });
  if (lines && !r.approvedAt) {
    const why = !isMgmt(ctx)
      ? "Management approves the settlement (“Approve payroll”)"
      : r.preparedById === ctx.user.id
        ? "You prepared this statement, so someone else approves it"
        : r.employeeId === ctx.employee?.id
          ? "Your own settlement is approved by someone else"
          : undefined;
    a.push({ id: "approve", l: "Approve settlement", primary: true, why, confirm: `Approve the settlement — net ${money(fnfTotals(lines).netPaise)}? Accounts then pays it.` });
  }
  if (lines)
    a.push({
      id: "sendBack",
      l: "Send back to HR",
      why: isMgmt(ctx) ? (r.preparedById === ctx.user.id ? "You prepared this statement" : undefined) : "Management sends a statement back",
      prompt: { title: "Send back to HR", sub: "HR changes the statement and saves a new draft.", submit: "Send back", fields: [{ k: "remark", l: "What to change", t: "area", req: true }] },
    });
  a.push({
    id: "payEarlier",
    l: "Pay earlier",
    why: isMgmt(ctx) ? undefined : "Bringing the pay date forward needs management",
    prompt: {
      title: "Pay earlier than the regular cycle",
      sub: `Regular cycle: the ${monLabel(regularPayMonth(r.lastDay))} salary run. Say why it is paid earlier — a statutory deadline, or a hardship.`,
      submit: "Set date",
      init: { on: r.payOn ?? today(), reason: r.payOnReason ?? "" },
      fields: [
        { k: "on", l: "Pay on", t: "date", req: true },
        { k: "reason", l: "Why", t: "area", req: true },
      ],
    },
  });
  const blockers = settleBlockers({ clearance: c, lines, assetsOut: out, approved: !!r.approvedAt, cashOpen });
  const t = lines ? fnfTotals(lines) : null;
  a.push({
    id: "settle",
    l: "Pay and settle",
    primary: !!r.approvedAt,
    why: !has(ctx, "pay")
      ? "Paying a settlement needs the “Pay salaries” power"
      : r.preparedById === ctx.user.id
        ? "You prepared this statement, so someone else pays it"
        : blockers.length
          ? `Not yet: ${blockers.join(", ")}`
          : undefined,
    prompt: {
      title: "Pay and settle",
      sub: `Net ${money(t?.netPaise ?? 0)}. Their employment ends on ${fdLong(r.lastDay)} and their sign-in is switched off.${t?.capped ? ` Recoveries are ${money(shortfall(lines!))} more than is payable: give a date to record it as a written undertaking, or leave it blank and it is not asked of them.` : ""}`,
      submit: "Settle",
      init: { paidOn: today(), utr: "", undertakingDue: "" },
      fields: [
        { k: "paidOn", l: "Paid on", t: "date", req: true },
        { k: "utr", l: "UTR or reference", t: "text", req: true, hint: "Write “Nothing to pay” for a net of nil." },
        ...(t?.capped ? [{ k: "undertakingDue", l: "Undertaking due by", t: "date" as const }] : []),
      ],
    },
  });
  if (!r.signinOffAt)
    a.push({
      id: "signOff",
      l: "Switch off sign-in",
      why: hr ? undefined : "Switching off a sign-in is HR's",
      confirm: "Switch off their MahekOne sign-in now? They are signed out everywhere. Their employment still ends only when the settlement is paid.",
    });
  if (!r.letterOn) a.push(letterAction(hr));
  a.push({ id: "cancel", l: "Cancel exit", why: hr ? undefined : "Cancelling an exit is HR's", prompt: { title: "Cancel this exit", sub: "They stay on. Say why.", submit: "Cancel exit", fields: [{ k: "remark", l: "Why", t: "area", req: true }] } });
  return a;
}

function letterAction(hr: boolean): ActionSpec {
  return {
    id: "letter",
    l: "Record experience letter",
    why: hr ? undefined : "The experience letter is HR's",
    prompt: { title: "Experience letter issued", sub: "Statutory documents are never held back for money owed.", submit: "Record", init: { on: today() }, fields: [{ k: "on", l: "Issued on", t: "date", req: true }] },
  };
}

/** What the recoveries ask beyond what is payable. */
function shortfall(lines: FnfLine[]): number {
  const t = fnfTotals(lines);
  const asked = lines.filter((l) => l.kind === "recover").reduce((a, l) => a + Math.max(0, l.paise), 0);
  return Math.max(0, asked - t.payablePaise);
}

/** Every leaver's monthly gross, as the advance limit reads it: salary + conveyance + other. */
export async function grossOf(employeeIds: string[]): Promise<Map<string, number>> {
  if (!employeeIds.length) return new Map();
  const rows = await db
    .select({ id: employees.id, net: employees.netSalaryPaise, conv: employees.conveyancePaise, other: employees.otherSalaryPaise })
    .from(employees)
    .where(inArray(employees.id, employeeIds));
  return new Map(rows.filter((r) => r.net != null).map((r) => [r.id, (r.net ?? 0) + (r.conv ?? 0) + (r.other ?? 0)]));
}

export { assetsOut as exitAssetsOut, namesOf as exitNames };

/**
 * Opens an exit — the one way one is made, whether HR records a leaver or
 * accepts somebody's own resignation. Refuses a second exit under way for the
 * same person. The caller has checked who may do it and that the dates read.
 */
export async function raiseExit(
  ctx: HrmsContext,
  x: { employeeId: string; name: string; code: string; kind: string; noticeOn: string; lastDay: string; noticeDays: number | null; reason: string | null },
): Promise<{ ok: true; id: string; exitNo: string } | { ok: false; error: string; field?: boolean }> {
  const [open] = await db.select({ id: hrmsExits.id }).from(hrmsExits).where(and(eq(hrmsExits.employeeId, x.employeeId), eq(hrmsExits.status, "Notice")));
  if (open) return { ok: false, error: `${x.name} already has an exit under way`, field: true };
  const id = hrmsId("hext");
  const box = { no: "" };
  const res = await inTx(async (tx) => {
    box.no = `EX-${String(await nextSeries(tx, "exit")).padStart(4, "0")}`;
    await tx.insert(hrmsExits).values({ id, exitNo: box.no, employeeId: x.employeeId, kind: x.kind, noticeOn: x.noticeOn, lastDay: x.lastDay, noticeDays: x.noticeDays, reason: x.reason, createdById: ctx.user.id });
    return okVoid();
  });
  if (!res.ok) return { ok: false, error: res.error };
  await hrmsAudit(ctx, "hrms.exit.raise", "hrms_exits", id, null, { employee: x.code, kind: x.kind, lastDay: x.lastDay, noticeDays: x.noticeDays });
  return { ok: true, id, exitNo: box.no };
}

export const exits: HrmsScreenModule = {
  key: "exits",
  async load(ctx) {
    const [rows, people] = await Promise.all([db.select().from(hrmsExits).orderBy(desc(hrmsExits.lastDay)), allPeople()]);
    const pb = byId(people);
    const [out, names, gross, cash] = await Promise.all([
      assetsOut(rows.map((r) => r.employeeId)),
      namesOf(rows.flatMap((r) => [r.preparedById, r.approvedById, r.settledById, ...Object.values(r.clearance ?? {}).map((v) => v?.by)])),
      grossOf(rows.map((r) => r.employeeId)),
      cashHeldBy(rows.filter((r) => r.status === "Notice").map((r) => r.employeeId)),
    ]);
    return {
      spec: {
        screen: "exits",
        cols: [
          { k: "lastDay", l: "Last day", t: "d" },
          { k: "no", l: "No.", t: "t" },
          { k: "emp", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "kind", l: "Leaving", t: "t" },
          { k: "net", l: "Net settlement", t: "m" },
          { k: "status", l: "Status", t: "s" },
        ],
        hidden: [],
        chips: "status",
        sortDefault: ["lastDay", -1],
        godownKey: "office",
        newForm: has(ctx, "hr") ? exitForm(people) : undefined,
        newLabel: "Record a resignation",
        download: true,
        noDataLine: "Nobody is leaving.",
        hrms: { scope: { current: "all", options: ["all"] } },
      },
      rows: rows.map((r): ListRow => {
        const p = pb.get(r.employeeId);
        const c = (r.clearance ?? {}) as Clearance;
        const lines = r.lines ?? null;
        const t = lines ? fnfTotals(lines) : null;
        const n = out.get(r.employeeId) ?? 0;
        const fields: RowField[] = [
          { l: "Employee", v: p ? `${p.name} · ${p.code}` : "" },
          { l: "Leaving", v: r.kind },
          { l: "Notice given", v: fdLong(r.noticeOn) },
          { l: "Last working day", v: fdLong(r.lastDay) },
          ...(r.noticeDays != null ? [{ l: "Notice owed", v: `${r.noticeDays} days · served ${noticeServed(r.noticeOn, r.lastDay)}` }] : []),
          ...(r.reason ? [{ l: "Notes", v: r.reason }] : []),
          { l: "Company things returned", v: n ? `${n} still with them` : "All returned", der: true },
          ...CLEARANCE.filter((x) => x.key !== "assets").map((x) => ({
            l: x.label,
            v: c[x.key] ? `Yes${c[x.key]!.to ? ` · to ${c[x.key]!.to}` : ""} · ${names.get(c[x.key]!.by) ?? ""} · ${fdLong(c[x.key]!.at)}` : "Not yet",
          })),
          ...(lines ?? []).filter((l) => l.paise > 0).map((l) => ({ l: `${l.kind === "pay" ? "Pay" : l.kind === "recover" ? "Recover" : "Shown, not deducted"} · ${l.label}`, v: money(l.paise) })),
        ];
        if (t) {
          fields.push({ l: "Net to pay", v: money(t.netPaise), der: true });
          if (t.capped) fields.push({ l: "Recoveries capped", v: "More was to be recovered than is payable; the rest is not asked of them unless they signed an undertaking", der: true });
        }
        if (r.preparedAt) fields.push({ l: "Statement prepared", v: `Draft ${r.draftNo} · ${names.get(r.preparedById ?? "") ?? ""} · ${fdLong(calendarDate(r.preparedAt))}` });
        if (r.approvedAt) fields.push({ l: "Approved by management", v: `${names.get(r.approvedById ?? "") ?? ""} · ${fdLong(calendarDate(r.approvedAt))}` });
        if (r.sentBackRemark) fields.push({ l: "Sent back to HR", v: r.sentBackRemark });
        if (r.payOn) fields.push({ l: "Pays on", v: `${fdLong(r.payOn)} · ${r.payOnReason ?? ""}` });
        if (r.paidOn) fields.push({ l: "Paid", v: `${fdLong(r.paidOn)} · ${r.utr ?? ""} · ${names.get(r.settledById ?? "") ?? ""}` });
        if (r.undertaking) fields.push({ l: "Undertaking", v: `${money(r.undertaking.paise)} due by ${fdLong(r.undertaking.dueOn)} · ${money(undertakingLeft(r.undertaking))} still due` });
        if (r.letterOn) fields.push({ l: "Experience letter", v: `Issued ${fdLong(r.letterOn)}` });
        if (r.acknowledgedOn) fields.push({ l: "Their acknowledgement", v: `Signed ${fdLong(r.acknowledgedOn)}` });
        if (r.status === "Cancelled" && r.remark) fields.push({ l: "Cancelled", v: r.remark });
        return {
          id: r.id,
          v: { lastDay: r.lastDay, no: r.exitNo, emp: p?.name ?? "", office: p?.office ?? "", kind: r.kind, net: t?.netPaise ?? null, status: r.status },
          flags: r.status === "Notice" ? [] : ["done"],
          title: `${p?.name ?? ""} · ${r.kind}`,
          header: `${r.exitNo} · last day ${fdLong(r.lastDay)} · ${r.status === "Notice" ? (lines ? (r.approvedAt ? "approved, to pay" : "with management") : "clearance under way") : r.status.toLowerCase()}`,
          fields,
          actions: exitActions(ctx, r, n, gross.get(r.employeeId) ?? null, cash.get(r.employeeId) ?? []),
          by: stampLine(names.get(r.createdById ?? ""), r.createdAt),
        };
      }),
    };
  },
  forms: {
    async new(ctx, h) {
      if (!has(ctx, "hr")) return err("Recording a leaver needs the HR power.", "not_permitted");
      const p = personFrom(h.emp, await allPeople());
      if (!p || !isActive(p)) return fieldErr("emp", "Pick an active employee from the list");
      if (p.id === ctx.employee?.id) return fieldErr("emp", "Your own exit is recorded by someone else");
      const kind = text(h.kind);
      if (!kind || !(EXIT_KINDS as readonly string[]).includes(kind)) return fieldErr("kind", "Choose why they are leaving");
      const noticeOn = text(h.noticeOn);
      const lastDay = text(h.lastDay);
      if (!noticeOn || !DATE.test(noticeOn)) return fieldErr("noticeOn", "Enter a valid date");
      if (!lastDay || !DATE.test(lastDay)) return fieldErr("lastDay", "Enter a valid date");
      if (lastDay < noticeOn) return fieldErr("lastDay", "The last day can’t be before the notice");
      const nd = text(h.noticeDays);
      const noticeDays = nd ? Number(nd) : null;
      if (noticeDays != null && (!Number.isInteger(noticeDays) || noticeDays < 0 || noticeDays > 365)) return fieldErr("noticeDays", "Enter whole days, 0 to 365");
      const made = await raiseExit(ctx, { employeeId: p.id, name: p.name, code: p.code, kind, noticeOn, lastDay, noticeDays, reason: text(h.reason) });
      if (!made.ok) return made.field ? fieldErr("emp", made.error) : err(made.error);
      return okVoid(`${made.exitNo} · ${p.name} leaves on ${fdLong(lastDay)}`);
    },
  },
  actions: {
    async clear(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("Clearance is HR's.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const before = (r.clearance ?? {}) as Clearance;
      const next: Clearance = { ...before };
      const stamp = { by: ctx.user.id, at: today() };
      for (const c of CLEARANCE) {
        if (c.key === "assets") continue;
        if (v[c.key] === "Yes") next[c.key] = before[c.key] ?? stamp;
        else if (v[c.key] === "No") next[c.key] = null;
      }
      const to = text(v.handoverTo);
      if (next.handover && to) next.handover = { ...next.handover, to };
      await db.update(hrmsExits).set({ clearance: next, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.clear", "hrms_exits", id, before, next);
      return okVoid("Clearance saved");
    },
    async statement(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("The statement is prepared by HR.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const owed = (await advanceStanding(r.employeeId))?.owedPaise ?? 0;
      const advance = text(v.advance) ? toPaise(v.advance) : owed;
      if (advance > owed) return fieldErr("advance", `Only ${money(owed)} of advances is still owed`);
      const [authorised] = await db
        .select({ on: hrmsAdvanceRequests.authorisedOn })
        .from(hrmsAdvanceRequests)
        .where(and(eq(hrmsAdvanceRequests.employeeId, r.employeeId), isNotNull(hrmsAdvanceRequests.authorisedOn)))
        .limit(1);
      const note = text(v.note) ?? undefined;
      const leaveDays = text(v.leaveDays);
      const prevDamage = r.lines?.find((l) => l.key === "damage");
      const damagePaise = toPaise(v.damage);
      /* A decision stands only for the amount it was made on. */
      const decision = prevDamage && prevDamage.paise === damagePaise ? prevDamage.decision : undefined;
      const damage = { ...damageLine(damagePaise, decision, decision ? prevDamage?.note : undefined), label: text(v.damageLabel) ?? "Damage or loss" };
      const served = noticeServed(r.noticeOn, r.lastDay);
      const unserved = r.noticeDays != null ? Math.max(0, r.noticeDays - served) : 0;
      const trainingPaise = toPaise(v.training);
      /* Company cash the ERP handed them: shown, never deducted — account for the bills or return it in the ERP. */
      const erpCash = cashTotal((await cashHeldBy([r.employeeId])).get(r.employeeId));
      const lines: FnfLine[] = [
        { key: "salary", label: text(v.salaryLabel) ?? "Salary for days worked", kind: "pay", paise: toPaise(v.salary), ...(note ? { note } : {}) },
        { key: "leave", label: leaveDays ? `Earned leave encashed, ${leaveDays} day${leaveDays === "1" ? "" : "s"}` : "Leave encashment", kind: "pay", paise: toPaise(v.leave) },
        { key: "otherPay", label: text(v.otherPayLabel) ?? "Other dues", kind: "pay", paise: toPaise(v.otherPay) },
        { key: "advance", label: "Salary advance outstanding", kind: "recover", paise: advance, note: authorised ? "written authorisation on file" : "recovered first" },
        damage,
        { key: "otherRecover", label: "Other recovery", kind: "recover", paise: toPaise(v.otherRecover) },
        { key: "notice", label: unserved ? `Unserved notice, ${unserved} day${unserved === 1 ? "" : "s"}` : "Notice-period recovery", kind: "shown", paise: toPaise(v.notice), note: "Draft policy · not deducted" },
        { key: "training", label: "Training cost", kind: "shown", paise: trainingPaise, note: text(v.trainingNote) ?? (trainingPaise ? "legal review · not deducted" : "no contract clause — left blank") },
        { key: "erpCash", label: "Company cash not accounted for (ERP advance or cash in hand)", kind: "shown", paise: erpCash, note: erpCash ? "from the ERP · not deducted — account for it there" : "no company cash with them" },
      ];
      const t = fnfTotals(lines);
      await db
        .update(hrmsExits)
        .set({
          lines,
          netPaise: t.netPaise,
          preparedById: ctx.user.id,
          preparedAt: new Date(),
          draftNo: r.draftNo + 1,
          /* A new draft is a new statement: management approves it again. */
          approvedById: null,
          approvedAt: null,
          sentBackRemark: null,
          updatedAt: new Date(),
          updatedById: ctx.user.id,
        })
        .where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.prepare", "hrms_exits", id, r.lines, { lines, net: t.netPaise, draft: r.draftNo + 1 });
      return okVoid(`Draft ${r.draftNo + 1} saved · net ${money(t.netPaise)}${t.capped ? " (recoveries capped at what is payable)" : ""} · with management`);
    },
    async damage(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("The damage is decided by HR.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const prev = r.lines?.find((l) => l.key === "damage");
      if (!r.lines || !prev || prev.paise <= 0) return err("There is no damage on the statement to decide.");
      const word = text(v.decision) ?? "";
      const decision: DamageDecision | null = word.startsWith("Deduct") ? "deduct" : word === "Waive" ? "waive" : word === "Claim insurance" ? "insurance" : null;
      if (!decision) return fieldErr("decision", "Choose deduct, waive or claim insurance");
      const lines = r.lines.map((l) => (l.key === "damage" ? { ...damageLine(l.paise, decision, text(v.note) ?? undefined), label: l.label } : l));
      const t = fnfTotals(lines);
      await db
        .update(hrmsExits)
        .set({ lines, netPaise: t.netPaise, approvedById: null, approvedAt: null, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.damage", "hrms_exits", id, { decision: prev.decision ?? null }, { decision, net: t.netPaise });
      return okVoid(decision === "deduct" ? `Deducted · net ${money(t.netPaise)}` : decision === "waive" ? "Waived · shown, not deducted" : "Insurance claim · shown, not deducted");
    },
    async approve(ctx, id) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!isMgmt(ctx)) return err("Approving a settlement needs the “Approve payroll” power.", "not_permitted");
      if (r.preparedById === ctx.user.id) return err("You prepared this statement, so someone else approves it.", "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own settlement is approved by someone else.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      if (!r.lines) return err("HR prepares the statement first.");
      if (r.approvedAt) return err("This statement is already approved.");
      const res = await inTx(async (tx) => {
        const [now] = await tx.select({ preparedAt: hrmsExits.preparedAt }).from(hrmsExits).where(eq(hrmsExits.id, id)).for("update");
        if (now?.preparedAt?.getTime() !== r.preparedAt?.getTime()) return refuse(err("HR saved a new draft while you were looking at it. Open it again."));
        await tx.update(hrmsExits).set({ approvedById: ctx.user.id, approvedAt: new Date(), sentBackRemark: null, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
        return okVoid();
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.exit.approve", "hrms_exits", id, null, { draft: r.draftNo, net: r.netPaise });
      return okVoid(`Approved · net ${money(r.netPaise)} · accounts pays it`);
    },
    async sendBack(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!isMgmt(ctx)) return err("Management sends a statement back.", "not_permitted");
      if (r.status !== "Notice" || !r.lines) return err("There is no statement waiting to send back.");
      const remark = text(v.remark);
      if (!remark) return fieldErr("remark", "Say what to change");
      await db.update(hrmsExits).set({ sentBackRemark: remark, approvedById: null, approvedAt: null, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.sendBack", "hrms_exits", id, null, { remark });
      return okVoid("Sent back to HR");
    },
    async payEarlier(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!isMgmt(ctx)) return err("Bringing the pay date forward needs the “Approve payroll” power.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const on = text(v.on);
      if (!on || !DATE.test(on)) return fieldErr("on", "Enter a valid date");
      if (on < today()) return fieldErr("on", "That date has gone");
      const reason = text(v.reason);
      if (!reason) return fieldErr("reason", "Say why it is paid earlier");
      await db.update(hrmsExits).set({ payOn: on, payOnReason: reason, payOnById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.payEarlier", "hrms_exits", id, { payOn: r.payOn }, { payOn: on, reason });
      return okVoid(`Pays on ${fdLong(on)}`);
    },
    async settle(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "pay")) return err("Paying a settlement needs the “Pay salaries” power.", "not_permitted");
      if (r.preparedById === ctx.user.id) return err("You prepared this statement, so someone else pays it.", "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own settlement is paid by someone else.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const out = (await assetsOut([r.employeeId])).get(r.employeeId) ?? 0;
      const cashOpen = (await cashHeldBy([r.employeeId])).get(r.employeeId) ?? [];
      const blockers = settleBlockers({ clearance: (r.clearance ?? {}) as Clearance, lines: r.lines ?? null, assetsOut: out, approved: !!r.approvedAt, cashOpen });
      if (blockers.length) return err(`Not yet: ${blockers.join(", ")}.`);
      const paidOn = text(v.paidOn);
      if (!paidOn || !DATE.test(paidOn)) return fieldErr("paidOn", "Enter the date it was paid");
      if (paidOn > today()) return fieldErr("paidOn", "That date has not come yet");
      const utr = text(v.utr);
      if (!utr) return fieldErr("utr", "Enter the UTR or the payment reference");
      const lines = r.lines!;
      const t = fnfTotals(lines);
      const dueOn = text(v.undertakingDue);
      if (dueOn && !DATE.test(dueOn)) return fieldErr("undertakingDue", "Enter a valid date");
      if (dueOn && dueOn < paidOn) return fieldErr("undertakingDue", "The undertaking falls due after the settlement is paid");
      const undertaking: Undertaking | null = t.capped && dueOn ? { paise: shortfall(lines), dueOn, receipts: [] } : null;
      const box = { ended: 0 };
      const res = await inTx(async (tx) => {
        const [now] = await tx.select({ status: hrmsExits.status, preparedAt: hrmsExits.preparedAt, approvedAt: hrmsExits.approvedAt }).from(hrmsExits).where(eq(hrmsExits.id, id)).for("update");
        if (now?.status !== "Notice" || now.preparedAt?.getTime() !== r.preparedAt?.getTime() || !now.approvedAt) return refuse(err("The statement changed while you were looking at it. Open it again."));
        await tx
          .update(hrmsExits)
          .set({
            status: "Settled",
            netPaise: t.netPaise,
            advanceRecoveredPaise: advanceRecovered(lines),
            settledById: ctx.user.id,
            settledAt: new Date(),
            paidOn,
            utr,
            undertaking,
            signinOffAt: r.signinOffAt ?? new Date(),
            signinOffById: r.signinOffById ?? ctx.user.id,
            updatedAt: new Date(),
            updatedById: ctx.user.id,
          })
          .where(eq(hrmsExits.id, id));
        box.ended = await endEmploymentTx(tx, r.employeeId, r.lastDay);
        return okVoid();
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.exit.settle", "hrms_exits", id, { status: r.status }, { status: "Settled", net: t.netPaise, paidOn, utr, sessionsEnded: box.ended, undertaking });
      return okVoid(`Settled · ${money(t.netPaise)} paid · employment ended on ${fdLong(r.lastDay)}${undertaking ? ` · undertaking of ${money(undertaking.paise)} due ${fdLong(dueOn!)}` : ""}`);
    },
    /** Money in on a written undertaking — counted against the advance first, so what is owed stays derived. */
    async received(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "pay")) return err("Payments in are recorded by accounts (“Pay salaries”).", "not_permitted");
      const left = undertakingLeft(r.undertaking);
      if (r.status !== "Settled" || !r.undertaking || left <= 0) return err("Nothing is due on an undertaking here.");
      const amount = toPaise(v.amount);
      if (amount <= 0) return fieldErr("amount", "Enter the amount received");
      if (amount > left) return fieldErr("amount", `Only ${money(left)} is still due`);
      const on = text(v.on);
      if (!on || !DATE.test(on) || on > today()) return fieldErr("on", "Enter the date it came in, not in the future");
      const advanceAsked = r.lines?.find((l) => l.key === "advance" && l.kind === "recover")?.paise ?? 0;
      const towardsAdvance = Math.max(0, Math.min(amount, advanceAsked - r.advanceRecoveredPaise));
      const undertaking: Undertaking = { ...r.undertaking, receipts: [...r.undertaking.receipts, { on, paise: amount, by: ctx.user.id }] };
      await db
        .update(hrmsExits)
        .set({ undertaking, advanceRecoveredPaise: r.advanceRecoveredPaise + towardsAdvance, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.received", "hrms_exits", id, { left }, { amount, on, towardsAdvance });
      return okVoid(`${money(amount)} received · ${money(left - amount)} still due`);
    },
    async signOff(ctx, id) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("Switching off a sign-in is HR's.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      if (r.employeeId === ctx.employee?.id) return err("Your own sign-in is switched off by someone else.", "not_permitted");
      if (r.signinOffAt) return err("Their sign-in is already off.");
      const box = { ended: 0 };
      const res = await inTx(async (tx) => {
        const linked = await tx.update(users).set({ active: false, updatedAt: new Date() }).where(eq(users.employeeId, r.employeeId)).returning({ id: users.id });
        if (linked.length) box.ended = (await tx.delete(sessions).where(inArray(sessions.userId, linked.map((u) => u.id))).returning({ id: sessions.id })).length;
        await tx.update(hrmsExits).set({ signinOffAt: new Date(), signinOffById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
        return okVoid();
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.exit.signOff", "hrms_exits", id, null, { sessionsEnded: box.ended });
      return okVoid("Sign-in switched off · signed out everywhere");
    },
    async letter(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("The experience letter is HR's.", "not_permitted");
      if (r.status === "Cancelled") return err("This exit was cancelled.");
      const on = text(v.on);
      if (!on || !DATE.test(on) || on > today()) return fieldErr("on", "Enter the date it was issued, not in the future");
      await db.update(hrmsExits).set({ letterOn: on, letterById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.letter", "hrms_exits", id, null, { on });
      return okVoid(`Experience letter issued ${fdLong(on)}`);
    },
    async acknowledge(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("The acknowledgement is recorded by HR.", "not_permitted");
      if (r.status !== "Settled") return err("They acknowledge the settlement after it is paid.");
      const on = text(v.on);
      if (!on || !DATE.test(on) || on > today()) return fieldErr("on", "Enter the date they signed, not in the future");
      if (r.paidOn && on < r.paidOn) return fieldErr("on", "They sign after the payment");
      await db.update(hrmsExits).set({ acknowledgedOn: on, acknowledgedById: ctx.user.id, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.acknowledge", "hrms_exits", id, null, { on });
      return okVoid("Acknowledgement recorded");
    },
    async cancel(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("Cancelling an exit is HR's.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const remark = text(v.remark);
      if (!remark) return fieldErr("remark", "Say why");
      await inTx(async (tx) => {
        await tx.update(hrmsExits).set({ status: "Cancelled", remark, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
        /* They stay on: a sign-in switched off for the exit comes back. */
        if (r.signinOffAt) await tx.update(users).set({ active: true, updatedAt: new Date() }).where(eq(users.employeeId, r.employeeId));
        return okVoid();
      });
      await hrmsAudit(ctx, "hrms.exit.cancel", "hrms_exits", id, { status: r.status }, { status: "Cancelled", remark });
      return okVoid(r.signinOffAt ? "Exit cancelled · they stay on · sign-in back on" : "Exit cancelled · they stay on");
    },
  },
};
