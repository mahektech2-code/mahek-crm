#!/usr/bin/env bash
#
# The sheet sync, driven from the droplet rather than from GitHub.
#
# WHY IT MOVED. `schedule:` in GitHub Actions is best-effort, and on a private
# repo belonging to a free account it is the lowest priority tier there is: a
# tick that cannot be served is DROPPED, never queued. `7,37 * * * *` promises
# forty-eight runs a day and delivered five or six — measured here, gaps of
# three to four hours, every run green. Nothing fails; the CRM is just quietly
# hours behind the workbook, and an order typed into the sheet at ten takes
# until two to appear in front of a telecaller.
#
# The original answer was an Apps Script trigger living beside the sheet, which
# is not best-effort. That needs edit access to the workbook, and we have view.
# The other answer was Vercel Cron, which is paid.
#
# Neither problem exists any more. There is a server now: it is always on, its
# cron is a real cron, and it can call the app it is hosting. The reason the
# schedule lived somewhere else was that there was nowhere else to put it.
#
#   bash sheet-sync.sh cycle     the half-hourly clock: punch-out reminders and
#                                the Tally read. The
#                                sheets it used to read are retired (2026-11-18)
#   bash sheet-sync.sh hourly    the salesman score and the MBOS sweeps
#   bash sheet-sync.sh nightly   the recomputes
#   bash sheet-sync.sh monthly   the Top customers report, 10:00 IST on the 1st
#
# All three are safe to run twice: the route answers 409 when a sync of that source
# is already running, and this treats that as ordinary rather than as failure.

set -uo pipefail

APP_DIR=/opt/mahekone
cd "$APP_DIR"

set -a
# shellcheck disable=SC1091
. "${APP_DIR}/.env"
set +a

# EVERY VARIABLE THIS NEEDS, CHECKED OUT LOUD.
#
# `.env` is sourced by a shell, and a shell stops at the first line it cannot
# parse — leaving everything BELOW that line unset while everything above it is
# fine. That happened: `MAIL_FROM=MahekOne <noreply@…>` was written unquoted,
# `<` is redirection, and the parse died there. DOMAIN and CRON_SECRET sat
# above it and were set, so the sync ran and looked healthy.
# SYNC_OWNER_EMAIL sat below it and was not, so `project` was skipped by a
# `[ -n "$OWNER" ]` guard that said nothing.
#
# For six hours the read modes landed rows in the staging tables and NOTHING
# PUBLISHED THEM. The log was full of `"ok":true`. The CRM simply never saw a
# new order, and no part of this reported a problem.
#
# So the guard is gone and this is here instead. A missing variable now stops
# the run with the name of the variable in it.
for v in DOMAIN CRON_SECRET SYNC_OWNER_EMAIL; do
  if [ -z "$(eval "echo \${$v:-}")" ]; then
    echo "[$(date -Is)] ${v} is not set — check ${APP_DIR}/.env parses in a shell:" >&2
    echo "  bash -c 'set -a; . ${APP_DIR}/.env' " >&2
    exit 1
  fi
done

URL="https://${DOMAIN}/api/sheets/sync"
OWNER="${SYNC_OWNER_EMAIL}"

sync() {
  local mode="$1"
  # --max-time 310 sits just under the route's own five-minute ceiling, and
  # BLOCKS until the server answers. That is the whole reason the steps can be
  # sequential: the next mode does not start until this one has finished.
  local code
  code=$(curl -sS -o /tmp/sync-out.json -w '%{http_code}' --max-time 310 \
    -H "Authorization: Bearer ${CRON_SECRET}" "${URL}?mode=${mode}" || echo 000)

  case "$code" in
    200) echo "[$(date -Is)] ${mode}: $(head -c 300 /tmp/sync-out.json)" ;;
    # Two overlapping calls are the ordinary result of a slow run meeting a
    # fixed interval. Not a failure, and nothing should be woken up for it.
    409) echo "[$(date -Is)] ${mode}: already running, skipped" ;;
    000) echo "[$(date -Is)] ${mode}: no answer within 310s — the server may still be running it" >&2 ;;
    *)   echo "[$(date -Is)] ${mode}: HTTP ${code} $(head -c 200 /tmp/sync-out.json)" >&2 ;;
  esac
}

case "${1:-cycle}" in
  cycle)
    # THE SHEETS ARE RETIRED (owner, 2026-11-18). The Sales Party sheet, the
    # order workbook (append, taken orders), the Payment Status tab and the
    # EMP 2.0 activity tab are no longer used: orders, bills and payments live
    # in the ERP, salesmen in MBOS, and who holds a customer is the seat on
    # the customer, by account. Pulling them went on rewriting live records
    # from abandoned spreadsheets — salesman names above all — so this cycle
    # reads none of them. The modes still exist on the route for a hand run
    # from Admin -> Sheets; nothing schedules them.
    #
    # Not a sheet mode — it rides this cycle for its clock. `hourly` runs at
    # :52 IST, which would send a six o'clock reminder at ten to seven.
    sync punch-out-reminders
    # TallyPrime on the office PCs, read-only, over Tailscale (docs/agents/
    # tally.md). Read only inside tally.readFrom–tally.readUntil (10:00–17:30
    # India time, the hours the PCs are on): outside them the job returns at
    # once and asks nobody. Inside, a run that finds the PCs off records itself
    # offline, and the next run that finds one reads the whole year again.
    sync tally-sync
    # Phones still holding records they saved: a silent push wakes the ones
    # that have gone quiet, and past mbos.sync.outboxAlertHours the salesman
    # and his manager are told. Cheap: a read over the active devices.
    sync mbos-outbox-watch
    ;;
  hourly)
    # THE ONE CYCLE THAT HAD NO CALLER. `runHourly` shipped with the MBOS
    # module, the crontab knew about `cycle` and `nightly`, and nothing in
    # between ever asked for this — so the attendance selfie sweep, the MBOS
    # escalations and the salesman score ran only as often as somebody
    # triggered them by hand, which was never.
    #
    # It reads nothing the read modes land, so it has no ordering against
    # them and gets a minute of its own rather than a place in the chain.
    sync hourly
    ;;
  nightly)
    # The derived caches only. The sheet compare-and-publish passes that ran
    # before it went with the sheets themselves — see `cycle`.
    sync nightly
    ;;
  monthly)
    # The Top customers report for the month just finished. The hourly pass
    # generates it too if this line is missing; this is what makes it 10:00.
    sync top-customers
    ;;
  *)
    echo "usage: sheet-sync.sh [cycle|hourly|nightly|monthly]" >&2
    exit 2
    ;;
esac
