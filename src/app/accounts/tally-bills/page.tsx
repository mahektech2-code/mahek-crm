import { requireUser } from "@/lib/auth";
import { nowMs } from "@/lib/format";
import { calendarDate } from "@/lib/business-date";
import { listUserApps } from "@/lib/access";
import { billsToMake } from "@/lib/services/bill-request-service";
import { getConfig } from "@/lib/config/store";
import { BillsScreen } from "./bills-screen";

export const metadata = { title: "Bills to make in Tally — Accounts — MahekOne" };

/* ---------------------------------------------------------------------------
 * ACCOUNTS → BILLS TO MAKE IN TALLY. Every bill the factory asked for, oldest
 * first: Start it and Confirm it (or Send it back). With `tally.createBills`
 * on, Confirm creates the Sales voucher in Tally itself; off, Accounts make
 * it in Tally and type its number. Until it is confirmed here the order is not
 * billed. See "Bill requested" in docs/agents/erp.md and docs/agents/tally.md.
 * ------------------------------------------------------------------------- */
export default async function Page() {
  const user = await requireUser();
  const now = nowMs();
  const [data, apps, config] = await Promise.all([billsToMake(now), listUserApps(user.id), getConfig()]);
  return <BillsScreen data={data} me={user.id} erp={apps.includes("erp")} today={calendarDate(new Date(now))} inTally={config["tally.createBills"]} />;
}
