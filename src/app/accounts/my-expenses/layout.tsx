import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";

/** The route guard for My expenses: `accounts.my-expenses`, always open to whoever holds the app. */
export default async function MyExpensesModuleLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await requireModule(user.id, "accounts.my-expenses");
  return children;
}
