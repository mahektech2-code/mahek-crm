"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { readTallyNow } from "@/lib/actions/tally";
import { btnClass } from "../_shell/kit";

/** Reads Tally now rather than at the next half hour, and says what came back. */
export function ReadNowButton() {
  const router = useRouter();
  const notify = useToast().push;
  const [busy, setBusy] = React.useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className={btnClass("primary")}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await readTallyNow();
          notify(r.ok ? (r.data?.detail ?? "Read.") : r.error, r.ok ? "info" : "error");
          router.refresh();
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "Reading Tally…" : "Read Tally now"}
    </button>
  );
}
