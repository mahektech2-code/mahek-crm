"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/primitives";
import { disconnectAny, disconnectMine } from "@/lib/actions/connector";

/** Ends one AI connection, after asking. `mine` from /connector, otherwise the console's. */
export function DisconnectButton({ grantId, assistant, person, mine }: { grantId: string; assistant: string; person?: string; mine: boolean }) {
  const router = useRouter();
  const notify = useToast().push;
  const [asking, setAsking] = React.useState(false);
  return (
    <>
      <Button size="sm" variant="dangerOutline" onClick={() => setAsking(true)}>
        Disconnect
      </Button>
      <ConfirmDialog
        open={asking}
        title={`Disconnect ${assistant}?`}
        body={
          mine
            ? `${assistant} stops reaching your MahekOne account straight away. Nothing it saved is undone. You can connect it again from the assistant.`
            : `${assistant} stops reaching ${person ?? "this person"}'s MahekOne account straight away. Nothing it saved is undone. They can connect again while they hold the AI connector.`
        }
        confirmLabel="Disconnect"
        destructive
        cancelLabel="Keep it"
        onConfirm={async () => {
          const r = mine ? await disconnectMine(grantId) : await disconnectAny(grantId);
          notify(r.ok ? (r.message ?? "Disconnected.") : r.error, r.ok ? "info" : "error");
          if (r.ok) router.refresh();
        }}
        onClose={() => setAsking(false)}
      />
    </>
  );
}
