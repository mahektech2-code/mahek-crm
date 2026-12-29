import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { hrmsBonuses, type HrmsBonus } from "@/db/schema";
import { inr, type ActionSpec, type FormSpec, type ListRow, type RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, inTx, nextSeries, ok, okVoid, paise, text, today, type HrmsScreenModule, type Values } from "../server";
import { BONUS_WORD, bonusStepRefusal, type BonusStatus, type BonusStep } from "../engines/bonus";
import { allPeople, byId, isActive } from "../services/people";
import { fdShort } from "../time";

/* ---------------------------------------------------------------------------
 * BONUS: HR adds one for a person, the Owner approves or rejects it, accounts
 * pays it. Who may take which step is `engines/bonus.ts`.
 * ------------------------------------------------------------------------- */

const money = (p: number) => inr(p) || "₹0";
const toPaise = (s: string | undefined) => paise(String(s ?? "").replace(/[₹,\s]/g, ""));
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const NEEDS: Record<BonusStep | "add", string> = {
  add: "Adding a bonus is HR’s: it needs the HR power",
  cancel: "Adding a bonus is HR’s: it needs the HR power",
  approve: "The Owner approves a bonus: it needs the “Approve payroll” power",
  reject: "The Owner decides a bonus: it needs the “Approve payroll” power",
  pay: "Accounts pays a bonus: it needs the “Pay salaries” power",
};
const holds = (ctx: HrmsContext, step: BonusStep | "add") => has(ctx, step === "pay" ? "pay" : step === "approve" || step === "reject" ? "payApprove" : "hr");

async function newForm(): Promise<FormSpec> {
  const people = (await allPeople()).filter(isActive);
  return {
    screen: "bonus",
    id: "new",
    title: "Add a bonus",
    sub: "It goes to the Owner for approval, then to accounts to pay.",
    submit: "Send for approval",
    header: [
      { k: "employee", l: "Employee", t: "select", req: true, opts: people.map((p) => p.id), optLabels: Object.fromEntries(people.map((p) => [p.id, `${p.name} · ${p.code}`])) },
      { k: "amount", l: "Amount (₹)", t: "num", req: true, min: 0 },
      { k: "bonusOn", l: "Date", t: "date", req: true },
      { k: "reason", l: "What it is for", t: "area", req: true },
    ],
    init: { bonusOn: today() },
  };
}

/** One audit code per step, spelled out: the audit log's wording test reads them. */
const AUDIT: Record<BonusStep, string> = { approve: "hrms.bonus.approve", reject: "hrms.bonus.reject", cancel: "hrms.bonus.cancel", pay: "hrms.bonus.pay" };

async function move(ctx: HrmsContext, id: string, step: BonusStep, to: BonusStatus, set: Partial<typeof hrmsBonuses.$inferInsert>, note: string, message: string) {
  const [b] = await db.select().from(hrmsBonuses).where(eq(hrmsBonuses.id, id));
  if (!b) return err("That bonus no longer exists.", "not_found");
  if (!holds(ctx, step)) return err(NEEDS[step], "not_permitted");
  const why = bonusStepRefusal({ status: b.status as BonusStatus, addedById: b.addedById, approvedById: b.approvedById }, step, ctx.user.id);
  if (why) return err(why, "not_permitted");
  /* Only from the status just read, so two people cannot both move it. */
  const done = await db
    .update(hrmsBonuses)
    .set({ ...set, status: to, updatedAt: new Date() })
    .where(and(eq(hrmsBonuses.id, id), eq(hrmsBonuses.status, b.status)))
    .returning({ id: hrmsBonuses.id });
  if (!done.length) return err("Someone else changed this at the same time. Reload and try again.");
  await hrmsAudit(ctx, AUDIT[step], "hrms_bonuses", id, { status: b.status }, { status: to, note: note || null });
  return okVoid(`${b.bonusNo} ${message}`);
}

function actionsFor(ctx: HrmsContext, b: HrmsBonus): ActionSpec[] {
  const people = { status: b.status as BonusStatus, addedById: b.addedById, approvedById: b.approvedById };
  const why = (step: BonusStep) => (!holds(ctx, step) ? NEEDS[step] : (bonusStepRefusal(people, step, ctx.user.id) ?? undefined));
  if (b.status === "waiting")
    return [
      { id: "approve", l: "Approve", primary: true, why: why("approve"), confirm: `Approve ${money(b.amountPaise)}? Accounts then pays it.` },
      { id: "reject", l: "Reject", why: why("reject"), prompt: { title: "Reject the bonus", submit: "Reject", fields: [{ k: "reason", l: "Why", t: "area", req: true }] } },
      { id: "cancel", l: "Cancel", why: why("cancel"), confirm: "Cancel this bonus? It stays on the list, marked Cancelled." },
    ];
  if (b.status === "approved")
    return [
      {
        id: "pay",
        l: "Mark paid",
        primary: true,
        why: why("pay"),
        prompt: { title: "Pay the bonus", sub: money(b.amountPaise), submit: "Mark paid", fields: [{ k: "utr", l: "UTR / reference", t: "text", req: true }, { k: "paidOn", l: "Paid on", t: "date", req: true }], init: { paidOn: today() } },
      },
    ];
  return [];
}

export const bonus: HrmsScreenModule = {
  key: "bonus",
  async load(ctx) {
    const [all, people] = await Promise.all([db.select().from(hrmsBonuses).orderBy(desc(hrmsBonuses.createdAt)), allPeople()]);
    const who = byId(people);
    const rows: ListRow[] = all.map((b) => {
      const name = who.get(b.employeeId)?.name ?? "";
      const status = BONUS_WORD[b.status as BonusStatus];
      const fields: RowField[] = [
        { l: "Employee", v: name },
        { l: "Amount", v: money(b.amountPaise) },
        { l: "Date", v: fdShort(b.bonusOn) },
        { l: "What it is for", v: b.reason },
        { l: "Added by", v: b.addedByName },
        { l: "Approved by", v: b.approvedByName ?? "" },
        { l: "Rejected", v: b.rejectReason ?? "" },
        { l: "Paid", v: b.paidOn ? `${fdShort(b.paidOn)} · ${b.paidByName ?? ""} · UTR ${b.utr ?? ""}` : "" },
      ].filter((f) => f.v !== "");
      return { id: b.id, v: { no: b.bonusNo, name, on: b.bonusOn, amount: b.amountPaise, reason: b.reason, status }, flags: [], title: `${b.bonusNo} · ${name}`, header: `${status} · ${money(b.amountPaise)}`, fields, actions: actionsFor(ctx, b) };
    });
    return {
      spec: {
        screen: "bonus",
        cols: [
          { k: "no", l: "No.", t: "b" },
          { k: "name", l: "Employee", t: "b" },
          { k: "on", l: "Date", t: "d" },
          { k: "amount", l: "Amount", t: "m" },
          { k: "reason", l: "For", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        sortDefault: ["on", -1],
        newForm: has(ctx, "hr") ? await newForm() : undefined,
        newLabel: "Add a bonus",
        noDataLine: "No bonus has been added.",
      },
      rows,
    };
  },
  forms: {
    async new(ctx, h: Values) {
      if (!holds(ctx, "add")) return err(NEEDS.add, "not_permitted");
      const employeeId = text(h.employee) ?? "";
      const amount = toPaise(h.amount);
      const bonusOn = text(h.bonusOn) ?? "";
      const reason = text(h.reason) ?? "";
      const person = (await allPeople()).find((p) => p.id === employeeId);
      if (!person || !isActive(person)) return fieldErr("employee", "Pick an employee who is working now");
      if (!amount || amount <= 0) return fieldErr("amount", "Enter the amount");
      if (!DATE.test(bonusOn)) return fieldErr("bonusOn", "Enter the date");
      if (!reason) return fieldErr("reason", "Say what it is for");
      const id = hrmsId("hbon");
      const box = { no: "" };
      const res = await inTx(async (tx) => {
        box.no = `BON-${String(await nextSeries(tx, "bonus")).padStart(4, "0")}`;
        await tx.insert(hrmsBonuses).values({ id, bonusNo: box.no, employeeId, amountPaise: amount, bonusOn, reason, addedById: ctx.user.id, addedByName: ctx.user.name });
        return ok({ id });
      });
      if (!res.ok) return res;
      await hrmsAudit(ctx, "hrms.bonus.add", "hrms_bonuses", id, null, { employeeId, amount, bonusOn, reason });
      return okVoid(`${box.no} sent for approval`);
    },
  },
  actions: {
    async approve(ctx, id) {
      return move(ctx, id, "approve", "approved", { approvedById: ctx.user.id, approvedByName: ctx.user.name, approvedAt: new Date() }, "", "approved");
    },
    async reject(ctx, id, v: Values) {
      const reason = text(v.reason) ?? "";
      if (!reason) return fieldErr("reason", "Say why");
      return move(ctx, id, "reject", "rejected", { rejectReason: reason }, reason, "rejected");
    },
    async cancel(ctx, id) {
      return move(ctx, id, "cancel", "cancelled", {}, "", "cancelled");
    },
    async pay(ctx, id, v: Values) {
      const utr = text(v.utr) ?? "";
      const paidOn = text(v.paidOn) ?? "";
      if (!utr) return fieldErr("utr", "Enter the payment UTR number");
      if (!DATE.test(paidOn) || paidOn > today()) return fieldErr("paidOn", "Enter a payment date that is not in the future");
      return move(ctx, id, "pay", "paid", { paidById: ctx.user.id, paidByName: ctx.user.name, paidOn, utr }, `UTR ${utr}`, "paid");
    },
  },
};
