import "server-only";
import { and, inArray } from "drizzle-orm";
import { db } from "@/db";
import { appSettings, erpBillRequests, erpOrders } from "@/db/schema";
import { storedSettingValue } from "@/lib/config/storage";
import { invalidateConfig } from "@/lib/config/store";
import { err, fieldErr, type Result } from "@/lib/result";
import type { ErpContext } from "./access";
import { screenModule } from "./screens";
import { confirmBills } from "./screens/sales";

/* ---------------------------------------------------------------------------
 * FOR TESTS: billing an order the way it is billed now — the factory's Request
 * bill, then Accounts' Confirm bill with the invoice — in one call, so a test
 * about what happens AFTER billing starts from a billed order through the real
 * steps. Every refusal either step makes comes back as it would on screen: a
 * missing invoice number, an order not ready, one invoice for two parties.
 * A test about the request step itself calls the steps directly.
 * ------------------------------------------------------------------------- */

export async function billIt(ctx: ErpContext, lineIds: string[], values: Record<string, string>): Promise<Result> {
  /* Asked first, as Bill it asked it, so a test of the invoice prompt sees the invoice's sentence. */
  if (!values.invoiceNo?.trim()) return fieldErr("invoiceNo", "The Tally invoice number is required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.invoiceDate ?? "")) return fieldErr("invoiceDate", "The invoice date is required");
  const nos = [...new Set((await db.select({ no: erpOrders.orderNo }).from(erpOrders).where(inArray(erpOrders.id, lineIds))).map((r) => r.no))];
  if (!nos.length) return err("That line no longer exists.", "not_found");
  const open = async () =>
    db.select({ id: erpBillRequests.id, no: erpBillRequests.orderNo }).from(erpBillRequests).where(and(inArray(erpBillRequests.orderNo, nos), inArray(erpBillRequests.status, ["requested", "in_progress"])));
  const before = new Set((await open()).map((r) => r.no));
  const asked = await screenModule("orders")!.bulk!.requestBill(ctx, lineIds, {});
  const now = await open();
  if (now.length < nos.length) {
    /* Bill it was all of them or none: take back what this call asked for and say why the rest were refused. */
    const made = now.filter((r) => !before.has(r.no));
    if (made.length) await screenModule("orders")!.bulk!.withdrawBill(ctx, (await db.select({ id: erpOrders.id }).from(erpOrders).where(inArray(erpOrders.orderNo, made.map((r) => r.no)))).map((r) => r.id), {});
    return asked.ok ? err(asked.message ?? "Not requested.", "rule_violation") : asked;
  }
  await typedBillNumbers();
  return confirmBills(ctx.user, now.map((r) => r.id), values);
}

/* `tally.createBills` defaults ON, and the suites truncate app_settings, so
 * without this every Confirm here would try to reach Tally. A test billing
 * through billIt types its invoice number. It overwrites, not inserts-if-absent:
 * a row is already there by the time these run (written with the new default),
 * and skipping it left every typed-number Confirm going to Tally. A test that
 * wants Tally creation sets it AFTER this, as the Tally test does. */
export async function typedBillNumbers() {
  await db
    .insert(appSettings)
    .values({ key: "tally.createBills", value: storedSettingValue(false), valueType: "boolean", category: "payments", label: "tally.createBills" })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue(false) } });
  invalidateConfig();
}
