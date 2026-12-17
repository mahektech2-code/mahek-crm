"use server";

import { fromThrown, ok, type Result } from "@/lib/result";
import {
  customerRates,
  findCustomers,
  history,
  loadProduct,
  openVersion,
  saveVersion,
} from "@/lib/services/cost-calculator-service";

/* ---------------------------------------------------------------------------
 * HQ → Cost calculator. Every action is a URL, so every one asks the service,
 * and the service asks `requireSection("costing")` — the owner only — before
 * it reads a cost. Nothing here writes outside the calculator's own tables.
 * (No `export type` from this file: a "use server" module that re-exports a
 * type 500s every action in it.)
 * ------------------------------------------------------------------------- */

export async function loadProductAction(formulationId: string) {
  try {
    const p = await loadProduct(formulationId);
    return p ? ok(p) : ({ ok: false, error: "That product is not in the product master.", code: "not_found" } as const);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function findCustomersAction(q: string) {
  try {
    return ok(await findCustomers(q));
  } catch (e) {
    return fromThrown(e);
  }
}

export async function customerRatesAction(customerId: string, skuIds: string[]) {
  try {
    return ok(await customerRates(customerId, skuIds));
  } catch (e) {
    return fromThrown(e);
  }
}

export async function saveCalculationAction(snapshot: unknown) {
  try {
    const saved = await saveVersion(snapshot);
    return ok({ saved, history: await history() }, `Saved ${saved.name}.`);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function openVersionAction(versionId: string) {
  try {
    const v = await openVersion(versionId);
    return v ? ok(v) : ({ ok: false, error: "That version no longer exists.", code: "not_found" } as const);
  } catch (e) {
    return fromThrown(e);
  }
}

export async function historyAction(): Promise<Result<Awaited<ReturnType<typeof history>>>> {
  try {
    return ok(await history());
  } catch (e) {
    return fromThrown(e);
  }
}
