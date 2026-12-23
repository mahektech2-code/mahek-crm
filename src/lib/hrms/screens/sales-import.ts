import "server-only";
import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { employees, type HrmsSalesImport } from "@/db/schema";
import type { ActionSpec, ListRow, RowField, ToolSpec } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { fieldErr, ok, text, today, type HrmsScreenModule } from "../server";
import { importFromFieldApp, importsFor, reportLine, verifyKm } from "../services/sales-import";
import { monLabel } from "../time";

/* ---------------------------------------------------------------------------
 * SALES FROM THE FIELD APP (HRMS PRD §7, §8.3): each salesman's final monthly
 * score and the kilometres he rode, as the Salesman App worked them out. HRMS
 * shows them and does not recompute either; HR presses Import (safe to repeat:
 * every row keeps the id of the row it came from) and verifies a month's
 * kilometres. The reading and the rules are `services/sales-import.ts`.
 * ------------------------------------------------------------------------- */

const NEEDS = "This is HR’s: it needs the HR power";

type Group = { employeeId: string; month: string; score: HrmsSalesImport | null; km: HrmsSalesImport[] };

const verification = (g: Group): "none" | "verified" | "changed" | "open" => {
  if (!g.km.length) return "none";
  const done = g.km.filter((k) => k.verifiedAt);
  if (!done.length) return "open";
  return done.length === g.km.length && done.every((k) => k.verifiedValue === k.value) ? "verified" : "changed";
};
const WORD = { none: "", open: "Not verified", verified: "Verified", changed: "Changed since verified" } as const;

export const salesImports: HrmsScreenModule = {
  key: "salesImports",
  async load(ctx: HrmsContext) {
    const all = await importsFor();
    const groups = new Map<string, Group>();
    for (const r of all) {
      const key = `${r.employeeId}|${r.month}`;
      const g = groups.get(key) ?? { employeeId: r.employeeId, month: r.month, score: null, km: [] };
      if (r.kind === "score") g.score = r;
      else g.km.push(r);
      groups.set(key, g);
    }
    const people = groups.size ? await db.select({ id: employees.id, name: employees.name, office: employees.officeName }).from(employees).where(inArray(employees.id, [...new Set([...groups.values()].map((g) => g.employeeId))])) : [];
    const who = new Map(people.map((p) => [p.id, p]));
    const hr = has(ctx, "hr");
    const rows: ListRow[] = [...groups.entries()].map(([key, g]) => {
      const p = who.get(g.employeeId);
      const km = Math.round(g.km.reduce((a, k) => a + k.value, 0) * 100) / 100;
      const state = verification(g);
      const d = (g.score?.detail ?? {}) as Record<string, number | null>;
      const bp = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v / 100)}%`);
      const fields: RowField[] = [
        { l: "Month", v: monLabel(g.month) },
        { l: "Final score", v: g.score ? `${g.score.value} / 100` : "Not in the field app yet" },
        g.score ? { l: "What it is made of", v: `revenue ${bp(d.revenueBp)} · volume ${bp(d.volumeBp)} · mix ${bp(d.mixBp)} · new customers ${bp(d.newCustomerBp)} · collection ${bp(d.collectionBp)} · activity ${bp(d.activityBp)} of target`, der: true } : { l: "", v: "" },
        { l: "Kilometres", v: g.km.length ? `${km} km over ${g.km.length} day${g.km.length === 1 ? "" : "s"}` : "None" },
        { l: "Verified", v: WORD[state] ? `${WORD[state]}${g.km.find((k) => k.verifiedByName)?.verifiedByName ? ` · ${g.km.find((k) => k.verifiedByName)!.verifiedByName}` : ""}` : "" },
        { l: "Source", v: "Salesman App — worked out there, shown here as it is", der: true },
      ].filter((f) => f.v !== "");
      const actions: ActionSpec[] = g.km.length && state !== "verified" ? [{ id: "verify", l: "Verify the kilometres", primary: true, why: hr ? undefined : NEEDS, confirm: `Verify ${km} km for ${p?.name ?? "them"} in ${monLabel(g.month)}? You are agreeing they match the days the field app reports.` }] : [];
      return { id: key, v: { name: p?.name ?? "", office: p?.office ?? "", month: g.month, score: g.score?.value ?? null, km: g.km.length ? km : null, state: WORD[state] || "—" }, flags: [], title: `${p?.name ?? ""} · ${monLabel(g.month)}`, header: [g.score ? `score ${g.score.value}` : null, g.km.length ? `${km} km` : null].filter(Boolean).join(" · "), fields, actions };
    });
    const tools: ToolSpec[] = hr ? [{ id: "import", l: "Import from the field app", primary: true, prompt: { title: "Import from the field app", sub: "Reads the Salesman App’s final scores and kilometres for a month. Safe to run again: nothing is added twice.", submit: "Import", fields: [{ k: "month", l: "Month", t: "text", req: true, hint: "Like 2026-11" }], init: { month: today().slice(0, 7) } } }] : [];
    return {
      spec: {
        screen: "salesImports",
        cols: [
          { k: "name", l: "Salesman", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "month", l: "Month", t: "t" },
          { k: "score", l: "Score", t: "n" },
          { k: "km", l: "Km", t: "n" },
          { k: "state", l: "Kilometres", t: "s" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        chips: "month",
        sortDefault: ["month", -1],
        tools,
        noDataLine: "Nothing imported yet. Press Import from the field app for a month: HRMS reads the Salesman App’s own final scores and kilometres and does not work them out again.",
      },
      rows,
    };
  },
  tools: {
    async import(ctx, v) {
      const month = text(v.month) ?? "";
      const r = await importFromFieldApp(ctx, month);
      if (!r.ok) return r.fieldErrors?.length ? fieldErr(r.fieldErrors[0].field, r.fieldErrors[0].message) : r;
      return ok({ dialog: { title: `Imported ${month}`, lines: [{ text: reportLine(r.data) }] } });
    },
  },
  actions: {
    async verify(ctx, id) {
      const [employeeId, month] = id.split("|");
      return verifyKm(ctx, employeeId, month);
    },
  },
};
