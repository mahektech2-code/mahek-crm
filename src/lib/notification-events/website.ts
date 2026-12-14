import type { NotificationEventDef } from "./types";

/** The website's review workflow: work assigned, changes submitted, and what became of them. */
export const WEBSITE_EVENTS = [
  {
    key: "website.work.assigned",
    area: "website",
    label: "Website work assigned",
    description: "Somebody assigned website content to an employee to edit and submit.",
    slots: [{ key: "employee", label: "Who the work was assigned to", locked: true }],
  },
  {
    key: "website.review.submitted",
    area: "website",
    label: "Website changes waiting for review",
    description: "An employee submitted website changes for verification.",
    slots: [{ key: "reviewers", label: "Holders of the Website review module, apart from the submitter" }],
  },
  {
    key: "website.review.approved",
    area: "website",
    label: "Website changes approved",
    description: "A reviewer approved submitted changes; they can be published until the approval lapses.",
    slots: [{ key: "submitter", label: "Who submitted the changes", locked: true }],
  },
  {
    key: "website.review.rejected",
    area: "website",
    label: "Website changes rejected",
    description: "A reviewer rejected submitted changes, with a reason.",
    slots: [{ key: "submitter", label: "Who submitted the changes", locked: true }],
  },
  {
    key: "website.review.revoked",
    area: "website",
    label: "Website approval revoked",
    description: "A reviewer took back an approval before the changes were published.",
    slots: [{ key: "submitter", label: "Who submitted the changes", locked: true }],
  },
  {
    key: "website.review.lapsed",
    area: "website",
    label: "Website approval lapsed",
    description: "An approval expired after its days ran out, or no longer applies because the content changed after it was submitted.",
    slots: [{ key: "submitter", label: "Who submitted the changes", locked: true }],
  },
] as const satisfies readonly NotificationEventDef[];
