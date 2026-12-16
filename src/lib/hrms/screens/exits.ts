import "server-only";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/db";
import { hrmsAssetAssignments, hrmsExits, users, type HrmsExit } from "@/db/schema";
import { calendarDate } from "@/lib/business-date";
import { fdLong, inr, type ActionSpec, type FormSpec, type ListRow, type RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, inTx, nextSeries, okVoid, paise, refuse, rupeesField, stampLine, text, today, type HrmsScreenModule, type Values } from "../server";
import { allPeople, byId, isActive } from "../services/people";
import { advanceStanding } from "../services/advances";
import { CLEARANCE, EXIT_KINDS, advanceRecovered, fnfTotals, settleBlockers, type Clearance, type FnfLine } from "../engines/exit";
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
      { k: "reason", l: "Notes", t: "area" },
    ],
  };
}

function rowActions(ctx: HrmsContext, r: HrmsExit, out: number): ActionSpec[] {
  if (r.status !== "Notice") return [];
  const hr = has(ctx, "hr");
  const c = (r.clearance ?? {}) as Clearance;
  const lines = r.lines ?? null;
  const get = (k: string) => lines?.find((l) => l.key === k)?.paise;
  const a: ActionSpec[] = [];
  a.push({
    id: "clear",
    l: "Clearance",
    why: hr ? undefined : "Clearance is HR's",
    prompt: {
      title: "Clearance",
      sub: out ? `${out} company thing${out === 1 ? " is" : "s are"} still with them — take them back on Assets first.` : "Company things: all returned, from the asset register.",
      submit: "Save",
      init: Object.fromEntries(CLEARANCE.filter((x) => x.key !== "assets").map((x) => [x.key, c[x.key] ? "Yes" : "No"])),
      fields: CLEARANCE.filter((x) => x.key !== "assets").map((x) => ({ k: x.key, l: x.label, t: "select" as const, opts: ["Yes", "No"], req: true })),
    },
  });
  a.push({
    id: "statement",
    l: lines ? "Edit statement" : "Prepare statement",
    primary: !lines,
    why: hr ? undefined : "The statement is prepared by HR",
    prompt: {
      title: "Full and final statement",
      sub: "Amounts in rupees. Notice recovery and training cost are shown to them but never deducted — both wait for legal review.",
      submit: "Save statement",
      init: {
        salary: get("salary") != null ? rupeesField(get("salary")!) : "",
        leave: get("leave") != null ? rupeesField(get("leave")!) : "",
        otherPay: get("otherPay") != null ? rupeesField(get("otherPay")!) : "",
        advance: get("advance") != null ? rupeesField(get("advance")!) : "",
        damage: get("damage") != null ? rupeesField(get("damage")!) : "",
        otherRecover: get("otherRecover") != null ? rupeesField(get("otherRecover")!) : "",
        notice: get("notice") != null ? rupeesField(get("notice")!) : "",
        training: get("training") != null ? rupeesField(get("training")!) : "",
        note: lines?.find((l) => l.note)?.note ?? "",
      },
      fields: [
        { k: "salary", l: "Salary for days worked, not yet paid (₹)", t: "num", min: 0 },
        { k: "leave", l: "Leave encashment (₹)", t: "num", min: 0 },
        { k: "otherPay", l: "Other dues to them — bonus, expenses (₹)", t: "num", min: 0 },
        { k: "advance", l: "Salary advance to recover (₹)", t: "num", min: 0, hint: "Leave blank for everything still owed." },
        { k: "damage", l: "Damage or loss to recover (₹)", t: "num", min: 0 },
        { k: "otherRecover", l: "Other recovery (₹)", t: "num", min: 0 },
        { k: "notice", l: "Notice-period recovery — shown, not deducted (₹)", t: "num", min: 0 },
        { k: "training", l: "Training cost — shown, not deducted (₹)", t: "num", min: 0 },
        { k: "note", l: "Note on the statement", t: "area" },
      ],
    },
  });
  const blockers = settleBlockers({ clearance: c, lines, assetsOut: out });
  a.push({
    id: "settle",
    l: "Pay and settle",
    primary: !!lines,
    why: !has(ctx, "pay")
      ? "Paying a settlement needs the “Pay salaries” power"
      : r.preparedById === ctx.user.id
        ? "You prepared this statement, so someone else pays it"
        : blockers.length
          ? `Not yet: ${blockers.join(", ")}`
          : undefined,
    prompt: {
      title: "Pay and settle",
      sub: `Net ${money(lines ? fnfTotals(lines).netPaise : 0)}. Their employment ends on ${fdLong(r.lastDay)} and their sign-in is switched off.`,
      submit: "Settle",
      init: { paidOn: today(), utr: "" },
      fields: [
        { k: "paidOn", l: "Paid on", t: "date", req: true },
        { k: "utr", l: "UTR or reference", t: "text", req: true, hint: "Write “Nothing to pay” for a net of nil." },
      ],
    },
  });
  a.push({ id: "cancel", l: "Cancel exit", why: hr ? undefined : "Cancelling an exit is HR's", prompt: { title: "Cancel this exit", sub: "They stay on. Say why.", submit: "Cancel exit", fields: [{ k: "remark", l: "Why", t: "area", req: true }] } });
  return a;
}

export const exits: HrmsScreenModule = {
  key: "exits",
  async load(ctx) {
    const [rows, people] = await Promise.all([db.select().from(hrmsExits).orderBy(desc(hrmsExits.lastDay)), allPeople()]);
    const pb = byId(people);
    const [out, names] = await Promise.all([assetsOut(rows.map((r) => r.employeeId)), namesOf(rows.flatMap((r) => [r.preparedById, r.settledById, ...Object.values(r.clearance ?? {}).map((v) => v?.by)]))]);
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
        newLabel: "Record a leaver",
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
          ...(r.reason ? [{ l: "Notes", v: r.reason }] : []),
          { l: "Company things returned", v: n ? `${n} still with them` : "All returned", der: true },
          ...CLEARANCE.filter((x) => x.key !== "assets").map((x) => ({ l: x.label, v: c[x.key] ? `Yes · ${names.get(c[x.key]!.by) ?? ""} · ${fdLong(c[x.key]!.at)}` : "Not yet" })),
          ...(lines ?? []).filter((l) => l.paise > 0).map((l) => ({ l: `${l.kind === "pay" ? "Pay" : l.kind === "recover" ? "Recover" : "Shown, not deducted"} · ${l.label}`, v: money(l.paise) })),
        ];
        if (t) {
          fields.push({ l: "Net to pay", v: money(t.netPaise), der: true });
          if (t.capped) fields.push({ l: "Recoveries capped", v: "More was to be recovered than is payable; the rest is not asked of them", der: true });
        }
        if (r.preparedAt) fields.push({ l: "Statement prepared", v: `${names.get(r.preparedById ?? "") ?? ""} · ${fdLong(calendarDate(r.preparedAt))}` });
        if (r.paidOn) fields.push({ l: "Paid", v: `${fdLong(r.paidOn)} · ${r.utr ?? ""} · ${names.get(r.settledById ?? "") ?? ""}` });
        if (r.status === "Cancelled" && r.remark) fields.push({ l: "Cancelled", v: r.remark });
        return {
          id: r.id,
          v: { lastDay: r.lastDay, no: r.exitNo, emp: p?.name ?? "", office: p?.office ?? "", kind: r.kind, net: t?.netPaise ?? null, status: r.status },
          flags: r.status === "Notice" ? [] : ["done"],
          title: `${p?.name ?? ""} · ${r.kind}`,
          header: `${r.exitNo} · last day ${fdLong(r.lastDay)} · ${r.status === "Notice" ? (lines ? "statement ready" : "clearance under way") : r.status.toLowerCase()}`,
          fields,
          actions: rowActions(ctx, r, n),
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
      const [open] = await db.select({ id: hrmsExits.id }).from(hrmsExits).where(and(eq(hrmsExits.employeeId, p.id), eq(hrmsExits.status, "Notice")));
      if (open) return fieldErr("emp", `${p.name} already has an exit under way`);
      const id = hrmsId("hext");
      const box = { no: "" };
      const res = await inTx(async (tx) => {
        box.no = `EX-${String(await nextSeries(tx, "exit")).padStart(4, "0")}`;
        await tx.insert(hrmsExits).values({ id, exitNo: box.no, employeeId: p.id, kind, noticeOn, lastDay, reason: text(h.reason), createdById: ctx.user.id });
        return okVoid();
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.exit.raise", "hrms_exits", id, null, { employee: p.code, kind, lastDay });
      return okVoid(`${box.no} · ${p.name} leaves on ${fdLong(lastDay)}`);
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
      const note = text(v.note) ?? undefined;
      const lines: FnfLine[] = [
        { key: "salary", label: "Salary for days worked", kind: "pay", paise: toPaise(v.salary) },
        { key: "leave", label: "Leave encashment", kind: "pay", paise: toPaise(v.leave) },
        { key: "otherPay", label: "Other dues", kind: "pay", paise: toPaise(v.otherPay) },
        { key: "advance", label: "Salary advance", kind: "recover", paise: advance },
        { key: "damage", label: "Damage or loss", kind: "recover", paise: toPaise(v.damage) },
        { key: "otherRecover", label: "Other recovery", kind: "recover", paise: toPaise(v.otherRecover) },
        { key: "notice", label: "Notice-period recovery (legal review)", kind: "shown", paise: toPaise(v.notice) },
        { key: "training", label: "Training cost (legal review)", kind: "shown", paise: toPaise(v.training) },
      ];
      if (note) lines[0].note = note;
      const t = fnfTotals(lines);
      await db
        .update(hrmsExits)
        .set({ lines, netPaise: t.netPaise, preparedById: ctx.user.id, preparedAt: new Date(), updatedAt: new Date(), updatedById: ctx.user.id })
        .where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.prepare", "hrms_exits", id, r.lines, { lines, net: t.netPaise });
      return okVoid(`Statement saved · net ${money(t.netPaise)}${t.capped ? " (recoveries capped at what is payable)" : ""}`);
    },
    async settle(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "pay")) return err("Paying a settlement needs the “Pay salaries” power.", "not_permitted");
      if (r.preparedById === ctx.user.id) return err("You prepared this statement, so someone else pays it.", "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own settlement is paid by someone else.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const out = (await assetsOut([r.employeeId])).get(r.employeeId) ?? 0;
      const blockers = settleBlockers({ clearance: (r.clearance ?? {}) as Clearance, lines: r.lines ?? null, assetsOut: out });
      if (blockers.length) return err(`Not yet: ${blockers.join(", ")}.`);
      const paidOn = text(v.paidOn);
      if (!paidOn || !DATE.test(paidOn)) return fieldErr("paidOn", "Enter the date it was paid");
      if (paidOn > today()) return fieldErr("paidOn", "That date has not come yet");
      const utr = text(v.utr);
      if (!utr) return fieldErr("utr", "Enter the UTR or the payment reference");
      const lines = r.lines!;
      const t = fnfTotals(lines);
      const box = { ended: 0 };
      const res = await inTx(async (tx) => {
        const [now] = await tx.select({ status: hrmsExits.status, preparedAt: hrmsExits.preparedAt }).from(hrmsExits).where(eq(hrmsExits.id, id)).for("update");
        if (now?.status !== "Notice" || now.preparedAt?.getTime() !== r.preparedAt?.getTime()) return refuse(err("The statement changed while you were looking at it. Open it again."));
        await tx
          .update(hrmsExits)
          .set({ status: "Settled", netPaise: t.netPaise, advanceRecoveredPaise: advanceRecovered(lines), settledById: ctx.user.id, settledAt: new Date(), paidOn, utr, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(hrmsExits.id, id));
        box.ended = await endEmploymentTx(tx, r.employeeId, r.lastDay);
        return okVoid();
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.exit.settle", "hrms_exits", id, { status: r.status }, { status: "Settled", net: t.netPaise, paidOn, utr, sessionsEnded: box.ended });
      return okVoid(`Settled · ${money(t.netPaise)} paid · employment ended on ${fdLong(r.lastDay)}`);
    },
    async cancel(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("Cancelling an exit is HR's.", "not_permitted");
      if (r.status !== "Notice") return err(`This exit is already ${r.status.toLowerCase()}.`);
      const remark = text(v.remark);
      if (!remark) return fieldErr("remark", "Say why");
      await db.update(hrmsExits).set({ status: "Cancelled", remark, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsExits.id, id));
      await hrmsAudit(ctx, "hrms.exit.cancel", "hrms_exits", id, { status: r.status }, { status: "Cancelled", remark });
      return okVoid("Exit cancelled · they stay on");
    },
  },
};
