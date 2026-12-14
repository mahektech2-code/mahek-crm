import type { NotificationEventDef } from "./types";

/** Price books, special prices and the below-the-book watch. */
export const PRICE_EVENTS = [
  {
    key: "prices.change.submitted",
    area: "prices",
    label: "Price change waiting for approval",
    description: "Somebody on the Price Desk sent a change to a price book for approval.",
    slots: [{ key: "desk", label: "The rest of the Price Desk" }],
  },
  {
    key: "prices.change.second_needed",
    area: "prices",
    label: "Price change needs a second approver",
    description: "A price change was approved once and needs one more approver before it goes live.",
    slots: [{ key: "desk", label: "The Price Desk, apart from the maker and the first approver" }],
  },
  {
    key: "prices.change.approved",
    area: "prices",
    label: "New prices approved",
    description: "A price change was fully approved and is live today or scheduled for a later date.",
    slots: [
      { key: "maker", label: "Who made the change" },
      { key: "salesManagers", label: "Sales managers of the shops on the book, when the approver asks for them" },
    ],
  },
  {
    key: "prices.change.sent_back",
    area: "prices",
    label: "Price change sent back",
    description: "An approver sent a price change back to its maker with a reason.",
    slots: [{ key: "maker", label: "Who made the change", locked: true }],
  },
  {
    key: "prices.special.requested",
    area: "prices",
    label: "Special price asked for",
    description: "Somebody asked for a shop to pay a different price for a product.",
    slots: [{ key: "deciders", label: "Managers and admins of the CRM or Accounts, and platform admins" }],
  },
  {
    key: "prices.special.decided",
    area: "prices",
    label: "Special price decided",
    description: "A special price that was asked for was approved, approved at a different rate, or refused.",
    slots: [{ key: "requester", label: "Who asked for it", locked: true }],
  },
  {
    key: "prices.special.ending",
    area: "prices",
    label: "Special price ending",
    description: "A special price ends within the reminder window; told once per special price.",
    slots: [
      { key: "desk", label: "The Price Desk" },
      { key: "requester", label: "Who asked for it" },
    ],
  },
  {
    key: "prices.watch.asked",
    area: "prices",
    label: "Asked why a line was billed below the book",
    description: "The Price Desk asked about one order line billed below its price book.",
    slots: [
      { key: "shopPeople", label: "The people who answer for the shop" },
      { key: "taker", label: "Who took the order line" },
    ],
  },
  {
    key: "prices.watch.sent_to_founder",
    area: "prices",
    label: "Below-the-book watch sent to the founder",
    description: "The Price Desk sent a shop, a product or a whole window of below-the-book billing to HQ.",
    slots: [{ key: "founders", label: "Holders of HQ" }],
  },
] as const satisfies readonly NotificationEventDef[];
