import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { BrandPanel, BrandPanelHeading } from "@/components/shell/brand-panel";
import { Icon } from "@/components/shell/icons";
import { CHALLENGE_COOKIE, findChallenge } from "@/lib/services/two-factor-service";
import { CodeStep } from "./code-step";

export const metadata = { title: "Enter your 2FA code - MahekOne" };

/** The second step of signing in, for an account with 2FA on. Reached only with the first step done. */
export default async function SecondStepPage() {
  const challenge = await findChallenge((await cookies()).get(CHALLENGE_COOKIE)?.value);
  if (!challenge) redirect("/login");

  return (
    <div className="animate-fade-in grid min-h-screen grid-cols-1 md:grid-cols-2">
      <BrandPanel>
        <BrandPanelHeading eyebrow="Two-factor authentication">
          One more step, to check it is really you.
        </BrandPanelHeading>
      </BrandPanel>
      <div className="flex min-w-0 items-center justify-center bg-canvas px-6 py-12">
        <div className="animate-slide-in w-full max-w-[420px]">
          <Link
            href="/login"
            className="mb-4.5 inline-flex items-center gap-1.5 text-sm text-muted no-underline hover:text-body hover:no-underline"
          >
            <Icon name="chevronLeft" size={14} />
            Sign in as someone else
          </Link>
          <CodeStep />
        </div>
      </div>
    </div>
  );
}
