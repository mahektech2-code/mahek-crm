import type { NotificationEventDef } from "./types";

/** Orders as the Accounts desk decides them: approvals, holds, changes and deadlines. */
export const ORDER_EVENTS = [
  {
    key: "orders.to.new",
    area: "orders",
    label: "New order (TO) waiting for approval",
    description: "A temporary order has passed its checks and is waiting for Accounts to approve it.",
    slots: [{ key: "approvers", label: "Accounts approvers (managers and admins with Order approvals)" }],
  },
  {
    key: "orders.to.approved",
    area: "orders",
    label: "TO approved",
    description: "Accounts approved a temporary order and it became a numbered order.",
    slots: [{ key: "taker", label: "Who took the order", locked: true }],
  },
  {
    key: "orders.to.declined",
    area: "orders",
    label: "TO declined",
    description: "Accounts declined a temporary order, with a reason.",
    slots: [{ key: "taker", label: "Who took the order", locked: true }],
  },
  {
    key: "orders.to.sent_back",
    area: "orders",
    label: "TO sent back for correction",
    description: "Accounts sent a temporary order back to be corrected.",
    slots: [{ key: "taker", label: "Who took the order", locked: true }],
  },
  {
    key: "orders.to.on_hold",
    area: "orders",
    label: "TO on hold with Accounts",
    description: "Accounts put a temporary order on hold while they wait for something.",
    slots: [{ key: "taker", label: "Who took the order" }],
  },
  {
    key: "orders.order.approved",
    area: "orders",
    label: "Order approved",
    description: "Accounts approved an order taken on a call or on the handset.",
    slots: [{ key: "taker", label: "Who took the order", locked: true }],
  },
  {
    key: "orders.order.declined",
    area: "orders",
    label: "Order declined",
    description: "Accounts declined an order; the reason travels in the message.",
    slots: [{ key: "taker", label: "Who took the order", locked: true }],
  },
  {
    key: "orders.order.on_hold",
    area: "orders",
    label: "Order on hold with Accounts",
    description: "Accounts held a numbered order while they wait for something.",
    slots: [
      { key: "taker", label: "Who took the order" },
      { key: "salesManager", label: "The customer's sales manager" },
    ],
  },
  {
    key: "orders.change.requested",
    area: "orders",
    label: "Change requested on an approved order",
    description: "A salesman asked, from the handset, to change an order Accounts already approved.",
    slots: [{ key: "deciders", label: "Accounts managers and admins with Order changes" }],
  },
  {
    key: "orders.change.accepted",
    area: "orders",
    label: "Order change accepted",
    description: "Accounts accepted a change asked for on an approved order.",
    slots: [{ key: "requester", label: "Who asked for the change", locked: true }],
  },
  {
    key: "orders.change.declined",
    area: "orders",
    label: "Order change declined",
    description: "Accounts declined a change asked for on an approved order.",
    slots: [{ key: "requester", label: "Who asked for the change", locked: true }],
  },
  {
    key: "orders.sla.missed",
    area: "orders",
    label: "Accounts missed a deadline",
    description: "Something waiting for Accounts passed its working-hours deadline without a decision.",
    slots: [
      { key: "admins", label: "Admins (Admin Console or HQ)" },
      { key: "desk", label: "The Accounts desk for that kind of item" },
    ],
  },
  {
    key: "orders.sla.escalated",
    area: "orders",
    label: "Overdue Accounts item still undecided",
    description: "A missed deadline went another block of working hours without a decision.",
    slots: [{ key: "admins", label: "Admins (Admin Console or HQ)" }],
  },
  {
    key: "orders.sla.nudge",
    area: "orders",
    label: "HQ asks about an overdue item",
    description: "Somebody in HQ wrote a remark on an overdue Accounts item.",
    slots: [{ key: "desk", label: "The Accounts desk for that kind of item" }],
  },
] as const satisfies readonly NotificationEventDef[];
