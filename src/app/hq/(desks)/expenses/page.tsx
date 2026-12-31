import { redirect } from "next/navigation";
import { founderPageAccess } from "@/lib/command-centre/access";
import { calendarDate } from "@/lib/business-date";
import { conflictPeople, founderExpenses } from "@/lib/services/expense-matches-service";
import { ExpensesDesk } from "./expenses-desk";

export const metadata = { title: "Expenses - HQ - MahekOne" };

/** What the company spent in a month as Tally has it, how much of it is explained, and what waits for a founder. */
export default async function HqExpensesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const access = await founderPageAccess();
  if (!access.allowed.includes("expenses")) redirect("/hq");
  const sp = await searchParams;
  const now = calendarDate(new Date()).slice(0, 7);
  const month = typeof sp.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month) && sp.month <= now ? sp.month : now;
  const [data, people] = await Promise.all([founderExpenses(month), conflictPeople()]);
  return <ExpensesDesk key={month} data={data} people={people} viewerId={access.user.id} thisMonth={now} picked={typeof sp.c === "string" ? sp.c : null} canAct={access.level === "admin" || access.level === "manager"} />;
}
