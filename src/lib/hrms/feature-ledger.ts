/* ---------------------------------------------------------------------------
 * THE HRMS FEATURE LEDGER — what the first build could do, and where each
 * thing is now.
 *
 * The HRMS was restructured from 41 screens copied one AppSheet view at a
 * time into 14 screens with tabs, its AppSheet wording rewritten, and its
 * copies of things MahekOne already had handed to the shared feature. The
 * client's one condition was that NOTHING is lost in doing it: no feature, no
 * function, no rule. This file is how that is kept rather than hoped for.
 *
 * `BASELINE` is every server handler of every screen as the first build had
 * them, captured from the modules themselves on 2026-10-04 — 169 actions, bulk
 * actions, forms, form loaders and header tools. It is frozen: nothing edits it.
 *
 * `MOVED` says where an entry went, when it is not where it was:
 *   - `at`      — another screen module's handler that does the same job;
 *   - `shared`  — a MahekOne feature outside the HRMS that does it, named by a
 *                 file and a line that must appear in it;
 *   - `retired` — dead code or an exact copy, with the reason. Never a
 *                 working feature somebody used.
 *
 * `FEATURES` is everything that is not a handler — a check-in rule, a PDF, a
 * calendar, a nightly job, a badge — each pinned by a file and a marker line.
 *
 * `feature-ledger.test.ts` fails the build when a baseline handler is neither
 * where it was nor accounted for here, when a destination does not exist, when
 * a feature's marker has disappeared from its file, and when a NEW handler
 * appears that nobody recorded. So "we lost a feature in the restructure" is a
 * red build, not a phone call.
 *
 * PURE: data only.
 * ------------------------------------------------------------------------- */

export type HandlerKind = "actions" | "bulk" | "forms" | "formLoaders" | "tools";

export type ModuleHandlers = Partial<Record<HandlerKind, string[]>>;

/** Every handler, by the screen key whose module held it, before the restructure. Frozen. */
export const BASELINE: Record<string, ModuleHandlers> = {
  attendance: { actions: ["checkOutLate", "officerOut", "setIn", "remark", "editHelp", "delete"], forms: ["mark"], tools: ["import", "importConfirm"] },
  pendingOut: { actions: ["checkOutLate", "officerOut", "setIn", "remark", "editHelp", "delete"] },
  absentees: {},
  attChart: {},
  leave: { actions: ["approve", "reject", "remark", "delete"], forms: ["apply", "edit"], formLoaders: ["edit"] },
  approvals: { actions: ["approve", "reject", "remark", "delete"], bulk: ["approveBulk", "rejectBulk"], forms: ["apply", "edit"], formLoaders: ["edit"] },
  leaveCal: { actions: ["approve", "reject", "remark", "delete"], forms: ["apply", "edit"], formLoaders: ["edit"] },
  leaveSetup: { actions: ["editCredit", "deleteCredit"], forms: ["credit"], tools: ["runCredits"] },
  holidays: { actions: ["edit", "delete"], forms: ["add"], tools: ["import", "importConfirm"] },
  overtime: { actions: ["edit", "delete"], forms: ["add"] },
  monthly: { actions: ["editRemark", "deleteRemark"] },
  payroll: { actions: ["approve", "pay", "remark", "regenerate", "delete"], bulk: ["approve", "pay"], forms: ["new", "edit"], formLoaders: ["edit"] },
  advances: { actions: ["delete"], forms: ["new", "edit"], formLoaders: ["edit"] },
  expenses: { actions: ["verify", "unverify", "delete"], bulk: ["verify"], forms: ["new", "edit"], formLoaders: ["edit"] },
  checklist: { actions: ["done", "notDone", "na", "remark", "delete"], bulk: ["clDone"], tools: ["takeTask", "eod"] },
  todos: { actions: ["done", "notDone", "verify", "pending", "remark", "delete"], forms: ["assign"] },
  buddy: { actions: ["accept", "done", "delete"], forms: ["share"] },
  templates: { actions: ["delete"], forms: ["template"], formLoaders: ["edit"], tools: ["takeTask", "takeMonthly", "eod"] },
  kpi: { actions: ["delete"], forms: ["kpi"], formLoaders: ["edit"] },
  salesPerf: {},
  staffPerf: {},
  eom: {},
  points: { actions: ["review", "regenerate"] },
  customers: { actions: ["takeFollowUp", "requestDeactivation", "withdrawRequest", "acceptDeactivation", "rejectDeactivation", "makeActive"], forms: ["edit"], formLoaders: ["edit"] },
  calling: { actions: ["logCall", "delete"] },
  activity: { actions: ["delete"], forms: ["activity"], formLoaders: ["edit"] },
  journey: { actions: ["delete"], forms: ["journey"], formLoaders: ["edit"] },
  employees: { actions: ["deactivate", "activate", "photo", "delete"], bulk: ["empActivate", "empDeactivate"], forms: ["new", "edit", "editSelf"], formLoaders: ["edit", "editSelf"], tools: ["pullSheet"] },
  idCards: { actions: ["upload", "remove"] },
  offices: { actions: ["delete"], forms: ["new", "edit"], formLoaders: ["edit"] },
  timings: { actions: ["addMore", "quickEdit", "delete"], forms: ["new"] },
  assetStock: { actions: ["delete"], forms: ["new", "edit"], formLoaders: ["edit"] },
  assignments: { actions: ["restore", "delete"], forms: ["new"] },
  help: { actions: ["approve", "remark", "delete"], forms: ["new"] },
  grievances: { actions: ["solve", "feedback", "delete"], forms: ["new", "edit"], formLoaders: ["edit"] },
  documents: { actions: ["delete"], forms: ["new"] },
  notifications: { actions: ["seen", "edit", "delete"], forms: ["new"] },
  refLists: { actions: ["add", "remove"] },
};

/** `"<screen>.<kind>.<id>"` — one handler of one screen module. */
export type HandlerRef = `${string}.${HandlerKind}.${string}`;

export type Destination =
  | { at: HandlerRef; note?: string }
  | { shared: string; file: string; marker: string }
  | { retired: string };

/**
 * Where a baseline handler went, when it is not exactly where it was. A
 * handler with no entry here must still exist under the same screen, kind and
 * id — the test checks it.
 */
/* The screens taken out of the HRMS (Nov 2026), whose server code was then
   deleted. Their tables and rows stay; every handler they had is retired here
   with the reason, so the baseline still accounts for it. */
const RETIRED_SCREENS: Record<string, string> = {
  templates: "Task templates were taken out of the HRMS with the rest of Tasks; the Tasks app does routines now",
  checklist: "The daily checklist was taken out of the HRMS with the rest of Tasks; the Tasks app does it now",
  todos: "To-dos were taken out of the HRMS with the rest of Tasks; the Tasks app does them now",
  buddy: "Buddy tasks were taken out of the HRMS with the rest of Tasks; the Tasks app does them now",
  kpi: "Daily sales entries were taken out of the HRMS; the field app and the CRM record the work now",
  salesPerf: "The daily sales score was taken out of the HRMS with the daily sales entries",
  customers: "The HRMS Sales desk was taken out; customers are worked in the CRM and the field app",
  calling: "The HRMS Sales desk was taken out; calling is the CRM's Call Log",
  activity: "The HRMS Sales desk was taken out; field activity is recorded on the field app",
  journey: "The HRMS Sales desk was taken out; journeys are planned on the Sales Dashboard",
};

const KINDS_IN_LEDGER = ["actions", "bulk", "forms", "formLoaders", "tools"] as const;

export const MOVED: Partial<Record<HandlerRef, Destination>> = Object.fromEntries(
  Object.entries(RETIRED_SCREENS).flatMap(([key, why]) =>
    KINDS_IN_LEDGER.flatMap((kind) => (BASELINE[key]?.[kind] ?? []).map((id) => [`${key}.${kind}.${id}`, { retired: why }] as const)),
  ),
);

/**
 * Handlers that did not exist before the restructure. Recorded so a new door
 * is a decision somebody wrote down, and so the test can tell an addition from
 * a typo in a move.
 */
export const ADDED: Partial<Record<HandlerRef, string>> = {
  /* Grace time (Dec 2026): counted with the worked time when a day is judged; the punches are never edited. */
  "attendance.actions.grace": "Someone who edits attendance allows extra time on a day, with a reason and a note",
  "attendance.actions.removeGrace": "Takes the grace off a day; the old entry is kept",
  "attendance.bulk.grace": "The same grace on every ticked day that can take it",
  "pendingOut.actions.grace": "The register's handler, shared; an open day refuses grace until it is checked out",
  "pendingOut.actions.removeGrace": "The register's handler, shared",
  /* Exits and full and final (Dec 2026): HR records, clears and prepares; accounts pays and settles. */
  "exits.forms.new": "HR records a leaver: why, the notice date and the last working day",
  "exits.actions.clear": "HR ticks the clearance list; company things clear from the asset register",
  "exits.actions.statement": "HR prepares the full and final; notice recovery and training cost are shown, never deducted",
  "exits.actions.settle": "Accounts pays the settlement (never whoever prepared it) and the employment ends",
  "exits.actions.cancel": "HR cancels an exit with the reason; they stay on",
  /* Salary advance requests (Dec 2026): asked by the person, then HR, management and accounts, each a different person. */
  "advanceRequests.forms.new": "Anybody asks for their own salary advance, checked against the limit by service",
  "advanceRequests.actions.verify": "HR verifies an advance request (never their own)",
  "advanceRequests.actions.approve": "Management approves a verified advance (never their own, never one they verified)",
  "advanceRequests.actions.pay": "Accounts marks an approved advance paid, writing the advance salaries recover",
  "advanceRequests.actions.decline": "The desk a request waits on declines it, with the reason the person is told",
  "advanceRequests.actions.withdraw": "The person withdraws their own request before it is approved",
  /* The canvas's advances desk and exit screen (Dec 2026, 0426). */
  "advanceRequests.actions.sendBack": "The desk a request waits on sends it back one desk — to the person, to HR or to management — with what to change",
  "advanceRequests.actions.emi": "Management changes or pauses a person's advance EMI from a salary month, with the reason",
  "advanceRequests.forms.importOld": "Whoever gives advances imports old balances from the paper register, all or nothing, once a person",
  "exits.actions.damage": "HR decides damage on a statement: deduct with a signed authorisation, waive, or claim insurance",
  "exits.actions.approve": "Management approves the statement between HR and accounts (never whoever prepared it)",
  "exits.actions.sendBack": "Management sends a statement back to HR with what to change",
  "exits.actions.payEarlier": "Management brings the settlement's pay date forward, with the reason",
  "exits.actions.received": "Accounts records money in on a leaver's written undertaking; it counts against the advance first",
  "exits.actions.signOff": "HR switches off a leaver's sign-in before the money moves",
  "exits.actions.letter": "HR records the experience letter, never held back for money owed",
  "exits.actions.acknowledge": "HR records the leaver's signed acknowledgement after payment",
  /* Payroll runs as cycles (Dec 2026): calculated, checked by accounts and approved by management — three different people. */
  "payrollRuns.actions.calculate": "Payroll locks a cycle's month of attendance and works out every salary in it at once, holding back who cannot be paid",
  "payrollRuns.actions.check": "Accounts checks a run, clearing its review flags (never whoever calculated it)",
  "payrollRuns.actions.approve": "Management approves a checked run (neither its maker nor its checker); its salaries are approved with it",
  "payrollRuns.actions.sendBack": "The checker or approver sends a run back to its maker, with the reason",
  "payrollRuns.actions.reopen": "Payroll reopens an approved, unpaid run with a reason that is logged on it",
  "payrollRuns.actions.pay": "Accounts pays an approved run with one UTR; payslips go out and settled expense claims close",
  "payrollRuns.actions.setCycle": "Payroll moves a person to another pay cycle, or back to the rule, with the reason",
  /* The workday clock (Nov 2026): a manager decides "I was working away from the screen". */
  "workdayClaims.actions.approve": "A manager counts an automatic break as work",
  "workdayClaims.actions.decline": "A manager keeps an automatic break as a break, with a reason",
  /* Team today's "To review" (Nov 2026): a punch-in from outside the office is turned down with a reason. */
  "help.actions.decline": "Whoever resolves help turns a request down, with the reason they are told",
  /* Changed where it is listed (Nov 2026): the person a record belongs to corrects or takes it back from its own row. */
  "workdayClaims.actions.editClaim": "The claimant corrects what they said they were doing, while the claim is pending",
  "workdayClaims.actions.withdraw": "The claimant withdraws a pending claim; the time stays a break",
  "assignments.actions.edit": "HR changes an assignment's quantity, date and responsibility (never below what came back)",
  "help.actions.edit": "Whoever asked edits a pending help request's times and details",
  "grievances.actions.withdraw": "Whoever raised a grievance withdraws it while it is pending; it is kept, marked Withdrawn",
  "documents.actions.edit": "Whoever manages documents edits a title, description and audience; leaving the handsets tombstones it",
  /* The attendance register (Dec 2026, the redesign canvas): the monthly lock and the day off worked. */
  "register.actions.lock": "HR or payroll locks a finished month once nothing is left to settle; nothing in it changes after",
  "register.actions.unlock": "An HRMS administrator reopens a locked month, with the reason kept",
  "register.actions.decideOffDay": "A manager or HR decides a day off somebody worked: comp-off, extra-day pay, or neither",
  /* Statutory rates by version (Dec 2026): Admin drafts, HR reviews, the Owner approves, from the first of a month no approved payroll has reached. */
  "statutory.forms.new": "An Admin drafts a change to PF, ESIC, professional tax or the February divisor, with the reason and the month it starts",
  "statutory.forms.edit": "The drafter changes their own draft before it goes to HR",
  "statutory.formLoaders.edit": "The edit form opens with the draft's own values, only for its drafter while it is a draft",
  "statutory.actions.submit": "The drafter sends a draft to HR for review",
  "statutory.actions.withdraw": "The drafter withdraws a draft, or one still with HR, with the reason",
  "statutory.actions.review": "HR reviews a change against the notification and sends it to the Owner (never the drafter)",
  "statutory.actions.sendBack": "HR or the Owner sends a change back to its drafter with what to fix",
  "statutory.actions.approve": "The Owner approves a reviewed change (neither its drafter nor its reviewer); payroll from its date is worked on it",
  "salaryStructure.forms.edit": "An Admin sets a person's Basic and whether PF and ESIC apply, from the first of a month, with the reason; each is kept as history",
  "salaryStructure.formLoaders.edit": "The structure form opens with what is in force today, only for an Admin",
  "resignations.actions.accept": "HR accepts an employee's resignation, setting the real last day and notice, which opens their exit",
  "resignations.actions.decline": "HR declines a resignation with the reason the person reads",
  "exitQuestions.actions.answer": "HR answers a leaver's question about their statement in writing",
  /* The discretionary Diwali bonus (Dec 2026): HR builds and management selects, the Owner approves, accounts pays. */
  "bonusCycles.forms.new": "HR opens a Diwali bonus for a festival year, listing everyone the scheme can include on Diwali's date",
  "bonusCycles.actions.recalculate": "HR works a draft list out again from today's attendance; selections and overrides stay",
  "bonusCycles.actions.submit": "HR sends the selected list for approval; it is fixed once it is with the Owner",
  "bonusCycles.actions.approve": "The Owner approves a bonus cycle (never whoever prepared it)",
  "bonusCycles.actions.sendBack": "The Owner sends a bonus cycle back to HR with what to change",
  "bonusCycles.actions.pay": "Accounts pays an approved cycle with one reference (never whoever approved it)",
  "bonusAwards.actions.select": "Management selects a person for the Diwali bonus",
  "bonusAwards.actions.unselect": "Management takes a person off the Diwali bonus list",
  "bonusAwards.actions.override": "HR sets a person's attendance factor, with the reason it is not what attendance gave",
  "bonusAwards.bulk.select": "Management selects several people for the Diwali bonus at once",
  "bonusAwards.bulk.unselect": "Management takes several people off the Diwali bonus list at once",
  /* Sales from the field app (Dec 2026): the Salesman App's own figures, imported and never recomputed. */
  "salesImports.actions.verify": "HR verifies a salesman's month of kilometres imported from the field app (never their own)",
  "salesImports.tools.import": "HR imports a month's final scores and kilometres from the field app; running it again adds nothing twice",
  /* Scorecards (Dec 2026): the PRD's weights, evidence for every part, and an appeal. */
  "scorecards.tools.build": "HR builds a month's draft scorecards from attendance, the Tasks app and the field app's imported figures; a published card is never touched",
  "scorecards.actions.enter": "HR enters an accuracy or production result with the evidence it rests on (never their own)",
  "scorecards.actions.exclude": "HR leaves a task out of a person's tasks score because the delay was not theirs, with the reason",
  "scorecards.actions.publish": "HR publishes a scorecard so the person can read it and appeal it (never their own)",
  "scorecardAppeals.actions.uphold": "HR upholds an appeal, correcting that part's figure and keeping the original beside it",
  "scorecardAppeals.actions.reject": "HR answers an appeal that the figure stands, with the reason the person reads",
  "statutory.actions.reject": "The Owner rejects a reviewed change with the reason; it never applies",
};

/**
 * Everything that is not a handler: rules, views, documents, jobs and the
 * furniture around them. Each is pinned by a file and a line that must stay in
 * it, so deleting the code that does it fails the build.
 */
export type Feature = { what: string; file: string; marker: string };

/**
 * TAKEN OUT AT THE CLIENT'S REQUEST (Nov 2026), when the HRMS was simplified
 * to three roles. No screen draws these and `hrmsContext` opens none of their
 * keys, so nothing can act on them; their server modules and their data are
 * kept, because deleting a year of checklists and calls is not undoable.
 * Their handlers stay in `BASELINE` and still exist, unreachable.
 */
export const REMOVED: Record<string, string> = {
  checkInScreen: "Checking in and out — moved to the MahekOne launcher (see launcherCheckIn)",
  checklist: "Tasks: checklists, to-dos, buddy tasks and templates",
  myTasks: "My tasks inside the HRMS; HRMS tasks are seen in the Tasks app",
  customers: "The Sales desk: customers, calling, sales activity and the journey planner",
  kpi: "Daily sales entries and the daily sales score",
};

export const FEATURES: Record<string, Feature> = {
  /* ------------------------------------------------------------- check-in */
  checkIn: { what: "Geo-fenced check-in with an optional photo; HR and admin get the wider range", file: "src/lib/actions/hrms-checkin.ts", marker: "export async function hrmsCheckIn" },
  checkInQr: { what: "QR-code check-in against the office's code, behind its setting", file: "src/lib/actions/hrms-checkin.ts", marker: "hrms.attendance.qrEnabled" },
  checkOut: { what: "Check-out, geo-fenced unless the day was a QR check-in", file: "src/lib/actions/hrms-checkin.ts", marker: "export async function hrmsCheckOut" },
  lateHelp: { what: "A refused late check-in can raise “I am late today” on the spot", file: "src/lib/actions/hrms-checkin.ts", marker: "export async function hrmsRaiseLateHelp" },
  checkInRules: { what: "The check-in refusal: only already (location and lateness are recorded, never a gate)", file: "src/lib/hrms/engines/attendance.ts", marker: "export function decideCheckIn" },
  dayFigures: { what: "Worked time, late, percentage of target, full or half day", file: "src/lib/hrms/engines/attendance.ts", marker: "export function dayFigures" },
  homeCard: { what: "The check-in panel: timing, office, worked-so-far bar, late and day result — on the launcher now", file: "src/components/checkin/check-in-panel.tsx", marker: "export function CheckInPanel" },
  launcherCheckIn: { what: "Checking in moved to the MahekOne launcher: a strip, and a dialog that opens once a day", file: "src/components/checkin/launcher-check-in.tsx", marker: "export function LauncherCheckIn" },
  homeCheckIn: { what: "HRMS Home draws the launcher's check-in strip and dialog, for staff whose only app is HRMS", file: "src/app/hrms/page.tsx", marker: "<LauncherCheckIn" },
  homeWaiting: { what: "Home by role: the HR desk — what is waiting on you (the inbox's own rows), check-outs and staff to mark, today by location, joining this week", file: "src/app/hrms/page.tsx", marker: "watch.push" },
  inbox: { what: "The Approvals inbox: every decision waiting on you, from every screen, oldest first, late past the configured wait", file: "src/lib/hrms/services/inbox.ts", marker: "export async function inboxFor" },
  roles: { what: "Three roles — associate, manager, HR team — open the tabs that are theirs", file: "src/lib/hrms/registry.ts", marker: "export function gateOpen" },
  managerLeave: { what: "A manager decides their own team's leave, checked on the server", file: "src/lib/hrms/access.ts", marker: "export function decidesLeaveFor" },
  managerHelpExpenses: { what: "A manager approves their team's help requests and verifies their team's expenses, never their own", file: "src/lib/hrms/access.ts", marker: "export function managesFor" },
  officeQrPrint: { what: "A printable QR code per office", file: "src/app/hrms/offices/[id]/qr/page.tsx", marker: "qrSvgPath" },
  qrEncoder: { what: "The in-house QR encoder", file: "src/lib/hrms/qr.ts", marker: "export function encodeQr" },

  /* ---------------------------------------------------------- leave & pay */
  leaveRules: { what: "Leave clash, end-before-start and same-month checks", file: "src/lib/hrms/engines/leave.ts", marker: "export function checkRequest" },
  leaveBalances: { what: "Paid leave from the month's credits, unpaid from the yearly maximum", file: "src/lib/hrms/engines/leave.ts", marker: "export function balances" },
  monthlyCredit: { what: "Monthly paid-leave credit, nightly and from Run now", file: "src/lib/hrms/jobs.ts", marker: "export async function runMonthlyLeaveCredit" },
  monthlyCreditCron: { what: "The nightly job that runs the leave credit", file: "src/lib/jobs.ts", marker: "hrms-leave-credit" },
  leaveNotify: { what: "Approvers are told of a request; the person is told of the decision", file: "src/lib/hrms/screens/leave.ts", marker: "tellApprovers" },
  payrollFormula: { what: "Salary from attendance, leave and holidays: PF, ESIC, PT slabs, late-mark deduction, advance recovery", file: "src/lib/hrms/engines/payroll.ts", marker: "export function computeSalary" },
  salaryBlock: { what: "A salary is refused while a check-out is pending or days are unaccounted for", file: "src/lib/hrms/engines/payroll.ts", marker: "export function salaryBlock" },
  payslipPdf: { what: "The payslip PDF, drawn from the frozen figures", file: "src/app/api/hrms/payslip/[id]/route.ts", marker: "export async function GET" },
  attendanceChanged: { what: "A salary approved before attendance changed says so", file: "src/lib/hrms/screens/pay.ts", marker: "Attendance changed since" },
  advanceRecovery: { what: "Advance outstanding derived from salaries, oldest advance recovered first", file: "src/lib/hrms/screens/pay.ts", marker: "recoveredByAdvance" },
  expenseBalances: { what: "Verified claims less verified payments, by month and in all", file: "src/lib/hrms/screens/pay.ts", marker: "expenseBalances" },


  /* ---------------------------------------------------------- performance */
  staffMonth: { what: "Monthly staff performance: hours and punctuality, and the field-work score where daily sales entries exist", file: "src/lib/hrms/engines/performance.ts", marker: "export function staffMonth" },
  points: { what: "Period performance points by kind of job", file: "src/lib/hrms/engines/performance.ts", marker: "export function performancePoints" },
  employeeOfMonth: { what: "Employee of the month at the configured mark", file: "src/lib/hrms/engines/performance.ts", marker: "export const isEmployeeOfMonth" },
  reviewPdf: { what: "The period review PDF", file: "src/app/api/hrms/performance-report/route.ts", marker: "export async function GET" },


  /* --------------------------------------------------------------- people */
  orgChart: { what: "The org chart: chart and list views, set and clear a manager, loop refusal", file: "src/lib/actions/org.ts", marker: "export async function setManager" },
  sheetSync: { what: "The employee master mirrored from the sheet, HRMS-owned rows kept", file: "src/lib/services/employee-sync-service.ts", marker: "HRMS_OWNED" },
  powers: { what: "The 22 HRMS powers, granted on the Access screen", file: "src/lib/hrms/powers.ts", marker: "export const HRMS_POWERS" },
  scope: { what: "Mine, my team and everyone", file: "src/lib/hrms/access.ts", marker: "export function scopeOf" },
  attachments: { what: "HRMS uploads, and who may open each kind", file: "src/lib/hrms/attachments.ts", marker: "export async function canReadHrmsAttachment" },

  /* ----------------------------------------------------------- the shell */
  search: { what: "Header search across people, customers and documents", file: "src/lib/actions/hrms-screens.ts", marker: "export async function hrmsSearch" },
  badges: { what: "Sidebar and tab badges for work waiting", file: "src/lib/hrms/counts.ts", marker: "export const hrmsNavCounts" },
  bottomBar: { what: "The phone bottom bar of everyday screens", file: "src/app/hrms/_ui/hrms-shell.tsx", marker: "Everyday screens" },
  settingsView: { what: "The HRMS rules in force, read-only, with the way to the console", file: "src/app/hrms/_ui/settings-view.tsx", marker: "export async function SettingsView" },
  calendar: { what: "Month calendar view with holidays (leave calendar, journey planner)", file: "src/app/hrms/_ui/above.tsx", marker: "function Calendar" },
  chart: { what: "Trend chart with a parts breakdown (attendance chart, sales score)", file: "src/app/hrms/_ui/above.tsx", marker: "function Chart" },
  oldUrls: { what: "Every first-build URL redirects to the tab it became", file: "next.config.ts", marker: "HRMS_RETIRED_SLUGS" },

  /* -------------------------------------- shared with the rest of MahekOne */
  documentLibrary: { what: "HR's documents are rows of the company library (mbos_documents), with an audience", file: "src/lib/hrms/screens/misc.ts", marker: "async function hrDocuments" },
  documentWithdraw: { what: "A document is withdrawn, never deleted, and tombstoned off the handsets", file: "src/lib/hrms/screens/misc.ts", marker: "entity: \"documents\"" },
  announcements: { what: "One sender for HRMS Announcements and the Sales Dashboard's Send a notification; edits and deletes reach the bell", file: "src/lib/services/announcement-service.ts", marker: "export async function announce" },
  salesBroadcastLogged: { what: "A Sales Dashboard broadcast is on record beside the office's announcements", file: "src/lib/actions/sales.ts", marker: "source: \"sales\"" },
  teamFromChart: { what: "My team is the org chart, with the Report To job title only for people the chart has not placed", file: "src/lib/hrms/access.ts", marker: "async function teamOf" },
  helpWritesDay: { what: "Approving an attendance help request can write its times onto the day", file: "src/lib/hrms/screens/attendance.ts", marker: "export async function correctDayFromHelp" },
  headReach: { what: "A head acts on their team and office only, enforced on the server", file: "src/lib/hrms/services/people.ts", marker: "export function staffInReach" },
  storedWords: { what: "Every renamed stored value, and the old spelling read from an old file", file: "src/lib/hrms/values.ts", marker: "export function fromOld" },
  fieldDays: { what: "Handset attendance days are register rows, read-only, counted by payroll and the monthly summary", file: "src/lib/hrms/services/attendance.ts", marker: "async function fieldDays" },
  fieldDayRefusal: { what: "A web check-in is refused when the handset already holds the day", file: "src/lib/actions/hrms-checkin.ts", marker: "fieldDayOn(me.id, t)" },
  fieldLeave: { what: "Field-app leave counts as leave in HRMS and is listed read-only", file: "src/lib/hrms/services/attendance.ts", marker: "export async function fieldLeave" },
  hrmsLeaveOnHandset: { what: "Leave approved in HRMS makes the field attendance verdict read the day as leave", file: "src/lib/services/attendance-verdict-service.ts", marker: "from hrms_leave_requests hl" },
  oneHolidayCalendar: { what: "One holiday calendar: HRMS is the master, holidays for everybody are mirrored to the field calendar, and the Sales Dashboard writes through it", file: "src/lib/services/holiday-calendar.ts", marker: "export async function mirrorToField" },
};
