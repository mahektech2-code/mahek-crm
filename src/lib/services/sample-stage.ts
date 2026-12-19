import "server-only";
import { evaluateLeadStageMove, applyLeadStageMove, leadGateInput, leadRow, type LeadMoveActor } from "./lead-service";
import { foldStage, ladderFor } from "../engines/lead-ladder";
import { today } from "../recompute";
import type { LeadSalesType, LeadStage } from "../lead-labels";

/**
 * WHERE A SAMPLE PUTS THE LEAD — asked by every sample door, web and handset, so
 * one sample step cannot leave a lead on two different stages depending on which
 * button was pressed.
 *
 * Forward only, through the same gate a press of the stage button meets, with no
 * override. A refusal costs nothing: the sample step already happened, and the
 * sentence returned says what the stage is still waiting for. It never moves a
 * lead to Negotiation — that is a person's decision.
 */
export async function moveLeadForSample(
  customerId: string,
  to: "sample_trial" | "sample_review",
  actor: LeadMoveActor,
): Promise<string | null> {
  try {
    const row = await leadRow(customerId);
    if (!row || row.kind !== "lead" || !row.leadStage) return null;
    const ladder = ladderFor(row.leadSalesType as LeadSalesType | null);
    const here = ladder.indexOf(foldStage(row.leadStage as LeadStage));
    const there = ladder.indexOf(to);
    if (here < 0 || there < 0 || here >= there) return null;

    const gate = await leadGateInput(customerId);
    if (!gate) return null;
    const decision = await evaluateLeadStageMove({ lead: row, gate, to, override: null, canOverride: false });
    if (!decision.ok) return decision.missing.map((c) => c.says).join("; ") || decision.message;

    await applyLeadStageMove(actor, row, to, { decision, nextAction: null, day: await today() });
    return null;
  } catch {
    /* The sample is recorded; a stage that did not move is shown on the lead. */
    return null;
  }
}
