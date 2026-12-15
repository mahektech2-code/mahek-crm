"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { ERROR_KINDS, KIND_LABELS, type ErrorKind } from "@/lib/engines/error-autofix";
import {
  errorAskClaude,
  errorReadAgain,
  errorRebuild,
  errorResolve,
  errorSetKind,
  errorSetMuted,
  errorSyncNow,
} from "@/lib/actions/error-autofix";
import { actionFailure } from "@/lib/version-skew";
import type { Result } from "@/lib/result";
import { btnClass } from "../_shell/kit";

/* The buttons on Server errors. Every one is checked again on the server. */

function useRun() {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState<string | null>(null);
  const run = async (key: string, call: () => Promise<Result<unknown>>) => {
    setBusy(key);
    try {
      const r = await call();
      toast.push(r.ok ? (r.message ?? "Done.") : r.error);
      if (r.ok) router.refresh();
    } catch (e) {
      toast.push(actionFailure(e));
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

export function SyncNowButton() {
  const { busy, run } = useRun();
  return (
    <button
      type="button"
      className={btnClass("plain")}
      disabled={!!busy}
      title="Check GitHub for every open fix and move every problem on, as the hourly job does"
      onClick={() => run("sync", errorSyncNow)}
    >
      {busy ? "Checking…" : "Check now"}
    </button>
  );
}

export function ProblemActions({
  id,
  kind,
  muted,
  canRebuild,
  protectedArea,
  connected,
  fixInReview,
}: {
  id: number;
  kind: ErrorKind | null;
  muted: boolean;
  canRebuild: boolean;
  protectedArea: boolean;
  connected: boolean;
  fixInReview: boolean;
}) {
  const { busy, run } = useRun();
  const claudeWhyNot = protectedArea
    ? "A protected screen — a developer decides (Settings → Server errors → Never sent to Claude)."
    : !connected
      ? "Connect GitHub on Admin Console → Integrations first."
      : fixInReview
        ? "A fix is already waiting for review."
        : null;
  return (
    <div className="flex flex-col gap-3 px-[18px] py-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={btnClass("primary")}
          disabled={!!busy || !!claudeWhyNot}
          title={claudeWhyNot ?? "Open (or reopen) the GitHub issue and ask Claude to write the fix. A person merges it."}
          onClick={() => run("claude", () => errorAskClaude(id))}
        >
          {busy === "claude" ? "Asking…" : "Ask Claude to fix"}
        </button>
        <button type="button" className={btnClass("plain")} disabled={!!busy} title="Read it again with the latest occurrences" onClick={() => run("read", () => errorReadAgain(id))}>
          {busy === "read" ? "Reading…" : "Read again"}
        </button>
        {canRebuild ? (
          <button type="button" className={btnClass("plain")} disabled={!!busy} title="Rebuild the figure the read named, from the records" onClick={() => run("rebuild", () => errorRebuild(id))}>
            {busy === "rebuild" ? "Rebuilding…" : "Rebuild the figure"}
          </button>
        ) : null}
        <button type="button" className={btnClass("plain")} disabled={!!busy} title="Close it as fixed, and its GitHub issue" onClick={() => run("resolve", () => errorResolve(id))}>
          Mark resolved
        </button>
        <button
          type="button"
          className={btnClass(muted ? "plain" : "danger")}
          disabled={!!busy}
          title={muted ? "Start acting on it again" : "Keep recording it, and do nothing more with it"}
          onClick={() => run("mute", () => errorSetMuted(id, !muted))}
        >
          {muted ? "Unmute" : "Mute"}
        </button>
      </div>
      <label className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
        It is really
        <select
          className="h-[30px] rounded-control border border-line-strong bg-surface px-2 text-[13px] text-ink"
          value={kind ?? ""}
          disabled={!!busy}
          onChange={(e) => {
            const k = e.target.value as ErrorKind;
            if (k) void run("kind", () => errorSetKind(id, k));
          }}
        >
          <option value="" disabled>
            choose…
          </option>
          {ERROR_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <span>— a person&apos;s choice is never overruled by the read, and what it leads to happens now.</span>
      </label>
    </div>
  );
}
