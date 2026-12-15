"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { markSendNotArrived, sendForwardToRecipients, type ForwardOutcome } from "@/lib/actions/studio-inbox";
import { SEND_BATCH } from "@/lib/studio/domain/forward";

/* Sends the uploaded poster through the company WhatsApp number to the people
   ticked and says, for EVERY one, what happened: Sent (Kapso took it), Skipped
   (and why) or Failed (and why). A recipient outside the 24-hour window is
   skipped, never sent free text. "Sent" is Kapso accepting the message;
   delivery and read show later, from Kapso, and nowhere else. */

const WORD: Record<ForwardOutcome["outcome"], string> = { sent: "Sent", skipped: "Skipped", failed: "Failed" };

/** "I looked, it is not in their chat" — the one thing that lets an unconfirmed send be made again. */
export function NotArrived({ messageId }: { messageId: string }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await toast.run(markSendNotArrived(messageId));
        setBusy(false);
        router.refresh();
      }}
    >
      It did not arrive
    </Button>
  );
}

export function ForwardSend({ forwardId, recipientIds, includeOpened, onSent, template = null }: { forwardId: string; recipientIds: string[]; includeOpened: boolean; onSent?: () => void; /** A product share: the approved template it goes as. */ template?: string | null }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<ForwardOutcome[] | null>(null);
  async function go() {
    setBusy(true);
    setOutcomes(null);
    const done: ForwardOutcome[] = [];
    /* More ticked than one request carries go as several, one after another. */
    for (let i = 0; i < recipientIds.length; i += SEND_BATCH) {
      const res = await toast.run(sendForwardToRecipients(forwardId, recipientIds.slice(i, i + SEND_BATCH), { includeOpened }));
      if (!res.ok) break;
      done.push(...res.data.outcomes);
      setOutcomes([...done]);
    }
    setBusy(false);
    if (done.length) onSent?.();
    router.refresh();
  }
  return (
    <div>
      <Button variant="primary" onClick={go} disabled={busy || !recipientIds.length} className="h-auto! w-full whitespace-normal! py-2">
        {busy ? "Sending…" : recipientIds.length ? (template ? `Share with ${recipientIds.length} on WhatsApp (approved template)` : `Send to ${recipientIds.length} on WhatsApp (company number)`) : "Tick who to send to"}
      </Button>
      <p className="mt-1.5 text-[12.5px] text-muted">
        {template ? (
          <>
            Goes from the company number as the approved template <b>{template}</b>, so it reaches people who have not written in the last 24 hours. Delivered and Read appear when Kapso reports them.
          </>
        ) : (
          "Sends only to people whose 24-hour WhatsApp window is open. Delivered and Read appear when Kapso reports them."
        )}
      </p>
      {outcomes ? (
        <ul className="mt-2 max-h-[40vh] divide-y divide-divider overflow-y-auto rounded-control border border-line text-sm" data-testid="forward-outcomes">
          {outcomes.map((o) => (
            <li key={o.recipientId} className="flex flex-wrap gap-x-2 px-3 py-1.5" data-outcome={o.outcome}>
              <span className="font-medium text-ink">{o.name}</span>
              <span className={o.outcome === "sent" ? "text-success" : o.outcome === "failed" ? "text-danger" : "text-muted"}>{WORD[o.outcome]}</span>
              {o.reason ? <span className="text-[12.5px] text-muted">{o.reason}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
