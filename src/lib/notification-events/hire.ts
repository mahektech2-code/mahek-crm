import type { NotificationEventDef } from "./types";

/** Hire and Training: candidates moving through the pipeline, and new employees learning. */
export const HIRE_EVENTS = [
  {
    key: "hire.gate.decided",
    area: "hire",
    label: "Candidate decided at the gate",
    description: "Somebody advanced a candidate past the decision gate, or held them there.",
    slots: [{ key: "recruiter", label: "The candidate's recruiter" }],
  },
  {
    key: "hire.rejection.confirmed",
    area: "hire",
    label: "Candidate rejection confirmed",
    description: "Somebody confirmed a candidate's rejection, with the reasoning.",
    slots: [{ key: "recruiter", label: "The candidate's recruiter" }],
  },
  {
    key: "hire.interview.booked",
    area: "hire",
    label: "Interview booked",
    description: "An interview was booked or moved for a candidate.",
    slots: [{ key: "interviewer", label: "Who conducts the interview" }],
  },
  {
    key: "hire.interview.cancelled",
    area: "hire",
    label: "Interview cancelled",
    description: "A booked interview was cancelled, on its own or because the candidate was withdrawn.",
    slots: [{ key: "interviewer", label: "Who was to conduct the interview" }],
  },
  {
    key: "hire.offer.approval_asked",
    area: "hire",
    label: "Offer figure needs approval",
    description: "A negotiated offer went above the first proposal and needs approving before it can be issued.",
    slots: [{ key: "hiringManager", label: "The hiring manager" }],
  },
  {
    key: "hire.offer.approval_decided",
    area: "hire",
    label: "Offer figure approved or refused",
    description: "Somebody approved or refused a negotiated offer figure, with a note.",
    slots: [{ key: "requester", label: "Who asked for the approval", locked: true }],
  },
  {
    key: "hire.candidate.hired",
    area: "hire",
    label: "Candidate hired",
    description: "A candidate was hired and their MahekOne account was created or linked.",
    slots: [
      { key: "hiringManager", label: "The hiring manager" },
      { key: "recruiter", label: "The candidate's recruiter" },
    ],
  },
  {
    key: "hire.asset.issued",
    area: "hire",
    label: "Asset issued to a new employee",
    description: "An onboarding asset was issued that the new employee must confirm they received.",
    slots: [{ key: "employee", label: "The new employee" }],
  },
  {
    key: "hire.asset.problem_reported",
    area: "hire",
    label: "Problem reported with an issued asset",
    description: "A new employee said something is wrong with an asset issued to them.",
    slots: [{ key: "recruiter", label: "The new employee's recruiter" }],
  },
  {
    key: "hire.training.failed",
    area: "hire",
    label: "Training module failed",
    description: "A learner failed a training module's test and needs retraining before a retake.",
    slots: [{ key: "trainer", label: "The learner's trainer" }],
  },
  {
    key: "hire.training.retake_opening",
    area: "hire",
    label: "Retake opening after retraining",
    description: "The trainer signed off a learner's retraining, so the retake opens once they study the module again.",
    slots: [{ key: "learner", label: "The learner" }],
  },
] as const satisfies readonly NotificationEventDef[];
