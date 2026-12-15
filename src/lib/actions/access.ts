"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  appScreenAccess,
  appModuleAccess,
  auditLog,
  employees,
  erpDesignations,
  hireUserRoles,
  erpUserDesignations,
  erpUserPowers,
  hrmsUserPowers,
  taskUserPowers,
  passwordResets,
  sessions,
  users,
} from "@/db/schema";
import { APP_IDS, getApp, type AppId } from "@/lib/apps";
import { getModule, moduleKeysForApp, wholeAppKeys } from "@/lib/modules";
import { screensNewSince } from "@/lib/module-since";
import { APP_TIMEZONE } from "@/lib/business-date";
import { hashPassword } from "@/lib/auth";
import { newPassword } from "@/lib/password";
import { initialsOf } from "@/lib/format";
import { err as fail, fieldErr, ok, type Result } from "@/lib/result";
import { requirePlatformAdminUser, widestRole, type Role } from "@/lib/access-control";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";
import { ACCESS_REVOKE_KIND, accessRevokeKey } from "@/lib/impact/kinds/access-revoke-key";
import { ERP_POWERS } from "@/lib/erp/powers";
import { HRMS_POWERS } from "@/lib/hrms/powers";
import { TASK_POWERS } from "@/lib/tasks/permissions";
import { HIRE_ROLES, LEVEL_FOR_ROLE, ROLE_LABEL, type HireRole } from "@/lib/hire/roles";
import { CREW_ROLES, cleanDepts, crewLabel, isProc, placeFromRow, placeProblem, placeWords, procsOf, type CrewRole, type FactoryDept, type FactoryPlace } from "@/lib/factory/departments";
import type { Proc } from "@/lib/factory/types";
import {
  employeesForLink,
  listCandidates,
  type Candidate,
  type LinkableEmployee,
} from "@/lib/services/access-service";
import { ADMIN } from "@/lib/admin-routes";
import { notifyEvent } from "@/lib/notify-event";
import { writeErpPowers as writeErpPowersIn, writeModules, type Tx } from "@/lib/services/access-writes";
import { accessSnapshot, type AccessSnapshot } from "@/lib/services/access-snapshot";
import { ConsoleNotConfirmedError } from "@/lib/console-confirm";
import { normaliseGrant, type AppGrantDraft } from "@/lib/access/permission-rules";
import { moduleShape } from "@/lib/access/screen-permissions";
import { legacyFromScreens } from "@/lib/access/legacy-from-screens";

const APP_IDS_SET: ReadonlySet<AppId> = new Set(APP_IDS);

/* ---------------------------------------------------------------------------
 * Granting and narrowing access.
 *
 * Every write here is checked server-side against the actor, not by hiding a
 * control: a server action is a URL like any other, and this is the URL that
 * decides who can open payroll.
 *
 * Access is granted to a PERSON, and until now the only people MahekOne could
 * see were the ones who already had accounts. Everybody who works here is in
 * HRMS, so this reads that list and creates the account in the same breath —
 * a manager thinks "give the new telecaller the CRM", not "create an account,
 * then find them again on another tab".
 *
 * ONE write sets a person's whole access. Granting an app, narrowing one,
 * widening one and taking one away are the same act — somebody deciding what
 * this person's MahekOne looks like — and splitting them into three actions is
 * what produced three screens that could each tell a different half of the
 * story. The screen shows all of it on one page and saves all of it at once,
 * so what was reviewed is what is written.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/**
 * Who may change access: a PLATFORM ADMINISTRATOR, and nobody else.
 *
 * It was `isManager` — the widest level held in any app — and that let any
 * manager of anything post this action for themselves with `admin` on every
 * app. The Access screen sat behind the Admin Console's own gate, but a server
 * action is a URL, so the gate in front of the screen protected nothing. The
 * HRMS and ERP power gates were bypassed the same way: grant yourself admin of
 * the app in one save, then give yourself its powers in the next.
 */
async function actor() {
  try {
    return await requirePlatformAdminUser();
  } catch (e) {
    if (e instanceof ConsoleNotConfirmedError) throw e;
    throw new Error("Only a platform administrator can change access.");
  }
}

async function audit(
  actorId: string,
  action: string,
  userId: string,
  detail: string,
  /** The whole access picture either side of the change — see `access-snapshot.ts`. */
  states?: { before: AccessSnapshot | null; after: AccessSnapshot },
) {
  await db.insert(auditLog).values({
    id: newId("aud"),
    actorId,
    action,
    entityType: "user",
    entityId: userId,
    /* The only hat that can reach this file — see `actor()`. */
    actorRole: "admin",
    actorApp: "admin",
    ...(states?.before ? { beforeState: { access: states.before } as never } : {}),
    afterState: (states ? { detail, access: states.after } : { detail }) as never,
  });
}

/**
 * Whether anybody OTHER than this person would still be a platform
 * administrator with a working sign-in.
 *
 * The console is the only screen that grants access, so a save that leaves it
 * with no administrator leaves the company recovering it from a terminal.
 */
async function anotherPlatformAdmin(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: users.id })
    .from(appAccess)
    .innerJoin(users, eq(users.id, appAccess.userId))
    .where(
      and(
        eq(appAccess.app, "admin"),
        eq(appAccess.role, "admin"),
        eq(users.active, true),
        ne(users.id, userId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

function refresh() {
  try {
    revalidatePath(ADMIN.home, "layout");
    revalidatePath("/apps");
  } catch {
    /* outside a request, which is fine */
  }
}

/** What the dialog sends: the complete desired state, app by app. */
export type AccessGrantInput = {
  app: string;
  /** The modules left ticked. An app with none is an app not granted. */
  modules: string[];
  /**
   * The hat this app is held under. A person is a manager in the CRM and a
   * clerk in Accounts, and those are different powers over different data.
   *
   * Absent means the account's own role, which is what every grant meant
   * before roles existed and what `npm run app:grant` still writes — so a
   * dialog that does not send one, or a terminal that knows nothing about
   * them, goes on granting an app that works.
   */
  role?: "associate" | "manager" | "admin" | null;
};

/** One app as the screen-model dialog sends it: position, modules given, and each screen's ticks. */
export type ScreenGrantInput = {
  app: string;
  position: "associate" | "manager" | "everyone";
  modules: string[];
  screens: { screen: string; edit: boolean; delete: boolean; autoEdit: boolean }[];
  /** Admin on the Admin Console — the platform administrator. Read only on the `admin` app. */
  platformAdmin?: boolean;
};

export type SetAccessInput = {
  /**
   * THE SCREEN MODEL. When present it is the whole picture: `grants` and the
   * ERP, HRMS and Tasks powers are DERIVED from it on the server
   * (`legacyFromScreens`) and whatever the request sent for them is ignored,
   * and the ticks and positions are written beside them in one transaction.
   */
  screenGrants?: ScreenGrantInput[];
  /** An existing account. One of these two is required. */
  userId?: string | null;
  /** An HRMS employee with no account yet — one is created for them. */
  employeeId?: string | null;
  /** The whole picture, not a change to it. Apps absent here are revoked. */
  grants: AccessGrantInput[];
  /**
   * The ERP's special powers, the whole list. Absent leaves them as they are;
   * they are cleared with the ERP itself, like its module rows.
   */
  erpPowers?: string[] | null;
  /** HRMS's special powers, the whole list, on the same terms as the ERP's. */
  hrmsPowers?: string[] | null;
  /**
   * The Tasks permissions — see everyone's tasks, give to anyone, manage
   * anyone's, run the automatic tasks — the whole list, on the same terms.
   */
  taskPowers?: string[] | null;
  /**
   * Their job inside Hire — recruiter, interviewer, hiring manager,
   * onboarding, HR head, admin. Absent leaves it as it is; null means the
   * level decides. It goes with Hire, like the powers go with their apps.
   */
  hireRole?: string | null;
  /**
   * Where they work on the factory floor — the department and their seat in
   * its crew — which with the Factory level is their department-level
   * permission (`lib/factory/departments.ts`). Absent leaves it as it is;
   * taking the Factory app away takes it with it.
   */
  factoryPlace?: FactoryPlace | null;
  /**
   * The ERP designation this person holds. Absent leaves it as it is; null
   * takes it away. It is a NAME on their access and the link an edit to the
   * designation follows — the screens, level and powers themselves still
   * arrive above, so a person can hold a designation and be customised from
   * it. It goes with the ERP, like the powers.
   */
  erpDesignationId?: string | null;
  /**
   * What the impact modal handed back, where this save takes an app away. A
   * revocation is a small gesture for a large consequence — the ERP's powers,
   * the factory place, a phone shut out — so it is confirmed against the
   * report the person read. Grants, narrowing and levels need none.
   */
  confirmation?: ImpactConfirmation;
  /**
   * Apps whose NEW screens the dialog showed — the ones that shipped after the
   * narrowed grant was last saved. Saving with them, ticked or left out, is
   * the decision nobody had made, so the grant is re-stamped even where its
   * screens did not move; otherwise a deliberate "no" could never clear the
   * flag. The server recomputes which screens are new and ignores an app that
   * has none.
   */
  reviewedNew?: string[];
  /** Only read when an account has to be created. */
  account?: {
    /** At least one of these two. Both is fine and often better. */
    email?: string | null;
    phone?: string | null;
    /**
     * Ignored, and kept optional only so an older client still posts. The
     * account level is DERIVED from the per-app levels — see `widestRole`.
     */
    role?: "associate" | "manager" | "admin";
  };
};

export type SetAccessResult = {
  userId: string;
  created: boolean;
  granted: string[];
  revoked: string[];
  changed: string[];
};

/** Modules that are real, belong to this app, and are not repeated. */
function cleanModules(app: AppId, keys: string[]): { ok: string[]; bad: string[] } {
  const seen = new Set<string>();
  const good: string[] = [];
  const bad: string[] = [];
  for (const k of keys) {
    if (seen.has(k)) continue;
    seen.add(k);
    if (getModule(k)?.app === app) good.push(k);
    else bad.push(k);
  }
  /* A write level without its screen is dropped, not refused: it would open
     nothing (`moduleAllowed` says so too), and a row that grants nothing is a
     row somebody later reads as a grant. */
  return {
    ok: good.filter((k) => {
      const screen = getModule(k)?.writeOf;
      return !screen || good.includes(screen);
    }),
    bad,
  };
}

/**
 * Normalise what the dialog sent into one desired state.
 *
 * An app with no modules ticked is an app that is NOT granted, rather than a
 * grant onto nothing — that invalid state is removed here as well as being
 * impossible to draw, because the screen is not where authority lives.
 */
function desiredState(grants: AccessGrantInput[]): {
  state: Map<AppId, string[]>;
  /** The level each granted app is held under. Never null: absent is associate. */
  roles: Map<AppId, Role>;
  error: string | null;
} {
  const state = new Map<AppId, string[]>();
  const roles = new Map<AppId, Role>();
  for (const g of grants) {
    const app = g.app as AppId;
    if (!APP_IDS.includes(app)) return { state, roles, error: `Not an app: ${g.app}` };
    const { ok: modules, bad } = cleanModules(app, g.modules);
    if (bad.length) {
      return { state, roles, error: `Not a module of ${app}: ${bad.join(", ")}` };
    }
    if (g.role && !ROLES.includes(g.role)) {
      return { state, roles, error: `Not a role: ${g.role}` };
    }
    if (!modules.length) continue;
    state.set(app, [...(state.get(app) ?? []), ...modules]);
    /* ASSOCIATE WHEN UNSAID. It used to be null, which meant the account's own
       level — the widest held anywhere — so an app granted to a CRM manager
       without a level arrived as that app's manager. A level is now written on
       every grant, and the narrowest is what nobody chose. */
    roles.set(app, g.role ?? "associate");
  }
  return { state, roles, error: null };
}

/** The four, as a list, so an unknown one is refused rather than stored. */
const ROLES = ["associate", "manager", "admin"] as const;

/**
 * Set what one person can open, across every app, in one write.
 *
 * The employee must be ACTIVE in HRMS. That check is here and not only in the
 * picker, because the picker is a screen and this is the door.
 */
function wantedHrmsPowers(input: SetAccessInput, keepsHrms: boolean, current: string[]): string[] | null {
  if (!keepsHrms) return current.length ? [] : null;
  if (input.hrmsPowers == null) return null;
  const next = HRMS_POWERS.filter((p) => input.hrmsPowers!.includes(p));
  const same = next.length === current.length && next.every((p) => current.includes(p));
  return same ? null : next;
}

function wantedTaskPowers(input: SetAccessInput, keepsTasks: boolean, current: string[]): string[] | null {
  if (!keepsTasks) return current.length ? [] : null;
  if (input.taskPowers == null) return null;
  const next = TASK_POWERS.filter((p) => input.taskPowers!.includes(p));
  const same = next.length === current.length && next.every((p) => current.includes(p));
  return same ? null : next;
}

async function writeTaskPowers(tx: Tx, userId: string, powers: string[], by: string) {
  await tx.delete(taskUserPowers).where(eq(taskUserPowers.userId, userId));
  if (powers.length) await tx.insert(taskUserPowers).values(powers.map((power) => ({ userId, power, grantedById: by })));
}

async function writeHrmsPowers(tx: Tx, userId: string, powers: string[], by: string) {
  await tx.delete(hrmsUserPowers).where(eq(hrmsUserPowers.userId, userId));
  if (powers.length) await tx.insert(hrmsUserPowers).values(powers.map((power) => ({ userId, power, grantedById: by })));
}

/**
 * The Hire role after this save: `undefined` where it does not change, null to
 * let the level decide. Taking Hire away takes the role with it, so a grant
 * given back later starts from the level rather than from a forgotten job.
 */
/**
 * The Hire role after this save. A role is held at ONE level (`LEVEL_FOR_ROLE`)
 * — the dialog sets the level when a role is picked — and a role that does not
 * fit the level being saved is refused here, because a server action is a URL:
 * an HR Head at associate level would be an HR Head the level checks never see.
 * Checked only where the role or Hire's level is moving, so an old mismatch does
 * not block an unrelated save.
 */
function wantedHireRole(
  input: SetAccessInput,
  keepsHire: boolean,
  current: string | null,
  level?: { now: string | undefined; moving: boolean },
): { next: string | null | undefined; error?: string } {
  if (!keepsHire) return { next: current ? null : undefined };
  const role = input.hireRole === undefined ? current : input.hireRole || null;
  if (role && !(HIRE_ROLES as readonly string[]).includes(role)) return { next: undefined, error: "That is not a Hire role." };
  const next = input.hireRole === undefined || role === current ? undefined : role;
  if (role && level && (next !== undefined || level.moving)) {
    const fits = LEVEL_FOR_ROLE[role as HireRole];
    if (fits !== (level.now ?? "associate")) {
      return { next: undefined, error: `${hireRoleWord(role)} is held at ${fits} level in Hire, not ${level.now ?? "associate"}. Pick the role again, or the level that goes with it.` };
    }
  }
  return { next };
}

async function writeHireRole(tx: Tx, userId: string, role: string | null, by: string) {
  await tx.delete(hireUserRoles).where(eq(hireUserRoles.userId, userId));
  if (role) await tx.insert(hireUserRoles).values({ userId, role, grantedById: by });
}

/* ------------------------------------------------------------ the factory floor */

async function currentFactoryPlace(userId: string): Promise<FactoryPlace | null> {
  const [row] = (await db.execute(sql`
    select s.area, s.areas, s.badge_code as badge, s.hr_confirmed as "hrConfirmed",
           (select coalesce(json_object_agg(d.proc, d.role), '{}'::json) from factory_team_defaults d where d.user_id = s.user_id) as crews
      from factory_staff s where s.user_id = ${userId}`)) as unknown as { area: FactoryDept; areas: FactoryDept[] | null; badge: string | null; hrConfirmed: boolean; crews: Record<string, CrewRole> }[];
  return row ? placeFromRow(row) : null;
}

const samePlace = (a: FactoryPlace | null, b: FactoryPlace | null) =>
  !!a && !!b
    ? a.depts.join() === b.depts.join() &&
      JSON.stringify(cleanCrews(a)) === JSON.stringify(cleanCrews(b)) &&
      (a.badge || null) === (b.badge || null) &&
      a.hrConfirmed === b.hrConfirmed
    : a === b;

/** The seats that mean something: a known role, in a production department the place ticks, in a stable order. */
function cleanCrews(p: { depts: readonly string[]; crews?: Partial<Record<string, string | null>> | null }): Partial<Record<Proc, CrewRole>> {
  const out: Partial<Record<Proc, CrewRole>> = {};
  for (const d of procsOf(p.depts)) {
    const c = p.crews?.[d];
    if (c && (CREW_ROLES as readonly string[]).includes(c)) out[d] = c as CrewRole;
  }
  return out;
}

/** The floor place after this save: `undefined` where it does not change, null to take it away. */
function wantedFactoryPlace(input: SetAccessInput, keepsFactory: boolean, current: FactoryPlace | null, level: string): { next: FactoryPlace | null | undefined; error?: string } {
  if (!keepsFactory) return { next: current ? null : undefined };
  if (input.factoryPlace === undefined) return { next: undefined };
  const raw = input.factoryPlace;
  if (raw) {
    /* Refused rather than quietly dropped: a typo'd department must not save as fewer departments. */
    const listed = Array.isArray(raw.depts) ? raw.depts : [];
    const problem = placeProblem({ depts: listed, crews: raw.crews ?? {}, badge: raw.badge ?? null, hrConfirmed: raw.hrConfirmed !== false }, level);
    if (problem) return { next: undefined, error: problem };
  }
  const p: FactoryPlace | null = raw
    ? { depts: cleanDepts(raw.depts), crews: cleanCrews(raw), badge: raw.badge?.trim() || null, hrConfirmed: raw.hrConfirmed !== false }
    : null;
  const problem = placeProblem(p, level);
  if (problem) return { next: undefined, error: problem };
  return { next: samePlace(p, current) ? undefined : p };
}

/**
 * Writes the place: the staff row with every department, and their seat in
 * each department's standing crew. One person in charge and one operator per
 * department — a new one in that seat takes it — and any number of helpers.
 * The PIN on the staff row is theirs and is never touched here.
 */
async function writeFactoryPlace(tx: Tx, userId: string, p: FactoryPlace | null): Promise<Displaced[]> {
  {
    const displaced: Displaced[] = [];
    await tx.execute(sql`delete from factory_team_defaults where user_id = ${userId}`);
    if (!p) {
      await tx.execute(sql`delete from factory_staff where user_id = ${userId}`);
      return displaced;
    }
    const depts = cleanDepts(p.depts);
    const seats = Object.entries(p.crews).filter((e): e is [Proc, CrewRole] => !!e[1] && isProc(e[0]));
    const label = depts[0] === "head" ? "Production Head" : seats.length === 1 ? crewLabel(seats[0][0], seats[0][1]) : null;
    await tx.execute(sql`
      insert into factory_staff (user_id, area, areas, role_label, badge_code, hr_confirmed)
      values (${userId}, ${depts[0]}, ${sql.param(depts)}::text[], ${label}, ${p.badge}, ${p.hrConfirmed})
      on conflict (user_id) do update set area = excluded.area, areas = excluded.areas, role_label = excluded.role_label,
        badge_code = excluded.badge_code, hr_confirmed = excluded.hr_confirmed, updated_at = now()`);
    for (const [proc, crew] of seats) {
      if (crew === "owner" || crew === "operator") {
        /* One person per seat: whoever held it is moved off — and named, so their own trail says so. */
        const gone = (await tx.execute(sql`
          delete from factory_team_defaults where proc = ${proc} and role = ${crew} and user_id <> ${userId}
          returning user_id as "userId"`)) as unknown as { userId: string }[];
        for (const g of gone) displaced.push({ userId: g.userId, proc, crew });
      }
      await tx.execute(sql`insert into factory_team_defaults (proc, role, user_id) values (${proc}, ${crew}, ${userId}) on conflict do nothing`);
    }
    return displaced;
  }
}

type Displaced = { userId: string; proc: Proc; crew: CrewRole };

/** An audit row on each person a factory seat was taken from: their trail would otherwise never say why they left it. */
async function auditDisplaced(actorId: string, takenBy: string, displaced: Displaced[]) {
  for (const d of displaced) {
    await audit(actorId, "access.factory-seat-displaced", d.userId, `${crewLabel(d.proc, d.crew)} seat given to ${takenBy}`);
  }
}

const factoryPlaceWord = (p: FactoryPlace | null) => placeWords(p).replace("still to confirm", "to confirm");

const hireRoleWord = (r: string | null) => (r ? (ROLE_LABEL as Record<string, string>)[r] ?? r : "level default");

/** The powers a person should hold after this save, or null where they do not change. */
function wantedErpPowers(input: SetAccessInput, keepsErp: boolean, current: string[]): string[] | null {
  if (!keepsErp) return current.length ? [] : null;
  if (input.erpPowers == null) return null;
  const next = ERP_POWERS.filter((p) => input.erpPowers!.includes(p));
  const same = next.length === current.length && next.every((p) => current.includes(p));
  return same ? null : next;
}

const writeErpPowers = (tx: Tx, userId: string, powers: string[], by: string) => writeErpPowersIn(tx, userId, powers, by);

/**
 * The designation a person should hold after this save: `undefined` where it
 * does not change, `null` where it goes, an id where it is set. Refused — not
 * guessed at — when the id names nothing, because a typo here would quietly
 * leave somebody outside every future edit to their job's access.
 */
async function wantedDesignation(
  input: SetAccessInput,
  keepsErp: boolean,
  current: string | null,
): Promise<{ next: string | null | undefined; name: string | null; error?: string }> {
  if (!keepsErp) return { next: current ? null : undefined, name: null };
  if (input.erpDesignationId === undefined) return { next: undefined, name: null };
  const id = input.erpDesignationId;
  if (!id) return { next: current ? null : undefined, name: null };
  const [d] = await db.select({ id: erpDesignations.id, name: erpDesignations.name }).from(erpDesignations).where(eq(erpDesignations.id, id)).limit(1);
  if (!d) return { next: undefined, name: null, error: "That designation no longer exists." };
  return { next: id === current ? undefined : id, name: d.name };
}

async function writeDesignation(tx: Tx, userId: string, next: string | null, by: string) {
  await tx.delete(erpUserDesignations).where(eq(erpUserDesignations.userId, userId));
  if (next) await tx.insert(erpUserDesignations).values({ userId, designationId: next, assignedById: by });
}

/**
 * The screen model's whole picture, normalised, with the tables everything
 * else reads derived from it. An app with no screen left is an app not granted.
 */
async function deriveFromScreens(
  userId: string | null,
  sent: ScreenGrantInput[],
): Promise<{ error: string } | { drafts: Map<AppId, AppGrantDraft>; legacy: Pick<SetAccessInput, "grants" | "erpPowers" | "hrmsPowers" | "taskPowers"> }> {
  const previous = new Map<string, Role | null>();
  if (userId) {
    for (const r of await db.select({ app: appAccess.app, role: appAccess.role }).from(appAccess).where(eq(appAccess.userId, userId))) {
      previous.set(r.app, (r.role as Role | null) ?? null);
    }
  }
  const drafts = new Map<AppId, AppGrantDraft>();
  const grants: AccessGrantInput[] = [];
  const powers: Partial<Record<"erp" | "hrms" | "tasks", string[]>> = {};
  for (const g of sent) {
    if (!(APP_IDS_SET as ReadonlySet<string>).has(g.app)) return { error: `Not an app: ${g.app}` };
    if (!["associate", "manager", "everyone"].includes(g.position)) return { error: `Not a position: ${g.position}` };
    const app = g.app as AppId;
    const shape = moduleShape(app);
    const draft = normaliseGrant(
      {
        position: g.position,
        modules: new Set(g.modules),
        screens: new Map(g.screens.map((x) => [x.screen, { edit: !!x.edit, delete: !!x.delete, autoEdit: !!x.autoEdit }])),
      },
      shape,
    );
    if (!draft.screens.size) continue;
    const legacy = legacyFromScreens(app, draft, { platformAdmin: !!g.platformAdmin, previousRole: previous.get(app) ?? null });
    drafts.set(app, draft);
    grants.push({ app, modules: legacy.modules, role: legacy.role });
    if (app === "erp" || app === "hrms" || app === "tasks") powers[app] = legacy.powers ?? [];
  }
  return {
    drafts,
    legacy: { grants, erpPowers: powers.erp ?? [], hrmsPowers: powers.hrms ?? [], taskPowers: powers.tasks ?? [] },
  };
}

/** Whether the ticks or positions sent differ from what is stored — a change the other tables cannot see. */
async function screensDiffer(userId: string, drafts: Map<AppId, AppGrantDraft>): Promise<boolean> {
  const stored = await db
    .select({ app: appScreenAccess.app, screen: appScreenAccess.screen, edit: appScreenAccess.canEdit, del: appScreenAccess.canDelete, auto: appScreenAccess.editByDelete })
    .from(appScreenAccess)
    .where(eq(appScreenAccess.userId, userId));
  const positions = await db.select({ app: appAccess.app, position: appAccess.position }).from(appAccess).where(eq(appAccess.userId, userId));
  const key = (app: string, screen: string, e: boolean, d: boolean, a: boolean) => `${app}|${screen}|${e}|${d}|${a}`;
  const before = new Set(stored.map((r) => key(r.app, r.screen, r.edit, r.del, r.auto)));
  const after = new Set([...drafts].flatMap(([app, d]) => [...d.screens].map(([s, t]) => key(app, s, t.edit, t.delete, t.autoEdit))));
  if (before.size !== after.size || [...after].some((k) => !before.has(k))) return true;
  return [...drafts].some(([app, d]) => positions.find((p) => p.app === app)?.position !== d.position);
}

/** The ticks and positions, rewritten whole for the person — an app taken away takes its rows. */
async function writeScreenGrants(tx: Tx, userId: string, drafts: Map<AppId, AppGrantDraft>, by: string) {
  await tx.delete(appScreenAccess).where(eq(appScreenAccess.userId, userId));
  const rows = [...drafts].flatMap(([app, d]) =>
    [...d.screens].map(([screen, t]) => ({
      id: newId("scr"),
      userId,
      app,
      screen,
      canEdit: t.edit,
      canDelete: t.delete,
      editByDelete: t.autoEdit,
      grantedById: by,
    })),
  );
  if (rows.length) await tx.insert(appScreenAccess).values(rows);
  for (const [app, d] of drafts) {
    await tx.update(appAccess).set({ position: d.position }).where(and(eq(appAccess.userId, userId), eq(appAccess.app, app)));
  }
}

export async function setAccess(
  input: SetAccessInput,
): Promise<Result<SetAccessResult>> {
  let me;
  try {
    me = await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }

  /* The screen model, when sent, decides everything below it. */
  let screenDrafts: Map<AppId, AppGrantDraft> | null = null;
  if (input.screenGrants) {
    const derived = await deriveFromScreens(input.userId ?? null, input.screenGrants);
    if ("error" in derived) return fail(derived.error);
    screenDrafts = derived.drafts;
    input = { ...input, ...derived.legacy };
  }

  const { state: wanted, roles: wantedRoles, error } = desiredState(input.grants);
  if (error) return fail(error);

  let userId = input.userId ?? null;
  let created = false;
  let personName = "";

  /* ------------------------------------------------------ a new account */

  if (!userId) {
    if (!input.employeeId) return fail("Nobody was chosen.");
    if (!input.account) return fail("A new account needs a work number or an email.");
    if (wanted.size === 0) {
      // For somebody who already has an account, taking every app away is a
      // real decision. Creating one that opens nothing is not — it is somebody
      // who cannot start work, and who will ring about it tomorrow.
      return fieldErr("grants", "Give them at least one app, or the account opens onto nothing.");
    }

    const [employee] = await db
      .select({
        id: employees.id,
        name: employees.name,
        code: employees.employeeCode,
        status: employees.status,
        sheetStatus: employees.sheetStatus,
      })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);

    if (!employee) return fail("That employee is no longer in the master.", "not_found");
    if (employee.sheetStatus === "withdrawn") {
      return fail(`${employee.name} is no longer in the employee sheet.`, "rule_violation");
    }
    if (employee.status !== "active") {
      // The rule the whole flow rests on, enforced where it counts.
      return fail(
        `${employee.name} is ${employee.status === "inactive" ? "not active" : "of unknown status"} in HRMS. Access is for active employees.`,
        "rule_violation",
      );
    }

    /*
     * EITHER ONE SIGNS THEM IN, so either one will do.
     *
     * `signIn` matches the last ten digits of a work number as readily as it
     * matches a whole email, and has since it was written — so both of these
     * are credentials and neither is the credential. Demanding both meant that
     * setting up a field salesman, who is issued a handset and a number and no
     * company mailbox, required somebody to type an address into the box that
     * nobody would ever read: a fact invented to satisfy a column.
     *
     * The rule is therefore "at least one", and it can only live HERE, where
     * the two are weighed together. A NOT NULL on either column can see half
     * the answer and would refuse the very case this exists for.
     */
    const email = input.account.email?.trim().toLowerCase() || null;
    const phone = input.account.phone ? input.account.phone.replace(/\D/g, "").slice(-10) : null;

    if (!email && !phone) {
      return fieldErr(
        "phone",
        "Give them a work number or an email — one of the two is how they sign in.",
      );
    }
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return fieldErr("email", "That does not look like an email address.");
    }
    if (phone && !/^[6-9]\d{9}$/.test(phone)) {
      return fieldErr("phone", "A work number is ten digits, starting 6 to 9.");
    }

    // Both are sign-ins, so both have to be unique or the login form has two
    // answers to one question. `users_email_key` and the partial
    // `users_phone_key` say the same thing at the database; this checks first
    // so the refusal can name which box to fix rather than surfacing as a
    // constraint violation naming neither.
    /*
     * ONE PERSON, ONE ACCOUNT — checked here, on the server, and not only by
     * the picker. Every employee already HAS an account
     * (`ensureEmployeeAccounts`): made for them, opening nothing. Setting
     * somebody up gives THAT account its apps and its way in. Making another
     * is how Pranavi ended up with an empty login while Poonam's held her
     * whole book, so it never happens: an account somebody already uses is
     * changed on their own page, and an unlinked login that looks like this
     * person is linked, not duplicated.
     */
    const [own] = await db
      .select({
        id: users.id,
        email: users.email,
        phone: users.phone,
        lastLoginAt: users.lastLoginAt,
        apps: sql<number>`(select count(*)::int from ${appAccess} where ${appAccess.userId} = ${users.id})`,
      })
      .from(users)
      .where(eq(users.employeeId, employee.id))
      .limit(1);
    if (own && (Number(own.apps) > 0 || own.email || own.phone || own.lastLoginAt)) {
      return fail(
        `${employee.name} already has a MahekOne account. Change their access on their own page rather than making another.`,
        "conflict",
      );
    }
    if (!own) {
      const { loadPersonDirectory } = await import("@/lib/services/person-identity-service");
      const dir = await loadPersonDirectory();
      const unlinked = await db
        .select({ id: users.id, name: users.name, email: users.email, phone: users.phone })
        .from(users)
        .where(and(isNull(users.employeeId), eq(users.notEmployee, false)));
      const lookalike = unlinked.find((u) => dir.employeeOfAccount(u.id) === employee.id);
      if (lookalike) {
        const signsIn = lookalike.phone ?? lookalike.email;
        return fail(
          `There is already a login that looks like ${employee.name}: "${lookalike.name}"${signsIn ? `, signing in with ${signsIn}` : ""}. Link it to ${employee.name} on Manage access rather than making a second account.`,
          "conflict",
        );
      }
    }

    const clash = await db
      .select({ id: users.id, email: users.email, phone: users.phone })
      .from(users);
    if (email && clash.some((c) => c.email === email && c.id !== own?.id)) {
      return fieldErr("email", "An account already uses that email.");
    }
    if (phone && clash.some((c) => c.phone === phone && c.id !== own?.id)) {
      return fieldErr("phone", "An account already uses that work number.");
    }

    const newDesignation = await wantedDesignation(input, wanted.has("erp"), null);
    if (newDesignation.error) return fieldErr("erpDesignation", newDesignation.error);
    const newHireRole = wantedHireRole(input, wanted.has("hire"), null, { now: wantedRoles.get("hire"), moving: true });
    if (newHireRole.error) return fieldErr("hireRole", newHireRole.error);
    const newPlace = wantedFactoryPlace(input, wanted.has("factory"), null, wantedRoles.get("factory") ?? "associate");
    if (newPlace.error) return fieldErr("factoryPlace", newPlace.error);

    /* The account HRMS already gave them, where there is one — never another. */
    userId = own?.id ?? newId("usr");
    personName = employee.name;
    created = true;

    /*
     * A password nobody knows, and the account is UNUSABLE until somebody
     * issues one.
     *
     * This used to claim the web needed no password because a code was sent to
     * the work number. No code was ever sent — `otp_channel` is an enum in the
     * schema that nothing reads — so what this actually produced was an
     * account that could not be signed into at all, with a welcome email
     * telling the employee to wait for something that was never coming.
     *
     * A real password is still not typed into the dialog, because that is a
     * password somebody chooses badly and reuses. `issueCredential` generates
     * one on the step after this and shows it once.
     */
    const passwordHash = await hashPassword(randomUUID() + randomUUID());
    const apps = [...wanted.keys()];

    const newPowers = wantedErpPowers(input, wanted.has("erp"), []);
    const newHrmsPowers = wantedHrmsPowers(input, wanted.has("hrms"), []);
    const newTaskPowers = wantedTaskPowers(input, wanted.has("tasks"), []);

    let createDisplaced: Displaced[] = [];
    class SetUpMeanwhile extends Error {}
    try {
      await db.transaction(async (tx) => {
        const values = {
          id: userId!,
          name: employee.name,
          email,
          phone,
          /* DERIVED, never typed. The dialog used to carry an account-level
             select beside the per-app ones, so "Admin" there and "Associate" on
             every app produced a platform administrator nobody had meant. */
          role: widestRole([...wantedRoles].map(([app, role]) => ({ app, role }))),
          initials: initialsOf(employee.name),
          passwordHash,
          active: true,
          /* WHICH employee this account is, recorded at the one moment it is
             known for certain: somebody has just picked them out of the master
             by hand. Everything downstream that needs pay, days worked or
             reimbursements reads this rather than guessing from an email the
             sheet mostly does not carry — see `users.employeeId`. An account
             created any other way keeps the old guess, and `npm run
             employee:link` is what settles those. */
          employeeId: employee.id,
        };
        if (own) {
          /* Setting up the account they already have. Guarded on it still having
             no way in, so two people setting the same person up at once cannot
             both write: the second finds it set up and stops. */
          const done = await tx
            .update(users)
            .set({ ...values, id: own.id, updatedAt: new Date() })
            .where(and(eq(users.id, own.id), isNull(users.email), isNull(users.phone)))
            .returning({ id: users.id });
          if (!done.length) throw new SetUpMeanwhile();
        } else {
          await tx.insert(users).values(values);
        }
        await tx.insert(appAccess).values(
          apps.map((app) => ({
            id: newId("acc"),
            userId: userId!,
            app,
            role: wantedRoles.get(app) ?? "associate",
            grantedById: me.id,
          })),
        );
        for (const [app, modules] of wanted) {
          await writeModules(tx, userId!, app, modules, me.id);
        }
        /* Every part of the access in the one transaction: a refusal half way
           used to leave an account with its apps and none of its powers. */
        if (newPowers?.length) await writeErpPowers(tx, userId!, newPowers, me.id);
        if (newHrmsPowers?.length) await writeHrmsPowers(tx, userId!, newHrmsPowers, me.id);
        if (newTaskPowers?.length) await writeTaskPowers(tx, userId!, newTaskPowers, me.id);
        if (newDesignation.next) await writeDesignation(tx, userId!, newDesignation.next, me.id);
        if (newHireRole.next) await writeHireRole(tx, userId!, newHireRole.next, me.id);
        if (newPlace.next) createDisplaced = await writeFactoryPlace(tx, userId!, newPlace.next);
        if (screenDrafts) await writeScreenGrants(tx, userId!, screenDrafts, me.id);
      });
    } catch (e) {
      if (e instanceof SetUpMeanwhile) {
        return fail(`${employee.name} was set up by somebody else just now. Reopen their page to see what they hold.`, "conflict");
      }
      throw e;
    }

    await audit(
      me.id,
      "create-user",
      userId,
      [
        `${employee.name} · ${employee.code} · ${apps
          .map((a) => `${a} ${wantedRoles.get(a)} (${wanted.get(a)!.length}/${moduleKeysForApp(a).length})`)
          .join(", ")}`,
        newPowers?.length ? `ERP powers (${newPowers.join(", ")})` : "",
        newHrmsPowers?.length ? `HRMS powers (${newHrmsPowers.join(", ")})` : "",
        newTaskPowers?.length ? `Tasks permissions (${newTaskPowers.join(", ")})` : "",
        newDesignation.next ? `ERP designation ${newDesignation.name}` : "",
        newHireRole.next ? `Hire role ${hireRoleWord(newHireRole.next)}` : "",
        newPlace.next ? `Factory ${factoryPlaceWord(newPlace.next)}` : "",
      ]
        .filter(Boolean)
        .join("; "),
      { before: null, after: await accessSnapshot(userId!) },
    );
    /* After the commit: whoever the new seat was taken from is told on their own trail. */
    await auditDisplaced(me.id, employee.name, createDisplaced);
    refresh();

    return ok(
      { userId, created, granted: apps, revoked: [], changed: [] },
      `${personName} can now open ${describe(apps)}. They sign in with ${
        phone ?? email
      } and a password — generate one on the next page.`,
    );
  }

  /* ------------------------------------------------- an existing account */

  const [account] = await db
    .select({
      id: users.id,
      name: users.name,
      active: users.active,
      // The account's own role, which is what a grant with no hat of its own
      // means — and what the primary role falls back to.
      role: users.role,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!account) return fail("That account no longer exists.", "not_found");
  personName = account.name;
  if (!account.active && wanted.size) {
    return fail(`${account.name}'s account is deactivated, so it opens nothing.`);
  }

  // An employee row behind the account has to be active too, where there is
  // one. Where there is not, the account itself is the only authority there is
  // and it is enough — several real accounts predate the employee sheet.
  if (wanted.size) {
    const blocked = await hrmsBlock(userId);
    if (blocked) return fail(blocked, "rule_violation");
  }

  const heldRows = await db
    .select({ app: appAccess.app, role: appAccess.role })
    .from(appAccess)
    .where(eq(appAccess.userId, userId));
  const held = heldRows.map((r) => r.app as AppId);
  const heldLevel = new Map<AppId, Role>(
    heldRows.map((r) => [r.app as AppId, (r.role ?? "associate") as Role]),
  );

  const storedRows = await db
    .select({
      app: appModuleAccess.app,
      module: appModuleAccess.module,
      setOn: sql<string>`(${appModuleAccess.createdAt} at time zone ${APP_TIMEZONE})::date::text`,
    })
    .from(appModuleAccess)
    .where(eq(appModuleAccess.userId, userId));
  const storedByApp = new Map<AppId, string[]>();
  const setOnByApp = new Map<AppId, string>();
  for (const r of storedRows) {
    const app = r.app as AppId;
    storedByApp.set(app, [...(storedByApp.get(app) ?? []), r.module]);
    if ((setOnByApp.get(app) ?? "") < r.setOn) setOnByApp.set(app, r.setOn);
  }
  /** What they hold today, with "no rows" spelled out as every ordinary module — never an explicit-only one. */
  const before = new Map<AppId, string[]>(
    held.map((a) => [a, storedByApp.get(a) ?? wholeAppKeys(a)]),
  );

  const granted = [...wanted.keys()].filter((a) => !held.includes(a));
  const revoked = held.filter((a) => !wanted.has(a));

  /* A retired app is never given out again; one somebody already holds may be
     kept or taken away. */
  const retired = granted.filter((a) => getApp(a)?.retiredInto);
  if (retired.length) {
    return fieldErr("grants", `${describe(retired)} is retired and cannot be granted.`);
  }

  /* WHO IS THIS, BY ID, before they are given a book or a team. The Salesman
     App and HRMS answer "whose shops", "whose leave" and "who is my manager"
     through the account's HRMS record; an account with none falls back to a
     guess. A record the data proves (a unique email or mobile) is linked here
     on the spot; anything less is refused with the two ways forward. */
  const needsRecord = granted.filter((a) => a === "field" || a === "hrms");
  if (needsRecord.length) {
    const [acct] = await db
      .select({ name: users.name, employeeId: users.employeeId, notEmployee: users.notEmployee })
      .from(users)
      .where(eq(users.id, userId!))
      .limit(1);
    if (acct && !acct.employeeId && !acct.notEmployee) {
      const { loadPersonDirectory } = await import("@/lib/services/person-identity-service");
      const dir = await loadPersonDirectory();
      const how = dir.howLinked(userId!);
      const employeeId = dir.employeeOfAccount(userId!);
      if ((how === "email" || how === "mobile") && employeeId) {
        await db.update(users).set({ employeeId }).where(and(eq(users.id, userId!), isNull(users.employeeId)));
        await audit(me.id, "link-employee", userId!, `${acct.name} · linked to their HRMS record by ${how} while granting ${describe(needsRecord)}`);
      } else {
        return fieldErr(
          "grants",
          `${acct.name} is not linked to an HRMS record. ${describe(needsRecord)} works out their team, manager and book from it — use “Link an HRMS record” first, or “Not an employee” if they genuinely have none.`,
        );
      }
    }
  }

  /* THE LEVEL ALONE CAN CHANGE. This used to be invisible to the diff: a save
     that only moved a telecaller from associate to manager answered "No
     change." and wrote nothing, and the dialog agreed by disabling Save. */
  const releveled = [...wanted.keys()].filter(
    (a) => held.includes(a) && heldLevel.get(a) !== wantedRoles.get(a),
  );

  /* NOBODY REMOVES THEIR OWN ADMINISTRATION, AND NOBODY REMOVES THE LAST. */
  const wasPlatformAdmin = heldLevel.get("admin") === "admin";
  const staysPlatformAdmin = wantedRoles.get("admin") === "admin" && wanted.has("admin");
  if (wasPlatformAdmin && !staysPlatformAdmin) {
    if (userId === me.id) {
      return fieldErr(
        "grants",
        "You cannot take away your own administrator access. Another administrator has to.",
      );
    }
    if (!(await anotherPlatformAdmin(userId))) {
      return fieldErr(
        "grants",
        `${account.name} is the only platform administrator. Make somebody else Admin on the Admin Console first.`,
      );
    }
  }
  const changed = [...wanted.keys()].filter((a) => {
    if (!held.includes(a)) return false;
    const was = new Set(before.get(a) ?? []);
    const now = wanted.get(a)!;
    return was.size !== now.length || now.some((m) => !was.has(m));
  });

  /* NEW SCREENS DECIDED WITHOUT MOVING. A narrowed app kept exactly as it was
     while the dialog was showing it screens that shipped after its last save:
     the person was asked and said no. Its rows are rewritten as they stand so
     the grant's date moves past those screens — and the audit says which. */
  const reviewedNew = new Set(input.reviewedNew ?? []);
  const acknowledged = [...wanted.keys()]
    .filter((a) => held.includes(a) && !changed.includes(a) && reviewedNew.has(a) && storedByApp.has(a))
    .map((a) => ({ app: a, left: screensNewSince(a, setOnByApp.get(a) ?? null, storedByApp.get(a) ?? []) }))
    .filter((x) => x.left.length);

  const currentPowers = (
    await db.select({ power: erpUserPowers.power }).from(erpUserPowers).where(eq(erpUserPowers.userId, userId))
  ).map((r) => r.power);
  const powers = wantedErpPowers(input, wanted.has("erp"), currentPowers);

  const currentHrmsPowers = (
    await db.select({ power: hrmsUserPowers.power }).from(hrmsUserPowers).where(eq(hrmsUserPowers.userId, userId))
  ).map((r) => r.power);
  const hrmsPowers = wantedHrmsPowers(input, wanted.has("hrms"), currentHrmsPowers);

  const currentTaskPowers = (
    await db.select({ power: taskUserPowers.power }).from(taskUserPowers).where(eq(taskUserPowers.userId, userId))
  ).map((r) => r.power);
  const taskPowers = wantedTaskPowers(input, wanted.has("tasks"), currentTaskPowers);

  const [currentDesignationRow] = await db
    .select({ id: erpUserDesignations.designationId, name: erpDesignations.name })
    .from(erpUserDesignations)
    .innerJoin(erpDesignations, eq(erpDesignations.id, erpUserDesignations.designationId))
    .where(eq(erpUserDesignations.userId, userId))
    .limit(1);
  const designation = await wantedDesignation(input, wanted.has("erp"), currentDesignationRow?.id ?? null);
  if (designation.error) return fieldErr("erpDesignation", designation.error);

  const [currentHireRow] = await db.select({ role: hireUserRoles.role }).from(hireUserRoles).where(eq(hireUserRoles.userId, userId)).limit(1);
  const hireRole = wantedHireRole(input, wanted.has("hire"), currentHireRow?.role ?? null, {
    now: wantedRoles.get("hire"),
    moving: granted.includes("hire") || releveled.includes("hire"),
  });
  if (hireRole.error) return fieldErr("hireRole", hireRole.error);

  const placeBefore = await currentFactoryPlace(userId);
  const place = wantedFactoryPlace(input, wanted.has("factory"), placeBefore, wantedRoles.get("factory") ?? "associate");
  if (place.error) return fieldErr("factoryPlace", place.error);

  if (
    !granted.length &&
    !revoked.length &&
    !changed.length &&
    !acknowledged.length &&
    !releveled.length &&
    !powers &&
    !hrmsPowers &&
    !taskPowers &&
    designation.next === undefined &&
    hireRole.next === undefined &&
    place.next === undefined &&
    !(screenDrafts && (await screensDiffer(userId, screenDrafts)))
  ) {
    return ok(
      { userId, created: false, resetLinkSent: false, granted: [], revoked: [], changed: [] },
      "No change.",
    );
  }

  if (revoked.length) {
    const refusal = await confirmImpact(ACCESS_REVOKE_KIND, accessRevokeKey(userId, revoked), input.confirmation);
    if (refusal) return refusal;
  }

  const accessBefore = await accessSnapshot(userId);
  let editDisplaced: Displaced[] = [];
  let accessAfter: AccessSnapshot | null = null;
  await db.transaction(async (tx) => {
    if (revoked.length) {
      await tx
        .delete(appAccess)
        .where(and(eq(appAccess.userId, userId!), inArray(appAccess.app, revoked)));
      // The module rows go with the app. Left behind, they would silently
      // narrow it the day somebody granted it back.
      await tx
        .delete(appModuleAccess)
        .where(and(eq(appModuleAccess.userId, userId!), inArray(appModuleAccess.app, revoked)));
    }
    if (granted.length) {
      await tx.insert(appAccess).values(
        granted.map((app) => ({
          id: newId("acc"),
          userId: userId!,
          app,
          role: wantedRoles.get(app) ?? "associate",
          grantedById: me.id,
        })),
      );
    }
    /*
     * The hat on an app somebody already holds. Changing it is not granting or
     * revoking anything — the app stays open, the screens stay the same — so
     * it is written here rather than being expressed as a revoke and a grant,
     * which would read as losing the app for a moment in the audit and in any
     * notification built from it.
     */
    for (const app of releveled) {
      const role = wantedRoles.get(app)!;
      await tx
        .update(appAccess)
        .set({ role })
        .where(and(eq(appAccess.userId, userId!), eq(appAccess.app, app)));
    }

    /*
     * THE ACCOUNT LEVEL IS A CACHE of the hats, rebuilt on every save — see
     * `widestRole` for what it now means. Rebuilt EVEN WHEN NOTHING IS HELD:
     * it used to be skipped then, so a manager stripped of every app went on
     * passing `isManager` with nothing granted to them anywhere.
     */
    const heldHats = [...wanted.keys()].map((app) => ({
      app,
      role: wantedRoles.get(app)!,
    }));
    await tx
      .update(users)
      .set({ role: widestRole(heldHats) })
      .where(eq(users.id, userId!));
    for (const app of [...granted, ...changed]) {
      await writeModules(tx, userId!, app, wanted.get(app)!, me.id);
    }
    for (const { app } of acknowledged) {
      await writeModules(tx, userId!, app, storedByApp.get(app)!, me.id);
    }
    /* The rest of the access, in the SAME transaction. They used to be written
       one by one after it, so a refusal half way through left somebody with
       the new apps and the old powers — and an audit row describing neither. */
    if (powers) await writeErpPowers(tx, userId!, powers, me.id);
    if (hrmsPowers) await writeHrmsPowers(tx, userId!, hrmsPowers, me.id);
    if (taskPowers) await writeTaskPowers(tx, userId!, taskPowers, me.id);
    if (designation.next !== undefined) await writeDesignation(tx, userId!, designation.next, me.id);
    if (hireRole.next !== undefined) await writeHireRole(tx, userId!, hireRole.next, me.id);
    if (place.next !== undefined) editDisplaced = await writeFactoryPlace(tx, userId!, place.next);
    if (screenDrafts) await writeScreenGrants(tx, userId!, screenDrafts, me.id);
    accessAfter = await accessSnapshot(userId!, tx);
  });

  const detail = [
    granted.length ? `granted ${granted.map(withCount(wanted)).join(", ")}` : "",
    changed.length
      ? `changed ${changed
          .map((a) => `${a} ${before.get(a)!.length}/${moduleKeysForApp(a).length} → ${wanted.get(a)!.length}/${moduleKeysForApp(a).length}`)
          .join(", ")}`
      : "",
    releveled.length
      ? `level ${releveled.map((a) => `${a} ${heldLevel.get(a)} → ${wantedRoles.get(a)}`).join(", ")}`
      : "",
    acknowledged.length
      ? `new screens left out ${acknowledged.map((x) => `${x.app} (${x.left.map((m) => m.key).join(", ")})`).join(", ")}`
      : "",
    granted.length
      ? `level ${granted.map((a) => `${a} ${wantedRoles.get(a)}`).join(", ")}`
      : "",
    revoked.length ? `revoked ${revoked.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");

  const powerDetail = powers ? `ERP powers ${currentPowers.length} → ${powers.length}${powers.length ? ` (${powers.join(", ")})` : ""}` : "";
  const hrmsPowerDetail = hrmsPowers
    ? `HRMS powers ${currentHrmsPowers.length} → ${hrmsPowers.length}${hrmsPowers.length ? ` (${hrmsPowers.join(", ")})` : ""}`
    : "";
  const taskPowerDetail = taskPowers
    ? `Tasks permissions ${currentTaskPowers.length} → ${taskPowers.length}${taskPowers.length ? ` (${taskPowers.join(", ")})` : ""}`
    : "";

  const designationDetail =
    designation.next === undefined
      ? ""
      : `ERP designation ${currentDesignationRow?.name ?? "none"} → ${designation.next ? designation.name : "none"}`;

  const hireRoleDetail = hireRole.next === undefined ? "" : `Hire role ${hireRoleWord(currentHireRow?.role ?? null)} → ${hireRoleWord(hireRole.next)}`;

  const placeDetail = place.next === undefined ? "" : `Factory ${factoryPlaceWord(placeBefore)} → ${factoryPlaceWord(place.next)}`;

  await audit(
    me.id,
    "set-app-access",
    userId,
    [detail, powerDetail, hrmsPowerDetail, taskPowerDetail, designationDetail, hireRoleDetail, placeDetail].filter(Boolean).join("; "),
    accessAfter ? { before: accessBefore, after: accessAfter } : undefined,
  );
  await auditDisplaced(me.id, account.name, editDisplaced);
  refresh();

  const said = [
    granted.length ? `now opens ${describe(granted)}` : "",
    changed.length
      ? changed
          .map(
            (a) =>
              `${getApp(a)?.name ?? a} narrowed to ${wanted.get(a)!.length} of ${moduleKeysForApp(a).length} screens`,
          )
          .join(", ")
      : "",
    releveled.length
      ? releveled
          .map((a) => `${levelWord(wantedRoles.get(a)!)} on ${getApp(a)?.name ?? a}`)
          .join(", ")
      : "",
    revoked.length ? `no longer opens ${describe(revoked)}` : "",
    acknowledged.length
      ? `still without ${acknowledged.flatMap((x) => x.left.map((m) => m.label)).join(", ")} — decided`
      : "",
    powers && wanted.has("erp") ? `holds ${powers.length} ERP power${powers.length === 1 ? "" : "s"}` : "",
    hrmsPowers && wanted.has("hrms") ? `holds ${hrmsPowers.length} HRMS power${hrmsPowers.length === 1 ? "" : "s"}` : "",
    taskPowers && wanted.has("tasks") ? `holds ${taskPowers.length} Tasks permission${taskPowers.length === 1 ? "" : "s"}` : "",
    designation.next ? `is ${designation.name} in the ERP` : designation.next === null && wanted.has("erp") ? "holds no ERP designation" : "",
  ].filter(Boolean);

  /* THE PERSON IS TOLD. One bell, in the words the save itself is said in, the way a designation
     edit tells everybody it moved. Not for somebody changing their own access, and not for a
     new account — that one is set up and handed a password on the next step. */
  if (userId !== me.id) {
    const told = [
      ...said,
      hireRole.next !== undefined && wanted.has("hire") ? `is ${hireRoleWord(hireRole.next)} in Hire` : "",
      place.next !== undefined && wanted.has("factory") ? `factory place: ${factoryPlaceWord(place.next)}` : "",
    ].filter(Boolean);
    if (told.length) {
      await notifyEvent("platform.access.changed", {
        message: { title: `${personName}'s MahekOne access changed`, body: `${personName} ${told.join(" · ")}. Changed by ${me.name}.`, general: true, href: "/apps" },
        to: {
          person: {
            userId,
            title: "Your MahekOne access changed",
            body: `Your account ${told.join(" · ")}. Changed by ${me.name}.`,
            general: true,
            href: "/apps",
          },
        },
        actorId: me.id,
      });
    }
  }

  return ok(
    { userId, created: false, granted, revoked, changed: [...changed, ...releveled.filter((a) => !changed.includes(a))] },
    `${personName} ${said.join(" · ")}.` +
      (revoked.length && !wanted.size
        ? " They can still sign in, and the launcher will say plainly that they have nothing."
        : ""),
  );
}

function levelWord(role: Role): string {
  return role === "admin" ? "now admin" : role === "manager" ? "now manager" : "now associate";
}

function withCount(wanted: Map<AppId, string[]>) {
  return (app: AppId) =>
    `${app} (${wanted.get(app)!.length}/${moduleKeysForApp(app).length} modules)`;
}

function describe(apps: AppId[]): string {
  const names = apps.map((a) => getApp(a)?.name ?? a);
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Whether HRMS refuses this account.
 *
 * Read through the same list the picker reads, so the screen and the door
 * cannot disagree about who is active — two answers to that question is how
 * one of them ends up more generous than the other.
 */
async function hrmsBlock(userId: string): Promise<string | null> {
  const candidates = await listCandidates();
  const match: Candidate | undefined = candidates.find((c) => c.userId === userId);
  return match?.blocked ?? null;
}

/* ------------------------------------------------------- the credential */

export type IssuedCredential = {
  userId: string;
  name: string;
  /** What they type into the first box. The work number where there is one. */
  signInWith: string;
  phone: string | null;
  email: string | null;
  /** SHOWN ONCE. Never stored, never audited, never readable again. */
  password: string;
  /** Signed out everywhere, because the password they held is now wrong. */
  sessionsEnded: number;
};

/**
 * Mint a sign-in this person can be told over the telephone.
 *
 * THIS IS THE FIX FOR AN ONBOARDING PATH THAT DID NOT WORK. `setAccess`
 * creates an account with `hashPassword(randomUUID() + randomUUID())` — a
 * password nobody knows — and then told the person granting access that
 * "sign-in is a code sent to {phone}", while the welcome email told the
 * employee to enter their work number because "we send a code to it, no
 * password needed". THERE IS NO CODE. `otp_channel` is an enum in the schema
 * that nothing reads: no table, no sender, no route. So the only door was the
 * reset link the same email filed under "skip this unless you use MBOS", which
 * needs mail configured AND a work email the person actually reads — and most
 * of the field staff this screen exists to set up have neither.
 *
 * So the office generates one and reads it out, which is what it was doing
 * with `mahek1234` anyway, only now the password is unguessable and the fact
 * that it was issued is on the record.
 *
 * **IT IS NEVER AUTOMATIC.** Granting access does not mint a credential; the
 * screen ASKS. A password that appears unasked is one that gets left on a
 * screen somebody walks away from, and on an existing account it would be a
 * silent lockout of whoever was using the old one.
 *
 * **A MANAGER MAY NOT MINT A WAY INTO AN ACCOUNT WIDER THAN THEIR OWN.**
 * Everything else on this screen is checked against the actor and this is the
 * one action where seeing the result IS the access — `sendPasswordResetFor`
 * can be pointed at anybody precisely because what it produces goes to a
 * mailbox the actor cannot read. This produces a password on the actor's own
 * screen, so a manager asking for one on an admin's account would be granting
 * themselves admin and leaving "issued a credential" in the log rather than
 * "escalated". Admin is admin's alone.
 *
 * The old password stops working the moment this is called, so every session
 * on that account goes with it — a live session is somebody signed in on a
 * credential that no longer exists — and any outstanding reset link is spent,
 * because a link minted before this would quietly set a THIRD password and
 * neither the office nor the employee would know which one was live.
 */
export async function issueCredential(
  userId: string,
): Promise<Result<IssuedCredential>> {
  let me;
  try {
    me = await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }

  const [account] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      role: users.role,
      active: users.active,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!account) return fail("That account no longer exists.", "not_found");

  if (!account.active) {
    // Disabling a sign-in and revoking access are different questions — see
    // the Access screen, which answers both in one row. Handing somebody a
    // password for an account that refuses every sign-in is a support call
    // dressed up as a solution.
    return fail(
      `${account.name}'s sign-in is disabled, so a password would not let them in. Enable it first.`,
      "rule_violation",
    );
  }

  /* NEITHER IDENTIFIER IS A STATE THAT SHOULD NOT EXIST — `setAccess` refuses
     to create one and the login form has nothing to match on — but the column
     allows it, so this says so rather than printing a password beside a blank
     space and leaving somebody to work out why it never worked. */
  const signInWith = account.phone ?? account.email;
  if (!signInWith) {
    return fail(
      `${account.name} has neither a work number nor an email on their account, so there is nothing to sign in with. Add one on their record first.`,
      "rule_violation",
    );
  }

  if (ROLES.indexOf(account.role as Role) > ROLES.indexOf(me.role as Role)) {
    return fail(
      `Only an administrator can issue a password for ${account.name}, whose account is an administrator.`,
      "not_permitted",
    );
  }

  /* WHETHER THIS TAKES SOMETHING AWAY IS THE CALLER'S TO SAY, not this
     function's to guess. A brand new account carries a password nobody has
     ever been told and loses nothing; every other account may have somebody
     signed in on the old one right now. The only signals here — open sessions,
     a null `last_login_at` — are both false negatives on an account that is
     simply not signed in at the moment, or that predates the column being
     written at all. The dialog knows for certain, because it created the
     account a second ago, so the sentence is written there. */
  const password = newPassword();
  const passwordHash = await hashPassword(password);

  const ended = await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, userId));
    await tx
      .update(passwordResets)
      .set({ usedAt: new Date() })
      .where(and(eq(passwordResets.userId, userId), isNull(passwordResets.usedAt)));
    const gone = await tx
      .delete(sessions)
      .where(eq(sessions.userId, userId))
      .returning({ id: sessions.id });
    return gone.length;
  });

  /* WHAT WAS ISSUED, NEVER WHAT IT WAS. An audit row is read by more people
     than this screen was, and a password in it is a password in every backup
     of the log. That it happened, to whom, and by whose hand is the whole of
     what anybody needs later. */
  await audit(
    me.id,
    "issue-credential",
    userId,
    `Sign-in password issued to ${account.name}${
      ended ? ` · ${ended} session${ended === 1 ? "" : "s"} ended` : ""
    }`,
  );
  refresh();

  return ok({
    userId,
    name: account.name,
    signInWith,
    phone: account.phone,
    email: account.email,
    password,
    sessionsEnded: ended,
  });
}

/** The picker's list, re-read on demand so a fresh HRMS sync shows up. */
export async function candidatesForGrant(): Promise<Result<Candidate[]>> {
  try {
    await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }
  return ok(await listCandidates());
}

/* ------------------------------------------------------- the payroll link */

/**
 * RENAME A PERSON — once, and everywhere.
 *
 * A name lives in ONE place. For somebody linked to an HRMS record that place
 * is HRMS: the employee is renamed, and the account, the customers' seat names
 * and the spellings the sheets are resolved against follow it
 * (`renameEmployee`). Where HR still keeps the row in the Employee Details
 * sheet this refuses, and says so — the next sheet pass would put the old name
 * back, and a rename that quietly undoes itself overnight is worse than none.
 * An account with no HRMS record is renamed on its own, with the seats it
 * holds. Nothing anywhere is matched on the name: who sees what is by id.
 */
export async function renamePerson(input: { userId: string; name: string }): Promise<Result<null>> {
  let me;
  try {
    me = await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }
  const name = input.name.trim().replace(/\s+/g, " ");
  if (name.length < 2) return fieldErr("name", "Enter their full name");
  if (name.length > 120) return fieldErr("name", "That is too long for a name");

  const [person] = await db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!person) return fail("That account no longer exists.", "not_found");

  const { renameEmployee, renameUnlinkedAccount, spellingTakenByOthers } = await import("@/lib/services/person-identity-service");

  /* A name somebody else answers to — today, or as a name they used to carry
     — is refused: it would make everything that names either of them belong
     to nobody. */
  if (name.toLowerCase() !== person.name.toLowerCase()) {
    const others = await spellingTakenByOthers(db, person.employeeId, name);
    const [sameAccount] = await db
      .select({ name: users.name })
      .from(users)
      .where(and(sql`lower(btrim(${users.name})) = ${name.toLowerCase()}`, ne(users.id, person.id))) // identity-ok: refusing a duplicate name, not a lookup
      .limit(1);
    const clash = others[0] ?? sameAccount?.name;
    if (clash) return fieldErr("name", `${clash} already answers to ${name}. Add something to the name that tells the two apart.`);
  }

  if (person.employeeId) {
    const [e] = await db
      .select({ id: employees.id, name: employees.name, source: employees.source, decided: employees.hrmsDecidedAt })
      .from(employees)
      .where(eq(employees.id, person.employeeId))
      .limit(1);
    if (e) {
      if (e.name === name && person.name === name) return ok(null, `${name} is already their name.`);
      if (e.source !== "hrms" && !e.decided) {
        return fail(
          `HR keeps ${e.name}'s name in the Employee Details sheet, so change it there — or edit them in HRMS → People, which takes the record over from the sheet. The account, HRMS and every customer follow on the next sync.`,
          "rule_violation",
        );
      }
      await db.transaction(async (tx) => {
        await tx.update(employees).set({ name, updatedAt: new Date() }).where(eq(employees.id, e.id));
        await renameEmployee(tx, { employeeId: e.id, oldName: e.name, newName: name, actorId: me.id, source: "account-rename" });
      });
      refresh();
      return ok(null, `Renamed to ${name} — in HRMS, on their account and on every customer that names them.`);
    }
  }

  if (person.name === name) return ok(null, `${name} is already their name.`);
  const seats = await db.transaction((tx) => renameUnlinkedAccount(tx, { userId: person.id, oldName: person.name, newName: name }));
  await db.insert(auditLog).values({
    id: newId("aud"),
    actorId: me.id,
    action: "person.renamed",
    entityType: "user",
    entityId: person.id,
    actorRole: "admin",
    actorApp: "admin",
    beforeState: { name: person.name },
    afterState: { name, source: "account-rename" },
  });
  refresh();
  return ok(null, `Renamed to ${name}${seats ? ` — and on ${seats} customer seat${seats === 1 ? "" : "s"}` : ""}.`);
}

/**
 * "This account is not an employee" — a shared desk login, an outside
 * accountant. It leaves the "Not linked to HRMS" list, is never guessed onto
 * a payroll row, and may then be given the Salesman App or HRMS without one.
 * Setting it clears any stored link; clearing it changes nothing else.
 */
export async function setNotEmployee(input: { userId: string; notEmployee: boolean }): Promise<Result<null>> {
  let me;
  try {
    me = await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }
  const [person] = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, input.userId)).limit(1);
  if (!person) return fail("That account no longer exists.", "not_found");
  await db
    .update(users)
    .set({ notEmployee: input.notEmployee, ...(input.notEmployee ? { employeeId: null } : {}), updatedAt: new Date() })
    .where(eq(users.id, person.id));
  await audit(me.id, input.notEmployee ? "access.not_employee" : "access.is_employee", person.id, person.name);
  refresh();
  return ok(
    null,
    input.notEmployee
      ? `${person.name} is marked as not an employee — no HRMS record will be matched to them.`
      : `${person.name} can be linked to an HRMS record again.`,
  );
}

/**
 * Say which HRMS employee an account is, or take the answer back.
 *
 * The one door onto `users.employeeId` that does not require a terminal. On a
 * deploy nobody has shell access to a terminal is not a fallback, it is a
 * locked door — the same lesson the sheet import learned — and this is a field
 * that decides whether anybody's salary appears on a screen at all.
 *
 * `employeeId: null` unlinks, which is not the same as never having linked:
 * the account falls back to the email-or-company-mobile guess, exactly where
 * it was before. Nothing is destroyed by unlinking, so it takes no
 * confirmation beyond the click.
 *
 * ONE PAYROLL ROW CANNOT BELONG TO TWO ACCOUNTS. The unique index says so and
 * would refuse it; this checks first so the refusal can NAME the other account
 * rather than surfacing as a constraint violation naming neither.
 */
export async function linkEmployee(input: {
  userId: string;
  employeeId: string | null;
}): Promise<Result<{ employeeCode: string | null }>> {
  let me;
  try {
    me = await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }

  const [person] = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!person) return fail("That account no longer exists.", "not_found");

  const { forgetAccountSpellings, renameEmployee } = await import("@/lib/services/person-identity-service");
  if (input.employeeId === null) {
    await db.transaction(async (tx) => {
      await tx.update(users).set({ employeeId: null }).where(eq(users.id, person.id));
      // What this account's own name taught the old record is wrong now.
      await forgetAccountSpellings(tx, person.id);
    });
    await audit(me.id, "unlink-employee", person.id, `${person.name} · unlinked from payroll`);
    refresh();
    return ok(
      { employeeCode: null },
      `${person.name} is no longer linked to an HRMS record. Their pay falls back to matching on email or work number, which on this book usually finds nobody.`,
    );
  }

  const [employee] = await db
    .select({
      id: employees.id,
      name: employees.name,
      code: employees.employeeCode,
      sheetStatus: employees.sheetStatus,
    })
    .from(employees)
    .where(eq(employees.id, input.employeeId))
    .limit(1);
  if (!employee) return fail("That employee is no longer in the master.", "not_found");
  if (employee.sheetStatus === "withdrawn") {
    /* Refused rather than warned about: HR has stopped maintaining that row,
       so a salary read through it would go stale with nothing saying when. */
    return fail(
      `${employee.name} is no longer in the employee sheet, so their figures would stop being maintained.`,
      "rule_violation",
    );
  }

  const [clash] = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(and(eq(users.employeeId, employee.id), ne(users.id, person.id)))
    .limit(1);
  if (clash) {
    return fail(
      `${employee.code} ${employee.name} is already linked to ${clash.name}. Unlink that account first — one payroll row cannot belong to two people.`,
      "conflict",
    );
  }

  /* ONE NAME, from the moment of linking: the account takes the HRMS record's
     name now — said in the message below — rather than silently overnight. */
  await db.transaction(async (tx) => {
    await tx.update(users).set({ employeeId: employee.id }).where(eq(users.id, person.id));
    await forgetAccountSpellings(tx, person.id);
    await renameEmployee(tx, { employeeId: employee.id, oldName: null, newName: employee.name, actorId: me.id, source: "link" });
  });
  await audit(
    me.id,
    "link-employee",
    person.id,
    `${person.name} · linked to ${employee.code} ${employee.name}`,
  );
  refresh();
  return ok(
    { employeeCode: employee.code },
    `${person.name} is ${employee.code} ${employee.name}. Their salary, days worked and reimbursements now read off that record${person.name === employee.name ? "" : `, and their account is now called ${employee.name}, as HRMS has it`}.`,
  );
}

/** The employee master, for the link picker. Read fresh on every open. */
export async function employeesToLink(): Promise<Result<LinkableEmployee[]>> {
  try {
    await actor();
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Not allowed.", "not_permitted");
  }
  return ok(await employeesForLink());
}
