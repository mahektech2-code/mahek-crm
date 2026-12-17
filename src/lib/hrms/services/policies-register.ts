import "server-only";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsPolicies, hrmsPolicyAcks, hrmsPolicyVersions, users } from "@/db/schema";
import { err, ok, type Result } from "@/lib/result";
import { has, type HrmsContext } from "../access";
import { hrmsAudit, hrmsId, today } from "../server";

/* ---------------------------------------------------------------------------
 * THE POLICY REGISTER (Dec 2026, the canvas's Policies screen).
 *
 * A policy is a rule HRMS applies, written down. Its text lives in VERSIONS:
 * HR keeps one draft at a time and publishes it whole — signed off, numbered,
 * dated — and a published version is never edited; the next change is the
 * next version, and the one before it is `superseded`. The people a policy is
 * meant for (every active employee, or those of the offices it names)
 * ACKNOWLEDGE the published version, once; a new version asks them again.
 *
 * Who: HR (the `hr` power, which every HRMS administrator holds) manages the
 * register and sees who has not acknowledged. Everybody else reads only the
 * published policies meant for them, and acknowledges with their OWN
 * employee record — never one named in the request.
 *
 * `pendingPolicyAcks(employeeId)` is the employee's "needs you" list, for any
 * screen that wants it (My HR, the handset).
 * ------------------------------------------------------------------------- */

export type PolicyStatus = "signed_off" | "draft" | "decision";

export const POLICY_STATUS_LABEL: Record<PolicyStatus, string> = {
  signed_off: "Signed off",
  draft: "Draft",
  decision: "Decision needed",
};

export type PolicyLive = { id: string; version: number; body: string; effectiveOn: string | null; signedBy: string | null; publishedAt: string; publishedBy: string | null };
export type PolicyDraft = { id: string; body: string; effectiveOn: string | null; pendingWith: string | null; updatedAt: string };

export type PolicyRow = {
  id: string;
  title: string;
  summary: string | null;
  appliesTo: string;
  audienceOffices: string[];
  needsAck: boolean;
  status: PolicyStatus;
  live: PolicyLive | null;
  /** HR only: the draft waiting to be published. */
  draft: PolicyDraft | null;
  /** HR only: of the people it applies to, how many acknowledged the live version. */
  acks: { done: number; of: number } | null;
  /** The signed-in person: meant for them, and when they acknowledged the live version. */
  mine: { meant: boolean; ackedAt: string | null };
};

export type PolicyRegister = {
  manage: boolean;
  rows: PolicyRow[];
  counts: { signedOff: number; draft: number; decision: number };
};

/** The register as this person may read it. */
export async function policyRegister(ctx: HrmsContext): Promise<PolicyRegister> {
  const manage = managesPolicies(ctx);
  const policies = await db.select().from(hrmsPolicies).where(isNull(hrmsPolicies.retiredAt)).orderBy(hrmsPolicies.title);
  if (!policies.length) return { manage, rows: [], counts: { signedOff: 0, draft: 0, decision: 0 } };
  const ids = policies.map((p) => p.id);
  const versions = await db
    .select({ v: hrmsPolicyVersions, by: users.name })
    .from(hrmsPolicyVersions)
    .leftJoin(users, eq(users.id, hrmsPolicyVersions.publishedById))
    .where(and(inArray(hrmsPolicyVersions.policyId, ids), inArray(hrmsPolicyVersions.status, ["draft", "published"])));
  const liveIds = versions.filter((x) => x.v.status === "published").map((x) => x.v.id);
  const people = await activePeople();
  const ackRows = liveIds.length
    ? await db.select({ versionId: hrmsPolicyAcks.versionId, employeeId: hrmsPolicyAcks.employeeId, at: hrmsPolicyAcks.acknowledgedAt }).from(hrmsPolicyAcks).where(inArray(hrmsPolicyAcks.versionId, liveIds))
    : [];

  const me = ctx.employee;
  const rows: PolicyRow[] = [];
  for (const p of policies) {
    const lv = versions.find((x) => x.v.policyId === p.id && x.v.status === "published");
    const dv = versions.find((x) => x.v.policyId === p.id && x.v.status === "draft");
    const live: PolicyLive | null = lv
      ? { id: lv.v.id, version: lv.v.version ?? 0, body: lv.v.body, effectiveOn: lv.v.effectiveOn, signedBy: lv.v.signedBy, publishedAt: (lv.v.publishedAt ?? lv.v.createdAt).toISOString(), publishedBy: lv.by ?? null }
      : null;
    const status: PolicyStatus = live ? "signed_off" : dv ? "draft" : "decision";
    const audience = people.filter((e) => inAudience(p.audienceOffices, e.office));
    const meant = Boolean(me && audience.some((e) => e.id === me.id));
    if (!manage && !(live && meant)) continue;
    const acked = live ? ackRows.filter((a) => a.versionId === live.id) : [];
    const audienceIds = new Set(audience.map((e) => e.id));
    rows.push({
      id: p.id,
      title: p.title,
      summary: p.summary,
      appliesTo: p.appliesTo,
      audienceOffices: p.audienceOffices,
      needsAck: p.needsAck,
      status,
      live,
      draft: manage && dv ? { id: dv.v.id, body: dv.v.body, effectiveOn: dv.v.effectiveOn, pendingWith: dv.v.pendingWith, updatedAt: dv.v.updatedAt.toISOString() } : null,
      acks: manage && live && p.needsAck ? { done: acked.filter((a) => audienceIds.has(a.employeeId)).length, of: audience.length } : null,
      mine: { meant, ackedAt: me ? (acked.find((a) => a.employeeId === me.id)?.at.toISOString() ?? null) : null },
    });
  }
  const order: Record<PolicyStatus, number> = { signed_off: 0, draft: 1, decision: 2 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.title.localeCompare(b.title));
  return {
    manage,
    rows,
    counts: {
      signedOff: rows.filter((r) => r.status === "signed_off").length,
      draft: rows.filter((r) => r.status === "draft").length,
      decision: rows.filter((r) => r.status === "decision").length,
    },
  };
}

export type PolicyVersionLine = { id: string; version: number | null; status: string; effectiveOn: string | null; signedBy: string | null; publishedAt: string | null; publishedBy: string | null; acks: number };
export type PolicyAckLine = { employeeId: string; code: string; name: string; office: string | null; ackedAt: string | null };

export type PolicyDetail = { row: PolicyRow; versions: PolicyVersionLine[]; people: PolicyAckLine[] };

/** One policy: its versions and, for HR, everybody it applies to with whether they acknowledged the live version. */
export async function policyDetail(ctx: HrmsContext, policyId: string): Promise<PolicyDetail | null> {
  const reg = await policyRegister(ctx);
  const row = reg.rows.find((r) => r.id === policyId);
  if (!row) return null;
  if (!reg.manage) return { row, versions: [], people: [] };
  const vs = await db
    .select({ v: hrmsPolicyVersions, by: users.name, acks: sql<number>`(select count(*)::int from hrms_policy_acks a where a.version_id = ${hrmsPolicyVersions.id})` })
    .from(hrmsPolicyVersions)
    .leftJoin(users, eq(users.id, hrmsPolicyVersions.publishedById))
    .where(and(eq(hrmsPolicyVersions.policyId, policyId), sql`${hrmsPolicyVersions.status} <> 'draft'`))
    .orderBy(desc(hrmsPolicyVersions.version));
  const versions = vs.map((x) => ({
    id: x.v.id,
    version: x.v.version,
    status: x.v.status,
    effectiveOn: x.v.effectiveOn,
    signedBy: x.v.signedBy,
    publishedAt: x.v.publishedAt?.toISOString() ?? null,
    publishedBy: x.by ?? null,
    acks: Number(x.acks),
  }));
  const audience = (await activePeople()).filter((e) => inAudience(row.audienceOffices, e.office));
  const acked = row.live
    ? new Map((await db.select({ e: hrmsPolicyAcks.employeeId, at: hrmsPolicyAcks.acknowledgedAt }).from(hrmsPolicyAcks).where(eq(hrmsPolicyAcks.versionId, row.live.id))).map((a) => [a.e, a.at.toISOString()]))
    : new Map<string, string>();
  const people = audience
    .map((e) => ({ employeeId: e.id, code: e.code, name: e.name, office: e.office, ackedAt: acked.get(e.id) ?? null }))
    /* Who has not acknowledged comes first: that is what HR opens it for. */
    .sort((a, b) => Number(Boolean(a.ackedAt)) - Number(Boolean(b.ackedAt)) || a.name.localeCompare(b.name));
  return { row, versions, people };
}

/* ================================================================ writes */

/** HR keeps the register: the `hr` power, which every HRMS administrator holds. */
export const managesPolicies = (ctx: HrmsContext) => has(ctx, "hr");

const REFUSED = "Keeping the policy register is HR's — it needs the HR power.";

export type PolicyInput = { title: string; summary?: string | null; appliesTo?: string | null; audienceOffices?: string[]; needsAck?: boolean };

type CleanPolicy = { title: string; summary: string | null; appliesTo: string; audienceOffices: string[]; needsAck: boolean };

function cleanPolicy(v: PolicyInput): Result<CleanPolicy> {
  const title = String(v.title ?? "").trim();
  if (title.length < 3) return err("Give the policy a name.", "validation", [{ field: "title", message: "Give the policy a name." }]);
  const offices = [...new Set((v.audienceOffices ?? []).map((o) => String(o).trim()).filter(Boolean))];
  return ok({
    title,
    summary: String(v.summary ?? "").trim() || null,
    appliesTo: String(v.appliesTo ?? "").trim() || (offices.length ? offices.join(" · ") : "All locations"),
    audienceOffices: offices,
    needsAck: v.needsAck ?? true,
  });
}

/** A new policy, with no version yet — "Decision needed" until a version is published. */
export async function createPolicy(ctx: HrmsContext, input: PolicyInput): Promise<Result<{ id: string }>> {
  if (!managesPolicies(ctx)) return err(REFUSED, "not_permitted");
  const c = cleanPolicy(input);
  if (!c.ok) return c;
  const id = hrmsId("hpol");
  await db.insert(hrmsPolicies).values({ id, ...c.data, createdById: ctx.user.id, updatedById: ctx.user.id });
  await hrmsAudit(ctx, "hrms.policy.add", "hrms_policies", id, null, c.data);
  return ok({ id }, `“${c.data.title}” is in the register.`);
}

/** The name, the line under it and who it applies to. Changing who it applies to asks nobody again by itself. */
export async function editPolicy(ctx: HrmsContext, policyId: string, input: PolicyInput): Promise<Result<{ id: string }>> {
  if (!managesPolicies(ctx)) return err(REFUSED, "not_permitted");
  const [p] = await db.select().from(hrmsPolicies).where(eq(hrmsPolicies.id, policyId)).limit(1);
  if (!p || p.retiredAt) return err("That policy is not in the register.", "not_found");
  const c = cleanPolicy(input);
  if (!c.ok) return c;
  await db.update(hrmsPolicies).set({ ...c.data, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsPolicies.id, policyId));
  await hrmsAudit(ctx, "hrms.policy.edit", "hrms_policies", policyId, { title: p.title, summary: p.summary, appliesTo: p.appliesTo, audienceOffices: p.audienceOffices, needsAck: p.needsAck }, c.data);
  return ok({ id: policyId }, "Saved.");
}

export type DraftInput = { body: string; effectiveOn?: string | null; pendingWith?: string | null };

/** Writes the policy's one draft — making it if there is none. A published version is never touched. */
export async function saveDraft(ctx: HrmsContext, policyId: string, input: DraftInput): Promise<Result<{ id: string }>> {
  if (!managesPolicies(ctx)) return err(REFUSED, "not_permitted");
  const [p] = await db.select().from(hrmsPolicies).where(eq(hrmsPolicies.id, policyId)).limit(1);
  if (!p || p.retiredAt) return err("That policy is not in the register.", "not_found");
  const body = String(input.body ?? "").trim();
  if (body.length < 10) return err("Write the policy itself — what the rule is.", "validation", [{ field: "body", message: "Write the policy itself — what the rule is." }]);
  const effectiveOn = String(input.effectiveOn ?? "").trim() || null;
  if (effectiveOn && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveOn)) return err("Pick the date it takes effect.", "validation", [{ field: "effectiveOn", message: "Pick a date." }]);
  const pendingWith = String(input.pendingWith ?? "").trim() || null;
  const [cur] = await db.select().from(hrmsPolicyVersions).where(and(eq(hrmsPolicyVersions.policyId, policyId), eq(hrmsPolicyVersions.status, "draft"))).limit(1);
  if (cur) {
    await db.update(hrmsPolicyVersions).set({ body, effectiveOn, pendingWith, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsPolicyVersions.id, cur.id));
    await hrmsAudit(ctx, "hrms.policy.draft", "hrms_policy_versions", cur.id, { effectiveOn: cur.effectiveOn, pendingWith: cur.pendingWith }, { policy: p.title, effectiveOn, pendingWith });
    return ok({ id: cur.id }, "Draft saved.");
  }
  const id = hrmsId("hpv");
  await db.insert(hrmsPolicyVersions).values({ id, policyId, status: "draft", body, effectiveOn, pendingWith, createdById: ctx.user.id, updatedById: ctx.user.id });
  await hrmsAudit(ctx, "hrms.policy.draft", "hrms_policy_versions", id, null, { policy: p.title, effectiveOn, pendingWith });
  return ok({ id }, "Draft saved.");
}

/**
 * Publishes the draft as the next version: numbered, dated, signed off by
 * whoever is named, and the version before it superseded. Everybody it applies
 * to is asked to acknowledge again, because their acknowledgement was of the
 * text before.
 */
export async function publishDraft(ctx: HrmsContext, policyId: string, input: { signedBy: string; effectiveOn?: string | null }): Promise<Result<{ id: string; version: number }>> {
  if (!managesPolicies(ctx)) return err(REFUSED, "not_permitted");
  const signedBy = String(input.signedBy ?? "").trim();
  if (signedBy.length < 2) return err("Say who signed it off — Management, the payroll advisor, a name.", "validation", [{ field: "signedBy", message: "Who signed it off?" }]);
  const [p] = await db.select().from(hrmsPolicies).where(eq(hrmsPolicies.id, policyId)).limit(1);
  if (!p || p.retiredAt) return err("That policy is not in the register.", "not_found");
  const [draft] = await db.select().from(hrmsPolicyVersions).where(and(eq(hrmsPolicyVersions.policyId, policyId), eq(hrmsPolicyVersions.status, "draft"))).limit(1);
  if (!draft) return err("There is no draft to publish. Write the new version first.", "rule_violation");
  const effectiveOn = String(input.effectiveOn ?? "").trim() || draft.effectiveOn || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveOn)) return err("Pick the date it takes effect.", "validation", [{ field: "effectiveOn", message: "Pick a date." }]);
  const now = new Date();
  const version = await db.transaction(async (tx): Promise<number | null> => {
    /* The policy row is the lock: two people publishing at once get two numbers, not one twice. */
    await tx.execute(sql`select id from hrms_policies where id = ${policyId} for update`);
    const [{ n }] = (await tx.execute(sql`select coalesce(max(version), 0)::int + 1 as n from hrms_policy_versions where policy_id = ${policyId}`)) as unknown as { n: number }[];
    await tx
      .update(hrmsPolicyVersions)
      .set({ status: "superseded", updatedAt: now, updatedById: ctx.user.id })
      .where(and(eq(hrmsPolicyVersions.policyId, policyId), eq(hrmsPolicyVersions.status, "published")));
    const done = await tx
      .update(hrmsPolicyVersions)
      .set({ status: "published", version: Number(n), effectiveOn, signedBy, pendingWith: null, publishedById: ctx.user.id, publishedAt: now, updatedAt: now, updatedById: ctx.user.id })
      .where(and(eq(hrmsPolicyVersions.id, draft.id), eq(hrmsPolicyVersions.status, "draft")))
      .returning({ id: hrmsPolicyVersions.id });
    /* Somebody published (or threw away) this draft a moment ago: undo the supersede. */
    if (!done.length) tx.rollback();
    return Number(n);
  }).catch((e: unknown) => {
    if (e instanceof Error && e.message === "Rollback") return null;
    throw e;
  });
  if (version == null) return err("That draft was published or thrown away a moment ago. Open the policy again.", "conflict");
  await hrmsAudit(ctx, "hrms.policy.publish", "hrms_policy_versions", draft.id, { version: version > 1 ? `v${version - 1}` : "none" }, { policy: p.title, version: `v${version}`, effectiveOn, reason: `Signed off by ${signedBy}` });
  return ok({ id: draft.id, version }, `“${p.title}” v${version} is published.`);
}

/** Throws the draft away. The published version, if any, is untouched. */
export async function discardDraft(ctx: HrmsContext, policyId: string): Promise<Result<{ id: string }>> {
  if (!managesPolicies(ctx)) return err(REFUSED, "not_permitted");
  const [draft] = await db.select().from(hrmsPolicyVersions).where(and(eq(hrmsPolicyVersions.policyId, policyId), eq(hrmsPolicyVersions.status, "draft"))).limit(1);
  if (!draft) return err("There is no draft.", "not_found");
  await db.delete(hrmsPolicyVersions).where(eq(hrmsPolicyVersions.id, draft.id));
  await hrmsAudit(ctx, "hrms.policy.discardDraft", "hrms_policy_versions", draft.id, { effectiveOn: draft.effectiveOn, pendingWith: draft.pendingWith }, null);
  return ok({ id: draft.id }, "Draft thrown away.");
}

/** Takes a policy out of the register. Its versions and acknowledgements are kept. */
export async function retirePolicy(ctx: HrmsContext, policyId: string, reason: string): Promise<Result<{ id: string }>> {
  if (!managesPolicies(ctx)) return err(REFUSED, "not_permitted");
  const why = String(reason ?? "").trim();
  if (why.length < 10) return err("Say why it is being taken out (10 characters or more).", "validation", [{ field: "reason", message: "Say why." }]);
  const [p] = await db.select().from(hrmsPolicies).where(eq(hrmsPolicies.id, policyId)).limit(1);
  if (!p || p.retiredAt) return err("That policy is not in the register.", "not_found");
  await db.update(hrmsPolicies).set({ retiredAt: new Date(), updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsPolicies.id, policyId));
  await hrmsAudit(ctx, "hrms.policy.retire", "hrms_policies", policyId, { title: p.title }, { reason: why });
  return ok({ id: policyId }, `“${p.title}” is out of the register.`);
}

/**
 * The signed-in person acknowledges a published version — with their own
 * employee record, and only of a policy meant for them. Twice is harmless.
 */
export async function acknowledgePolicy(ctx: HrmsContext, versionId: string): Promise<Result<{ at: string }>> {
  const me = ctx.employee;
  if (!me) return err("Your account is not linked to an employee record yet. Ask HR to link it on the Access screen.", "rule_violation");
  const [v] = await db
    .select({ v: hrmsPolicyVersions, p: hrmsPolicies })
    .from(hrmsPolicyVersions)
    .innerJoin(hrmsPolicies, eq(hrmsPolicies.id, hrmsPolicyVersions.policyId))
    .where(eq(hrmsPolicyVersions.id, versionId))
    .limit(1);
  if (!v || v.p.retiredAt) return err("That policy is not in the register.", "not_found");
  if (v.v.status !== "published") return err("That version is no longer the one in force — open the policy again.", "conflict");
  if (!inAudience(v.p.audienceOffices, me.office)) return err("This policy does not apply to you.", "not_permitted");
  const [had] = await db.select({ at: hrmsPolicyAcks.acknowledgedAt }).from(hrmsPolicyAcks).where(and(eq(hrmsPolicyAcks.versionId, versionId), eq(hrmsPolicyAcks.employeeId, me.id))).limit(1);
  if (had) return ok({ at: had.at.toISOString() }, "Already acknowledged.");
  const now = new Date();
  await db.insert(hrmsPolicyAcks).values({ id: hrmsId("hpa"), versionId, employeeId: me.id, userId: ctx.user.id, acknowledgedAt: now }).onConflictDoNothing();
  await hrmsAudit(ctx, "hrms.policy.acknowledge", "hrms_policy_versions", versionId, null, { policy: v.p.title, version: `v${v.v.version}`, employeeId: me.id });
  return ok({ at: now.toISOString() }, `Acknowledged “${v.p.title}” v${v.v.version}.`);
}

/* ======================================================== for the employee */

export type PendingPolicyAck = { policyId: string; versionId: string; title: string; summary: string | null; version: number; effectiveOn: string | null; publishedAt: string };

/**
 * The published policies this employee must acknowledge and has not: the
 * live version of every policy in the register that asks for acknowledgement
 * and applies to them (every active employee, or their office). Empty for a
 * person who is not active. Oldest first.
 */
export async function pendingPolicyAcks(employeeId: string): Promise<PendingPolicyAck[]> {
  const [e] = await db.select({ office: employees.officeName, status: employees.status }).from(employees).where(eq(employees.id, employeeId)).limit(1);
  if (!e || e.status !== "active") return [];
  const rows = await db
    .select({ v: hrmsPolicyVersions, p: hrmsPolicies })
    .from(hrmsPolicyVersions)
    .innerJoin(hrmsPolicies, eq(hrmsPolicies.id, hrmsPolicyVersions.policyId))
    .where(
      and(
        eq(hrmsPolicyVersions.status, "published"),
        isNull(hrmsPolicies.retiredAt),
        eq(hrmsPolicies.needsAck, true),
        sql`not exists (select 1 from hrms_policy_acks a where a.version_id = ${hrmsPolicyVersions.id} and a.employee_id = ${employeeId})`,
      ),
    )
    .orderBy(hrmsPolicyVersions.publishedAt);
  return rows
    .filter((r) => inAudience(r.p.audienceOffices, e.office))
    .map((r) => ({
      policyId: r.p.id,
      versionId: r.v.id,
      title: r.p.title,
      summary: r.p.summary,
      version: r.v.version ?? 0,
      effectiveOn: r.v.effectiveOn,
      publishedAt: (r.v.publishedAt ?? r.v.createdAt).toISOString(),
    }));
}

/* ================================================================ helpers */

/** Empty offices: everybody. Otherwise the person's office must be one of them (case and spaces ignored). */
export function inAudience(offices: readonly string[], office: string | null | undefined): boolean {
  if (!offices.length) return true;
  const o = String(office ?? "").trim().toLowerCase();
  return Boolean(o) && offices.some((x) => x.trim().toLowerCase() === o);
}

/** Every active employee: the people a policy can apply to. */
async function activePeople(): Promise<{ id: string; code: string; name: string; office: string | null }[]> {
  return db
    .select({ id: employees.id, code: employees.employeeCode, name: employees.name, office: employees.officeName })
    .from(employees)
    .where(and(eq(employees.status, "active"), sql`coalesce(${employees.sheetStatus}, 'present') <> 'withdrawn'`))
    .orderBy(employees.name);
}

/** The offices people work at, for the "applies to" picker. */
export async function policyOffices(): Promise<string[]> {
  const rows = await db.selectDistinct({ o: employees.officeName }).from(employees).where(and(eq(employees.status, "active"), sql`${employees.officeName} is not null and ${employees.officeName} <> ''`));
  return rows.map((r) => r.o!).sort();
}
