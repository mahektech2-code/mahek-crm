import { requireUser } from "@/lib/auth";
import { nowMs } from "@/lib/format";
import { calendarDate } from "@/lib/business-date";
import { listUserApps } from "@/lib/access";
import { billsToMake } from "@/lib/services/bill-request-service";
import { BillsScreen } from "./bills-screen";

export const metadata = { title: "Bills to make in Tally — Accounts — MahekOne" };

/* ---------------------------------------------------------------------------
 * ACCOUNTS → BILLS TO MAKE IN TALLY. Every bill the factory asked for, oldest
 * first: Start it, make it in Tally, Confirm it with the invoice number (or
 * Send it back). Until it is confirmed here the order is not billed. See
 * "Bill requested" in docs/agents/erp.md.
 * ------------------------------------------------------------------------- */
export default async function Page() {
  const user = await requireUser();
  const now = nowMs();
  const [data, apps] = await Promise.all([billsToMake(now), listUserApps(user.id)]);
  return <BillsScreen data={data} me={user.id} erp={apps.includes("erp")} today={calendarDate(new Date(now))} />;
}
