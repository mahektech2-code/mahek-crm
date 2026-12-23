import type { NotificationEventDef } from "./types";

/** The platform itself: access, designations, HQ hand-ons, integrations running out, and feedback threads. */
export const PLATFORM_EVENTS = [
  {
    key: "platform.access.changed",
    area: "platform",
    label: "MahekOne access changed",
    description: "An administrator changed which apps, levels, powers or designation somebody holds.",
    slots: [{ key: "person", label: "Whose access changed", locked: true }],
  },
  {
    key: "platform.designation.changed",
    area: "platform",
    label: "ERP designation updated",
    description: "An ERP designation was edited, and the access of the people holding it moved with it.",
    slots: [{ key: "holders", label: "The people whose access moved with it", locked: true }],
  },
  {
    key: "platform.hq_item.handed_on",
    area: "platform",
    label: "HQ inbox item handed on",
    description: "Somebody handed an item in the HQ inbox to a colleague.",
    slots: [{ key: "colleague", label: "Who it was handed to" }],
  },
  {
    key: "platform.ai_assistant.unusual",
    area: "platform",
    label: "Unusual AI assistant use",
    description:
      "Somebody's Claude or ChatGPT connection read far more than usual, was refused again and again, opened customer after customer, or came from many places. Told once a day per person and kind.",
    slots: [{ key: "admins", label: "Platform admins" }],
  },
  {
    key: "platform.ola_key.exhausted",
    area: "platform",
    label: "Ola Maps key ran out",
    description: "Ola refused a maps key for quota, and the maps moved to the next key or have none left.",
    slots: [{ key: "admins", label: "Platform admins and Admin Console holders" }],
  },
  {
    key: "platform.wati_quota.crossed",
    area: "platform",
    label: "WhatsApp quota threshold crossed",
    description: "This month's Wati API calls crossed one of the alert percentages; told once a month for each.",
    slots: [{ key: "admins", label: "Platform admins" }],
  },
  {
    key: "platform.feedback.submitted",
    area: "platform",
    label: "Feedback submitted",
    description: "Somebody reported a bug or sent feedback.",
    slots: [
      { key: "triagers", label: "Platform admins, when nobody holds the report" },
      { key: "holder", label: "Who is holding the report" },
    ],
  },
  {
    key: "platform.feedback.same_problem",
    area: "platform",
    label: "Same problem reported again",
    description: "Somebody said an existing report is their problem too.",
    slots: [
      { key: "triagers", label: "Platform admins, when nobody holds the report" },
      { key: "holder", label: "Who is holding the report" },
    ],
  },
  {
    key: "platform.feedback.reporter_replied",
    area: "platform",
    label: "Reporter replied on feedback",
    description: "Somebody who reported a problem replied on its thread.",
    slots: [
      { key: "triagers", label: "Platform admins, when nobody holds the report" },
      { key: "holder", label: "Who is holding the report" },
    ],
  },
  {
    key: "platform.feedback.fix_checked",
    area: "platform",
    label: "Reporter checked a fix",
    description: "The reporter confirmed a fix works, or said it is still happening and reopened it.",
    slots: [
      { key: "triagers", label: "Platform admins, when nobody holds the report" },
      { key: "holder", label: "Who held or handled the report" },
    ],
  },
  {
    key: "platform.feedback.assigned",
    area: "platform",
    label: "Feedback report handed over",
    description: "A triager handed a report to somebody else to hold.",
    slots: [{ key: "holder", label: "Who was handed the report", locked: true }],
  },
  {
    key: "platform.feedback.team_note",
    area: "platform",
    label: "Team note on a report",
    description: "Somebody wrote an internal note on a feedback report.",
    slots: [{ key: "holder", label: "Who is holding the report" }],
  },
  {
    key: "platform.feedback.status_changed",
    area: "platform",
    label: "Feedback status changed",
    description: "A triager moved a report to a new status, done included.",
    slots: [{ key: "reporters", label: "Everybody who reported it", locked: true }],
  },
  {
    key: "platform.feedback.team_replied",
    area: "platform",
    label: "Team replied on feedback",
    description: "Somebody on the team replied on a report's thread.",
    slots: [{ key: "reporters", label: "Everybody who reported it" }],
  },
  {
    key: "platform.feedback.merged",
    area: "platform",
    label: "Report merged into another",
    description: "A report was marked the same problem as another and joined its thread.",
    slots: [{ key: "reporters", label: "Who reported the merged report" }],
  },
  {
    key: "platform.feedback.fix_live",
    area: "platform",
    label: "Fix for a report is live",
    description: "The update that fixes a report went live, and the reporters are asked to check it.",
    slots: [{ key: "reporters", label: "Everybody who reported it" }],
  },
  {
    key: "platform.error.needs_admin",
    area: "platform",
    label: "An error needs an administrator",
    description:
      "A recorded error is not a code bug an AI can fix: an outside service refused (a key, a credit balance, a quota), the server or database is under strain, or a cached figure needs rebuilding. Told once a day while it lasts.",
    slots: [{ key: "admins", label: "Platform admins" }],
  },
  {
    key: "platform.error.fix_ready",
    area: "platform",
    label: "Claude's fix for an error is ready",
    description: "Claude wrote a fix for a recorded error and its pull request is waiting for a person to review and merge it.",
    slots: [{ key: "admins", label: "Platform admins" }],
  },
  {
    key: "platform.error.came_back",
    area: "platform",
    label: "An error came back after its fix",
    description:
      "A fix went live and the same error happened again on a build that carries it. Claude is asked again up to the attempts setting; past it, a person decides.",
    slots: [{ key: "admins", label: "Platform admins" }],
  },
] as const satisfies readonly NotificationEventDef[];
