import "server-only";
import { desc, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsScorecardAppeals, hrmsScorecards, type HrmsScorecard } from "@/db/schema";
import type { ActionSpec, ListRow, RowField, ToolSpec } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { fieldErr, ok, text, today, type HrmsScreenModule, type Values } from "../server";
import { COMPONENT_LABEL, WEIGHTS, effectiveScore, totalOf, type RoleKey } from "../engines/scorecard";
import { buildMonth, componentsOf, decideAppeal, dueProblems, enterResult, excludeTask, publishCard } from "../services/scorecard";
import { calendarDate } from "@/lib/business-date";
import { fdShort, monLabel } from "../time";

/* ---------------------------------------------------------------------------
 * SCORECARDS, as HR works them (HRMS PRD §7): build a month, enter the results
 * nobody can derive with their evidence, leave out a delay that was not the
 * person's, publish — and answer an employee's appeal. The reading and the
 * rules are `services/scorecard.ts` and `engines/scorecard.ts`.
 * ------------------------------------------------------------------------- */

const NEEDS = "Scorecards are HR’s: it needs the HR power";
const ROLE: Record<string, string> = { office: "Office / back office", sales: "Sales", production_head: "Production Head", attendance_only: "Attendance only" };
const TASK_ID = /\[([^\]]+)\]\s*$/;

const keyEnteredByHand = (role: string): "accuracy" | "production" | null => {
  const w = WEIGHTS[role as Exclude<RoleKey, "calling">] as Record<string, number | undefined> | undefined;
  return w?.accuracy != null ? "accuracy" : w?.production != null ? "production" : null;
};

async function cardActions(ctx: HrmsContext, c: HrmsScorecard): Promise<ActionSpec[]> {
  if (c.status !== "draft") return [];
  const why = has(ctx, "hr") ? undefined : NEEDS;
  const out: ActionSpec[] = [];
  const hand = keyEnteredByHand(c.roleKey);
  if (hand)
    out.push({
      id: "enter",
      l: hand === "accuracy" ? "Enter the accuracy result" : "Enter the production result",
      why,
      prompt: {
        title: hand === "accuracy" ? "Accuracy and results" : "Production performance",
        sub: "Only what was verified — the errors found, the output checked. Not a guess, and not a mistake nobody confirmed.",
        submit: "Save",
        fields: [{ k: "score", l: "Result (0–100)", t: "text", req: true }, { k: "evidence", l: "What it rests on", t: "area", req: true }],
      },
    });
  const late = await dueProblems(c);
  if (late.length)
    out.push({
      id: "exclude",
      l: "Leave out a delay that was not theirs",
      why,
      prompt: {
        title: "Leave a task out",
        sub: "Only where the delay was not the person's doing. The reason stays on the card.",
        submit: "Leave it out",
        fields: [{ k: "task", l: "Task", t: "select", req: true, opts: late.map((l) => `${l.title} (due ${l.due}, ${l.outcome!.label}) [${l.id}]`) }, { k: "reason", l: "Why it was not theirs", t: "area", req: true }],
      },
    });
  out.push({ id: "publish", l: "Publish", primary: true, why, confirm: "Publish this scorecard? They can read it and appeal it from then on." });
  return out;
}

export const scorecards: HrmsScreenModule = {
  key: "scorecards",
  async load(ctx) {
    const rows = await db.select().from(hrmsScorecards).orderBy(desc(hrmsScorecards.month));
    const who = rows.length ? await db.select({ id: employees.id, name: employees.name, office: employees.officeName }).from(employees).where(inArray(employees.id, rows.map((r) => r.employeeId))) : [];
    const by = new Map(who.map((w) => [w.id, w]));
    const list: ListRow[] = [];
    for (const c of rows) {
      const comps = componentsOf(c);
      const t = totalOf(comps);
      const fields: RowField[] = [
        { l: "Month", v: monLabel(c.month) },
        { l: "Scored as", v: ROLE[c.roleKey] ?? c.roleKey },
        ...comps.map((k) => ({
          l: `${k.label} (${k.weight}%)`,
          v: `${effectiveScore(k) == null ? "Not scored — its weight is shared out" : `${effectiveScore(k)}${k.corrected ? ` (was ${k.score}; corrected: ${k.corrected.reason})` : ""}`} · ${k.source}${k.evidence ? ` — ${k.evidence}` : ""}`,
          der: true,
        })),
        { l: "Total", v: t.total == null ? "Nothing could be scored" : `${t.total} / 100`, der: true },
        { l: "Tasks left out", v: c.excluded.map((e) => `${e.title}: ${e.reason} (${e.by})`).join("\n") },
        { l: "History", v: c.history.map((h) => `${h.by}: ${h.act}${h.note ? ` — ${h.note}` : ""}`).join("\n"), der: true },
      ].filter((f) => f.v !== "");
      const p = by.get(c.employeeId);
      list.push({ id: c.id, v: { name: p?.name ?? "", office: p?.office ?? "", month: c.month, role: ROLE[c.roleKey] ?? c.roleKey, total: t.total, status: c.status === "published" ? `Published v${c.version}` : "Draft" }, flags: [], title: `${p?.name ?? ""} · ${monLabel(c.month)}`, header: `${ROLE[c.roleKey] ?? c.roleKey} · ${t.total == null ? "no total" : `${t.total} / 100`} · ${c.status}`, fields, actions: await cardActions(ctx, c) });
    }
    const tools: ToolSpec[] = has(ctx, "hr") ? [{ id: "build", l: "Build a month", primary: true, prompt: { title: "Build a month’s scorecards", sub: "Works every draft out from the attendance register, the Tasks app and the field app’s imported figures. A published card is never touched.", submit: "Build", fields: [{ k: "month", l: "Month", t: "text", req: true, hint: "Like 2026-11" }], init: { month: today().slice(0, 7) } } }] : [];
    return {
      spec: {
        screen: "scorecards",
        cols: [
          { k: "name", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "month", l: "Month", t: "t" },
          { k: "role", l: "Scored as", t: "t" },
          { k: "total", l: "Total", t: "n" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        chips: "month",
        sortDefault: ["name", 1],
        tools,
        noDataLine: "No scorecards yet. Build a month: each person is scored on the PRD’s weights, and a part nothing can score is left out and its weight shared. Telecallers have no card until their weights are decided.",
      },
      rows: list,
    };
  },
  tools: {
    async build(ctx, v) {
      const r = await buildMonth(ctx, text(v.month) ?? "");
      if (!r.ok) return r.fieldErrors?.length ? fieldErr(r.fieldErrors[0].field, r.fieldErrors[0].message) : r;
      const d = r.data;
      return ok({ dialog: { title: `Scorecards for ${d.month}`, lines: [{ text: `${d.built} built, ${d.refreshed} worked out again, ${d.kept} already published and left alone.${d.noCard ? ` ${d.noCard} with no card (telecallers).` : ""}` }] } });
    },
  },
  actions: {
    async enter(ctx, id, v: Values) {
      return enterResult(ctx, id, { score: v.score ?? "", evidence: v.evidence ?? "" });
    },
    async exclude(ctx, id, v: Values) {
      const m = TASK_ID.exec(v.task ?? "");
      if (!m) return fieldErr("task", "Pick the task");
      return excludeTask(ctx, id, m[1], v.reason ?? "");
    },
    async publish(ctx, id) {
      return publishCard(ctx, id);
    },
  },
};

export const scorecardAppeals: HrmsScreenModule = {
  key: "scorecardAppeals",
  async load(ctx) {
    const rows = await db.select().from(hrmsScorecardAppeals).orderBy(desc(hrmsScorecardAppeals.raisedAt));
    const cards = rows.length ? await db.select().from(hrmsScorecards).where(inArray(hrmsScorecards.id, rows.map((r) => r.scorecardId))) : [];
    const cardOf = new Map(cards.map((c) => [c.id, c]));
    const who = rows.length ? await db.select({ id: employees.id, name: employees.name }).from(employees).where(inArray(employees.id, rows.map((r) => r.employeeId))) : [];
    const name = new Map(who.map((w) => [w.id, w.name]));
    const hr = has(ctx, "hr");
    const list: ListRow[] = rows.map((a) => {
      const c = cardOf.get(a.scorecardId);
      const k = c ? componentsOf(c).find((x) => x.key === a.component) : undefined;
      const label = COMPONENT_LABEL[a.component as keyof typeof COMPONENT_LABEL] ?? a.component;
      const fields: RowField[] = [
        { l: "Scorecard", v: c ? `${monLabel(c.month)} · ${c.total ?? "—"} / 100` : "" },
        { l: "The part questioned", v: `${label}${k ? ` — scored ${k.score ?? "not scored"}: ${k.evidence || k.source}` : ""}`, der: true },
        { l: "What they say", v: a.body },
        { l: "Raised", v: fdShort(calendarDate(a.raisedAt)) },
        { l: "Answer", v: a.response ?? "" },
        { l: "Corrected to", v: a.correctedScore != null ? String(a.correctedScore) : "" },
        { l: "Answered by", v: a.decidedByName ?? "" },
      ].filter((f) => f.v !== "");
      const actions: ActionSpec[] =
        a.status === "open"
          ? [
              { id: "uphold", l: "Uphold and correct", primary: true, why: hr ? undefined : NEEDS, prompt: { title: `Correct ${label}`, sub: "The corrected figure replaces it on the card; the original stays beside it.", submit: "Uphold", fields: [{ k: "score", l: "Corrected figure (0–100)", t: "text", req: true }, { k: "note", l: "Why it changes", t: "area", req: true }] } },
              { id: "reject", l: "It stands", why: hr ? undefined : NEEDS, prompt: { title: "The figure stands", sub: "They read your reason.", submit: "Send", fields: [{ k: "note", l: "Why it stands", t: "area", req: true }] } },
            ]
          : [];
      return { id: a.id, v: { name: name.get(a.employeeId) ?? "", month: c?.month ?? "", part: label, status: a.status }, flags: [], title: `${name.get(a.employeeId) ?? ""} · ${label}`, header: `${a.status} · ${c ? monLabel(c.month) : ""}`, fields, actions };
    });
    return {
      spec: {
        screen: "scorecardAppeals",
        cols: [
          { k: "name", l: "Employee", t: "b" },
          { k: "month", l: "Month", t: "t" },
          { k: "part", l: "Part questioned", t: "t" },
          { k: "status", l: "Status", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        chips: "status",
        sortDefault: ["month", -1],
        noDataLine: "Nobody has appealed a scorecard.",
      },
      rows: list,
    };
  },
  actions: {
    async uphold(ctx, id, v: Values) {
      return decideAppeal(ctx, id, { uphold: true, score: v.score ?? "", note: v.note ?? "" });
    },
    async reject(ctx, id, v: Values) {
      return decideAppeal(ctx, id, { uphold: false, score: "", note: v.note ?? "" });
    },
  },
};
