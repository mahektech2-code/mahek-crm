import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsExitDisputes, hrmsExits, hrmsResignations } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import { err, fieldErr, okVoid, type Result } from "@/lib/result";
import { has, type HrmsContext } from "../access";
import { fnfTotals, regularPayMonth, undertakingLeft, type FnfLine } from "../engines/exit";
import { disputeRefusal, noticeLine, proposedLastDay, resignationRefusal, seenCurrent, statementHash, statementOpenToLeaver } from "../engines/resignation";
import { hrmsAudit, hrmsId, today } from "../server";
import { raiseExit } from "../screens/exits";
import { monthName } from "../time";

/* ---------------------------------------------------------------------------
 * LEAVING, FROM THE EMPLOYEE'S SIDE (HRMS PRD §11, §12): give a resignation,
 * withdraw it while it waits, read the approved full and final statement line
 * by line, say they have seen it, and ask HR a question about it. HR's side —
 * accepting or declining a resignation, answering a question — is here too, so
 * the two halves of each act cannot drift.
 *
 * Everything an employee does here is about THEIR OWN record: the person is
 * `ctx.employee`, never an id from the request, so nobody reads or answers for
 * a colleague by changing a parameter. The statement is theirs to read only
 * once management has approved it — before that the figures are a draft.
 * ------------------------------------------------------------------------- */

export type StatementView = {
  pay: { label: string; paise: number; note?: string }[];
  recover: { label: string; paise: number; note?: string }[];
  shown: { label: string; paise: number; note?: string }[];
  totals: { payablePaise: number; recoveredPaise: number; netPaise: number };
  payWhen: string;
  seen: boolean;
  undertaking: { paise: number; leftPaise: number; dueOn: string } | null;
};

export type QuestionView = { id: string; body: string; status: string; reply: string | null; repliedBy: string | null; raisedAt: string; repliedAt: string | null };

export type LeavingView = {
  noticeDays: number;
  proposedLastDay: string;
  resignation: { id: string; status: string; intendedLastDay: string; reason: string; submittedOn: string; decisionNote: string | null; noticeLine: string } | null;
  exit: { id: string; exitNo: string; kind: string; lastDay: string; status: string; statement: StatementView | null; settled: boolean } | null;
  questions: QuestionView[];
};

const iso = (d: Date | null) => (d ? calendarDate(d) : null);
const mine = (ctx: HrmsContext) => ctx.employee?.id ?? null;
const noEmployee = () => err("Your account is not linked to an employee record, so there is nothing to leave. Ask HR to link it.", "not_found");

export async function leavingView(ctx: HrmsContext): Promise<LeavingView | null> {
  const eid = mine(ctx);
  if (!eid) return null;
  const standard = (await getConfig())["hrms.exit.standardNoticeDays"];
  const [resigns, exitRows] = await Promise.all([
    db.select().from(hrmsResignations).where(eq(hrmsResignations.employeeId, eid)).orderBy(desc(hrmsResignations.submittedAt)).limit(1),
    db.select().from(hrmsExits).where(eq(hrmsExits.employeeId, eid)).orderBy(desc(hrmsExits.noticeOn)).limit(1),
  ]);
  const r = resigns[0] ?? null;
  const x = exitRows[0] ?? null;
  const questions = x ? await db.select().from(hrmsExitDisputes).where(eq(hrmsExitDisputes.exitId, x.id)).orderBy(desc(hrmsExitDisputes.raisedAt)) : [];
  const open = x && statementOpenToLeaver({ lines: x.lines ?? null, approvedAt: x.approvedAt });
  let statement: StatementView | null = null;
  if (x && open) {
    const lines = x.lines as FnfLine[];
    const t = fnfTotals(lines);
    const pick = (k: FnfLine["kind"]) => lines.filter((l) => l.kind === k && (l.paise !== 0 || k === "pay")).map((l) => ({ label: l.label, paise: l.paise, ...(l.note ? { note: l.note } : {}) }));
    statement = {
      pay: pick("pay"),
      recover: pick("recover"),
      shown: lines.filter((l) => l.kind === "shown" && l.paise > 0).map((l) => ({ label: l.label, paise: l.paise, ...(l.note ? { note: l.note } : {}) })),
      totals: { payablePaise: t.payablePaise, recoveredPaise: t.recoveredPaise, netPaise: t.netPaise },
      payWhen: x.paidOn ? `Paid on ${x.paidOn}` : x.payOn ? `To be paid on ${x.payOn}` : `With the ${monthName(regularPayMonth(x.lastDay))} salary run`,
      seen: seenCurrent({ seenHash: x.employeeSeenHash, lines }),
      undertaking: x.undertaking ? { paise: x.undertaking.paise, leftPaise: undertakingLeft(x.undertaking), dueOn: x.undertaking.dueOn } : null,
    };
  }
  return {
    noticeDays: standard,
    proposedLastDay: proposedLastDay(today(), standard),
    resignation: r
      ? { id: r.id, status: r.status, intendedLastDay: r.intendedLastDay, reason: r.reason, submittedOn: calendarDate(r.submittedAt), decisionNote: r.decisionNote, noticeLine: noticeLine(calendarDate(r.submittedAt), r.intendedLastDay, standard) }
      : null,
    exit: x ? { id: x.id, exitNo: x.exitNo, kind: x.kind, lastDay: x.lastDay, status: x.status, statement, settled: x.status === "Settled" } : null,
    questions: questions.map((q) => ({ id: q.id, body: q.body, status: q.status, reply: q.reply, repliedBy: q.repliedByName, raisedAt: calendarDate(q.raisedAt), repliedAt: iso(q.repliedAt) })),
  };
}

/* ------------------------------------------------------- the employee's acts */

export async function giveResignation(ctx: HrmsContext, x: { lastDay: string; reason: string }): Promise<Result> {
  const eid = mine(ctx);
  if (!eid) return noEmployee();
  const [waiting] = await db.select({ id: hrmsResignations.id }).from(hrmsResignations).where(and(eq(hrmsResignations.employeeId, eid), eq(hrmsResignations.status, "submitted")));
  const [underWay] = await db.select({ id: hrmsExits.id }).from(hrmsExits).where(and(eq(hrmsExits.employeeId, eid), eq(hrmsExits.status, "Notice")));
  const refusal = resignationRefusal({ today: today(), lastDay: x.lastDay, reason: x.reason, waiting: !!waiting, exitUnderWay: !!underWay });
  if (refusal) return refusal.field === "state" ? err(refusal.message, "rule_violation") : fieldErr(refusal.field, refusal.message);
  const id = hrmsId("hrsg");
  await db.insert(hrmsResignations).values({ id, employeeId: eid, intendedLastDay: x.lastDay, reason: x.reason.trim() });
  await hrmsAudit(ctx, "hrms.resignation.give", "hrms_resignations", id, null, { lastDay: x.lastDay });
  return okVoid("Your resignation is with HR. They will confirm your last day.");
}

export async function withdrawResignation(ctx: HrmsContext): Promise<Result> {
  const eid = mine(ctx);
  if (!eid) return noEmployee();
  const done = await db
    .update(hrmsResignations)
    .set({ status: "withdrawn", decidedAt: new Date(), decidedById: ctx.user.id, decidedByName: ctx.user.name })
    .where(and(eq(hrmsResignations.employeeId, eid), eq(hrmsResignations.status, "submitted")))
    .returning({ id: hrmsResignations.id });
  if (!done.length) return err("There is no waiting resignation to withdraw. Once HR has accepted it, talk to HR.", "rule_violation");
  await hrmsAudit(ctx, "hrms.resignation.withdraw", "hrms_resignations", done[0].id, { status: "submitted" }, { status: "withdrawn" });
  return okVoid("Your resignation is withdrawn.");
}

async function ownOpenStatement(ctx: HrmsContext) {
  const eid = mine(ctx);
  if (!eid) return null;
  const [x] = await db.select().from(hrmsExits).where(eq(hrmsExits.employeeId, eid)).orderBy(desc(hrmsExits.noticeOn)).limit(1);
  return x && statementOpenToLeaver({ lines: x.lines ?? null, approvedAt: x.approvedAt }) ? x : null;
}

export async function markStatementSeen(ctx: HrmsContext): Promise<Result> {
  if (!mine(ctx)) return noEmployee();
  const x = await ownOpenStatement(ctx);
  if (!x) return err("Your statement is not ready to read yet: management approves it first.", "rule_violation");
  await db.update(hrmsExits).set({ employeeSeenAt: new Date(), employeeSeenHash: statementHash(x.lines ?? null) }).where(eq(hrmsExits.id, x.id));
  await hrmsAudit(ctx, "hrms.exit.statementSeen", "hrms_exits", x.id, null, { hash: statementHash(x.lines ?? null) });
  return okVoid("Noted that you have seen your statement. It does not mean you agree: ask HR below if anything is wrong.");
}

export async function askAboutStatement(ctx: HrmsContext, body: string): Promise<Result> {
  const eid = mine(ctx);
  if (!eid) return noEmployee();
  const x = await ownOpenStatement(ctx);
  if (!x) return err("Your statement is not ready to read yet, so there is nothing to question.", "rule_violation");
  const [openQ] = await db.select({ id: hrmsExitDisputes.id }).from(hrmsExitDisputes).where(and(eq(hrmsExitDisputes.exitId, x.id), eq(hrmsExitDisputes.status, "open")));
  const refusal = disputeRefusal({ body, open: !!openQ, settled: x.status === "Settled" });
  if (refusal) return refusal.field === "state" ? err(refusal.message, "rule_violation") : fieldErr(refusal.field, refusal.message);
  const id = hrmsId("hexq");
  await db.insert(hrmsExitDisputes).values({ id, exitId: x.id, employeeId: eid, body: body.trim() });
  await hrmsAudit(ctx, "hrms.exit.question", "hrms_exit_disputes", id, null, { exit: x.exitNo });
  return okVoid("Your question is with HR. They will answer here.");
}

/* ------------------------------------------------------------- HR's decisions */

const NEEDS_HR = "This is HR’s: it needs the HR power";

export async function acceptResignation(ctx: HrmsContext, id: string, x: { lastDay: string; noticeDays: number | null }): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS_HR, "not_permitted");
  const [r] = await db.select().from(hrmsResignations).where(eq(hrmsResignations.id, id));
  if (!r) return err("That resignation no longer exists.", "not_found");
  if (r.status !== "submitted") return err(`This resignation is already ${r.status}.`, "rule_violation");
  if (r.employeeId === ctx.employee?.id) return err("Your own resignation is accepted by someone else.", "not_permitted");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(x.lastDay)) return fieldErr("lastDay", "Enter a valid date");
  const noticeOn = calendarDate(r.submittedAt);
  if (x.lastDay < noticeOn) return fieldErr("lastDay", "The last day can’t be before the day they gave notice");
  const [e] = await db.select({ name: employees.name, code: employees.employeeCode, status: employees.status }).from(employees).where(eq(employees.id, r.employeeId));
  if (!e || e.status !== "active") return err("They are not an active employee.", "rule_violation");
  const made = await raiseExit(ctx, { employeeId: r.employeeId, name: e.name, code: e.code, kind: "Resigned", noticeOn, lastDay: x.lastDay, noticeDays: x.noticeDays, reason: r.reason });
  if (!made.ok) return err(made.error, "rule_violation");
  await db
    .update(hrmsResignations)
    .set({ status: "accepted", exitId: made.id, decidedById: ctx.user.id, decidedByName: ctx.user.name, decidedAt: new Date(), decisionNote: x.lastDay === r.intendedLastDay ? null : `Last day set to ${x.lastDay}` })
    .where(eq(hrmsResignations.id, id));
  await hrmsAudit(ctx, "hrms.resignation.accept", "hrms_resignations", id, { status: "submitted" }, { status: "accepted", exit: made.exitNo, lastDay: x.lastDay });
  return okVoid(`${made.exitNo} · ${e.name}’s resignation accepted, last day ${x.lastDay}`);
}

export async function declineResignation(ctx: HrmsContext, id: string, note: string): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS_HR, "not_permitted");
  if (!note.trim()) return fieldErr("note", "Say why, so they are told");
  const done = await db
    .update(hrmsResignations)
    .set({ status: "declined", decidedById: ctx.user.id, decidedByName: ctx.user.name, decidedAt: new Date(), decisionNote: note.trim() })
    .where(and(eq(hrmsResignations.id, id), eq(hrmsResignations.status, "submitted")))
    .returning({ id: hrmsResignations.id });
  if (!done.length) return err("That resignation is not waiting any more.", "rule_violation");
  await hrmsAudit(ctx, "hrms.resignation.decline", "hrms_resignations", id, { status: "submitted" }, { status: "declined", note: note.trim() });
  return okVoid("Declined · they see your note");
}

export async function answerQuestion(ctx: HrmsContext, id: string, reply: string): Promise<Result> {
  if (!has(ctx, "hr")) return err(NEEDS_HR, "not_permitted");
  if (reply.trim().length < 3) return fieldErr("reply", "Write the answer they will read");
  const done = await db
    .update(hrmsExitDisputes)
    .set({ status: "answered", reply: reply.trim(), repliedById: ctx.user.id, repliedByName: ctx.user.name, repliedAt: new Date() })
    .where(and(eq(hrmsExitDisputes.id, id), eq(hrmsExitDisputes.status, "open")))
    .returning({ id: hrmsExitDisputes.id });
  if (!done.length) return err("That question is already answered.", "rule_violation");
  await hrmsAudit(ctx, "hrms.exit.answer", "hrms_exit_disputes", id, { status: "open" }, { status: "answered" });
  return okVoid("Answered · they see it on their page");
}

