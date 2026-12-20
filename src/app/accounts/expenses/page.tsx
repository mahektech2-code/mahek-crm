import { ExpensesPage } from "@/components/expenses/expenses-page";

export const metadata = { title: "Expenses - MahekOne Accounts" };

/** Every department's expenses, for the Accounts desk. */
export default function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <ExpensesPage app="accounts" desk searchParams={searchParams} />;
}
