import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";

/** The route guard for My expenses: `crm.my-expenses`, always open to whoever holds the app. */
export default async function MyExpensesModuleLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await requireModule(user.id, "crm.my-expenses");
  return children;
}
