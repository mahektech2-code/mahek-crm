import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";

/** The route guard: a module withheld on the access screen is withheld on the URL. */
export default async function AccountsTourPaymentsLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await requireModule(user.id, "accounts.tour-payments");
  return children;
}
