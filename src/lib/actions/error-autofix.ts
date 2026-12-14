"use server";

import { revalidatePath } from "next/cache";
import { requirePlatformAdminUser } from "@/lib/access-control";
import { ADMIN } from "@/lib/admin-routes";
import { ERROR_KINDS, type ErrorKind } from "@/lib/engines/error-autofix";
import {
  advance,
  askClaudeByPerson,
  readAgain,
  rebuildByPerson,
  resolveByPerson,
  setKindByPerson,
  setMuted,
  syncErrorFixes,
} from "@/lib/services/error-autofix-service";
import { err as fail, fromThrown, ok, type Result } from "@/lib/result";

/* ---------------------------------------------------------------------------
 * The buttons on a problem in Admin Console → Server errors. Platform
 * administrators only, checked here and not only by hiding the buttons:
 * asking Claude spends money and opens a pull request on the codebase, and
 * a rebuild rewrites a derived figure for every customer. Every one is
 * audited by the service.
 * ------------------------------------------------------------------------- */

function refresh(id?: number) {
  try {
    revalidatePath(ADMIN.serverErrors(), "layout");
    if (id) revalidatePath(ADMIN.errorProblem(id));
  } catch {
    /* no request context */
  }
}

const validId = (id: unknown): id is number => typeof id === "number" && Number.isInteger(id) && id > 0;

export async function errorReadAgain(id: number): Promise<Result<{ steps: string[] }>> {
  try {
    const user = await requirePlatformAdminUser();
    if (!validId(id)) return fail("Not a problem.");
    const out = await readAgain(id, user.id);
    refresh(id);
    return ok(out, out.steps[0]);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function errorSetKind(id: number, kind: ErrorKind): Promise<Result<{ steps: string[] }>> {
  try {
    const user = await requirePlatformAdminUser();
    if (!validId(id) || !(ERROR_KINDS as readonly string[]).includes(kind)) return fail("Not a kind of error.");
    await setKindByPerson(id, kind, user.id);
    /* What the new kind leads to happens now, not at the next sweep. */
    const out = await advance(id, user.id);
    refresh(id);
    return ok(out, out.steps[0]);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function errorAskClaude(id: number): Promise<Result> {
  try {
    const user = await requirePlatformAdminUser();
    if (!validId(id)) return fail("Not a problem.");
    const r = await askClaudeByPerson(id, user.id);
    refresh(id);
    return r.ok ? ok(undefined, r.words) : fail(r.error, "rule_violation");
  } catch (e) {
    return fromThrown(e);
  }
}

export async function errorSetMuted(id: number, muted: boolean): Promise<Result> {
  try {
    const user = await requirePlatformAdminUser();
    if (!validId(id)) return fail("Not a problem.");
    await setMuted(id, muted, user.id);
    refresh(id);
    return ok(undefined, muted ? "Muted." : "Unmuted.");
  } catch (e) {
    return fromThrown(e);
  }
}

export async function errorResolve(id: number): Promise<Result> {
  try {
    const user = await requirePlatformAdminUser();
    if (!validId(id)) return fail("Not a problem.");
    await resolveByPerson(id, user.id);
    refresh(id);
    return ok(undefined, "Marked resolved.");
  } catch (e) {
    return fromThrown(e);
  }
}

export async function errorRebuild(id: number): Promise<Result> {
  try {
    const user = await requirePlatformAdminUser();
    if (!validId(id)) return fail("Not a problem.");
    const words = await rebuildByPerson(id, user.id);
    refresh(id);
    return ok(undefined, words);
  } catch (e) {
    return fromThrown(e);
  }
}

/** The hourly sweep, now: GitHub checked for every open fix, every moving problem advanced. */
export async function errorSyncNow(): Promise<Result<{ detail: string }>> {
  try {
    await requirePlatformAdminUser();
    const r = await syncErrorFixes();
    refresh();
    const detail = `${r.checked} with GitHub checked · ${r.prsOpened} new fixes in review · ${r.live} went live · ${r.advanced} moved on${r.errors ? ` · ${r.errors} GitHub errors` : ""}`;
    return ok({ detail }, detail);
  } catch (e) {
    return fromThrown(e);
  }
}
