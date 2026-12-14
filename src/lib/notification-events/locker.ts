import type { NotificationEventDef } from "./types";

/** The Locker: reveals, emergency access, access changes and the renewal ladder. */
export const LOCKER_EVENTS = [
  {
    key: "locker.renewal.due",
    area: "locker",
    label: "Renewals and card expiries due",
    description: "The nightly reminder pass: each person gets one digest of the renewal rungs and card-expiry alerts that fall on them today, widening by how late each one is.",
    slots: [
      { key: "owner", label: "The asset's owner (and owners of subscriptions on an expiring card)" },
      { key: "backup", label: "The asset's backup, once a renewal is a rung late" },
      { key: "approver", label: "The asset's approver and executor, two rungs late" },
      { key: "management", label: "Holders of Locker Approvals: unowned or badly late assets, and critical ones with no renewal under way" },
    ],
  },
  {
    key: "locker.reveal.requested",
    area: "locker",
    label: "Restricted reveal waiting for approval",
    description: "Somebody asked to reveal a restricted login, which needs a second person's approval.",
    slots: [{ key: "approvers", label: "Who may approve the reveal" }],
  },
  {
    key: "locker.reveal.decided",
    area: "locker",
    label: "Restricted reveal approved or declined",
    description: "An approver decided somebody's request to reveal a restricted login.",
    slots: [{ key: "requester", label: "Who asked to reveal it", locked: true }],
  },
  {
    key: "locker.reveal.paused",
    area: "locker",
    label: "Reveals paused for one person",
    description: "Somebody reached the hourly reveal limit and their reveals were paused.",
    slots: [{ key: "accessHolders", label: "Holders of Locker Access" }],
  },
  {
    key: "locker.secret.revealed",
    area: "locker",
    label: "Login revealed",
    description: "A sensitive or restricted login was revealed, in an emergency, or outside working hours.",
    slots: [
      { key: "owner", label: "The login's owner, for anything above standard", locked: true },
      { key: "approvers", label: "Holders of Locker Approvals, for restricted and emergency reveals" },
      { key: "accessHolders", label: "Holders of Locker Access, for restricted, emergency and out-of-hours reveals" },
    ],
  },
  {
    key: "locker.credential.changed",
    area: "locker",
    label: "Who can reveal a login changed",
    description: "Somebody changed a login's level or the people who may reveal it.",
    slots: [{ key: "accessHolders", label: "Holders of Locker Access" }],
  },
  {
    key: "locker.breakglass.requested",
    area: "locker",
    label: "Emergency access requested",
    description: "Somebody asked for emergency access to named Locker items; a second person must approve.",
    slots: [
      { key: "approvers", label: "Holders of Locker Approvals" },
      { key: "accessHolders", label: "Holders of Locker Access" },
    ],
  },
  {
    key: "locker.breakglass.decided",
    area: "locker",
    label: "Emergency access approved or declined",
    description: "A second person approved or declined a request for emergency access.",
    slots: [
      { key: "starter", label: "Who asked for emergency access", locked: true },
      { key: "approvers", label: "Holders of Locker Approvals" },
      { key: "accessHolders", label: "Holders of Locker Access" },
      { key: "credentialHolders", label: "Holders of Locker Credentials" },
    ],
  },
  {
    key: "locker.access.changed",
    area: "locker",
    label: "Locker access changed",
    description: "Somebody's Locker modules were changed, directly or in an access review.",
    slots: [
      { key: "person", label: "Whose access changed", locked: true },
      { key: "accessHolders", label: "Up to five other holders of Locker Access" },
    ],
  },
  {
    key: "locker.review.reminded",
    area: "locker",
    label: "Reminder to confirm Locker access",
    description: "A reviewer asked somebody to confirm the Locker access recorded against them.",
    slots: [{ key: "person", label: "Who is asked to confirm" }],
  },
  {
    key: "locker.settings.changed",
    area: "locker",
    label: "Locker security settings changed",
    description: "Somebody changed the Locker's security settings, which decide how reveals work.",
    slots: [{ key: "accessHolders", label: "Other holders of Locker Access" }],
  },
] as const satisfies readonly NotificationEventDef[];
