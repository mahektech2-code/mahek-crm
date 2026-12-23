"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { fromThrown, type Result } from "@/lib/result";
import {
  decideStatusRequest,
  raiseStatusRequest,
  withdrawCustomerStatusRequest,
  type StatusRequestKind,
} from "@/lib/services/customer-status-request-service";

/* Thin doors over the service: who may do what is decided there, once. */

function refresh(customerId?: string) {
  try {
    revalidatePath("/crm/status-requests");
    revalidatePath("/crm/customers");
    if (customerId) revalidatePath(`/crm/customers/${customerId}`);
  } catch {
    /* no request context */
  }
}

export async function requestCustomerStatus(input: {
  customerId: string;
  kind: StatusRequestKind;
  reason: string;
  remarks?: string;
}): Promise<Result<{ requestId: string }>> {
  try {
    const user = await requireUser();
    const r = await raiseStatusRequest(user, input);
    refresh(input.customerId);
    return r;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function decideCustomerStatusRequest(input: {
  requestId: string;
  approve: boolean;
  remarks?: string;
}): Promise<Result<{ status: string }>> {
  try {
    const user = await requireUser();
    const r = await decideStatusRequest(user, input);
    refresh();
    return r;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function withdrawCustomerLostDeadRequest(requestId: string): Promise<Result> {
  try {
    const user = await requireUser();
    const r = await withdrawCustomerStatusRequest(user, requestId);
    refresh();
    return r;
  } catch (e) {
    return fromThrown(e);
  }
}
