"use client";

import * as React from "react";
import { useActionState } from "react";
import { signInSecondStep } from "@/lib/actions/auth";
import { Icon } from "@/components/shell/icons";
import { cx } from "@/components/ui/primitives";

/** The app's code, or a recovery code. Keyed by which, so switching starts clean. */
export function CodeStep() {
  const [recovery, setRecovery] = React.useState(false);
  return <Step key={String(recovery)} recovery={recovery} onSwitch={() => setRecovery((r) => !r)} />;
}

function Step({ recovery, onSwitch }: { recovery: boolean; onSwitch: () => void }) {
  const [state, formAction, pending] = useActionState(signInSecondStep, null);
  const [code, setCode] = React.useState("");
  const error = state && !state.ok ? state.error : null;
  const ready = recovery ? code.replace(/[\s-]/g, "").length === 8 : code.length === 6;

  return (
    <>
      <h1 className="text-[26px] leading-[34px] font-semibold text-ink">
        {recovery ? "Use a recovery code" : "Enter your 2FA code"}
      </h1>
      <p className="mt-1 text-[15px] leading-[23px] text-muted">
        {recovery
          ? "Type one of the codes you saved when you turned on 2FA. It stops working once used."
          : "Open the authenticator app on your phone and type the code it shows for MahekOne."}
      </p>

      {error ? (
        <div
          role="alert"
          className="mt-4 rounded-[4px] border border-danger-soft border-l-[3px] border-l-danger bg-danger-soft px-3 py-2.5 text-sm text-ink"
        >
          {error}
        </div>
      ) : null}

      <form action={formAction} className="mt-5 rounded-[6px] border border-line bg-surface p-7 shadow-[0_1px_2px_rgba(22,22,22,0.06)]">
        <label className="block">
          <span className="mb-1 block text-xs font-medium tracking-[0.04em] text-muted uppercase">
            {recovery ? "Recovery code" : "6-digit code"}
          </span>
          <input
            name="code"
            autoFocus
            value={code}
            onChange={(e) => setCode(recovery ? e.target.value.toUpperCase() : e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode={recovery ? "text" : "numeric"}
            autoComplete={recovery ? "off" : "one-time-code"}
            maxLength={recovery ? 12 : undefined}
            placeholder={recovery ? "XXXX-XXXX" : "000000"}
            className={cx(
              "h-13 w-full rounded-[6px] border bg-surface px-3.5 font-medium text-ink outline-none placeholder:text-line-strong focus:border-brand focus:shadow-[0_0_0_3px_var(--color-brand-soft)]",
              recovery ? "font-mono text-xl tracking-[0.08em]" : "text-2xl tracking-[0.3em]",
              error ? "border-danger" : "border-line",
            )}
          />
        </label>
        <button
          type="submit"
          disabled={pending || !ready}
          title={ready ? undefined : recovery ? "Type the whole recovery code first" : "Type all 6 digits first"}
          className={cx(
            "mt-5 flex h-11 w-full items-center justify-center gap-2 rounded-[6px] border border-brand bg-brand text-[15px] font-medium text-white shadow-[0_1px_2px_rgba(22,22,22,0.06)]",
            pending ? "cursor-progress opacity-70" : ready ? "cursor-pointer hover:border-brand-hover hover:bg-brand-hover" : "cursor-not-allowed opacity-70",
          )}
        >
          {pending ? "Signing in" : "Sign in"}
          {pending ? null : <Icon name="arrowRight" size={16} strokeWidth={1.8} />}
        </button>
      </form>

      <p className="mt-4 text-sm leading-[21px] text-muted">
        {recovery ? "No recovery codes either? Ask your admin to reset your 2FA. " : "Lost your phone? "}
        <button type="button" onClick={onSwitch} className="cursor-pointer font-medium text-brand hover:underline">
          {recovery ? "Use the app instead" : "Use a recovery code"}
        </button>
      </p>
    </>
  );
}
