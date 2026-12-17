import "server-only";
import { inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { employees } from "@/db/schema";
import { APP_TIMEZONE } from "@/lib/business-date";
import { HRMS_POWER_LABEL, isHrmsPower, type HrmsPower } from "../powers";
import type { HrmsContext } from "../access";

/* ---------------------------------------------------------------------------
 * THE POLICIES SCREEN'S OTHER TWO TABS, both READ-ONLY.
 *
 * The approval matrix is what the HRMS's handlers actually enforce, said in
 * order — every step names the power (or the org-chart role) its handler asks
 * for, and who holds it today. Nothing here is a setting: a step changes when
 * the handler changes, and who holds it changes on the Access screen. That is
 * the point — a matrix typed into a table would be believed and not enforced.
 *
 * The audit trail is `audit_log` where the app is HRMS: every HRMS write lands
 * there through `hrmsAudit`. The workday clock's own steps (break, resume,
 * punch out by idleness) are left out unless asked for: they are hundreds a
 * day and none of them is a change somebody decided.
 * ------------------------------------------------------------------------- */

export type MatrixActor = { label: string; power?: HrmsPower; role?: "manager" | "self"; holders: string[] };
export type MatrixRow = { what: string; steps: MatrixActor[][]; rule: string; href: string };

type Holder = { id: string; name: string; admin: boolean; level: string | null; powers: string[] };

async function hrmsHolders(): Promise<Holder[]> {
  const rows = (await db.execute(sql`
    select u.id, u.name, a.role as level, u.role as urole,
           coalesce(array_agg(p.power) filter (where p.power is not null), '{}') as powers
      from users u
      join app_access a on a.user_id = u.id and a.app = 'hrms'
      left join hrms_user_powers p on p.user_id = u.id
     where u.active
     group by u.id, u.name, a.role, u.role
     order by u.name
  `)) as unknown as { id: string; name: string; level: string | null; urole: string; powers: string[] }[];
  return rows.map((r) => ({ id: r.id, name: r.name, level: r.level, admin: r.level === "admin" || r.urole === "admin", powers: r.powers ?? [] }));
}

/** Who holds a power today: every HRMS administrator, and everybody granted it. */
const holding = (all: Holder[], p: HrmsPower) => all.filter((h) => h.admin || h.powers.includes(p)).map((h) => h.name);

/** The approval matrix, from the rules in the handlers. */
export async function approvalMatrix(): Promise<MatrixRow[]> {
  const all = await hrmsHolders();
  const managers = all.filter((h) => h.level === "manager" && !h.admin).map((h) => h.name);
  const P = (p: HrmsPower, label?: string): MatrixActor => ({ label: label ?? HRMS_POWER_LABEL[p].label.split(":")[0], power: p, holders: holding(all, p) });
  const M: MatrixActor = { label: "Their manager", role: "manager", holders: managers };
  return [
    {
      what: "Leave",
      steps: [[M, P("approveLeave", "HR · approve leave")]],
      rule: "One decision, by their manager on the org chart or by anybody holding Approve leave — never their own. No rule by number of days.",
      href: "/hrms/leave?view=approvals",
    },
    {
      what: "Attendance correction",
      steps: [[M, P("editAtt", "HR · edit attendance")]],
      rule: "An automatic break claimed as work: their manager or HR decides, never the person themselves.",
      href: "/hrms/attendance?view=workdayClaims",
    },
    {
      what: "Help request",
      steps: [[M, P("resolve", "HR · resolve")]],
      rule: "Their manager approves their team's; the Resolve power answers anybody's. Grievances go to the Resolve power only.",
      href: "/hrms/requests",
    },
    {
      what: "Expense claim",
      steps: [[M, P("verifyExp", "HR · verify expenses")]],
      rule: "A manager verifies their team's claims, never their own; the Verify expenses power verifies anybody's.",
      href: "/hrms/pay?view=expenses",
    },
    {
      what: "Salary advance",
      steps: [[P("hr", "HR verify")], [P("payroll", "Management approves")], [P("pay", "Accounts pays")]],
      rule: "Requested → Verified → Approved → Paid. Whoever verified may not approve, and nobody moves their own request.",
      href: "/hrms/pay?view=advanceRequests",
    },
    {
      what: "Payroll run",
      steps: [[P("payroll", "Prepares")], [P("payroll", "Approves")], [P("pay", "Accounts pays")]],
      rule: "Prepared → Approved → Paid. Preparing and approving are one power today, so the same person may do both.",
      href: "/hrms/pay",
    },
    {
      what: "Full & final",
      steps: [[P("hr", "HR prepares")], [P("pay", "Accounts pays")]],
      rule: "HR records the leaver, clears and prepares the statement; accounts pays and settles — never whoever prepared it.",
      href: "/hrms/people?view=exits",
    },
    {
      what: "Policy",
      steps: [[P("hr", "HR publishes")], [{ label: "Each employee acknowledges", role: "self", holders: [] }]],
      rule: "HR drafts and publishes a version with who signed it off; everybody it applies to acknowledges that version.",
      href: "/hrms/policies",
    },
  ];
}

export type AccessCard = { who: string; sees: string; people: string[] };

/** Who sees what: the three roles and the powers that reach sensitive records, with who holds each now. */
export async function accessCards(): Promise<AccessCard[]> {
  const all = await hrmsHolders();
  const names = (f: (h: Holder) => boolean) => all.filter(f).map((h) => h.name);
  return [
    { who: "Employee", sees: "Their own record, days, leave, pay and requests. Asks for corrections; never edits a fact HR keeps.", people: [] },
    { who: "Reporting manager", sees: "Their team on the org chart: attendance, leave, help and expense claims to decide. No salaries.", people: names((h) => h.level === "manager" && !h.admin) },
    { who: "HR team", sees: "Everybody. Runs people, leave, offices, assets and settings — the admin level on the HRMS grant.", people: names((h) => h.admin) },
    { who: "HR power", sees: "Everyone's records and attendance, without being an administrator.", people: names((h) => !h.admin && h.powers.includes("hr")) },
    { who: "Payroll and accounts", sees: "Salaries, advances and settlements: Prepare and approve salaries, Pay salaries, Give advances.", people: names((h) => !h.admin && h.powers.some((p) => p === "payroll" || p === "pay" || p === "advance")) },
    { who: "Full Aadhaar", sees: "The full Aadhaar number; everybody else sees the last four digits.", people: names((h) => !h.admin && h.powers.includes("aadhaar")) },
  ];
}

/* ================================================================ the audit */

export type AuditLine = { id: string; at: string; who: string; whoId: string | null; what: string; change: string | null; reason: string | null; action: string };

export type AuditQuery = { who?: string; q?: string; from?: string; to?: string; all?: boolean };

const VERB: Record<string, string> = {
  add: "added",
  edit: "edited",
  delete: "deleted",
  approve: "approved",
  reject: "rejected",
  decline: "declined",
  pay: "paid",
  prepare: "prepared",
  verify: "verified",
  remark: "remark",
  publish: "published",
  draft: "draft saved",
  acknowledge: "acknowledged",
  retire: "taken out",
  settle: "settled",
  withdraw: "withdrawn",
  raise: "raised",
  solve: "solved",
  send: "sent",
  import: "imported",
  run: "run",
};

const AREA: Record<string, string> = { refList: "Pick list", leaveCredit: "Leave credit", workday: "Workday", fromHelp: "From help" };

/** "hrms.salary.edit" → "Salary edited". */
export function auditLabel(action: string): string {
  const parts = action.replace(/^hrms\./, "").split(".");
  const area = parts[0] ?? action;
  const verb = parts.slice(1).join(" ");
  const a = AREA[area] ?? area.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()).trim();
  const v = VERB[verb] ?? verb.replace(/([A-Z])/g, " $1").toLowerCase().trim();
  return v ? `${a} ${v}` : a;
}

const scalar = (v: unknown) => v == null || ["string", "number", "boolean"].includes(typeof v);
const shown = (v: unknown) => (v == null || v === "" ? "—" : String(v).length > 28 ? `${String(v).slice(0, 27)}…` : String(v));

/** What changed, from the before and after the handler stored: up to two fields, "status: Prepared → Approved". */
export function auditChange(before: unknown, after: unknown): string | null {
  const b = before && typeof before === "object" && !Array.isArray(before) ? (before as Record<string, unknown>) : null;
  const a = after && typeof after === "object" && !Array.isArray(after) ? (after as Record<string, unknown>) : null;
  if (!b || !a) return null;
  const out: string[] = [];
  for (const k of Object.keys(a)) {
    if (["reason", "remark", "note", "updatedAt", "updatedById"].includes(k) || !(k in b)) continue;
    if (!scalar(a[k]) || !scalar(b[k]) || a[k] === b[k]) continue;
    out.push(`${k.replace(/([A-Z])/g, " $1").toLowerCase()}: ${shown(b[k])} → ${shown(a[k])}`);
  }
  return out.length ? out.slice(0, 2).join(" · ") + (out.length > 2 ? ` · +${out.length - 2}` : "") : null;
}

function reasonOf(after: unknown): string | null {
  if (!after || typeof after !== "object") return null;
  const a = after as Record<string, unknown>;
  for (const k of ["reason", "remark", "note", "why", "decidedNote"]) if (typeof a[k] === "string" && a[k]) return String(a[k]);
  return null;
}

function subjectId(before: unknown, after: unknown): string | null {
  for (const s of [after, before]) {
    if (s && typeof s === "object") {
      const o = s as Record<string, unknown>;
      const v = o.employeeId ?? o.employee_id;
      if (typeof v === "string") return v;
    }
  }
  return null;
}

/** The HRMS's audit trail, newest first. */
export async function auditTrail(query: AuditQuery, limit = 100): Promise<AuditLine[]> {
  const zone = sql.raw(`'${APP_TIMEZONE}'`);
  const conds = [sql`l.actor_app = 'hrms'`];
  if (!query.all) conds.push(sql`l.action not like 'hrms.workday.%'`);
  if (query.who) conds.push(sql`l.actor_id = ${query.who}`);
  if (query.q) conds.push(sql`(l.action ilike ${`%${query.q}%`} or l.entity_type ilike ${`%${query.q}%`} or l.after_state::text ilike ${`%${query.q}%`})`);
  if (query.from && /^\d{4}-\d{2}-\d{2}$/.test(query.from)) conds.push(sql`l.at >= (${query.from}::date)::timestamp at time zone ${zone}`);
  if (query.to && /^\d{4}-\d{2}-\d{2}$/.test(query.to)) conds.push(sql`l.at < ((${query.to}::date + 1)::timestamp at time zone ${zone})`);
  const rows = (await db.execute(sql`
    select l.id, l.at as created_at, l.actor_id, u.name as actor_name, l.action, l.entity_type, l.before_state, l.after_state
      from audit_log l
      left join users u on u.id = l.actor_id
     where ${sql.join(conds, sql` and `)}
     order by l.at desc
     limit ${Math.min(Math.max(limit, 1), 5000)}
  `)) as unknown as { id: string; created_at: string | Date; actor_id: string | null; actor_name: string | null; action: string; entity_type: string; before_state: unknown; after_state: unknown }[];
  const subjects = [...new Set(rows.map((r) => subjectId(r.before_state, r.after_state)).filter((x): x is string => Boolean(x)))];
  const names = subjects.length ? new Map((await db.select({ id: employees.id, name: employees.name }).from(employees).where(inArray(employees.id, subjects))).map((e) => [e.id, e.name])) : new Map<string, string>();
  return rows.map((r) => {
    const sid = subjectId(r.before_state, r.after_state);
    const after = r.after_state as Record<string, unknown> | null;
    const titled = after && typeof after.policy === "string" ? ` · ${after.policy}` : "";
    return {
      id: r.id,
      at: new Date(r.created_at).toISOString(),
      who: r.actor_name ?? "The system",
      whoId: r.actor_id,
      what: `${auditLabel(r.action)}${titled}${sid && names.get(sid) ? ` · ${names.get(sid)}` : ""}`,
      change: auditChange(r.before_state, r.after_state),
      reason: reasonOf(r.after_state),
      action: r.action,
    };
  });
}

/** The people who appear in the HRMS's audit trail, for its filter. */
export async function auditActors(): Promise<{ id: string; name: string }[]> {
  const rows = (await db.execute(sql`
    select distinct u.id, u.name from audit_log l join users u on u.id = l.actor_id where l.actor_app = 'hrms' order by u.name
  `)) as unknown as { id: string; name: string }[];
  return rows;
}

/** The audit tab is the HR team's: an HRMS administrator, or somebody granted HR or HRMS administration. */
export const readsHrmsAudit = (ctx: HrmsContext) => ctx.administrator || ctx.granted.has("hr") || ctx.granted.has("admin");

/** The approval matrix tab: anybody who decides something — a manager, the HR team, or a holder of any power. */
export const readsApprovalMatrix = (ctx: HrmsContext) => ctx.administrator || ctx.level === "manager" || [...ctx.granted].some((p) => isHrmsPower(p));
