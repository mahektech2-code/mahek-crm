import "server-only";
import { desc, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsExitDisputes, hrmsExits, hrmsResignations } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import type { ActionSpec, ListRow, RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, text, type HrmsScreenModule, type Values } from "../server";
import { noticeLine } from "../engines/resignation";
import { acceptResignation, answerQuestion, declineResignation } from "../services/my-exit";
import { fdShort } from "../time";

/* ---------------------------------------------------------------------------
 * HR's two queues for the employee's side of leaving (HRMS PRD §11): the
 * resignations people have given, waiting to be accepted — which opens the exit —
 * and the questions leavers asked about their statement. The acts are
 * `services/my-exit.ts`; these screens only draw them.
 * ------------------------------------------------------------------------- */

const NEEDS = "This is HR’s: it needs the HR power";
const nameOf = async (ids: string[]) => {
  const rows = ids.length ? await db.select({ id: employees.id, name: employees.name, office: employees.officeName, code: employees.employeeCode }).from(employees).where(inArray(employees.id, ids)) : [];
  return new Map(rows.map((r) => [r.id, r]));
};

export const resignations: HrmsScreenModule = {
  key: "resignations",
  async load(ctx: HrmsContext) {
    const [rows, standard] = await Promise.all([db.select().from(hrmsResignations).orderBy(desc(hrmsResignations.submittedAt)), getConfig().then((c) => c["hrms.exit.standardNoticeDays"])]);
    const who = await nameOf(rows.map((r) => r.employeeId));
    const hr = has(ctx, "hr");
    const list: ListRow[] = rows.map((r) => {
      const e = who.get(r.employeeId);
      const given = calendarDate(r.submittedAt);
      const fields: RowField[] = [
        { l: "Given on", v: fdShort(given) },
        { l: "They intend to leave", v: fdShort(r.intendedLastDay) },
        { l: "Notice", v: noticeLine(given, r.intendedLastDay, standard), der: true },
        { l: "Why", v: r.reason },
        { l: "Decided by", v: r.decidedByName ? `${r.decidedByName}${r.decidedAt ? ` · ${fdShort(calendarDate(r.decidedAt))}` : ""}` : "" },
        { l: "Note", v: r.decisionNote ?? "" },
      ].filter((f) => f.v !== "");
      const actions: ActionSpec[] =
        r.status === "submitted"
          ? [
              {
                id: "accept",
                l: "Accept and record the exit",
                primary: true,
                why: hr ? undefined : NEEDS,
                prompt: {
                  title: `Accept ${e?.name ?? "this"} resignation`,
                  sub: "This opens their exit and full and final. The date below is what they asked for; set the real last working day.",
                  submit: "Accept",
                  fields: [
                    { k: "lastDay", l: "Last working day", t: "date", req: true },
                    { k: "noticeDays", l: "Notice they owe (days)", t: "text", hint: `The company’s standard is ${standard}. Leave blank if the contract says otherwise.` },
                  ],
                  init: { lastDay: r.intendedLastDay, noticeDays: String(standard) },
                },
              },
              { id: "decline", l: "Decline", why: hr ? undefined : NEEDS, prompt: { title: "Decline this resignation", submit: "Decline", fields: [{ k: "note", l: "Why", t: "area", req: true, hint: "They read this." }] } },
            ]
          : [];
      return {
        id: r.id,
        v: { name: e?.name ?? "", office: e?.office ?? "", given: given, intended: r.intendedLastDay, status: r.status },
        flags: [],
        title: `${e?.name ?? ""} · resignation`,
        header: `${r.status} · intends to leave ${fdShort(r.intendedLastDay)}`,
        fields,
        actions,
      };
    });
    return {
      spec: {
        screen: "resignations",
        cols: [
          { k: "name", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "given", l: "Given on", t: "d" },
          { k: "intended", l: "Intends to leave", t: "d" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        chips: "status",
        sortDefault: ["given", -1],
        noDataLine: "Nobody has given a resignation here. People give theirs from Leaving; HR can still record a leaver directly under Exits.",
      },
      rows: list,
    };
  },
  actions: {
    async accept(ctx, id, v: Values) {
      const nd = text(v.noticeDays);
      const noticeDays = nd ? Number(nd) : null;
      if (noticeDays != null && (!Number.isInteger(noticeDays) || noticeDays < 0 || noticeDays > 365)) return err("Enter whole days of notice, 0 to 365");
      return acceptResignation(ctx, id, { lastDay: text(v.lastDay) ?? "", noticeDays });
    },
    async decline(ctx, id, v: Values) {
      return declineResignation(ctx, id, text(v.note) ?? "");
    },
  },
};

export const exitQuestions: HrmsScreenModule = {
  key: "exitQuestions",
  async load(ctx: HrmsContext) {
    const rows = await db.select().from(hrmsExitDisputes).orderBy(desc(hrmsExitDisputes.raisedAt));
    const exits = rows.length ? await db.select({ id: hrmsExits.id, no: hrmsExits.exitNo }).from(hrmsExits).where(inArray(hrmsExits.id, rows.map((r) => r.exitId))) : [];
    const exitNo = new Map(exits.map((x) => [x.id, x.no]));
    const who = await nameOf(rows.map((r) => r.employeeId));
    const hr = has(ctx, "hr");
    const list: ListRow[] = rows.map((r) => {
      const e = who.get(r.employeeId);
      const fields: RowField[] = [
        { l: "Exit", v: exitNo.get(r.exitId) ?? "" },
        { l: "Asked on", v: fdShort(calendarDate(r.raisedAt)) },
        { l: "Their question", v: r.body },
        { l: "Answer", v: r.reply ?? "" },
        { l: "Answered by", v: r.repliedByName ? `${r.repliedByName}${r.repliedAt ? ` · ${fdShort(calendarDate(r.repliedAt))}` : ""}` : "" },
      ].filter((f) => f.v !== "");
      const actions: ActionSpec[] =
        r.status === "open"
          ? [{ id: "answer", l: "Answer", primary: true, why: hr ? undefined : NEEDS, prompt: { title: `Answer ${e?.name ?? "them"}`, sub: "They read this on their Leaving page.", submit: "Send answer", fields: [{ k: "reply", l: "Your answer", t: "area", req: true }] } }]
          : [];
      return { id: r.id, v: { name: e?.name ?? "", exit: exitNo.get(r.exitId) ?? "", asked: calendarDate(r.raisedAt), status: r.status }, flags: [], title: `${e?.name ?? ""} · ${exitNo.get(r.exitId) ?? "exit"}`, header: `${r.status} · asked ${fdShort(calendarDate(r.raisedAt))}`, fields, actions };
    });
    return {
      spec: {
        screen: "exitQuestions",
        cols: [
          { k: "name", l: "Employee", t: "b" },
          { k: "exit", l: "Exit", t: "t" },
          { k: "asked", l: "Asked on", t: "d" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        chips: "status",
        sortDefault: ["asked", -1],
        noDataLine: "No leaver has asked a question about their statement.",
      },
      rows: list,
    };
  },
  actions: {
    async answer(ctx, id, v: Values) {
      return answerQuestion(ctx, id, text(v.reply) ?? "");
    },
  },
};
