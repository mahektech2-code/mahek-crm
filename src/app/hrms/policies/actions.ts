"use server";

import { revalidatePath } from "next/cache";
import { HrmsNotPermitted, requireHrmsWrite } from "@/lib/hrms/access";
import { err, type Result } from "@/lib/result";
import {
  acknowledgePolicy,
  createPolicy,
  discardDraft,
  editPolicy,
  publishDraft,
  retirePolicy,
  saveDraft,
  type DraftInput,
  type PolicyInput,
} from "@/lib/hrms/services/policies-register";

/*
 * The Policies screen's doors. Each asks for the HRMS app and the screen
 * (`requireHrmsWrite`) and then the service, which checks the HR power for
 * every register write and the person's own record for an acknowledgement.
 * Only async functions are exported: a "use server" file that re-exports a
 * type 500s every action in it.
 */

async function run<T>(fn: (ctx: Awaited<ReturnType<typeof requireHrmsWrite>>) => Promise<Result<T>>): Promise<Result<T>> {
  try {
    const ctx = await requireHrmsWrite("policies");
    const r = await fn(ctx);
    if (r.ok) revalidatePath("/hrms/policies");
    return r;
  } catch (e) {
    if (e instanceof HrmsNotPermitted) return err(e.message, "not_permitted");
    throw e;
  }
}

export async function createPolicyAction(input: PolicyInput) {
  return run((ctx) => createPolicy(ctx, input));
}

export async function editPolicyAction(policyId: string, input: PolicyInput) {
  return run((ctx) => editPolicy(ctx, policyId, input));
}

export async function saveDraftAction(policyId: string, input: DraftInput) {
  return run((ctx) => saveDraft(ctx, policyId, input));
}

export async function publishDraftAction(policyId: string, input: { signedBy: string; effectiveOn?: string | null }) {
  return run((ctx) => publishDraft(ctx, policyId, input));
}

export async function discardDraftAction(policyId: string) {
  return run((ctx) => discardDraft(ctx, policyId));
}

export async function retirePolicyAction(policyId: string, reason: string) {
  return run((ctx) => retirePolicy(ctx, policyId, reason));
}

export async function acknowledgePolicyAction(versionId: string) {
  return run((ctx) => acknowledgePolicy(ctx, versionId));
}
