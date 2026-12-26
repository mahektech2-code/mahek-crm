import type { NotificationEventDef } from "./types";

/** Customers in the CRM: who holds them, their status, and what a call hands on. */
export const CUSTOMER_EVENTS = [
  {
    key: "customers.customer.created",
    area: "customers",
    label: "New customer added",
    description: "Somebody opened a new customer in Accounts and put people in its seats.",
    slots: [
      { key: "sales", label: "The customer's salesperson" },
      { key: "backOffice", label: "The customer's back office" },
      { key: "salesManager", label: "The customer's sales manager" },
    ],
  },
  {
    key: "customers.lead.converted_in_accounts",
    area: "customers",
    label: "Lead converted directly in Accounts",
    description: "Accounts made a lead a customer without it climbing the funnel, with a reason.",
    slots: [
      { key: "sales", label: "The customer's salesperson" },
      { key: "previousOwner", label: "Who owned the lead" },
      { key: "backOffice", label: "The customer's back office" },
      { key: "salesManager", label: "The customer's sales manager" },
    ],
  },
  {
    key: "customers.third_party.created",
    area: "customers",
    label: "Third-party customer added",
    description: "Somebody added a third-party customer billed through a parent customer.",
    slots: [
      { key: "owner", label: "Who owns the new customer" },
      { key: "parentSales", label: "The parent customer's salesperson" },
    ],
  },
  {
    key: "customers.classification.requested",
    area: "customers",
    label: "Classification or distributor change asked from a handset",
    description:
      "A salesman asked, in the field app, to change an existing shop's Direct/Third-party type or its distributor. It is not applied; Accounts decide.",
    slots: [{ key: "accounts", label: "Every active Accounts manager" }],
  },
  {
    key: "customers.deactivation.requested",
    area: "customers",
    label: "Customer deactivation requested",
    description: "Somebody asked for one or more customers to be deactivated; their manager or an admin decides.",
    slots: [{ key: "managers", label: "The requester's manager (and platform admins where they cannot decide)" }],
  },
  {
    key: "customers.do_not_contact.requested",
    area: "customers",
    label: "Do not contact requested",
    description: "A call recorded that the customer asked never to be called again; the caller's manager or an admin decides.",
    slots: [{ key: "managers", label: "The caller's manager (and platform admins where they cannot decide)" }],
  },
  {
    key: "customers.status_request.raised",
    area: "customers",
    label: "Customer Lost / Dead request raised",
    description: "A Lost, Dead or bring-back-from-Lost request was raised; the team's Sales Manager (Lost) or an Admin (Dead) decides.",
    slots: [{ key: "deciders", label: "Who can decide it: the team's Sales Manager and Admins (Admins only for Dead)" }],
  },
  {
    key: "customers.status_request.decided",
    area: "customers",
    label: "Customer Lost / Dead request decided",
    description: "A Lost, Dead or bring-back request was approved or rejected.",
    slots: [
      { key: "requester", label: "Whoever asked" },
      { key: "salesman", label: "The account's salesman" },
    ],
  },
  {
    key: "customers.reactivation.requested",
    area: "customers",
    label: "Customer reactivation requested",
    description: "Somebody asked for deactivated customers to be brought back; a manager decides.",
    slots: [{ key: "managers", label: "The customer's sales manager (else platform admins)" }],
  },
  {
    key: "customers.complaint.overdue",
    area: "customers",
    label: "Complaint past its SLA",
    description: "The nightly run found a complaint past its resolution deadline and escalated it.",
    slots: [{ key: "managers", label: "The customer's sales manager (else platform admins)" }],
  },
  {
    key: "customers.relationship.handed_over",
    area: "customers",
    label: "Accounts handed over",
    description: "Somebody handed one or more accounts to a new relationship holder.",
    slots: [
      { key: "newHolder", label: "Who takes the accounts" },
      { key: "previousHolders", label: "Who held them before" },
    ],
  },
  {
    key: "customers.sales_manager.changed",
    area: "customers",
    label: "Sales manager changed on accounts",
    description: "Somebody moved accounts to a different sales manager.",
    slots: [
      { key: "newManager", label: "The new sales manager" },
      { key: "previousManagers", label: "The sales managers they moved from" },
    ],
  },
  {
    key: "customers.account_manager.changed",
    area: "customers",
    label: "Salesperson or back office changed on accounts",
    description: "Somebody moved accounts' sales or back-office seat to other people.",
    slots: [
      { key: "gained", label: "Who gains accounts" },
      { key: "lost", label: "Who loses accounts" },
    ],
  },
  {
    key: "customers.call.handed_on",
    area: "customers",
    label: "A call handed work on",
    description: "A saved call routed part of what it owes to somebody other than the caller.",
    slots: [{ key: "assignees", label: "Who the call handed something to" }],
  },
  {
    key: "customers.call.opportunity",
    area: "customers",
    label: "A call turned up an opportunity",
    description: "A saved call recorded a possible sale on the customer's account.",
    slots: [{ key: "accountOwner", label: "Whose account it is" }],
  },
] as const satisfies readonly NotificationEventDef[];
