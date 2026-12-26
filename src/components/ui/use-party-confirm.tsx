"use client";

import * as React from "react";
import { PartyConfirmDialog, type PartyOption } from "@/components/ui/party-confirm-dialog";
import { findPartyLookalikes } from "@/lib/actions/party-lookalike";
import type { PartyLookalike } from "@/lib/services/party-lookalike-service";

/* ---------------------------------------------------------------------------
 * ASK BEFORE A PICK STANDS.
 *
 *   const { guard, dialog } = usePartyConfirm();
 *   const party = await guard({ id: hit.id, name: hit.name, city: hit.city });
 *   if (party === null) return;               // cancelled: nothing was confirmed
 *   ...carry on with `party`, which may NOT be the one that was tapped...
 *   return <>{...}{dialog}</>;
 *
 * No lookalike — the usual answer — resolves at once with the same id and the
 * dialog never draws: a unique name costs the employee nothing. Lookalikes open
 * "Similar Party Names Found" and resolve with the party chosen in it, or null.
 *
 * A LOOKUP THAT FAILS LETS THE PICK THROUGH. The check is a courtesy to
 * somebody on a call and must never be the reason an order cannot be taken. The
 * save is not made safer by refusing it, so it is not refused.
 * ------------------------------------------------------------------------- */

/** What a picker knows about the party it was handed — and gets back, chosen. */
export type Tapped = { id: string; name: string; city?: string | null; phone?: string | null };

type Asking = { parties: (PartyLookalike & PartyOption)[]; total: number; settle: (id: string | null) => void };

type Find = (partyId: string, opts: { billedDirectly?: boolean }) => ReturnType<typeof findPartyLookalikes>;

export function usePartyConfirm(find: Find = findPartyLookalikes) {
  const [asking, setAsking] = React.useState<Asking | null>(null);
  const busy = React.useRef(false);

  const guard = React.useCallback(
    async (tapped: Tapped, opts: { billedDirectly?: boolean } = {}): Promise<Tapped | null> => {
    if (busy.current) return null;
    busy.current = true;
    try {
      const res = await find(tapped.id, opts);
      if (!res.ok || res.data.parties.length < 2) return tapped;
      const { parties, total } = res.data;
      const chosen = await new Promise<string | null>((resolve) => {
        setAsking({ parties, total, settle: resolve });
      });
      if (chosen === null) return null;
      if (chosen === tapped.id) return tapped;
      const row = parties.find((p) => p.id === chosen);
      return row ? { id: row.id, name: row.name, city: row.city, phone: row.phone } : tapped;
    } catch {
      return tapped;
    } finally {
      busy.current = false;
    }
    },
    [find],
  );

  const dialog = (
    <PartyConfirmDialog
      open={!!asking}
      parties={asking?.parties ?? []}
      // `total` counts the lookalikes; the list also carries the first pick.
      totalMatches={asking ? asking.total + 1 : undefined}
      onConfirm={(id) => {
        asking?.settle(id);
        setAsking(null);
      }}
      onCancel={() => {
        asking?.settle(null);
        setAsking(null);
      }}
    />
  );

  return { guard, dialog };
}
