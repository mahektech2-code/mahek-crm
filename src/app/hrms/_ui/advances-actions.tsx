"use client";

import { useErpUi } from "@/app/erp/_ui/erp-ui";
import { cx } from "@/components/ui/primitives";
import type { ActionSpec, FormSpec } from "@/lib/erp/ui";

/* ---------------------------------------------------------------------------
 * The desk buttons of the advances and exit screens. Each runs a server
 * module's OWN action through the HRMS's shared overlays (confirm, prompt,
 * toast, refresh) — the action spec comes from the server, so a button can
 * only offer what the handler will accept, and a greyed one says why.
 * ------------------------------------------------------------------------- */

export const DESK_BTN = "inline-flex h-9 items-center justify-center gap-1.5 rounded-[7px] border px-3.5 text-[13px] font-semibold whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50";
export const DESK_PLAIN = `${DESK_BTN} border-line-strong bg-surface text-ink hover:bg-canvas`;
export const DESK_MAIN = `${DESK_BTN} border-brand bg-brand text-white hover:bg-brand-hover`;

/** One server action as a button. Absent from `actions`, nothing is drawn. */
export function DeskAction({
  screen,
  recordId,
  actions,
  id,
  label,
  main,
  link,
  className,
}: {
  screen: string;
  recordId: string;
  actions: ActionSpec[];
  id: string;
  label?: string;
  main?: boolean;
  /** Drawn as a text link, the canvas's "Change EMI" and "Decide". */
  link?: boolean;
  className?: string;
}) {
  const ui = useErpUi();
  const a = actions.find((x) => x.id === id);
  if (!a) return null;
  if (link)
    return (
      <button
        type="button"
        disabled={!!a.why}
        title={a.why}
        onClick={() => ui.act(screen, a, recordId)}
        className={cx("cursor-pointer text-[13px] font-medium text-brand hover:text-brand-deep disabled:cursor-not-allowed disabled:text-muted", className)}
      >
        {label ?? a.l}
      </button>
    );
  return (
    <button type="button" disabled={!!a.why} title={a.why} onClick={() => ui.act(screen, a, recordId)} className={cx(main ? DESK_MAIN : DESK_PLAIN, className)}>
      {label ?? a.l}
    </button>
  );
}

/** A server-built form (Import old balances, Record a resignation) behind a button. */
export function DeskForm({ form, label, main }: { form: FormSpec; label: string; main?: boolean }) {
  const ui = useErpUi();
  return (
    <button type="button" onClick={() => ui.openForm(form)} className={main ? DESK_MAIN : DESK_PLAIN}>
      {label}
    </button>
  );
}
