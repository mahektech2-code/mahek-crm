# Home time, home pins and field integrity

<!-- Read AGENTS.md first. This file is the rule for everything under "home time". -->

**THE PROBLEM IT EXISTS FOR.** Salesmen were punching in at home and sitting
there for an hour or two before setting off, and leaving the day open after
getting home in the evening. The trail already records a reading every few
seconds between punch-in and punch-out, so what was missing was where home IS
and somewhere to put what the trail says about it. A working day now runs from
LEAVING HOME to GETTING BACK HOME.

## The pin

**`mbos_home_pins` holds the pin and every proposal to move it.** A pin is
PROPOSED (by the salesman from the handset, standing at home, `home_pin` sync
entity; or by a manager on `/sales/attendance/home-pins`) and only an APPROVED
one is measured against. At most one `approved` and one `pending` per person,
enforced by partial unique indexes in `0382_home_time`, not by the actions.

- **Nobody approves their own.** A man who could approve his own pin could move
  it onto the road and turn a morning at home into field time. Every action in
  `actions/sales.ts` (`decideHomePin`, `setHomePin`, `setNearHomeKm`,
  `restoreHomeTime`) refuses a decision about oneself, is manager-level in the
  Sales Dashboard (`sales.attendance`) and narrowed to the manager's team.
- **Moving it is a new proposal**, approved again. The old pin becomes
  `replaced`, never deleted, because past days are measured against the pin IN
  EFFECT on them: the latest one approved before the day ended. A pin approved
  today does not reach back into last week; a day before any pin is `no_pin`
  and deducts nothing.
- **The Home pins screen shows the evidence a decision needs**: how many of his
  punch-ins over the last 30 days were inside the circle of the pin being
  decided. A pin he has never punched in near is the one to ask about.
- **"Use his usual punch-in spot"** takes the busiest ~110 m cell of his last 30
  days of punch-ins, only if it holds at least five days and half of them. Fewer
  is not a habit and nothing is guessed. That lookup is a private function, NOT
  an exported server action: exported from a `"use server"` file it would be a
  public endpoint answering where anybody lives.
- **The handset refuses nothing it cannot prove and the office refuses a wide
  reading**: a proposal wider than `mbos.location.gpsAccuracyThresholdM` is
  rejected in words, because a pin dropped 200 m out would make every morning at
  home read as leaving.
- **The handset reads its own pin as `mbos.me.homePin`** in the config payload
  — injected per person by `mbosConfigPayload(userId)`, ALWAYS sent (null
  included) because the handset upserts config keys and a refusal must
  overwrite the old answer. It is in `INJECTED` in `mbos-wire.test.ts`: not a
  setting, so no registry entry.

## The rule (`lib/engines/home-time.ts`, pure)

Per punched-in stretch (a day with a lunch break has two):

- **A reading counts as HOME** only inside the circle
  (`mbos.attendance.homeRadiusM`, 150). **As AWAY** only outside it even after
  its own accuracy is taken off. No accuracy, or one wider than
  `mbos.location.gpsAccuracyThresholdM`, proves nothing and is ignored. A
  reading straddling the circle proves nothing.
- **Leaving needs `homeLeaveConfirmFixes` (2) AWAY readings in a row.** One
  stray reading in a concrete building is drift, not leaving. The time he left
  is the first of the run.
- **Silence proves nothing.** Two readings further apart than
  `homeMaxGapMinutes` (15) say nothing about the time between them: it is
  `home_gap_seconds`, counted as neither home nor work, and never stretches a
  stay at home across it. That is the conservative direction for the salesman —
  a deduction is only ever for time the trail can SHOW he was at home.
- **The grace (`homeGraceMinutes`, 15) is taken off each stretch**, not a cliff:
  16 minutes at home costs 1. A stretch that never left gets one grace, not two.
- **The start stretch** is the punch-in to the first proof of leaving, where the
  first reading is home and came within the gap limit of the punch-in.
- **The end stretch** is the first home reading after the LAST away reading, to
  the punch-out (or now). A man who punched in at a customer and went home
  "came back" too.
- **Closed at home.** An OPEN stretch whose end stretch has lasted
  `homeAutoPunchOutMinutes` (60) is treated as closed at the minute he got back
  (`home_closed_at`); nothing after it is deducted because it is not part of the
  day. It fires ONLY after a return home. A man who has not yet left is never
  closed (he may be about to set off), and a man on the road travelling between
  cities is never closed — which is what the October 2026 removal of the
  midnight close protected, and still does.
- **Near home.** Furthest distance (accuracy taken off) and time between
  consecutive readings both past the near-home distance. `nearHomeVerdict`:
  `went_out` needs the distance (`mbos.attendance.nearHomeKm`, 3, or the
  person's `users.mbos_near_home_km`) AND `nearHomeMinMinutesBeyond` (60) past
  it — riding just over the line and back is not a field day.
  `exempt_person` where his distance is 0; `exempt_beat` where at least
  `nearHomeBeatShare` (0.5) of the day's planned stops with a pin sit inside
  the circle; otherwise `stayed_near`. It FLAGS and never deducts.

## The wiring (`services/home-time-service.ts`)

- **Every column it writes is a derived cache** on `mbos_attendance_days`. It
  never touches `sessions` (the handset's), `home_restored_*` (a manager's) or
  `location_downgraded_*` (the positions route's). Writes are gated on the
  output with `is distinct from`, so a converged window writes nothing.
- **Leave and holiday**: one definition shared with the verdict —
  `approvedLeaveSql` / `holidaySql` exported from
  `attendance-verdict-service.ts`. Such a day is `leave_or_holiday`: nothing
  deducted, nothing flagged, nothing closed.
- **Old builds are measured like new ones.** Everything is read from
  `mbos_positions`, which every build has uploaded since the trail shipped. A
  day is `no_trail` only where not one usable reading arrived.
- **Schedule**: the half-hourly `punch-out-reminders` job measures today and
  re-judges it BEFORE reminding (a day the trail has just closed is not
  reminded, and the reminder query skips `home_closed_at`); `judgeRecentDays`
  (hourly) measures two days; the nightly measures seven, because positions
  arrive late from a phone that was out of signal.

## The clock

- **Every handset request carries `x-mbos-clock`** (epoch ms). `authenticate`
  passes it to `recordHeartbeat`, which stores phone-minus-server on
  `mbos_devices.clock_skew_ms`. A header that is not a plausible instant is
  dropped.
- **Sessions and readings are both stamped by the phone**, so they agree with
  each other whatever its clock says; only "now" is the office's. The service
  moves "now" ONTO the phone's clock for the engine and every result back OFF it
  before storing, so `home_*` instants are on the office's clock. The verdict
  adds the skew back to `home_closed_at` before closing a session with it.
- **Only past `mbos.attendance.clockSkewFlagSeconds` (120)** — below that it is
  latency — and the day then carries `clock_skew_ms`, which flags it.

## The hours

`attendanceVerdict` takes `homeDeductSeconds` off the sessions' total (never
below zero) and closes the last open session at `homeClosedAt`. The verdict
service passes 0 where `home_restored_at` is set. **Restoring is a decision, not
an erasure**: the deduction stays on the row, the trail stays, the reason is
required (at least ten characters) and audited.

## Location weakened mid-day

The positions route records, once per open day, the FIRST report of location
weaker than "always" (`while_using`, `denied`, `undetermined`) or switched off
(`services_off`) — `location_downgraded_at/_to`. Only open days, and as a
courtesy after the fixes are committed, like the device state beside it.

## Words

`lib/home-time-labels.ts` is the one place any of it becomes a sentence — the
register (`/sales/attendance`), the day check panel (`home-time-panel.tsx`) and
any future screen read it. A leave or holiday day carries no flag whatever else
is stored.

## Live refresh (stage 2)

**`nudgeHandsets(userIds | EVERYBODY, reason)` in `lib/mbos/nudge.ts` is the
one function an office write calls** so the phones that hold the change pull
now. It bumps `mbos_sync_marks.changed_at` (per person, or `*`) and sends a
SILENT Expo push (`data.kind = "sync"`, no title, no sound), throttled per
person by `nudged_at` claimed in the same update
(`mbos.sync.nudgeThrottleSeconds`). It never throws and never fails its write.

- Called from: `notifyUsers` (every notification), `updateSettings` (any
  `mbos.*`/`leads.*` key → everybody), remote-control writes (everybody),
  `applyAccountManagerChange` (old and new holders), the home-pin actions, and
  the Sales Dashboard's `refresh()` (everybody, MARK ONLY, no push — the push
  goes to the person a write is about). A new office write a phone holds
  should call it too; a write that does not is a phone that waits for the
  minute's tick.
- **The phone (`sync/live-refresh.ts`)** syncs on the silent push (background
  notification task `mbos-push-refresh`, defined at module scope and imported
  by `_layout.tsx` like the other tasks), on any notification received while
  open, on coming back to the app (`boot.tsx`), and when `/api/mbos/ping` —
  one row read, every `mbos.sync.pingEverySeconds` while the app is on screen
  — answers a mark newer than its last pull, compared on the OFFICE's clock.
  A silent push is never drawn: both `setNotificationHandler` and
  `PushBanner` skip `kind === "sync"`.
- **The update gate.** `mbos.app.minimumVersion` (blank = off) and
  `mbos.app.updateUrl`. `UpdateGate` covers every screen of an app whose
  NATIVE version is below it (`engines/update-gate.ts`), but never the sync
  loop or the trail. A build too old to have the gate gets a Home banner from
  `withUpdateBanner` in `engines/mbos-remote.ts`, injected by `remoteFor`.
  Nothing is ever switched off from the server: an app refused by the office
  would sit on a day's work it could not send.

## The phone's own watch (stage 3)

- **`engines/home-watch.ts` (handset, pure)** applies the SAME reading rule as
  the office to each reading as it arrives, and decides `not-left` (once, at
  `homeNotLeftNudgeMinutes`), `back-home` (once, at `homeBackNudgeMinutes`)
  and `close` (at `homeAutoPunchOutMinutes` back home). Never closes before he
  has left, never while a shop visit is open (a shop next door to home), and a
  man on the road is never at home. Fake and wide readings are ignored.
- **`sync/home-watch.ts`** wires it from the same two places as `left-shop.ts`
  (the background location task and the sync tick), keeps its state in `kv`
  under `homeWatch.state`, posts on the MAX-importance reminder channel, and
  closes through `closeDayAtHome` — a punch-out with no photograph, ending the
  stretch at the minute he got BACK, marking the session `autoClosed` and
  `closedBy: "home"`. The server accepts both on the session
  (`attendanceSchema`), sets `auto_checked_out`, and the register says
  "closed at home".
- **`HomeTimeCard`** on Home reads the same `kv` state: "still at home", "back
  home", or "set your home location" with no pin. It measures nothing.
- **Fake GPS on JavaScript readings**: `loc.mocked` is stored on the local
  `positions` row and uploaded. `mbos.integrity.fakeLocation` = `refuse` makes
  both punch-in doors refuse a fix marked fake (`fakeLocationRefusal`), with
  words, before anything is written; `flag` (default) only records it.

## Native (stage 4 — needs a NEW APK)

In `modules/location-service`:

- **Fake GPS** — `MbosLocationService.record` stamps `location.isMock` (API 31+)
  / `isFromMockProvider` on every reading it keeps. `FixStore` is at schema
  version 2 (`mocked`, `activity` columns ADDED, never rebuilt); `Uploader`
  sends both only where the reading could say.
- **Activity Recognition** — `ActivityWatch.kt`: transitions into still,
  walking, running, on a bicycle, in a vehicle, kept in preferences and stamped
  on each reading. Started when the service starts, stopped when it stops (the
  day closed: what he does now is nobody's business). Needs
  `ACTIVITY_RECOGNITION` (declared in `app.json`), asked ONCE per install,
  right after a punch-in (`askActivityPermissionOnce`).
- **Geofencing** — `HomeFence.kt`: one fence, ENTER/EXIT, around the approved
  pin; redrawn on service start and on boot/update (`BootReceiver`), because
  geofences do not survive either. Crossings go into `FixStore.home_events`,
  up to `/api/mbos/home-events`, and are counted on the day (`home_events`) as
  evidence beside the trail. They decide nothing.
- **Play Integrity** — `Integrity.kt` asks Google for a token bound to a nonce
  the office issued (`/api/mbos/integrity`); `services/play-integrity-service.ts`
  decodes it with Google using the service account in
  `PLAY_INTEGRITY_SERVICE_ACCOUNT` and stores the verdict
  (`lib/play-integrity-verdict.ts`, pure) on the device. Off while
  `mbos.integrity.playIntegrityProject` is blank. **MBOS is a private app,
  not on Google Play**, so `appRecognitionVerdict` is never `PLAY_RECOGNIZED`
  and is NOT required: the app is judged on the package name and the APK's
  signing certificate (`mbos.integrity.signingCertSha256`, the release key's
  SHA-256 in keytool or base64 spelling), the phone on the device verdict.
- **Device facts** (`/api/mbos/device-facts`, once a day): Android id, maker,
  model, Android version and API level, emulator, Developer options, the
  activity permission and the fence state. **IMEI and serial are not readable**
  by an ordinary app since Android 10 (system, carrier and device-owner apps
  only); Android Enterprise device-owner enrolment is the only route to them.
- The handset JS for all of it (`sync/field-integrity.ts`) ships over the air
  first and finds nothing to do until the APK lands: every native call is
  optional on the module's type and answers null on an older build.
- `handsetNotes` says what matters on the Live map's team list: Google's
  "not the published app" / "rooted or not a normal phone", emulator,
  Developer options on, movement sensing off, the geofence not running.
