# HRMS, workday clock, holidays

<!-- Moved verbatim out of AGENTS.md so it loads only when needed. Read AGENTS.md first. -->

**THE WORKDAY CLOCK: PUNCH IN, BREAKS, IDLE AND THE LOCK (Nov 2026).** An
office day is a list of working stretches — `hrms_attendance.sessions`,
`[{ in, out, end, reason }]` in epoch ms, the MBOS handset's own shape — and a
break is the gap between two of them. `check_in`, `check_out` and
`stoppage_min` are MIRRORS of the list (first in, last out once closed, the
gaps), written in the same update, so the register, the monthly summary and
payroll read the row they always did. A row with an empty list is one
stretch from check-in to check-out, so nothing recorded before moved. The
rules are pure in `lib/hrms/engines/workday.ts`; `services/workday.ts` settles
and mirrors; `workday-ops.ts` is break, resume, punch in again, the heartbeat
and claims; `/api/workday` is the one door the screens use. The words are the
handset's: PUNCH in and out is the day, CHECK in is a shop.

**EVERY AUTOMATIC BOUNDARY IS DATED FROM THE LAST ACTIVITY.** Idle
`hrms.workday.idleBreakMinutes` (30) is a break starting at the last activity;
idle `idleOutMinutes` (60) closes the day there; a manual break longer than
`breakOutMinutes` (120) closes the day where the break began. The server
notices whenever something reads the day (`settledToday`), and because the
boundary is backdated it does not matter how late — an idle hour is never
counted as work, and no job has to run every minute. Activity is any input in
any MahekOne tab (shared through a BroadcastChannel and localStorage) or an
open call drawer (`data-workday-busy`); the browser sends a heartbeat at most
once a minute, and only a running stretch takes one.

**NOBODY IS IDLE BEFORE THE OFFICE CLOSES (Nov 2026).** Office staff work in
the field, in Tally and on the phone, none of which MahekOne can see, so the
idle rules wait for `hrms.workday.idleFromHour` (18, 6 PM; 0 runs them all
day). Before it there is no automatic break, no punch-out and no warning on
any screen. From it the idle clock counts from the cut-off or the last
activity, whichever is later, and an automatic punch-out is never dated before
the cut-off: worked at 6:10 and nothing since is punched out at 7:10, dated
6:10; idle since 4 PM is punched out at 7:00, dated 6:00. `cfg.idleFrom` in
`engines/workday.ts` is the rule; the browser reads the same value so the
warning keeps quiet too. A manual break still closes the day after
`breakOutMinutes` whatever the hour.

**PRESENT, HALF DAY OR ABSENT IS HOURS WORKED, breaks left out.**
`hrms.attendance.presentHours` (8) and `halfDayHours` (4), overridable per
weekday on People → Working hours (`hrms_staff_timings.present_min` /
`half_min`) and stamped on the day at punch-in, like the office hours. The
same rule as the handset. `dayFigures` reads them before the old percentage,
which only a row with no hours (tests, tools) still uses; below the half-day
hours a day is "Absent". Sundays and other week-off days (a weekday the
person's working hours do not cover), holidays and approved leave are never
Absent; worked anyway, the day is `off_day` and "Extra" — counted by no
payroll figure. Half a day of leave lowers the bar to the half-day hours.

**GRACE TIME IS COUNTED, NEVER PUNCHED.** HR may allow extra minutes on one
day (the office closed early, the power failed): the verdict is judged on
worked + grace, while check-in, check-out, worked hours and percentage stay as
punched (`lib/hrms/grace.ts`, `hrms_attendance_grace`). It is applied in
`attendanceRows`, so the register, the monthly report and payroll agree without
knowing about it. One live row per person per day; a change or removal closes
the old row, never deletes it. It takes the attendance-edit power, needs a
reason (`hrms.attendance.graceReasons`) and a note, and is refused before
check-out, on a day off, on your own day and in a locked month. HRMS
administrators are told once per act, one day or many.

**THE LOCK IS ON** (`hrms.workday.lockEnabled`, on by default since `0333`;
it shipped off and Mahek asked for it on). Every app is covered — header and sidebar too — before punching in, on a
break and after punching out, and `requireUser` REFUSES SERVER ACTIONS for
that person — every one that signs in through it, which is every app's
context and capability check (it asks `serverLocked` when the request carries
`next-action`), and REFUSES PAGES too: a locked page request is redirected to
`/apps?next=<address>`, where the lock screen is drawn, and punching in carries
on to that address (`lib/workday-lock-paths.ts`; `x-mahek-path` from the proxy
says which page). Only the launcher, sign-in and `/api/*` are left open. That is why punching in,
resuming and punching out go through `/api/workday`, a route: the way out of
the lock is never behind it. Never locked: no HRMS grant, no employee link, a
`field` app holder (the handset holds their day), a day off, a day already on
the handset. Platform administrators are locked like everybody else since
`0341` (Mahek: "literally no one"); `exemptPlatformAdmins` is off by default,
and the lock screen always offers Punch in, so nobody is locked out for good.
`serverLocked` caches its answer ten seconds per person and guards its own
re-entry (`hrmsContext` calls `requireUser`).

**AN AUTOMATIC BREAK IS NEVER QUIETLY TURNED BACK INTO WORK.** "I was working
away from the screen" is a `hrms_workday_claims` row the person's manager (or
HR) decides on Attendance → Corrections; nobody decides their own. Approved,
its span counts as worked and comes off `stoppage_min`; declined needs a
reason and the person is told. Attendance → Team today is the live board.
The provider is mounted by `AppFrame` and the launcher; the timer rides with
`NotificationBell`; `LauncherCheckIn` is now the day card (`DayPanel`). Desktop
punch-in never uses a camera.

**LOCATION IS RECORDED, NEVER A GATE (Nov 2026).** A desktop has no GPS; the
browser guesses from the network and lands 2–3 km out, so the office geofence
refused people sitting at their desks and the lock kept them out of every app.
`decideCheckIn` now refuses only "already in" and "late", `decideCheckOut`
never refuses, and a blocked location still punches in. The fix and its
distance from the office are stored on the day when the browser gives one, so
HR can still read where somebody punched from. QR check-in is unchanged.

**THE HRMS IS SIMPLIFIED TO THREE ROLES, AND CHECKING IN LEFT IT (Nov 2026).**
The role is the level on the HRMS grant, given on the Access screen: an
ASSOCIATE sees their own days, leave, pay and score; a MANAGER sees their team
— the org chart's — and decides its leave; the HR TEAM (the admin level) sees
everybody and runs pay, offices and settings. `HrmsGate` in
`lib/hrms/registry.ts` puts a `min` level, and the powers that open it anyway,
on a screen or a tab; `hrmsContext` opens only the lists a gate lets through,
and `holdsScreen` asks for a screen by its lists, because a screen key is a
grant and not always a list (`kpi` — Performance — lost the daily sales entries
it opened on and kept its key). `scopeOf` reads manager as TEAM now, where it
read everybody. A manager decides their team's leave (`decidesLeaveFor`),
approves their team's help requests (`resolvesHelpFor`) and verifies their
team's expense claims (`verifiesExpenseFor`) — never their own — all through
`managesFor`, checked in every handler against the one row; it adds nothing to
`granted`, so it widens no list, and grievances stay private. Tasks, My tasks,
the Sales desk and the daily sales entries were taken out at the client's
request and their server code DELETED; their tables and rows are kept, every
handler is `retired` in the feature ledger's `MOVED`, and `0328` deleted the
module rows naming them. The Performance score counts only what is still
recorded: hours and punctuality for everybody, and a salesman's field-work and
sales points only for a period with daily sales entries — a part with nothing
behind it is left out, never scored 0 or 100. Checking in and out is the
launcher's: `LauncherCheckIn` (`components/checkin/`) draws a strip and a
dialog that opens once a day, the same `hrmsCheckIn`/`hrmsCheckOut` actions
behind it — and HRMS Home draws the SAME strip, because somebody whose only app
is HRMS goes straight into it and never sees the launcher (one remembered key,
so nobody is asked twice). `npm run report:hrms-managers` lists every
manager-level grant with the team it now sees. The shell wears the v4 frame
(`data-v4-app="hrms"`).

**THE HRMS IS FOURTEEN SCREENS, AND ITS OLD SCREENS ARE TABS.** The first
build copied Mahek EMP 2.0 one AppSheet view at a time — 41 screens, the same
list drawn three ways under three grants. A tab (`views` in
`lib/hrms/registry.ts`) keeps its key, its server module, its actions and its
forms, and is opened by holding its screen, exactly as the ERP's are; every
stored link naming `approvals` or `pendingOut` resolves through `hrmsPlace`.
Org chart stays a screen of its own because moving a reporting line moves CRM
sales-manager seats, which is a different grant from the directory.

**NOTHING THE FIRST BUILD DID MAY GO MISSING, AND A TEST SAYS SO.**
`lib/hrms/feature-ledger.ts` froze the 169 handlers the first build had and
pins every non-handler feature to the file and line that does it. A handler
that disappears without a recorded destination, or a new one nobody wrote
down, fails `feature-ledger.test.ts`. Change the ledger in the same commit as
the thing it records.

**A STORED HRMS WORD IS SPELLED ONCE, in `lib/hrms/values.ts`.** "Solve",
"Requesting", "24*7" and the AppSheet help types were renamed in the data
(`0202`); compare against the constants, and read anything arriving from an old
file through `fromOld`.

**A POWER HELD BY POSITION DOES NOT WIDEN A LIST.** A department head marks and
checks out staff because of their job title; `HrmsContext.granted` is the
powers somebody actually granted, and only those make `scopeOf` answer "all".
What a head may act on is `staffInReach` — their team and their office — and
it is checked in the handler, not by which rows are drawn.

**"MY TEAM" IS THE ORG CHART.** `HrmsContext.team` is the people the chart
names this person as manager of, plus — for anybody the chart has not placed
at all — those whose sheet Report To is this person's job title. It used to be
the job title alone while the CRM read the chart, so one reorganisation moved
accounts and not attendance.

**HRMS USES THE SHARED RECORD WHERE ONE EXISTS.** HR's documents are rows of
the company library (`mbos_documents.audience` says who in HRMS one is for; a
link or an office-only document is kept off the handsets), withdrawn and
tombstoned rather than deleted. Announcements — HRMS's and the Sales
Dashboard's "Send a notification" alike — go through
`services/announcement-service.ts`, which remembers the bell rows it wrote:
seen is the bell's read mark, an edit rewrites the bell, a delete leaves it.
The Sales desk stays in HRMS (see `docs/hrms/04-HRMS-RESTRUCTURE.md` for why),
but its calls and its activities reach the customer's shared timeline.

**ONE RECORD OF WHO WAS AT WORK, AND WHO WAS AWAY.** A field salesman checks in
and asks for leave on the handset; HRMS read neither, so payroll counted his
working days as missing. `attendanceRows` now reads his handset days as
register rows (method `field`, ids `mbos:…`, `isFieldDay`) for anybody whose
account is linked to their employee record, and `approvedLeave`/`fieldLeave`
read his handset leave in HRMS's shape. Both are READ-ONLY in HRMS: they are
corrected and decided where they were made. A web check-in is refused when the
handset holds the day. The other way, the field attendance verdict reads leave
approved in HRMS. Holidays are one calendar (`services/holiday-calendar.ts`):
HRMS's is the master, a holiday for everybody is also a row of
`mbos_holidays` under the same id, and the Sales Dashboard's Holidays screen
writes through the same service.

**A HOLIDAY HAS A LEVEL, AND WHO IT REACHES IS RESOLVED PER PERSON.** Company,
state, district, city, area or named people (`HOLIDAY_LEVELS` in
`lib/engines/holiday-audience.ts`, pure and the one statement of the rule).
The places are PICKED from the reviewed `places` tree, never typed — a typed
"where" could not be matched to anybody, which is why the server used to read
every holiday as everybody's and the handset read only the ones with no place.
A state reaches everybody allocated that state or a city or beat inside it; a
district its cities; a city itself and its beats; an area its beat. A manager's
`region` oversight patch is not "working there" and reaches nothing. On top of
the level, `mbos_holiday_assignments` gives a day to ONE person (`include`) or
takes it from him (`exclude`, which needs a reason and wins over everything).

**`mbos_holiday_members` is a CACHE**, rebuilt by `rebuildHolidayMembers` after
every holiday save, every allocation, every `setWorkingTerritories`, and
hourly and nightly as the net under them. It lists non-company holidays only;
`holidayAppliesSql` (`lib/holiday-sql.ts`) is the one SQL reading — company and
not excluded, or listed — and the attendance verdict, leave on the handset's
sync, the salesman's journey calendar and the pull all ask it. The team-level
readers (the performance forecast, the command centre, the qualification
call's next working day) read `level = 'company'` only, because one state's
festival is not a day the company is shut.

**THE HANDSET HEARS IT WITH NO UPDATE.** The wire is unchanged — the same five
columns — and `universal` now means "this one is HIS", which is exactly what
the phone's attendance engine and leave form already read it as. A rebuild that
moves who a holiday reaches also moves its `updated_at`, and an allocation
always does, so the delta carries the change. `scope` on the wire is
`audience_label` ("Odisha", "2 named people", null for company-wide). Rows typed
before levels existed were migrated as `company` (how the server already read
them) and keep their text in `scope`, which the Holidays screen flags.

**The employee master began as a mirror of the sheet; HRMS now owns what it
touches.** (This paragraph used to say nothing on HRMS's screens could be
changed. That stopped being true when HRMS learned to sign people up and edit
them.) The People screen (`lib/hrms/screens/people.ts`) has **Sign up an
employee** (`source = 'hrms'`), **Edit** (the HR power), **Edit my details**
(the person: their own contact details and family dates), Deactivate, and
**Delete** (the HRMS administration power, through the `hrms-employee` impact
modal). An edit stamps `hrms_decided_at`, and from then on the sync never
overwrites, withdraws or reparses that row — the same discipline
`customers.am_decided_at` keeps for the sales seats — so HR's change is not
undone by a sheet that still says the old thing. A name edited here is carried
to the account and the customers' seat copies (`renameEmployee`). Delete is
refused while the person has ANY history (`employeeDeleteRefusal`: deactivate
instead, because every HRMS table cascades from the employee) and while a
sheet-sourced row is still present on the sheet (the next pull would bring it
back). A row nobody has touched in HRMS is still the sheet's. The sync is
hash-driven, so a tab that has not changed costs a read and zero writes —
which is what makes it affordable every minute rather than every night. One
mode, `reconcile`, not the order sheet's three: seventy rows is a single API
call, and only a full compare notices a salary corrected, a leaver marked
Inactive, or a row deleted.

**What keeps it current is the open screen, and only that.** It asks every
minute, so somebody who adds a row and switches tabs sees it. There is no
schedule behind it: Vercel Cron is a paid feature and this account is on the
free plan, so a sheet edited on Friday afternoon stays unread until somebody
opens HRMS on Monday. `/api/hrms/sync` still exists for an external scheduler
or a person to call, guarded by `CRON_SECRET`. Both paths land in the same
action, which refuses to run twice inside twenty seconds — ten open tabs must
not be ten reads of one sheet a minute.

**The employee sheet's password column never reaches the database.** It holds
plaintext credentials to a different system, MahekOne has no use for it, and
the raw snapshot is stored with it redacted. The hash is still taken over the
sheet's own cells, so a changed password still reads as a changed row.

**APPROVING PAYROLL IS THE OWNER'S STEP, and `payroll` no longer does it.** The
`payroll` power both prepared and approved, so any clerk holding it could approve
a run. It prepares only now (calculating, preparing a salary). `payApprove`
("Approve payroll") approves or reopens a run or a salary made on its own;
administrators hold it without a row and the CEO is granted it (`0448`). Checking
and paying stay accounts' (`pay`), and the three steps stay three people
(`runStepRefusal`) with one more rule: **whoever approved a run, or a salary, never
pays it** — even holding both powers. On the Access dialog it is `all(d("hrms.payroll"))`,
Delete on Payroll with the Everyone position, so it can never travel with the
clerks' Edit or Delete. The management step of an advance (approve, change its EMI) and of
an exit settlement (approve, bring the pay date forward) is the same power: the Owner's
(admin and the CEO) decides, clerks calculate and check, accounts pays.

**STATUTORY RATES CHANGE BY A VERSION, NOT BY AN EDIT.** PF, ESIC, the PT slabs
and the February divisor were settings anybody with settings access saved, applied
to every calculation from that moment — a recalculated past month included. They
now go Admin draft → HR review → Owner approval (`hrms_statutory_versions`,
Pay → Statutory rates), three different people (`statutoryStepRefusal`), from the
first of a month **after** the latest month an approved or paid payroll has reached
(`effectiveFromRefusal`) — so a change can never reach back into money already
approved. `payrollCfg(month)` works a month on the latest APPROVED version in force
on its first day (`ratesFor`); with none approved the stored settings are the
baseline, which is every deployment today, so adding this moved no figure. The
eight keys (`STATUTORY_KEYS`) are refused by `updateSetting(s)` with a sentence
naming the screen: the old way in is closed, not left beside the new one. The late
bands, cycles and the rest of `hrms.payroll.*` are still ordinary settings.

**AN EMPLOYEE'S BASIC AND THEIR PF AND ESIC ARE THE ADMIN'S, FROM A MONTH.** The
whole fixed gross was "basic" and PF was hardcoded as 12% of half of it, with ESIC
only ever computed for somebody PF applied to — one flag standing for two laws.
`hrms_salary_structures` (Pay → Salary structure, the Admin's) holds, per person
and from the first of a month, the Basic of their fixed gross and whether PF and
ESIC each apply. PF is worked on that Basic, pro-rated by the days paid, still
capped (`pfCapPaise`); ESIC is decided on its own and still only under the gross
ceiling. A month is worked on the latest revision on or before its first day
(`structuresFor`), and a revision never starts on or before a month already
approved for that person (`lockedThroughFor`). **Nothing set means nothing moved:**
no Basic keeps PF on half of the pay, and no PF/ESIC answer follows the employee
record's `pf_esic_applicable` — so adding this changed no salary. A revision is a
row with its reason and who set it, never an edit.

**`audit_log` IS APPEND-ONLY, AND A DELIBERATE RESET SAYS SO.** The database refuses an
UPDATE or DELETE on it (`0446`), like `hire_audit` and the locker's. The three things that
legitimately remove rows — the demo seed's wipe, `scripts/tally-receipts-revert.ts` and a
test's cleanup — do it inside `withAuditMaintenance` (`lib/audit-maintenance.ts`), which
sets a transaction-local flag the trigger reads and nothing leaves open afterwards. It is
not a wall — anybody who can run SQL as the app can set it, as they could drop the trigger
— it stops the log being altered by accident or by code never meant to touch it. Never call
it from a request handler. The first version of the trigger had no flag and broke exactly
those three, which only CI caught: search the TESTS and the seed, not only `src/`, before
making a table append-only.

**COMPANY CASH FROM THE ERP IS LINKED, AND IT IS NOT A SALARY ADVANCE.** An ERP cash
advance is a float somebody spends and accounts for with bills; it is never recovered
from their pay. So `services/erp-cash.ts` reads the ERP's own position (`advanceRows`) and
HRMS shows it where it looks at what a person holds — a line under their ledger on the
advances desk, a "shown, never deducted" line on the exit statement (`erpCash`) and a
checklist item — but it is **not** in the salary-advance cap or the owed figure
(`advanceStanding`): counting it would stop somebody asking for a salary advance because
they carry petty cash. A leaver with one still OPEN is not settled (`settleBlockers`'
`cashOpen`) until the bills are accounted for or the money returned in the ERP.

**LEAVING HAS AN EMPLOYEE'S SIDE.** HR was the only one who could start an exit, and a
leaver could not see what they were owed or question it. `/hrms/leaving` (always open: it is
about the signed-in person's own record, and no function there takes an employee id) lets
them give a resignation with the day they intend to go — proposed from
`hrms.exit.standardNoticeDays` (30), which is a standard and not a rule: HR sets the real
date and notice when it accepts, and nothing is deducted automatically — and withdraw it
while it waits. Accepting (`Resignations`, HR's) opens the exit through the same
`raiseExit` the HR form uses. **The statement is the leaver's to read only once
management has approved it** (`statementOpenToLeaver`): before that the figures are a
draft. They read it line by line, with what is only SHOWN (unserved notice, training cost,
ERP cash) marked as not deducted, say they have seen it — recorded against a hash of the
figures, so it lapses when HR changes one — and may ask HR a question, one open at a time,
which HR answers in writing (`Exit questions`). Seeing is not agreeing, and the page says so.

**A BONUS IS ONE AMOUNT FOR ONE PERSON.** Pay → Bonus (`hrms_bonuses`): HR adds it with a date
and what it is for, the Owner approves or rejects it, accounts pays it with a reference, three
different people (`engines/bonus.ts`). It replaced the Diwali bonus and Bonus list screens;
`hrms_bonus_cycles` and `hrms_bonus_awards` are retired, not dropped.

**THE FIELD APP'S SCORE AND KILOMETRES ARE IMPORTED, NEVER RECOMPUTED.** The Salesman App
already works out a person's final monthly score (`sales_performance`) and the kilometres the
policy engine pays on (`mbos_travel_legs.chosen_metres`); HRMS reads them (`services/sales-import.ts`,
Performance → Sales from the field app) and does not do the sums again. Each row of
`hrms_sales_imports` keeps the id of the row it came from — the performance row, or the expense
day — so importing again updates what changed and never adds a second line (acceptance 4). The
legs the field app marks `claim_excluded` are left out: on a meter day the visits are movement,
and counting them as well would pay the same ride twice. HR verifies a month's kilometres, and
that verification lapses if the field app later changes the figure, because HR verified THAT
number. Comparing the stored `detail` JSON must be done in a fixed key order — Postgres hands a
jsonb back in its own — or every re-import reports a change that is not one. Nothing runs it on a
schedule yet: HR presses Import, which is safe to repeat. Verified kilometres are not yet fed
into payroll's reimbursement.

**THE SCORECARD IS THE PRD'S, WITH EVIDENCE FOR EVERY PART AND AN APPEAL.** One card per person per
month (`hrms_scorecards`), scored on the PRD's weights (`engines/scorecard.ts` `WEIGHTS`): office,
HR and accounts attendance 34 · tasks 33 · accuracy 33; sales sales-target 60 · attendance 25 ·
tasks 15; Production Head attendance 34 · tasks 33 · production 33; the floor roles attendance only.
**A telecaller has no card** — the PRD leaves its weights as an open decision. Each card keeps the
weights it was scored with, so changing them later never rewrites a published month. The parts are
read from where they live: attendance as payroll counts it; tasks from the Tasks app (on time 100,
late 50, not done 0 — an ordinary task is never "missed", it stays open past its due — with a delay
that was not theirs left out, and the reason kept); a salesman's sales target and tasks from the
Salesman App's own imported figures, never recomputed; and **accuracy and production are entered with
the evidence they rest on, never guessed**. **A part nothing can score is DROPPED and its weight
shared out** (the card says so) rather than scored 0 or 100. HR publishes; the person reads it on My
scorecard and may appeal one part, one open at a time; HR answers in writing, and upholding replaces
that figure while the original stays beside it and the version counts up. Known approximation: the
field app's total already includes its own tasks share, so a salesman's tasks part is counted once in
the sales target and once on its own — a small overlap that is the field app's own figure and not
worked out again here. The weights are the PRD's and are code, not yet a setting.

**A bank account and an Aadhaar number are shown as four digits.** Enough to
recognise the account against a passbook, useless to whoever photographs the
screen. A leak of this kind is never a breach, it is an ordinary query that
selected everything.

**AND THE FULL NUMBERS ARE ENCRYPTED AT REST.** Aadhaar, PAN and account numbers
were plain text in `employees.aadhaar_number`, `pan_number` and
`account_number`, and again in the sheet's `raw` snapshot, so a database dump or
backup read every one. They are sealed now (`lib/hrms/id-seal.ts`) with the Hire
vault's own cipher and key (`hire/services/vault-cipher.ts`), stored as
`enc:v1:…`. Every write seals — the sign-up and edit forms and the HR sheet sync
(`sealId`, and `sealRaw` for the identity cells of `raw`). Every read that needs
the number opens it (`openId`, `openRaw`): the logged reveal, the bank file, the
pay and record screens, and the sync's own reparse, which would otherwise parse
ciphertext into wrong last-four digits.

**Read is tolerant and write is not.** `openId` passes a value that is not
sealed straight through, so deploying this moved no figure and broke no bank
file; `npm run jobs -- hrms-seal-ids --dry-run` then `hrms-seal-ids` converts
what is already stored, prints counts and never a number, and a second pass
writes nothing. Never hash or compare a sealed value — its IV is random — open
it first, as `partValues` does for HR's verification tick. Rotating the app
signing secret needs these re-sealed in the same breath, exactly as the Hire
vault does. Production refuses to store a number where no signing secret exists;
development stores it unsealed and says so once.

**A date that can be read two ways says so rather than being guessed at.**
The tab mixes `1-Nov-2024`, Google's month-first rendering of real dates, and
day-first text somebody typed, so `hr-parse.ts` resolves what it can from the
value itself and falls back on a convention only when it must — and records a
note when it does. Those notes are kept apart from real problems: two thirds
of the rows carry one, and counting them as faults would put everybody under
"needs attention", which is the same as putting nobody there.

**The employee workbook's id is hardcoded, and the credential is not.** A
spreadsheet id names a document; it does not open one — the service account
does, and that stays in the environment. Keeping the id in
`employee-sync-service.ts` means one less variable to set correctly on every
deploy, and no HRMS reporting "not configured" because one was missed.
`HR_SHEET_ID` still overrides it, which is how a staging deploy points at a
copy.

**An employee who leaves the sheet is marked, never deleted.** Payroll history
outlives a spreadsheet edit, and somebody tidying a leaver off a tab is not
asking for their record to be erased.

**REMOVING A PICK-LIST VALUE SAYS WHO STILL CARRIES IT.** Pick lists → Remove a
value goes prompt → impact (`hrms-pick-list-value`, id `impactPart(list,
value)`, HRMS administration power). `STORED` in
`lib/impact/kinds/hrms-ref-lists.ts` maps each list to the text columns that
copy it (Position types → `employees.department`, Positions → `position` and
`reports_to`, Bank names, Areas, holiday category/name, expense
category/particular/location, asset names); a list not mapped there is said as
"stored nowhere by name". Records keep the value; add a mapping when a new form
starts saving a list.

**The person a record belongs to changes it from its own row (Nov 2026).** HR
edits an asset assignment (quantity never below what came back, date,
responsibility) and deletes one made in error — the `hr` power, not only the
HRMS administrator, since HR is who assigns. Whoever asked edits a pending help
request's times and details (the type stays). Whoever raised a grievance
WITHDRAWS it while it is Pending: status `Withdrawn` (`GRIEVANCE_WITHDRAWN`),
kept, and the addressee and resolvers are told. The claimant edits or
withdraws a pending workday claim — their row offers that and never the
decision; `withdrawn` is a real status (`0368_hrms_workday_claim_withdrawn`,
whose check constraint is now declared in the schema too) and the time stays a
break. Documents: whoever manages them edits title, description and audience;
an audience that takes a document off the handsets writes the same
`mbos_deletions` tombstone a withdrawal does. Every new handler is in
`feature-ledger.ts` ADDED.

**THE EXPENSE POLICY IS AN HRMS SCREEN (Dec 2026).** Pay & results → Expense
policy, the HR team's only (`hr("hr", "payroll")`), its own route like the Org
chart. It is the Admin Console's full editor, not a view; see
`docs/agents/salary-expenses-travel.md` for who may write and why it is not a
capability-matrix row.

**EMPLOYEE SELF-SERVICE: MY HR AND SALARY ADVANCE REQUESTS (Dec 2026).** An
associate's HRMS home is My HR (`app/hrms/_ui/my-hr.tsx`): today, leave TAKEN
this year, the last PAID payslip, the advance, their requests, what is coming
up and the gaps in their record. It is ONE read, `services/my-hr.ts`, which the
handset reads too through `/api/mbos/my-hr` (the person is the device token's,
never a parameter) — so the web and the phone cannot disagree. No leave
BALANCE is in it, anywhere: Mahek does not show an employee their days left
(the handset's `leave.tsx` says why), and the integration test pins that. A
salary appears only once Paid, the Salaries tab's rule. Advance requests
(`hrms_advance_requests`, Pay → Advance requests) go Requested → Verified (the
`hr` power) → Approved (`payroll`) → Paid (`pay`); nobody moves their own, and
whoever verified may not approve — maker and checker are two people, so a
company with one HR administrator needs a second person to approve. Paying
writes the `hrms_advances` row, so what is owed stays derived in `screens/pay.ts`.
The limit is `engines/advance.ts`: a multiple of salary + conveyance + other by
months of service (`hrms.advance.capTiers`), covering the old balance, waiting
requests and the new one at once; it is checked when asked and again when
approved. The handset asks ONLINE only — a request queued offline could be
refused hours later on figures the phone never had.

**EXITS AND FULL AND FINAL (Dec 2026).** People → Exits (`screens/exits.ts`,
`hrms_exits`), the HR team's and accounts'. HR records the leaver, ticks the
clearance list and prepares the statement; accounts (Pay salaries) pays and
settles — never whoever prepared it. "Company things returned" is never a
tick: it reads the asset register, so it clears only when every assignment is
Restored. The statement's lines are pay, recover and SHOWN (`engines/exit.ts`):
notice-period recovery and training cost are shown to the leaver and never come
off the net, because the PRD sends both for legal review — moving either to
"recover" is a decision for Mahek, not a code change to slip in. Recoveries stop
at what is payable (nobody is asked to pay in), the advance first. Settling
stores `advance_recovered_paise`, which `advanceTotals` counts as recovered, and
ends the employment through `endEmploymentTx` (inactive from the last day,
sign-in off, sessions ended). An exit and an advance request are history:
such a person is deactivated, never deleted. The NOMINEE (`employees.nominee_*`)
is not a sheet column — the employee fills it in (Edit my details, or the
handset's My record via `PUT /api/mbos/my-hr`) and the sync never touches it.

**THE CANVAS, COPIED (Dec 2026, phase 1 of 4: the employee's side).** The
HRMS redesign canvas is being copied screen for screen, one PR per phase:
the employee's side, then HR desk + employee record, then attendance /
payroll / advances / exits, then onboarding + policies. Leave balances stay
hidden everywhere, even though the canvas draws them (Mahek's decision, Dec
2026). Phase 1:
- Web `/hrms` for someone holding only their own record is `_ui/my-hr.tsx`:
  greeting, the three Ask buttons (`?new=1` opens the screen's New form —
  `[slug]/page.tsx` passes `initialNew`; it never did before, so the buttons
  only landed on the list), Today / Leave / Next salary / Advance tiles,
  Needs you (built only from real gaps), My requests, the payslip with a
  month switcher, Coming up, My record. Every figure is `myHr()`.
- `myHr()` now also carries the last six paid payslips (with basic,
  conveyance, special, incentive and days paid), the bank line, the open
  advance and its monthly cut, documents, assets, open requests, claims with
  HR, the HR contact and phone, and the org-chart manager's NAME (by
  `employee_reporting`, never by the sheet's text).
- The payslip PDF is drawn ONCE, `services/payslip-pdf.ts`; the web route and
  the handset's `/api/mbos/my-hr/payslip/[id]` (own PAID salary only, 404
  otherwise) both call it.
- The handset acts on HRMS through HRMS's own handlers, never beside them:
  `services/handset-context.ts` builds the person as an associate of their own
  record, and Talk to HR (`/api/mbos/my-hr/help`, a Help request of the kind
  Other) and Cancel request (`DELETE /api/mbos/my-hr?advance=`, the module's
  `withdraw`) go through it. Nothing on the phone can do what the web would
  refuse.
- MBOS Me tab: six HR tiles, My record rows, Talk to HR; new screens
  `claim`, `my-requests`, `talk-to-hr`. Attendance is the canvas's month
  calendar with the "fix this day" sheet (finish time stepper, defaulting to
  the last visit's end, and the reason, sent as a regularisation to his
  manager). Leave is kind cards + week strip, no balances. Payslips,
  Salary advance and Profile & documents follow the canvas. The bill reader
  (`/api/mbos/bill-read`) goes through `aiModels()`; its checks before a
  claim are `engines/claim-checks.ts`.

**ONBOARDING IN HRMS IS A READER OF HIRE; POLICIES ARE VERSIONED AND
ACKNOWLEDGED (Dec 2026, canvas phase 4).** People → Onboarding
(`app/hrms/onboarding`, `services/onboarding-hire.ts`, the HR team's —
`hr("hr")`) never stores anything: it calls Hire's own `onboardingRows` with a
read-only context in Hire's Onboarding role (everybody past an advanced gate,
or hired) and lays Hire's DERIVED statuses on the canvas's eight stages
(`canvasStage`, pure: Selected = drafting/issued offer, Terms agreed = accepted,
Offer & appointment = employment documents not yet sent, Signatures = sent or on
the courier, Assets = ready to provision + assets, Induction & training =
training and the month after). Every act is a link into Hire; somebody holding
the screen without Hire sees the board and the buttons disabled with why. A
second onboarding system is the thing not to build. Control → Policies
(`app/hrms/policies`, `services/policies-register.ts`, `0424`) is always open
(`HRMS_ALWAYS_OPEN`): everybody reads the PUBLISHED policies that apply to them
(every active employee, or the offices named) and acknowledges with their OWN
employee record; HR (the `hr` power) keeps the register. A policy has at most
one draft and one published version; publishing numbers it, names who signed it
off and supersedes the last — a published version is never edited, and a new
one asks everybody again. `pendingPolicyAcks(employeeId)` is the employee's
"needs you" list for any screen. Its other tabs are READ-ONLY: the approval
matrix is said from the handlers' own checks with who holds each power now
(`services/policies-control.ts` — change the handler, then the matrix, never a
table of steps), and Access & audit reads `audit_log` where the app is HRMS,
punches and breaks left out unless asked.

**THE EMPLOYEE RECORD PAGE (Dec 2026, canvas "Employee").** `/hrms/employee/<id>`
(`app/hrms/employee/[id]`, one read `services/employee-record.ts`, writes in
`services/employee-record-ops.ts`, rules in `employee-record-rules.ts`). Who
sees it is `recordAccess`, asked by the page AND every handler: the HR team
(the `hr` power) all of it; a manager or head their org-chart team's with no
ID numbers, pay, bank or reveal log and no buttons; anybody else's own record
is My HR (redirect). The directory row's "Open record" asks the same. ID
numbers are MASKED for everybody; Reveal (HR only) needs a reason and writes
`hrms_id_reveals` (who, when, which number, why — never the number) plus an
audit row; a sheet row's full number is read from `raw` only there. "Verified"
is `hrms_record_verifications`: HR's tick stores a hash of the part's facts
(`partValues`), so any change to them reads "awaiting HR" again by itself —
there is no flag to clear. Edit my details now records an address change in
`hrms_address_changes` (one pending per kind, keeping the address it was first
changed FROM); HR verifies it or sends it back, which puts the old address back
and tells the person why. Family members carry PF/ESIC/insurance cover and
whole-percent nominee shares: a scheme's shares never pass 100%, a share needs
cover, and under 100% with somebody covered is "nominee missing". Joining
documents are `hrms_employee_documents` (no row = Missing; experience letter
only once a previous employer is on record); their files are attachments of
kind `hrms_employee_document`, which `/api/attachments` refuses — only the
page's `document/[kind]` route serves them, to HR. Education, blood group,
employment type, native place and the emergency contact's name are HR's
columns, not the sheet's, so saving them does not stamp `hrms_decided_at`. The pay-cycle badge is payroll's own `cycleOf` (rule + HR's move), never a
column of its own. Leave balances stay hidden here too.

**PAYROLL RUNS AS CYCLES (Dec 2026, canvas "Payroll").** Pay → Payroll
(`payrollRuns`, a custom tab: `_ui/payroll-run.tsx`, reads
`services/payroll-runs.ts`, writes `screens/payroll-runs.ts`). A CYCLE is a
pay day of the following month (`hrms.payroll.cycles`, shipped as Probation on
the 18th and Regular on the 7th); who is in which is `hrms.payroll.cycleRule`
(under `newJoinerMonths` of service at the month's end → the new-joiner cycle)
unless HR moved them (`hrms_payroll_cycle_members`, with a reason) — never a
list in code. A RUN (`hrms_payroll_runs`, one per cycle and month) is
CALCULATED by the `payroll` power (attendance is locked into it, every
salary of the cycle worked out at once; anybody who cannot be paid yet is
HELD with the reason, never guessed), CHECKED by accounts (`pay`, the review
flags stored as cleared), APPROVED by management (`payroll`) and PAID by
accounts with one UTR — and the maker, checker and approver are three
different people (`runStepRefusal` in `engines/payroll.ts`, asked by the
handlers and the screen alike). A run's salaries are ordinary `hrms_salaries`
rows with `run_id`: approved and paid only with the run (the Salaries tab
refuses them one by one), edited only while it is Calculated and only by its
maker. A salary prepared on its own now also refuses its own preparer as
approver. Sending back returns the run to the maker; reopening an approved,
unpaid run needs a reason, logged on the run (`history`) and in the audit.
Attendance that moves after the calculation blocks the check and the
approval. The advance EMI is the advances desk's plan for the month
(`hrms_advance_emis`), else the request's monthly cut, else the whole balance;
verified expense claims ride along as `reimbursement_paise` (non-wage) and
paying writes the Payment that closes them. The BANK FILE
(`/api/hrms/payroll/<run>/bank`) exists only once approved, needs the whole
account number and a valid IFSC — HRMS's own column, or for a sheet row the
ONE `raw` cell, read by the file alone and audited on every download — and
lists whoever it cannot carry on the screen to be paid by hand. The register
and the Tally journal (ledger names `hrms.payroll.journalLedgers`; a file to
import, MahekOne posts nothing) are the same route. Payslips stay English only.
Days off worked that the register decided as EXTRA-DAY PAY are a salary's
compensation days: a run takes `extraDayPay` (or the maker's higher figure),
and a salary prepared on its own takes it when Compensation days is left
blank — the day counts once in attendance and is paid again as special
allowance.

**THE ATTENDANCE REGISTER, CORRECTIONS AND THE MONTH LOCK (Dec 2026, the
canvas's Attendance screen).** Attendance → Register (`register`, a manager's
or HR's tab; second because a screen opens on its own key) is HR's month,
people × days: `services/attendance-register.ts` `registerMonth` reads the
days, leave and holidays the way payroll does, and Paid days is
`monthCounts`' own count (full + half ÷ 2 + holidays + paid leave − holidays
inside leave; so far, in the running month). A weekly holiday (category
`Weekly`) is drawn Off, never a holiday to announce. A RECORDED PUNCH IS NEVER
LOST: `check_in`/`check_out` stay the day every reader uses, but every handler
that changes a recorded time — check out late, check out on their behalf, set
check-in, a help request written onto the day — writes
`hrms_attendance_corrections` in the same transaction (what it said before,
what it says now, who asked, who approved, why); the day's record shows "As
punched" and each correction, and the register marks the cell. A new
correcting handler must do the same. A DAY OFF WORKED is decided once, by the
person's manager or HR, never by them (`register.decideOffDay`): comp-off
writes a one-day `hand` credit in `hrms_leave_credits` (the Balances tab),
extra-day pay is recorded for payroll (`extraDayPay`, which payroll reads as
the salary's compensation days — paid as special allowance), or neither.
THE MONTH LOCK (`hrms_attendance_locks`) is separate from the workday lock
(that one is the screen lock before punch-in): HR or payroll locks a month
from its last day, only when nothing is open company-wide — missed
out-punches, attendance help requests, workday claims, undecided days off
worked, waiting leave in the month (`openWords`). Once locked, `lockRefusal`
refuses every write that would move it: attendance mark/edit/check-out/
delete/import, help corrections, claim decisions, leave apply/approve/reject
(bulk too), holiday add/import/delete. Only an HRMS administrator unlocks,
with a reason kept on the row. A payroll run's own `attendance_locked_at`
(per cycle) is shown on the register's banner but is not this lock.

**THE CANVAS'S ADVANCES DESK AND EXIT SCREEN (Dec 2026, phase 3, 0426).**
Pay → Salary advances (`advanceDesk`, custom, `_ui/advances-desk.tsx`, one
read `services/advances-desk.ts`) is the three desks' screen; People → Exits
is now drawn as the canvas (`_ui/exit-desk.tsx`, `services/exit-desk.ts`).
Every button on both is the Advance requests / Exits module's OWN action
spec run through `useErpUi().act` (`_ui/advances-actions.tsx`) — never a
second handler. Rules: HR VERIFIES with the amount sanctioned (never more
than asked; the cap rechecked on it), the monthly EMI, the first salary
month and a confirmed signed deduction authorisation (required, server-side);
paying writes the advance AND an `hrms_advance_emis` row. The EMI in force is
`engines/advance.ts` `emiFor` (latest change from that month back; a pause
that ended gives way to what was before); payroll runs read it through
`runDefaults`, and the desk's "EMIs in the run" figure reads `runDefaults`
too so the two cannot disagree. EMI changes and pauses are management's
(`payroll`), always with a reason, and are ledger lines. "Send back" moves a
request back one desk (to the person = `Returned`, a closed status). Old
balances import as `hrms_advances.kind = 'opening'`, all or nothing, once a
person. The cap calculator's clicked-through figures are a what-if only;
verifying is judged on the person's real figures. On exits: management
(`payroll`) now APPROVES the statement between HR and accounts (never the
preparer); a new draft (`draft_no`) or a damage decision clears the
approval. Damage is SHOWN until HR decides it — only "deduct" (signed
authorisation) comes off the net; waived / insurance stay shown. Notice owed
is recorded per exit (`notice_days`) and the unserved figure is only a
suggestion for a shown line. HR may switch the sign-in off before payment
(cancel turns it back on), records the experience letter (never held back)
and the acknowledgement. A capped shortfall becomes a written undertaking
only if accounts gives a due date at settlement; receipts count against the
advance first (`advance_recovered_paise`). Not stored, so not drawn: uploads
of the authorisation, payment proof or acknowledgement (HRMS attachments
have no parent type for them), the request's channel ("from the app"), and
an automatic statutory pay deadline (management sets an earlier date by
hand). The Approvals inbox (`services/inbox.ts`) still says "Pay and settle"
for a prepared exit; it should say "Approve" until management has.

**The Approvals inbox (`services/inbox.ts`) only gathers; it never decides.**
Each row links to the screen that owns the decision, and that screen's handler
checks again. A row is shown only to someone that handler would let act: never
their own request, never the step after one they took themselves (a verifier
does not approve, and the preparer of a full and final neither approves nor
pays it). A salary in a payroll RUN is one row for the run (Check by pay,
Approve by payroll, Pay by pay); only a salary prepared on its own is listed
alone. "Late" is `hrms.inbox.slaDays`. The HR desk's "Waiting on you" is the
same list, cut to six.

**A worked holiday is counted once.** `monthCounts` leaves out a worked day
the register settled as comp-off or "no compensation". The person is still
paid for it as a holiday, and so it would be counted twice. Extra-day pay
leaves the day in, and `computeSalary` takes the second count back as
compensation days paid on top.

## A screen's own ticks open it (31 December 2026)

Most HR lists were gated `min: "admin"`, and Manage access has no such level:
its Everyone was stored as a manager. An HR person given every screen still had
no Settings, and Offices, Tours, Onboarding and Stock came only with Edit on
People. `lib/hrms/screen-ticks.ts` is the rule now:

- **Edit on a screen opens HR's lists on it**, and carries the power its
  actions ask for on that screen only. `atScreen(ctx, key)` is that context:
  every page and write belonging to a screen reads it, never the plain one.
- **Everyone is the HR team**: it sees everybody's records and opens HR's lists
  to read. Tours, Expense policy and Settings also need Edit.
- **Access alone opens nothing of HR's** for an associate or a manager. Every
  ordinary employee holds these screens at Access.
- **Pay is outside all of this.** It answers to its own powers.
- **Full HR access** (a button in Manage access, `fullHr`) is Everyone, every
  screen with Edit and Delete, and Edit on Pay. Delete on Pay (paying salaries,
  giving advances, approving payroll) is ticked by hand, because whoever
  prepares a payroll must not be the one who approves it. 0482 gave the same to
  whoever already held the HR power as a manager.
