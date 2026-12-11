import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";

/** The route guard for Third Parties — a withheld module is withheld on the URL too. */
export default async function ThirdPartiesModuleLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await requireModule(user.id, "crm.third-parties");
  return children;
}
