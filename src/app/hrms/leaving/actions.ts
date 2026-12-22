"use server";

import { revalidatePath } from "next/cache";
import { HrmsNotPermitted, requireHrmsWrite } from "@/lib/hrms/access";
import { err, type Result } from "@/lib/result";
import { askAboutStatement, giveResignation, markStatementSeen, withdrawResignation } from "@/lib/hrms/services/my-exit";

/*
 * The Leaving page's doors. Each asks for the HRMS app and the screen, then
 * acts on the SIGNED-IN person's own record — none takes an employee. Only
 * async functions are exported: a "use server" file that re-exports a type
 * 500s every action in it.
 */

async function run<T>(fn: (ctx: Awaited<ReturnType<typeof requireHrmsWrite>>) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    const ctx = await requireHrmsWrite("leaving");
    const r = await fn(ctx);
    if (r.ok) revalidatePath("/hrms/leaving");
    return r;
  } catch (e) {
    if (e instanceof HrmsNotPermitted) return err(e.message, "not_permitted");
    throw e;
  }
}

export async function giveResignationAction(input: { lastDay: string; reason: string }) {
  return run((ctx) => giveResignation(ctx, input));
}
export async function withdrawResignationAction() {
  return run((ctx) => withdrawResignation(ctx));
}
export async function statementSeenAction() {
  return run((ctx) => markStatementSeen(ctx));
}
export async function askAboutStatementAction(body: string) {
  return run((ctx) => askAboutStatement(ctx, body));
}
