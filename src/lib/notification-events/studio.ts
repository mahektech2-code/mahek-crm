import type { NotificationEventDef } from "./types";

/** Studio designs, and the WhatsApp inbox the Studio sends from. */
export const STUDIO_EVENTS = [
  {
    key: "studio.design.published",
    area: "studio",
    label: "Design approved or new version published",
    description: "A design draft was approved into the library, or a new version of a design was published.",
    slots: [{ key: "designer", label: "Who made the design", locked: true }],
  },
  {
    key: "studio.design.sent_back",
    area: "studio",
    label: "Design sent back for a change",
    description: "An approver sent a design draft back to its maker with a note.",
    slots: [{ key: "designer", label: "Who made the design", locked: true }],
  },
  {
    key: "studio.design.archived",
    area: "studio",
    label: "Design archived",
    description: "A design was taken out of the library for new posters.",
    slots: [{ key: "designer", label: "Who made the design" }],
  },
  {
    key: "studio.design.restored",
    area: "studio",
    label: "Design restored",
    description: "An archived design was put back in the library.",
    slots: [{ key: "designer", label: "Who made the design" }],
  },
  {
    key: "studio.whatsapp.replied",
    area: "studio",
    label: "WhatsApp reply received",
    description: "Somebody replied on WhatsApp to a number the Studio wrote to; one unread alert per person per chat.",
    slots: [
      { key: "seat", label: "Whoever the account holding the number is with" },
      { key: "lastSender", label: "For a number on no record, whoever last wrote to it" },
    ],
  },
  {
    key: "studio.whatsapp.stopped",
    area: "studio",
    label: "WhatsApp contact asked to stop",
    description: "A customer replied asking us to stop, and was put on WhatsApp DND.",
    slots: [{ key: "seat", label: "Whoever the account is with" }],
  },
] as const satisfies readonly NotificationEventDef[];
