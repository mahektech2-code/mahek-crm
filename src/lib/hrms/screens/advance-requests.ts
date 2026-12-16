import "server-only";
import { desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { hrmsAdvanceRequests, hrmsAdvances, users, type HrmsAdvanceRequest } from "@/db/schema";
import { calendarDate } from "@/lib/business-date";
import { fdLong, inr, type ActionSpec, type FormSpec, type ListRow, type RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, inTx, nextSeries, okVoid, paise, refuse, stampLine, text, today, type HrmsScreenModule, type Values } from "../server";
import { allPeople, byId } from "../services/people";
import { advanceStanding } from "../services/advances";
import { ADVANCE_STAGES, advanceOpen, monthlyRecovery, verdictLine } from "../engines/advance";
import { hrmsLink } from "../registry";
import { powerHolderUserIds, tell, usersOfEmployees } from "../services/notify";

/* ---------------------------------------------------------------------------
 * SALARY ADVANCE REQUESTS (Dec 2026, PRD §10.4).
 *
 * Anybody asks for their own advance; it then passes three desks, each a
 * different person: HR VERIFIES it (the HR power), management APPROVES it
 * (Prepare and approve salaries) and accounts PAYS it (Pay salaries). Paying
 * writes the `hrms_advances` row salaries recover from, so the balance stays
 * derived in one place (`screens/pay.ts`). Nobody acts on their own request,
 * and whoever verified a request cannot also approve it — the maker-checker
 * rule the PRD asks for on anything that moves money.
 *
 * The limit (`engines/advance.ts`) is checked when it is asked and again when
 * it is approved, because a salary or another request may have moved the
 * figures in between; what the person was told is kept on the row.
 * ------------------------------------------------------------------------- */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const toPaise = (s: string | undefined) => paise(String(s ?? "").replace(/[₹,\s]/g, ""));

/** Who may see everybody's requests: anyone holding one of the three desks. */
const decides = (ctx: HrmsContext) => has(ctx, "hr") || has(ctx, "payroll") || has(ctx, "pay");

async function namesOf(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** What the next desk is, in words, for the row's header and the person asking. */
export function advanceWaitingOn(status: string): string {
  if (status === "Requested") return "Waiting for HR to verify";
  if (status === "Verified") return "Waiting for management to approve";
  if (status === "Approved") return "Waiting for accounts to pay";
  if (status === "Paid") return "Paid";
  if (status === "Declined") return "Declined";
  return "Withdrawn";
}

function rowActions(ctx: HrmsContext, r: HrmsAdvanceRequest): ActionSpec[] {
  const own = r.employeeId === ctx.employee?.id;
  const a: ActionSpec[] = [];
  const notOwn = own ? "Your own request is decided by someone else" : undefined;
  if (r.status === "Requested" && has(ctx, "hr"))
    a.push({ id: "verify", l: "Verify", primary: true, why: notOwn, confirm: `Verify ${money(r.amountPaise)}? It goes to management for approval.` });
  if (r.status === "Verified" && has(ctx, "payroll"))
    a.push({
      id: "approve",
      l: "Approve",
      primary: true,
      why: notOwn ?? (r.verifiedById === ctx.user.id ? "You verified this request, so someone else approves it" : undefined),
      confirm: `Approve ${money(r.amountPaise)}? Accounts then pays it.`,
    });
  if (r.status === "Approved" && has(ctx, "pay"))
    a.push({
      id: "pay",
      l: "Mark paid",
      primary: true,
      why: notOwn,
      prompt: {
        title: "Mark the advance paid",
        sub: `${money(r.amountPaise)} · recovered from salary over ${r.months} month${r.months === 1 ? "" : "s"}`,
        submit: "Mark paid",
        init: { paidOn: today(), utr: "" },
        fields: [
          { k: "paidOn", l: "Paid on", t: "date", req: true },
          { k: "utr", l: "UTR or reference", t: "text", req: true },
        ],
      },
    });
  const desk = (r.status === "Requested" && has(ctx, "hr")) || (r.status === "Verified" && has(ctx, "payroll")) || (r.status === "Approved" && has(ctx, "pay"));
  if (desk && !own) a.push({ id: "decline", l: "Decline", prompt: { title: "Decline advance request", sub: money(r.amountPaise), submit: "Decline", fields: [{ k: "remark", l: "Why", t: "area", req: true }] } });
  if (own && (r.status === "Requested" || r.status === "Verified"))
    a.push({ id: "withdraw", l: "Withdraw", confirm: "Withdraw this advance request? Nobody will act on it." });
  return a;
}

async function requestForm(ctx: HrmsContext): Promise<FormSpec | undefined> {
  const me = ctx.employee;
  if (!me) return undefined;
  const s = await advanceStanding(me.id);
  if (!s) return undefined;
  const months = Array.from({ length: s.maxMonths }, (_, i) => String(i + 1));
  return {
    screen: "advanceRequests",
    id: "new",
    title: "Ask for a salary advance",
    sub: `${verdictLine(s.verdict, money)} Advances are interest-free and recovered from your salary. HR verifies, management approves and accounts pays.`,
    submit: "Send request",
    init: { months: String(Math.min(3, s.maxMonths)) },
    header: [
      { k: "amount", l: "Amount (₹)", t: "num", req: true, min: 0 },
      { k: "months", l: "Repay over (months)", t: "select", req: true, opts: months },
      { k: "reason", l: "What it is for", t: "area", req: true },
    ],
  };
}

async function load(ctx: HrmsContext, wantAll: boolean) {
  const me = ctx.employee?.id;
  return wantAll
    ? db.select().from(hrmsAdvanceRequests).orderBy(desc(hrmsAdvanceRequests.appliedOn), desc(hrmsAdvanceRequests.createdAt))
    : me
      ? db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.employeeId, me)).orderBy(desc(hrmsAdvanceRequests.appliedOn), desc(hrmsAdvanceRequests.createdAt))
      : [];
}

async function tellEmployee(ctx: HrmsContext, r: HrmsAdvanceRequest, title: string, body: string) {
  await tell("hrms.advance.decided", {
    message: { title, body, href: hrmsLink("advanceRequests", { open: r.id }) },
    to: { employee: await usersOfEmployees([r.employeeId]) },
    actorId: ctx.user.id,
  });
}

async function fetchRow(id: string) {
  const [r] = await db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.id, id));
  return r ?? null;
}

const gone = () => err("That request no longer exists.", "not_found");

export const advanceRequests: HrmsScreenModule = {
  key: "advanceRequests",
  async load(ctx, q) {
    const wide = decides(ctx);
    const scope = wide && q.scope !== "mine" ? "all" : "mine";
    const [rows, people, form] = await Promise.all([load(ctx, scope === "all"), allPeople(), requestForm(ctx)]);
    const pb = byId(people);
    const names = await namesOf(rows.flatMap((r) => [r.verifiedById, r.approvedById, r.paidById, r.declinedById]));
    return {
      spec: {
        screen: "advanceRequests",
        cols: [
          { k: "applied", l: "Asked on", t: "d" },
          { k: "no", l: "No.", t: "t" },
          { k: "emp", l: "Employee", t: "b" },
          { k: "amount", l: "Amount", t: "m" },
          { k: "months", l: "Months", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "reason", l: "For", t: "t" },
        ],
        hidden: [],
        chips: "status",
        sortDefault: ["applied", -1],
        newForm: form,
        newLabel: "Ask for an advance",
        download: wide,
        noDataLine: wide ? "No advance requests yet." : "You have not asked for a salary advance.",
        hrms: { scope: { current: scope, options: wide ? ["mine", "all"] : ["mine"] } },
      },
      rows: rows.map((r): ListRow => {
        const p = pb.get(r.employeeId);
        const trail: RowField[] = [];
        if (r.verifiedAt) trail.push({ l: "Verified by HR", v: `${names.get(r.verifiedById ?? "") ?? ""} · ${fdLong(calendarDate(r.verifiedAt))}` });
        if (r.approvedAt) trail.push({ l: "Approved", v: `${names.get(r.approvedById ?? "") ?? ""} · ${fdLong(calendarDate(r.approvedAt))}` });
        if (r.paidOn) trail.push({ l: "Paid", v: `${fdLong(r.paidOn)} · ${r.utr ?? ""} · ${names.get(r.paidById ?? "") ?? ""}` });
        if (r.declinedAt) trail.push({ l: "Declined", v: `${names.get(r.declinedById ?? "") ?? ""} · ${r.remark ?? ""}` });
        return {
          id: r.id,
          v: { applied: r.appliedOn, no: r.reqNo, emp: p?.name ?? "", amount: r.amountPaise, months: String(r.months), status: r.status, reason: r.reason },
          flags: [...(advanceOpen(r.status) ? [] : ["done"]), ...(r.employeeId === ctx.employee?.id ? ["mine"] : [])],
          title: `${p?.name ?? ""} · ${money(r.amountPaise)}`,
          header: `${r.reqNo} · ${advanceWaitingOn(r.status)}`,
          fields: [
            { l: "Employee", v: p ? `${p.name} · ${p.code}` : "" },
            { l: "Amount", v: money(r.amountPaise) },
            { l: "Repay over", v: `${r.months} month${r.months === 1 ? "" : "s"} · about ${money(monthlyRecovery(r.amountPaise, r.months))} a month` },
            { l: "What it is for", v: r.reason },
            { l: "Limit when asked", v: money(r.capPaise), der: true },
            { l: "Already owed when asked", v: money(r.owedPaise), der: true },
            { l: "Stage", v: `${Math.max(1, ADVANCE_STAGES.indexOf(r.status as (typeof ADVANCE_STAGES)[number]) + 1)} of ${ADVANCE_STAGES.length} · ${advanceWaitingOn(r.status)}`, der: true },
            ...trail,
          ],
          actions: rowActions(ctx, r),
          by: stampLine(p?.name, r.createdAt),
        };
      }),
    };
  },
  actions: {
    async verify(ctx, id) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "hr")) return err("Verifying an advance needs the HR power.", "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own request is verified by someone else.", "not_permitted");
      if (r.status !== "Requested") return err(`This request is already ${r.status.toLowerCase()}.`);
      await db.update(hrmsAdvanceRequests).set({ status: "Verified", verifiedById: ctx.user.id, verifiedAt: new Date(), updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAdvanceRequests.id, id));
      await hrmsAudit(ctx, "hrms.advanceRequest.verify", "hrms_advance_requests", id, { status: r.status }, { status: "Verified" });
      const p = byId(await allPeople()).get(r.employeeId);
      await tell("hrms.advance.verified", {
        message: { title: `Advance to approve: ${p?.name ?? ""}`, body: `${money(r.amountPaise)} over ${r.months} months · ${r.reason}`, kind: "warn", href: hrmsLink("advanceRequests", { scope: "all", open: id }) },
        to: { approvers: (await powerHolderUserIds("payroll")).filter((u) => u !== ctx.user.id) },
        actorId: ctx.user.id,
      });
      await tellEmployee(ctx, r, "HR verified your advance request", `${money(r.amountPaise)} · now with management`);
      return okVoid("Verified · sent to management");
    },
    async approve(ctx, id) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "payroll")) return err("Approving an advance needs the “Prepare and approve salaries” power.", "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own request is approved by someone else.", "not_permitted");
      if (r.verifiedById === ctx.user.id) return err("You verified this request, so someone else approves it.", "not_permitted");
      if (r.status !== "Verified") return err(r.status === "Requested" ? "HR verifies this request first." : `This request is already ${r.status.toLowerCase()}.`);
      /* The figures may have moved since it was asked: a salary recovered some, or another request was paid. */
      const s = await advanceStanding(r.employeeId, { amountPaise: r.amountPaise, exceptRequestId: r.id });
      if (s && s.verdict.kind !== "ok") return err(`Not within the limit any more. ${verdictLine(s.verdict, money)}`);
      await db.update(hrmsAdvanceRequests).set({ status: "Approved", approvedById: ctx.user.id, approvedAt: new Date(), updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAdvanceRequests.id, id));
      await hrmsAudit(ctx, "hrms.advanceRequest.approve", "hrms_advance_requests", id, { status: r.status }, { status: "Approved" });
      const p = byId(await allPeople()).get(r.employeeId);
      await tell("hrms.advance.approved", {
        message: { title: `Advance to pay: ${p?.name ?? ""}`, body: `${money(r.amountPaise)} · approved`, kind: "warn", href: hrmsLink("advanceRequests", { scope: "all", open: id }) },
        to: { payers: (await powerHolderUserIds("pay")).filter((u) => u !== ctx.user.id) },
        actorId: ctx.user.id,
      });
      await tellEmployee(ctx, r, "Your advance is approved", `${money(r.amountPaise)} · accounts pays it next`);
      return okVoid("Approved · sent to accounts");
    },
    async pay(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (!has(ctx, "pay")) return err("Paying an advance needs the “Pay salaries” power.", "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own advance is paid by someone else.", "not_permitted");
      if (r.status !== "Approved") return err(r.status === "Paid" ? "This advance is already paid." : "Management approves this request before it is paid.");
      const paidOn = text(v.paidOn);
      if (!paidOn || !/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) return fieldErr("paidOn", "Enter the date it was paid");
      if (paidOn > today()) return fieldErr("paidOn", "That date has not come yet");
      const utr = text(v.utr);
      if (!utr) return fieldErr("utr", "Enter the UTR or the payment reference");
      const res = await inTx(async (tx) => {
        const [now] = await tx.select({ status: hrmsAdvanceRequests.status }).from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.id, id)).for("update");
        if (now?.status !== "Approved") return refuse(err("Somebody else has just acted on this request."));
        const advanceId = hrmsId("hadv");
        await tx.insert(hrmsAdvances).values({
          id: advanceId,
          employeeId: r.employeeId,
          date: paidOn,
          amountPaise: r.amountPaise,
          remark: `${r.reqNo} · over ${r.months} month${r.months === 1 ? "" : "s"} · ${r.reason}`,
          createdById: ctx.user.id,
        });
        await tx
          .update(hrmsAdvanceRequests)
          .set({ status: "Paid", paidById: ctx.user.id, paidAt: new Date(), paidOn, utr, advanceId, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(eq(hrmsAdvanceRequests.id, id));
        return okVoid("Paid");
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.advanceRequest.pay", "hrms_advance_requests", id, { status: r.status }, { status: "Paid", paidOn, utr });
      await tellEmployee(ctx, r, "Your advance is paid", `${money(r.amountPaise)} · ${fdLong(paidOn)} · recovered from salary over ${r.months} months`);
      return okVoid("Paid · the advance is on their account");
    },
    async decline(ctx, id, v: Values) {
      const r = await fetchRow(id);
      if (!r) return gone();
      const desk = (r.status === "Requested" && has(ctx, "hr")) || (r.status === "Verified" && has(ctx, "payroll")) || (r.status === "Approved" && has(ctx, "pay"));
      if (!desk) return err(advanceOpen(r.status) ? "Only the desk this request is waiting on declines it." : `This request is already ${r.status.toLowerCase()}.`, "not_permitted");
      if (r.employeeId === ctx.employee?.id) return err("Your own request is decided by someone else.", "not_permitted");
      const remark = text(v.remark);
      if (!remark) return fieldErr("remark", "Say why, so they know what to do instead.");
      await db.update(hrmsAdvanceRequests).set({ status: "Declined", declinedById: ctx.user.id, declinedAt: new Date(), remark, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAdvanceRequests.id, id));
      await hrmsAudit(ctx, "hrms.advanceRequest.decline", "hrms_advance_requests", id, { status: r.status }, { status: "Declined", remark });
      await tellEmployee(ctx, r, "Your advance request was declined", `${money(r.amountPaise)} · ${remark}`);
      return okVoid("Declined");
    },
    async withdraw(ctx, id) {
      const r = await fetchRow(id);
      if (!r) return gone();
      if (r.employeeId !== ctx.employee?.id) return err("Only the person who asked withdraws a request.", "not_permitted");
      if (r.status !== "Requested" && r.status !== "Verified") return err(r.status === "Approved" ? "It is already approved; ask HR to stop the payment." : `This request is already ${r.status.toLowerCase()}.`);
      await db.update(hrmsAdvanceRequests).set({ status: "Withdrawn", updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsAdvanceRequests.id, id));
      await hrmsAudit(ctx, "hrms.advanceRequest.withdraw", "hrms_advance_requests", id, { status: r.status }, { status: "Withdrawn" });
      return okVoid("Withdrawn");
    },
  },
  forms: {
    async new(ctx, h) {
      return askForAdvance(ctx, { amount: h.amount, months: h.months, reason: h.reason });
    },
  },
};

/**
 * Ask for an advance for yourself — the form above and the handset both
 * land here, so the limit is checked once.
 */
export async function askForAdvance(ctx: Pick<HrmsContext, "employee" | "user" | "level">, h: { amount?: string; months?: string; reason?: string }) {
  const me = ctx.employee;
  if (!me) return err("Your account is not linked to an employee record, so HRMS cannot take a request from it. Ask HR to link it.");
  const amount = toPaise(h.amount);
  if (amount == null || amount <= 0) return fieldErr("amount", "Enter how much you need");
  const months = Number(h.months);
  const s = await advanceStanding(me.id, { amountPaise: amount });
  if (!s) return err("Your employee record could not be read.");
  if (!Number.isInteger(months) || months < 1 || months > s.maxMonths) return fieldErr("months", `Choose between 1 and ${s.maxMonths} months`);
  const reason = text(h.reason);
  if (!reason) return fieldErr("reason", "Say what it is for");
  if (s.verdict.kind !== "ok") return s.verdict.kind === "over" ? fieldErr("amount", verdictLine(s.verdict, money)) : err(verdictLine(s.verdict, money));
  const id = hrmsId("hadr");
  const box = { reqNo: "" };
  const res = await inTx(async (tx) => {
    box.reqNo = `ADV-${String(await nextSeries(tx, "advanceRequest")).padStart(4, "0")}`;
    await tx.insert(hrmsAdvanceRequests).values({
      id,
      reqNo: box.reqNo,
      employeeId: me.id,
      appliedOn: today(),
      amountPaise: amount,
      months,
      reason,
      status: "Requested",
      capPaise: s.verdict.capPaise,
      owedPaise: s.owedPaise,
      createdById: ctx.user.id,
    });
    return okVoid("ok");
  });
  if (!res.ok) return res;
  await hrmsAudit(ctx as HrmsContext, "hrms.advanceRequest.raise", "hrms_advance_requests", id, null, { amount, months });
  await tell("hrms.advance.requested", {
    message: { title: `Advance requested by ${me.name}`, body: `${money(amount)} over ${months} months · ${reason}`, kind: "warn", href: hrmsLink("advanceRequests", { scope: "all", open: id }) },
    to: { hr: (await powerHolderUserIds("hr")).filter((u) => u !== ctx.user.id) },
    actorId: ctx.user.id,
  });
  return okVoid(`${box.reqNo} sent · HR verifies it first`);
}
