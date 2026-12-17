import type { NotificationEventDef } from "./types";

/** HRMS: requests raised, decisions made on them, and messages sent to employees. */
export const HRMS_EVENTS = [
  {
    key: "hrms.announcement.sent",
    area: "hrms",
    label: "HRMS announcement sent",
    description: "Somebody sent an announcement from HRMS, or one was restored from the bin.",
    slots: [{ key: "audience", label: "The people the sender picked", locked: true }],
  },
  {
    key: "hrms.leave.requested",
    area: "hrms",
    label: "Leave requested",
    description: "An employee applied for leave.",
    slots: [
      { key: "approvers", label: "Holders of the HRMS Approve leave power" },
      { key: "managers", label: "The employee's HRMS managers" },
    ],
  },
  {
    key: "hrms.leave.decided",
    area: "hrms",
    label: "Leave decided",
    description: "A leave request was approved or rejected, one at a time or in bulk.",
    slots: [{ key: "employee", label: "Who asked for the leave", locked: true }],
  },
  {
    key: "hrms.help.raised",
    area: "hrms",
    label: "Help request raised",
    description: "An employee raised a help request, from the Help screen or from the running-late button at check-in.",
    slots: [
      { key: "resolvers", label: "Holders of the HRMS Resolve help requests and grievances power" },
      { key: "managers", label: "The employee's HRMS managers" },
    ],
  },
  {
    key: "hrms.help.decided",
    area: "hrms",
    label: "Help request decided",
    description: "A help request was approved or declined.",
    slots: [{ key: "requester", label: "Who raised the request", locked: true }],
  },
  {
    key: "hrms.advance.requested",
    area: "hrms",
    label: "Salary advance requested",
    description: "An employee asked for a salary advance, from HRMS or the handset. HR verifies it first.",
    slots: [{ key: "hr", label: "Holders of the HRMS HR power" }],
  },
  {
    key: "hrms.advance.verified",
    area: "hrms",
    label: "Salary advance verified",
    description: "HR verified a salary advance request; it waits for management's approval.",
    slots: [{ key: "approvers", label: "Holders of the HRMS Prepare and approve salaries power" }],
  },
  {
    key: "hrms.advance.approved",
    area: "hrms",
    label: "Salary advance approved",
    description: "Management approved a salary advance; it waits for accounts to pay it.",
    slots: [{ key: "payers", label: "Holders of the HRMS Pay salaries power" }],
  },
  {
    key: "hrms.advance.decided",
    area: "hrms",
    label: "Salary advance moved on",
    description: "An employee's own salary advance request was verified, approved, paid or declined.",
    slots: [{ key: "employee", label: "Who asked for the advance", locked: true }],
  },
  {
    key: "hrms.grievance.raised",
    area: "hrms",
    label: "Grievance raised",
    description: "An employee raised a grievance.",
    slots: [
      { key: "resolvers", label: "Holders of the HRMS Resolve help requests and grievances power" },
      { key: "addressee", label: "The employee it is addressed to" },
    ],
  },
  {
    key: "hrms.grievance.solved",
    area: "hrms",
    label: "Grievance solved",
    description: "Somebody gave the solution to a grievance.",
    slots: [{ key: "raiser", label: "Who raised the grievance", locked: true }],
  },
  {
    key: "hrms.grievance.withdrawn",
    area: "hrms",
    label: "Grievance withdrawn",
    description: "The person who raised a grievance withdrew it before it was answered.",
    slots: [
      { key: "resolvers", label: "Holders of the HRMS Resolve help requests and grievances power" },
      { key: "addressee", label: "The employee it was addressed to" },
    ],
  },
  {
    key: "hrms.employee.self_edited",
    area: "hrms",
    label: "Employee changed their own details",
    description: "An employee edited their own details on a record the employee sheet still owns, so HR must copy the change into the sheet.",
    slots: [{ key: "hr", label: "Holders of the HRMS HR power" }],
  },
  {
    key: "hrms.salary.paid",
    area: "hrms",
    label: "Salary paid",
    description: "Approved salaries were marked paid and each employee's payslip is ready.",
    slots: [{ key: "employee", label: "Whose salary was paid", locked: true }],
  },
  {
    key: "hrms.workday.claim_raised",
    area: "hrms",
    label: "Working time claimed",
    description: "An employee said they were working through an automatic break or after an automatic punch-out.",
    slots: [
      { key: "managers", label: "The employee's HRMS managers" },
      { key: "attendanceEditors", label: "Holders of the HRMS Edit attendance power, when no manager is named" },
    ],
  },
  {
    key: "hrms.workday.claim_decided",
    area: "hrms",
    label: "Working time claim decided",
    description: "A manager or HR counted a claimed span as work, or kept it as a break.",
    slots: [{ key: "claimant", label: "Who made the claim", locked: true }],
  },
] as const satisfies readonly NotificationEventDef[];
