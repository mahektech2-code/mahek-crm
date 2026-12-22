import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { hrmsStatutoryVersions, type HrmsStatutoryVersion } from "@/db/schema";
import type { ActionSpec, FormSpec, ListRow, RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, inTx, nextSeries, ok, okVoid, text, today, type HrmsScreenModule, type Values } from "../server";
import { changeLines, effectiveFromRefusal, label, nextMonth, statutoryStepRefusal, valuesFromForm, valuesToForm, type StatutoryStatus, type StatutoryStep, type StatutoryValues } from "../engines/statutory";
import { lockedThroughMonth, ratesFor, versionById, versionsNewestFirst } from "../services/statutory";
import { calendarDate } from "@/lib/business-date";
import { fdShort } from "../time";

/* ---------------------------------------------------------------------------
 * STATUTORY RATES (HRMS PRD §8, §15): PF, ESIC, PT and the February divisor,
 * changed by Admin draft → HR review → Owner approval, from the first of a
 * month no payroll has approved yet. The rules are `engines/statutory.ts`;
 * what a month is worked on is `services/statutory.ts`.
 * ------------------------------------------------------------------------- */

const stamp = () => new Date();

/** One audit code per step, spelled out: the audit log's wording test reads them. */
const AUDIT: Record<StatutoryStep, string> = {
  edit: "hrms.statutory.edit",
  submit: "hrms.statutory.submit",
  withdraw: "hrms.statutory.withdraw",
  review: "hrms.statutory.review",
  sendBack: "hrms.statutory.sendBack",
  approve: "hrms.statutory.approve",
  reject: "hrms.statutory.reject",
};
const prevMonthOf = (d: string) => {
  const m = d.slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
};
const history = (ctx: HrmsContext, v: HrmsStatutoryVersion, act: string, note: string) => [...v.history, { at: stamp().toISOString(), by: ctx.user.name, act, note }];

/** The power each step needs; the people rules are the engine's. */
function holds(ctx: HrmsContext, step: StatutoryStep): boolean {
  switch (step) {
    case "edit":
    case "submit":
    case "withdraw":
      return has(ctx, "admin");
    case "review":
      return has(ctx, "hr");
    case "sendBack":
      return has(ctx, "hr") || has(ctx, "payApprove");
    case "approve":
    case "reject":
      return has(ctx, "payApprove");
  }
}
const NEEDS: Record<StatutoryStep, string> = {
  edit: "Drafting a statutory change is the Admin’s: it needs the HRMS administration power",
  submit: "Drafting a statutory change is the Admin’s: it needs the HRMS administration power",
  withdraw: "Drafting a statutory change is the Admin’s: it needs the HRMS administration power",
  review: "HR reviews a statutory change: it needs the HR power",
  sendBack: "Sending a statutory change back needs the HR power or the Owner’s “Approve payroll” power",
  approve: "The Owner approves a statutory change: it needs the “Approve payroll” power",
  reject: "The Owner decides a statutory change: it needs the “Approve payroll” power",
};

function refusal(ctx: HrmsContext, v: HrmsStatutoryVersion | undefined, step: StatutoryStep) {
  if (!v) return err("That statutory change no longer exists.", "not_found");
  if (!holds(ctx, step)) return err(NEEDS[step], "not_permitted");
  const why = statutoryStepRefusal({ status: v.status as StatutoryStatus, draftedById: v.draftedById, reviewedById: v.reviewedById }, step, ctx.user.id);
  return why ? err(why, "not_permitted") : null;
}

/* ------------------------------------------------------------------ form */

async function statutoryForm(version?: HrmsStatutoryVersion): Promise<FormSpec> {
  const init = version ? valuesToForm(version.values as unknown as StatutoryValues) : valuesToForm((await ratesFor(today().slice(0, 7))).values);
  const locked = await lockedThroughMonth();
  const earliest = nextMonth(locked ?? today().slice(0, 7));
  return {
    screen: "statutory",
    id: version ? "edit" : "new",
    title: version ? `Edit ${version.versionNo}` : "Draft a statutory change",
    sub: `Starts on the first of a month, ${earliest} at the earliest. HR reviews it, then the Owner approves it; nothing changes until then. The boxes hold the rates in force today.`,
    submit: version ? "Save draft" : "Save draft",
    header: [
      { k: "effective", l: "Takes effect from", t: "date", req: true, hint: "The first day of a month." },
      { k: "reason", l: "Why it changes", t: "area", req: true, hint: "The notification, the law and its date — what HR and the Owner will check it against." },
      { k: "pfRate", l: "Employee PF rate (%)", t: "text", req: true, sec: "Provident fund" },
      { k: "pfCap", l: "PF cap (₹)", t: "text", req: true, hint: "The most PF is taken on." },
      { k: "pfEmployerExtra", l: "Employer PF extra (%)", t: "text", req: true },
      { k: "esicEmployee", l: "Employee ESIC (%)", t: "text", req: true, sec: "ESIC" },
      { k: "esicEmployer", l: "Employer ESIC (%)", t: "text", req: true },
      { k: "esicCeiling", l: "ESIC ceiling (₹ gross)", t: "text", req: true, hint: "ESIC applies under this gross." },
      { k: "ptMale", l: "PT slabs, male", t: "text", sec: "Professional tax", hint: "Up to each gross (₹), the tax: like 7500=0, 10000=175. Each limit above the last." },
      { k: "ptFemale", l: "PT slabs, female", t: "text", hint: "Like 25000=0." },
      { k: "ptRest", l: "PT above the last slab (₹)", t: "text", req: true },
      { k: "ptFebruary", l: "PT in February (₹)", t: "text", req: true },
      { k: "februaryDays", l: "February divisor (days)", t: "text", req: true, sec: "Loss of pay", hint: "The days February is divided into — 28 to 31." },
    ],
    init: { effective: version?.effectiveFrom ?? "", reason: version?.reason ?? "", ...init },
  };
}

async function saveDraft(ctx: HrmsContext, h: Values, existing?: HrmsStatutoryVersion) {
  if (!has(ctx, "admin")) return err(NEEDS.edit, "not_permitted");
  if (existing) {
    const why = refusal(ctx, existing, "edit");
    if (why) return why;
  }
  const effective = text(h.effective) ?? "";
  const reason = text(h.reason);
  if (!reason) return fieldErr("reason", "Say why the rates change");
  const locked = await lockedThroughMonth();
  const dateWhy = effectiveFromRefusal(effective, locked);
  if (dateWhy) return fieldErr("effective", dateWhy);
  const read = valuesFromForm(h);
  if (!read.ok) return fieldErr(read.field, read.message);
  const inForce = (await ratesFor(prevMonthOf(effective))).values;
  if (!changeLines(inForce, read.values).length) return err("Nothing changes: these are the rates already in force before that date.", "rule_violation");

  const res = await inTx(async (tx) => {
    if (existing) {
      const done = await tx
        .update(hrmsStatutoryVersions)
        .set({ effectiveFrom: effective, reason, values: read.values as unknown as Record<string, unknown>, history: history(ctx, existing, "Edited", ""), updatedAt: stamp() })
        .where(and(eq(hrmsStatutoryVersions.id, existing.id), eq(hrmsStatutoryVersions.status, "draft")))
        .returning({ id: hrmsStatutoryVersions.id });
      if (!done.length) return err("Someone else changed this at the same time. Reload and try again.");
      return ok({ id: existing.id, no: existing.versionNo });
    }
    const no = `STAT-${String(await nextSeries(tx, "statutory")).padStart(4, "0")}`;
    const id = hrmsId("hstat");
    await tx.insert(hrmsStatutoryVersions).values({
      id,
      versionNo: no,
      effectiveFrom: effective,
      values: read.values as unknown as Record<string, unknown>,
      reason,
      status: "draft",
      draftedById: ctx.user.id,
      draftedByName: ctx.user.name,
      history: [{ at: stamp().toISOString(), by: ctx.user.name, act: "Drafted", note: reason }],
    });
    return ok({ id, no });
  });
  if (!res.ok) return res;
  const saved = res.data as { id: string; no: string };
  await hrmsAudit(ctx, existing ? "hrms.statutory.edit" : "hrms.statutory.draft", "hrms_statutory_versions", saved.id, existing ? { values: existing.values } : null, { effective, values: read.values });
  return okVoid(`${saved.no} saved as a draft · send it for HR review when it is ready`);
}

/* ------------------------------------------------------------ transitions */

type Change = { to: StatutoryStatus; act: string; set?: Partial<typeof hrmsStatutoryVersions.$inferInsert> };

async function move(ctx: HrmsContext, id: string, step: StatutoryStep, from: StatutoryStatus[], change: (v: HrmsStatutoryVersion) => Change, note: string, message: string) {
  const v = await versionById(id);
  const why = refusal(ctx, v, step);
  if (why) return why;
  const c = change(v!);
  const done = await db
    .update(hrmsStatutoryVersions)
    .set({ status: c.to, ...c.set, history: history(ctx, v!, c.act, note), updatedAt: stamp() })
    .where(and(eq(hrmsStatutoryVersions.id, id), eq(hrmsStatutoryVersions.status, v!.status)))
    .returning({ id: hrmsStatutoryVersions.id });
  if (!done.length || !from.includes(v!.status as StatutoryStatus)) return err("Someone else changed this at the same time. Reload and try again.");
  await hrmsAudit(ctx, AUDIT[step], "hrms_statutory_versions", id, { status: v!.status }, { status: c.to, note });
  return okVoid(message.replace("{no}", v!.versionNo));
}

const needNote = (values: Values, field: string, msg: string) => (text(values[field]) ? null : fieldErr(field, msg));

/* ------------------------------------------------------------------ rows */

function actionsFor(ctx: HrmsContext, v: HrmsStatutoryVersion): ActionSpec[] {
  const people = { status: v.status as StatutoryStatus, draftedById: v.draftedById, reviewedById: v.reviewedById };
  const mk = (step: StatutoryStep, a: ActionSpec): ActionSpec | null => {
    const why = !holds(ctx, step) ? NEEDS[step] : statutoryStepRefusal(people, step, ctx.user.id);
    return why ? { ...a, why } : a;
  };
  const out: (ActionSpec | null)[] = [];
  const s = v.status as StatutoryStatus;
  if (s === "draft") {
    out.push(mk("submit", { id: "submit", l: "Send for HR review", primary: true, confirm: "Send this draft to HR for review? You cannot change it once it is with HR." }));
    out.push(mk("edit", { id: "edit", l: "Edit", loadsForm: true }));
    out.push(mk("withdraw", { id: "withdraw", l: "Withdraw", prompt: { title: "Withdraw this change", submit: "Withdraw", fields: [{ k: "note", l: "Why", t: "area", req: true }] } }));
  }
  if (s === "in_review") {
    out.push(mk("review", { id: "review", l: "Reviewed — send to the Owner", primary: true, prompt: { title: "Review this change", sub: "You have checked it against the notification.", submit: "Send to the Owner", fields: [{ k: "note", l: "What you checked", t: "area", req: true }] } }));
    out.push(mk("sendBack", { id: "sendBack", l: "Send back", prompt: { title: "Send back to the drafter", submit: "Send back", fields: [{ k: "note", l: "What to fix", t: "area", req: true }] } }));
    out.push(mk("withdraw", { id: "withdraw", l: "Withdraw", prompt: { title: "Withdraw this change", submit: "Withdraw", fields: [{ k: "note", l: "Why", t: "area", req: true }] } }));
  }
  if (s === "awaiting_owner") {
    out.push(mk("approve", { id: "approve", l: "Approve", primary: true, confirm: `Approve ${v.versionNo}? From ${fdShort(v.effectiveFrom)} every payroll month is worked on these rates.` }));
    out.push(mk("reject", { id: "reject", l: "Reject", prompt: { title: "Reject this change", submit: "Reject", fields: [{ k: "note", l: "Why", t: "area", req: true }] } }));
    out.push(mk("sendBack", { id: "sendBack", l: "Send back", prompt: { title: "Send back to the drafter", submit: "Send back", fields: [{ k: "note", l: "What to fix", t: "area", req: true }] } }));
  }
  return out.filter((x): x is ActionSpec => !!x);
}

async function rowOf(ctx: HrmsContext, v: HrmsStatutoryVersion): Promise<ListRow> {
  const before = (await ratesFor(prevMonthOf(v.effectiveFrom))).values;
  const lines = changeLines(before, v.values as unknown as StatutoryValues);
  const fields: RowField[] = [
    { l: "Takes effect from", v: fdShort(v.effectiveFrom) },
    { l: "Why", v: v.reason },
    { l: "What changes", v: lines.join("\n") || "Nothing against the rates before it", der: true },
    { l: "Drafted by", v: v.draftedByName },
    { l: "Reviewed by", v: v.reviewedByName ? `${v.reviewedByName}${v.reviewedAt ? ` · ${fdShort(calendarDate(v.reviewedAt))}` : ""}` : "" },
    { l: v.status === "rejected" ? "Rejected by" : "Approved by", v: v.decidedByName ? `${v.decidedByName}${v.decidedAt ? ` · ${fdShort(calendarDate(v.decidedAt))}` : ""}` : "" },
    { l: "History", v: v.history.map((h) => `${h.by}: ${h.act}${h.note ? ` — ${h.note}` : ""}`).join("\n"), der: true },
  ].filter((f) => f.v !== "");
  return {
    id: v.id,
    v: { no: v.versionNo, effective: v.effectiveFrom, status: label(v.status as StatutoryStatus), by: v.draftedByName, changes: lines.length },
    flags: [],
    title: `${v.versionNo} · from ${fdShort(v.effectiveFrom)}`,
    header: `${label(v.status as StatutoryStatus)} · drafted by ${v.draftedByName}`,
    fields,
    actions: actionsFor(ctx, v),
  };
}

/* ---------------------------------------------------------------- module */

export const statutory: HrmsScreenModule = {
  key: "statutory",
  async load(ctx) {
    const [versions, current] = await Promise.all([versionsNewestFirst(), ratesFor(today().slice(0, 7))]);
    const inForce = current.version ? `${current.version.versionNo}, from ${fdShort(current.version.effectiveFrom)}` : "the stored settings";
    return {
      spec: {
        screen: "statutory",
        cols: [
          { k: "no", l: "Change", t: "b" },
          { k: "effective", l: "From", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "by", l: "Drafted by", t: "t" },
          { k: "changes", l: "Lines changed", t: "n" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        groups: ["status"],
        sortDefault: ["effective", -1],
        newForm: has(ctx, "admin") ? await statutoryForm() : undefined,
        newLabel: "Draft a change",
        noDataLine: `No statutory change has been made through this workflow. Payroll is worked on ${inForce}. An Admin drafts a change, HR reviews it, the Owner approves it.`,
      },
      rows: await Promise.all(versions.map((v) => rowOf(ctx, v))),
    };
  },
  formLoaders: {
    async edit(ctx, id) {
      const v = await versionById(id);
      if (!v || refusal(ctx, v, "edit")) return null;
      return statutoryForm(v);
    },
  },
  forms: {
    async new(ctx, h) {
      return saveDraft(ctx, h);
    },
    async edit(ctx, h, _lines, recordId) {
      const v = recordId ? await versionById(recordId) : undefined;
      if (!v) return err("That statutory change no longer exists.", "not_found");
      return saveDraft(ctx, h, v);
    },
  },
  actions: {
    async submit(ctx, id) {
      return move(ctx, id, "submit", ["draft"], () => ({ to: "in_review", act: "Sent for HR review" }), "", "{no} is with HR for review");
    },
    async withdraw(ctx, id, v) {
      const missing = needNote(v, "note", "Say why");
      if (missing) return missing;
      return move(ctx, id, "withdraw", ["draft", "in_review"], () => ({ to: "withdrawn", act: "Withdrawn" }), text(v.note) ?? "", "{no} withdrawn");
    },
    async review(ctx, id, v) {
      const missing = needNote(v, "note", "Say what you checked");
      if (missing) return missing;
      return move(ctx, id, "review", ["in_review"], () => ({ to: "awaiting_owner", act: "Reviewed by HR", set: { reviewedById: ctx.user.id, reviewedByName: ctx.user.name, reviewedAt: stamp() } }), text(v.note) ?? "", "{no} reviewed · now with the Owner");
    },
    async sendBack(ctx, id, v) {
      const missing = needNote(v, "note", "Say what to fix");
      if (missing) return missing;
      return move(ctx, id, "sendBack", ["in_review", "awaiting_owner"], () => ({ to: "draft", act: "Sent back", set: { reviewedById: null, reviewedByName: null, reviewedAt: null } }), text(v.note) ?? "", "{no} sent back to its drafter");
    },
    async approve(ctx, id) {
      const v = await versionById(id);
      /* Payroll may have moved on since it was drafted: a change never starts inside a month already approved. */
      if (v) {
        const dateWhy = effectiveFromRefusal(v.effectiveFrom, await lockedThroughMonth());
        if (dateWhy && holds(ctx, "approve")) return err(`${dateWhy} Reject this and draft it again from a later month.`, "rule_violation");
      }
      return move(ctx, id, "approve", ["awaiting_owner"], () => ({ to: "approved", act: "Approved", set: { decidedById: ctx.user.id, decidedByName: ctx.user.name, decidedAt: stamp() } }), "", "{no} approved · payroll from its date is worked on these rates");
    },
    async reject(ctx, id, v) {
      const missing = needNote(v, "note", "Say why");
      if (missing) return missing;
      return move(ctx, id, "reject", ["awaiting_owner"], () => ({ to: "rejected", act: "Rejected", set: { decidedById: ctx.user.id, decidedByName: ctx.user.name, decidedAt: stamp() } }), text(v.note) ?? "", "{no} rejected");
    },
  },
};
