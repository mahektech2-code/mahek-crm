import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { auditLog } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { ok } from "@/lib/result";
import { sfgResidue } from "./engines/production";
import { postWriteOff } from "./screens/movement";
import { inTx, refuse } from "./screens/common";
import { lockLot, sfgLots } from "./stock";

/* ---------------------------------------------------------------------------
 * THE BOTTOM OF THE TANK, WRITTEN OFF. A filling that leaves an SFG lot under
 * `erp.production.sfgResidueLitres` writes the rest off as it saves (`saveFill`). This
 * is the same for lots left that way BEFORE that rule — the 0.5 L lots the
 * floor's list was full of. Each lot is its own transaction under the lock a
 * filling takes, its stock read again after the lock, so a filling at the same
 * moment is never written off from under. Idempotent: a lot written off has
 * nothing left, and is not read again.
 * ------------------------------------------------------------------------- */

export type ResidueLot = { lot: string; product: string; godown: string; litres: number };

export async function writeOffSfgResidue(opts: { dryRun?: boolean; byId?: string | null } = {}): Promise<{ lots: ResidueLot[]; failed: { lot: string; why: string }[]; residue: number }> {
  const residue = (await getConfig())["erp.production.sfgResidueLitres"];
  const found = (await sfgLots(db, { rates: false })).filter((l) => sfgResidue(l.stock, residue) != null);
  const lots: ResidueLot[] = [];
  const failed: { lot: string; why: string }[] = [];
  for (const l of found) {
    if (opts.dryRun) {
      lots.push({ lot: l.lotCode, product: l.product, godown: l.godown, litres: sfgResidue(l.stock, residue)! });
      continue;
    }
    const r = await inTx(async (tx) => {
      await lockLot(tx, "sfg", l.lotCode, l.godownId);
      const now = (await sfgLots(tx, { lots: [l.lotCode], rates: false })).find((x) => x.godownId === l.godownId && x.formulationId === l.formulationId);
      const rest = now ? sfgResidue(now.stock, residue) : null;
      if (rest == null) return ok(null);
      const off = await postWriteOff(tx, {
        type: "Semi Finished",
        itemId: l.formulationId,
        item: l.product,
        lot: l.lotCode,
        fromGodownId: l.godownId,
        qty: rest,
        ledgerStock: rest,
        remark: `${rest} L left in the tank — too little to fill a can (erp.production.sfgResidueLitres ${residue} L)`,
        byId: opts.byId ?? null,
      });
      if (!off.ok) return refuse(off);
      await tx.insert(auditLog).values({
        id: `aud_${randomUUID().slice(0, 12)}`,
        actorId: opts.byId ?? null,
        action: "erp.sfg.residue_written_off",
        entityType: "erp_sfg_lot",
        entityId: l.lotCode,
        beforeState: { litres: rest, godown: l.godown } as never,
        afterState: { litres: 0, transfer: off.data, detail: "sfg-residue-writeoff" } as never,
      });
      return ok(rest);
    });
    if (!r.ok) failed.push({ lot: l.lotCode, why: r.error });
    else if (typeof r.data === "number") lots.push({ lot: l.lotCode, product: l.product, godown: l.godown, litres: r.data });
  }
  return { lots, failed, residue };
}
