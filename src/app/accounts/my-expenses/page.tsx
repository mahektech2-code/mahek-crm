import { ExpensesPage } from "@/components/expenses/expenses-page";

export const metadata = { title: "My expenses - MahekOne Accounts" };

/** What this person spent for the company, the same list in every app they hold. */
export default function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <ExpensesPage app="accounts" searchParams={searchParams} />;
}
