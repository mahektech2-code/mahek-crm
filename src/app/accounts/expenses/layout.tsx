import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";

/** The route guard for the Accounts desk's list of everybody's expenses. */
export default async function ExpensesModuleLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await requireModule(user.id, "accounts.expenses");
  return children;
}
