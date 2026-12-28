import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";

/** The route guard for Cash with people. */
export default async function CashModuleLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await requireModule(user.id, "accounts.cash");
  return children;
}
