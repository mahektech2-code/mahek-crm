"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { syncTallyFromAccounts } from "@/lib/actions/tally";

/** Reads Tally now rather than at the next half hour. */
export function SyncNow({ allowed }: { allowed: boolean }) {
  const router = useRouter();
  const { run } = useToast();
  const [busy, start] = React.useTransition();
  return (
    <Button
      variant="primary"
      disabled={!allowed || busy}
      title={allowed ? undefined : "Only someone who records payments in Accounts can do this."}
      onClick={() =>
        start(async () => {
          await run(syncTallyFromAccounts());
          router.refresh();
        })
      }
    >
      {busy ? "Reading Tally…" : "Sync now"}
    </Button>
  );
}
