import Link from "next/link";
import { redirect } from "next/navigation";
import { ExpensesPage } from "@/components/expenses/expenses-page";
import { ToastProvider } from "@/components/ui/toast";
import { listUserApps } from "@/lib/access";
import { requireUser } from "@/lib/auth";
import "@/styles/v4-theme.css";

export const metadata = { title: "My expenses - MahekOne" };

/**
 * My expenses for anybody with an app, outside all of them: HQ, Hire, Factory
 * and Tasks have no such screen of their own. Not `AppFrame`, which has a desk
 * floor: this one is opened on a phone.
 */
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  if (!(await listUserApps(user.id)).length) redirect("/apps");
  return (
    <div data-v4 className="flex min-h-screen flex-col bg-canvas text-body">
      <header data-v4-header className="sticky top-0 z-20 flex h-14 flex-none items-center gap-3 border-b border-brand-softer bg-brand-soft px-4">
        <Link href="/apps" title="MahekOne apps" className="flex items-center gap-2.5 text-[16px] font-bold tracking-tight text-ink no-underline hover:no-underline">
          {/* eslint-disable-next-line @next/next/no-img-element -- a 256px static mark, nothing for the optimiser to do */}
          <img src="/brand/mahek-logo.png" alt="" width={30} height={30} className="h-7.5 w-7.5 flex-none rounded-full bg-surface object-contain" />
          MahekOne
        </Link>
        <span className="flex-1" />
        <Link href="/apps" className="text-[13px] font-semibold">Your apps</Link>
      </header>
      <main className="mx-auto w-full max-w-[1160px] min-w-0 flex-1">
        <ToastProvider>
          <ExpensesPage app="any" searchParams={searchParams} />
        </ToastProvider>
      </main>
    </div>
  );
}
