/**
 * THE SIX STEPS A PERSON IS SHOWN, for every lead except a distributor.
 *
 *   Suspect, Prospect, Manager verification, Qualified, First order, Customer
 *
 * Display only. Nothing here is stored and nothing here gates a move: the
 * stored rungs and `lead-gates.ts` are unchanged. A sample and a negotiation are
 * activities on a Qualified lead, so their rungs read as Qualified, and
 * "Pending Verification" is a Prospect (or a Calling desk request) the Sales
 * Manager has not approved yet. Pure and client-safe.
 */
import type { LeadStage } from "./lead-labels";

export const FLOW_STEPS = [
  { key: "suspect", label: "Suspect" },
  { key: "prospect", label: "Prospect" },
  { key: "verification", label: "Manager verification" },
  { key: "qualified", label: "Qualified" },
  { key: "first_order", label: "First order" },
  { key: "customer", label: "Customer" },
] as const;

export type FlowKey = (typeof FLOW_STEPS)[number]["key"];

export type FlowFacts = {
  stage: LeadStage;
  /** The Sales Manager approved the verification call. */
  verified: boolean;
  /** Reviewed under the old flow, which counts as checked. */
  reviewed?: boolean;
  converted?: boolean;
  /** A Calling desk request is waiting on the manager. */
  deskRequest?: boolean;
  hasOrder?: boolean;
  /** A Prospect still with its owner: not submitted, or sent back. */
  submitHeld?: boolean;
  returned?: boolean;
};

/** The step the lead is standing on, or null for On hold and Lost. */
export function flowStepOf(f: FlowFacts): FlowKey | null {
  if (f.stage === "lost" || f.stage === "on_hold") return null;
  if (f.converted || f.stage === "second_order" || f.stage === "customer" || f.stage === "won") return "customer";
  switch (f.stage) {
    case "new":
    case "contacted":
    case "suspect":
      return f.deskRequest ? "verification" : "suspect";
    case "prospect":
      return f.verified ? "qualified" : f.submitHeld || f.returned ? "prospect" : "verification";
    case "first_order":
    case "delivery":
    case "payment":
      return "first_order";
    case "qualified":
    case "qualification":
      if (!f.verified && !f.reviewed) return "verification";
      return f.hasOrder ? "first_order" : "qualified";
    default:
      return f.hasOrder ? "first_order" : "qualified";
  }
}

/** The badge: where the lead is, in the words of the lists. */
export function flowLabelOf(f: FlowFacts): string | null {
  const step = flowStepOf(f);
  if (!step) return null;
  if (step === "verification") return "Pending Verification";
  if (step === "prospect" && f.returned) return "Returned";
  return FLOW_STEPS.find((s) => s.key === step)!.label;
}
