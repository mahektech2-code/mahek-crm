/*
 * A ROUTE, and the screen is somewhere else.
 *
 * The Lead Management workspace is mounted by both the Manager Console and the
 * CRM from one set of files — see `lib/lead-workspace.ts`. What belongs to an
 * app is which workspace it is, which module key guards it, and what the tab
 * says; everything else would be a second copy drifting from the first.
 */
import { Body } from "@/components/leads/pages/leads-intake";

export const metadata = { title: "Capture a lead — CRM — MahekOne" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const one = (k: string) => {
    const v = params[k];
    return Array.isArray(v) ? v[0] : v;
  };
  return <Body workspace="crm" initial={{ type: one("type"), parent: one("parent") }} />;
}
