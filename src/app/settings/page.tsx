import Link from "next/link";
import { Icon } from "@/components/shell/icons";
import { AccountMenu } from "@/components/shell/account-menu";
import { ToastProvider } from "@/components/ui/toast";
import { requireUser } from "@/lib/auth";
import { stamp, stampDate } from "@/lib/format";
import { levelLabel } from "@/lib/hat-labels";
import { maskNumber, otpAvailability, otpDestination } from "@/lib/services/otp-service";
import { twoFactorReady, twoFactorStatus } from "@/lib/services/two-factor-service";
import { ChangePasswordButton, TwoFactorSection } from "./settings-client";
import { Row, Section } from "./parts";

export const metadata = { title: "Settings - MahekOne" };
export const dynamic = "force-dynamic";

/** A person's own account: how they sign in, and 2FA. Opened from the account menu in every app. */
export default async function SettingsPage() {
  const user = await requireUser();
  const [status, offered, to] = await Promise.all([twoFactorStatus(user.id), otpAvailability(), otpDestination(user.id)]);

  return (
    <ToastProvider>
      <div className="min-h-screen bg-canvas">
        <header className="flex h-14 items-center gap-3 border-b border-brand-softer bg-brand-soft px-4">
          <Link href="/apps" title="MahekOne apps" className="flex items-center gap-2.5 no-underline hover:no-underline">
            {/* eslint-disable-next-line @next/next/no-img-element -- a 256px static mark, nothing for the optimiser to do */}
            <img src="/brand/mahek-logo.png" alt="Mahek" width={30} height={30} className="h-7.5 w-7.5 flex-none rounded-full bg-surface object-contain" />
            <span className="text-[16px] font-bold tracking-tight whitespace-nowrap text-ink">
              MahekOne <span className="font-medium text-muted">Settings</span>
            </span>
          </Link>
          <span className="flex-1" />
          <AccountMenu
            user={user}
            hat={{ label: levelLabel(user.role), sentence: `${levelLabel(user.role)} on your account.` }}
            variant="header"
          />
        </header>
        <main className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-6 pt-8 pb-16">
          <div>
            <Link href="/apps" className="inline-flex items-center gap-1.5 text-sm text-muted no-underline hover:text-body hover:no-underline">
              <Icon name="chevronLeft" size={14} />
              Back to your apps
            </Link>
            <h1 className="mt-2 text-[26px] leading-[34px] font-semibold text-ink">Settings</h1>
          </div>
          <Section title="Login">
            <Row title="Password" sub="You sign in with your mobile number or work email.">
              <ChangePasswordButton />
            </Row>
            {offered.available ? (
              <Row
                title="OTP"
                sub={to.ok ? `Sent to your personal mobile, ${maskNumber(to.to)}. HR can change the number.` : to.error}
              />
            ) : null}
          </Section>
          <TwoFactorSection
            ready={twoFactorReady()}
            status={
              status.on
                ? { since: stampDate(status.since), lastUsed: status.lastUsedAt ? stamp(status.lastUsedAt) : null, codesLeft: status.codesLeft }
                : null
            }
          />
        </main>
      </div>
    </ToastProvider>
  );
}
