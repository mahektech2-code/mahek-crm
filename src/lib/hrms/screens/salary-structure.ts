import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { hrmsSalaryStructures } from "@/db/schema";
import { inr, type ActionSpec, type FormSpec, type ListRow, type RowField } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { err, fieldErr, hrmsAudit, hrmsId, okVoid, paise, text, today, type HrmsScreenModule, type Values } from "../server";
import { effectiveFromRefusal, nextMonth } from "../engines/statutory";
import { allPeople, isActive } from "../services/people";
import { lockedThroughFor, structureHistory, structuresFor } from "../services/salary-structure";
import { payEmployees } from "./pay";
import { fdShort } from "../time";

/* ---------------------------------------------------------------------------
 * SALARY STRUCTURE (HRMS PRD §3.4, §8): the admin decides each employee's Basic
 * — the part of the fixed monthly gross PF is worked on — and whether PF and
 * ESIC each apply, from the first of a month. It is history, never an edit:
 * each change is a row with its reason, and a month is worked on the latest
 * row on or before its first day (`services/salary-structure.ts`). Left unset,
 * an employee keeps the record's own flag and the old PF rule.
 * ------------------------------------------------------------------------- */

const FOLLOW = "Follow the employee record";
const APPLIES = "Applies";
const NOT = "Does not apply";
const tri = (v: string | undefined): boolean | null => (v === APPLIES ? true : v === NOT ? false : null);
const triText = (b: boolean | null) => (b === true ? APPLIES : b === false ? NOT : FOLLOW);
const NEEDS = "Setting a salary structure is the Admin’s: it needs the HRMS administration power";

async function structureForm(employeeId: string, name: string, grossPaise: number | null): Promise<FormSpec> {
  const current = (await structuresFor([employeeId], today().slice(0, 7))).get(employeeId);
  const locked = await lockedThroughFor(employeeId);
  return {
    screen: "salaryStructure",
    id: "edit",
    title: `Salary structure — ${name}`,
    sub: `From the first of a month, ${nextMonth(locked ?? today().slice(0, 7))} at the earliest. The fixed gross is ${grossPaise != null ? inr(grossPaise) : "not set"}; the Basic is the part of it PF is worked on. Leave it blank to keep the old rule.`,
    submit: "Save structure",
    header: [
      { k: "effective", l: "Takes effect from", t: "date", req: true, hint: "The first day of a month." },
      { k: "basic", l: "Basic (₹ per month)", t: "text", hint: "Not more than the fixed gross. Blank: PF stays on half of the pay, as before." },
      { k: "pf", l: "PF", t: "select", req: true, opts: [FOLLOW, APPLIES, NOT] },
      { k: "esic", l: "ESIC", t: "select", req: true, opts: [FOLLOW, APPLIES, NOT], hint: "Decided on its own, not by PF. ESIC still only applies under the gross ceiling." },
      { k: "reason", l: "Why", t: "area", req: true, hint: "The appointment letter, the eligibility check — what somebody would look for later." },
    ],
    init: {
      effective: "",
      basic: current?.basicPaise != null ? String(current.basicPaise / 100) : "",
      pf: triText(current?.pfApplicable ?? null),
      esic: triText(current?.esicApplicable ?? null),
      reason: "",
    },
  };
}

export const salaryStructure: HrmsScreenModule = {
  key: "salaryStructure",
  async load(ctx) {
    const people = (await allPeople()).filter(isActive);
    const [pay, structs] = await Promise.all([payEmployees(people.map((p) => p.id)), structuresFor(people.map((p) => p.id), today().slice(0, 7))]);
    const canSet = has(ctx, "admin");
    const rows: ListRow[] = [];
    for (const p of people) {
      const e = pay.get(p.id);
      const s = structs.get(p.id);
      const history = await structureHistory(p.id);
      const gross = e?.salaryPaise ?? null;
      const record = e?.pfEsic ? APPLIES : NOT;
      const fields: RowField[] = [
        { l: "Fixed gross", v: gross != null ? inr(gross) : "Not set" },
        { l: "Basic", v: s?.basicPaise != null ? inr(s.basicPaise) : "Not set — PF is worked on half of the pay" },
        { l: "PF", v: s?.pfApplicable != null ? triText(s.pfApplicable) : `${FOLLOW} (${record})` },
        { l: "ESIC", v: s?.esicApplicable != null ? triText(s.esicApplicable) : `${FOLLOW} (${record})` },
        { l: "In force from", v: s ? fdShort(s.effectiveFrom) : "" },
        {
          l: "History",
          v: history.map((h) => `${fdShort(h.effectiveFrom)}: Basic ${h.basicPaise != null ? inr(h.basicPaise) : "—"}, PF ${triText(h.pfApplicable)}, ESIC ${triText(h.esicApplicable)} — ${h.reason} (${h.setByName})`).join("\n"),
          der: true,
        },
      ].filter((f) => f.v !== "");
      const actions: ActionSpec[] = [{ id: "edit", l: "Set structure", primary: true, loadsForm: true, why: canSet ? undefined : NEEDS }];
      rows.push({
        id: p.id,
        v: { name: p.name, office: p.office ?? "", gross: gross != null ? inr(gross) : "", basic: s?.basicPaise != null ? inr(s.basicPaise) : "", pf: s ? triText(s.pfApplicable) : FOLLOW, esic: s ? triText(s.esicApplicable) : FOLLOW },
        flags: s?.basicPaise != null ? [] : ["noBasic"],
        title: p.name,
        header: [p.office, e?.position].filter(Boolean).join(" · "),
        fields,
        actions,
      });
    }
    return {
      spec: {
        screen: "salaryStructure",
        cols: [
          { k: "name", l: "Employee", t: "b" },
          { k: "office", l: "Office", t: "t" },
          { k: "gross", l: "Fixed gross", t: "t" },
          { k: "basic", l: "Basic", t: "t" },
          { k: "pf", l: "PF", t: "t" },
          { k: "esic", l: "ESIC", t: "t" },
          { k: "f", l: "", t: "f" },
        ],
        hidden: [],
        groups: ["office"],
        sortDefault: ["name", 1],
        noDataLine: "No active employees.",
      },
      rows,
    };
  },
  formLoaders: {
    async edit(ctx, id) {
      if (!has(ctx, "admin")) return null;
      const e = (await payEmployees([id])).get(id);
      return e ? structureForm(id, e.name, e.salaryPaise) : null;
    },
  },
  forms: {
    async edit(ctx: HrmsContext, h: Values, _lines, employeeId) {
      if (!has(ctx, "admin")) return err(NEEDS, "not_permitted");
      const e = employeeId ? (await payEmployees([employeeId])).get(employeeId) : undefined;
      if (!employeeId || !e) return err("That employee no longer exists.", "not_found");
      if (e.status !== "active") return err(`${e.name} is not an active employee.`, "rule_violation");
      const effective = text(h.effective) ?? "";
      const dateWhy = effectiveFromRefusal(effective, await lockedThroughFor(employeeId));
      if (dateWhy) return fieldErr("effective", dateWhy);
      const reason = text(h.reason);
      if (!reason) return fieldErr("reason", "Say why");
      let basicPaise: number | null = null;
      if (text(h.basic)) {
        basicPaise = paise(h.basic);
        if (basicPaise == null || basicPaise < 0) return fieldErr("basic", "An amount in rupees");
        if (!e.salaryPaise) return fieldErr("basic", `No fixed gross is set on ${e.name}’s record, so there is nothing for a Basic to be part of.`);
        if (basicPaise > e.salaryPaise) return fieldErr("basic", `The Basic is part of the fixed gross of ${inr(e.salaryPaise)} and cannot be more than it.`);
      }
      const pf = tri(h.pf);
      const esic = tri(h.esic);
      if (basicPaise == null && pf == null && esic == null) return err("Nothing to set: give a Basic, or say whether PF or ESIC applies.", "rule_violation");
      const [dupe] = (await structureHistory(employeeId)).filter((r) => r.effectiveFrom === effective);
      if (dupe) return fieldErr("effective", "There is already a structure from that date. Pick a later month.");
      const id = hrmsId("hstr");
      await db.insert(hrmsSalaryStructures).values({ id, employeeId, effectiveFrom: effective, basicPaise, pfApplicable: pf, esicApplicable: esic, reason, setById: ctx.user.id, setByName: ctx.user.name });
      await hrmsAudit(ctx, "hrms.salaryStructure.set", "employees", employeeId, null, { effective, basicPaise, pf, esic, reason });
      return okVoid(`${e.name}’s structure saved from ${fdShort(effective)}`);
    },
  },
};
