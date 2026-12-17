"use server";

import { revalidatePath } from "next/cache";
import { err, type Result } from "@/lib/result";
import { HrmsNotPermitted, requireHrmsWrite, type HrmsContext } from "@/lib/hrms/access";
import {
  checkReference,
  decideAddressChange,
  receiveDocument,
  removeDocument,
  removeFamilyMember,
  removePreviousEmployer,
  revealId,
  saveFamilyMember,
  savePreviousEmployer,
  saveRecordFacts,
  sendRecordReminder,
  verifyDocument,
  verifyPart,
} from "@/lib/hrms/services/employee-record-ops";

/*
 * The record page's doors. Each signs the person in as HRMS holding the
 * People screen; the HR check itself is in the handler, so a URL called by
 * hand is refused exactly as the page's buttons would be.
 */

type Values = Record<string, string | undefined>;

async function run<T>(employeeId: string, fn: (ctx: HrmsContext) => Promise<Result<T>>): Promise<Result<T>> {
  let ctx: HrmsContext;
  try {
    ctx = await requireHrmsWrite("employees");
  } catch (e) {
    if (e instanceof HrmsNotPermitted) return err(e.message, "not_permitted");
    throw e;
  }
  const res = await fn(ctx);
  if (res.ok) revalidatePath(`/hrms/employee/${employeeId}`);
  return res;
}

export async function revealIdAction(employeeId: string, field: string, reason: string) {
  return run(employeeId, (ctx) => revealId(ctx, employeeId, field, reason));
}
export async function verifyPartAction(employeeId: string, part: string) {
  return run(employeeId, (ctx) => verifyPart(ctx, employeeId, part));
}
export async function decideAddressAction(employeeId: string, changeId: string, decision: "verify" | "send_back", note?: string) {
  return run(employeeId, (ctx) => decideAddressChange(ctx, changeId, decision, note));
}
export async function saveFamilyAction(employeeId: string, v: Values, memberId?: string) {
  return run(employeeId, (ctx) => saveFamilyMember(ctx, employeeId, v, memberId));
}
export async function removeFamilyAction(employeeId: string, memberId: string) {
  return run(employeeId, (ctx) => removeFamilyMember(ctx, memberId));
}
export async function savePreviousAction(employeeId: string, v: Values, id?: string) {
  return run(employeeId, (ctx) => savePreviousEmployer(ctx, employeeId, v, id));
}
export async function removePreviousAction(employeeId: string, id: string) {
  return run(employeeId, (ctx) => removePreviousEmployer(ctx, id));
}
export async function checkReferenceAction(employeeId: string, id: string) {
  return run(employeeId, (ctx) => checkReference(ctx, id));
}
export async function receiveDocumentAction(employeeId: string, kind: string, attachmentId: string | null, note: string | null) {
  return run(employeeId, (ctx) => receiveDocument(ctx, employeeId, kind, attachmentId, note));
}
export async function verifyDocumentAction(employeeId: string, documentId: string) {
  return run(employeeId, (ctx) => verifyDocument(ctx, documentId));
}
export async function removeDocumentAction(employeeId: string, documentId: string) {
  return run(employeeId, (ctx) => removeDocument(ctx, documentId));
}
export async function saveFactsAction(employeeId: string, v: Values) {
  return run(employeeId, (ctx) => saveRecordFacts(ctx, employeeId, v));
}
export async function sendReminderAction(employeeId: string) {
  return run(employeeId, (ctx) => sendRecordReminder(ctx, employeeId));
}
