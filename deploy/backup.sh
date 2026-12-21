#!/usr/bin/env bash
#
# The backup that actually matters.
#
# DigitalOcean's daily backups snapshot the whole droplet, which is a fine way
# to get the machine back and a poor way to get a table back — you cannot open
# one, you cannot read it, and restoring means replacing the entire server. So
# there are two, doing different jobs: DO's snapshot restores the BOX, and this
# restores the DATA.
#
# It goes OFF the droplet. A backup living on the disk it is protecting is not
# a backup; it is a copy that dies in the same accident. Cloudflare R2 is free
# to 10 GB and free to read back, and "Staying inside the free plan" below is
# what keeps it there.
#
#   bash backup.sh                 the nightly dump    -> R2 daily/
#                                  and on the 1st also -> R2 monthly/
#   bash backup.sh --intraday      a daytime dump      -> R2 intraday/
#   bash backup.sh --verify        restore the newest dump into a scratch
#                                  database, compare it with the live one, and
#                                  drop it. Touches nothing live.
#   bash backup.sh --install-cron  schedule all three
#   bash backup.sh --plan-prune TODAY LIMIT OTHER < list
#                                  which copies the space rule would delete;
#                                  prints them and touches nothing
#
# Restoring for real is restore.sh. `--verify` is the part of a restore that
# can run without taking the app down, every week, so a backup that stopped
# being restorable is found on a Monday rather than on the day it is needed.
#
# TWO OPTIONAL SETTINGS, both worth having (in .env):
#
#   BACKUP_GPG_RECIPIENT_FILE  a PUBLIC key file. Every copy sent to R2 is
#                              encrypted to it. The private half never comes
#                              near this box — DEPLOY.md, "Backups".
#   BACKUP_HEALTHCHECK_URL     pinged on start, success and failure. A
#                              healthchecks.io check (period 6h, grace 1h)
#                              emails somebody when a run fails OR when no run
#                              arrives at all, which a log file never can.

set -euo pipefail

APP_DIR=${APP_DIR:-/opt/mahekone}
# The droplet's copies are a convenience, not the backup: R2 is. At 7 and 2
# they came to about 30 dumps of ~650 MB on a 24 GB disk, which filled it on
# 28 Nov 2026; kept by age (3 nightly days, 1 daytime) they came to eleven
# dumps of ~1 GB and filled it again on 21 Dec 2026. Every backup after that
# failed, including the upload, and so did the deploy. Kept by COUNT now: the
# newest one per database, whatever kind it is — R2 holds the history.
KEEP_LOCAL=1                  # dumps kept on the droplet, per database
KEEP_REMOTE_DAYS=30           # R2 daily/
KEEP_REMOTE_INTRADAY_DAYS=7   # R2 intraday/, until BUDGET_FROM
KEEP_REMOTE_MONTHLY_DAYS=400  # R2 monthly/, until BUDGET_FROM
VERIFY_DB=restore_verify      # the scratch database --verify fills and drops

# STAYING INSIDE THE FREE PLAN (owner's decision, 21 Dec 2026). R2 is free to
# 10 GB across the WHOLE account: the backups, the photographs and the app
# installers share it. Photographs only grow, so the number of nightly copies
# is what gives way, oldest first, once everything together passes the limit.
# Never below the copies named here, whatever the total: going over costs a few
# cents a month, and that is cheaper than a week with nothing to go back to.
R2_LIMIT_BYTES=9000000000     # 9 GB of the 10, all buckets together
MIN_NIGHTLY=7                 # the newest nightlies, always kept
# Five, not four: the first is usually the week the seven nightlies start in,
# and with four the oldest copy was at times only 26 days old.
KEEP_WEEKLY=5                 # then the newest nightly of each of 5 weeks
KEEP_INTRADAY=3
KEEP_MONTHLY=3
# The dumps of before 21 Dec 2026 carry the photographs and are over 1 GB each.
# Counted against the limit they would have taken the month of nightlies with
# them on the first night. They age out by themselves; the rule starts after.
BUDGET_FROM=2027-01-23

# Reads "bytes<TAB>folder/name" lines, prints the names to delete. Copies are
# judged by the stamp in the NAME, and every database dumped in one run stands
# or falls together. A name it cannot read is counted and never deleted.
plan_prune() {
  awk -F '\t' -v today="$1" -v limit="$2" -v total="$3" \
    -v min_nightly="$MIN_NIGHTLY" -v weekly="$KEEP_WEEKLY" -v max_days="$KEEP_REMOTE_DAYS" \
    -v keep_intraday="$KEEP_INTRADAY" -v keep_monthly="$KEEP_MONTHLY" '
    function day(s,  y, m, d) {
      y = substr(s, 1, 4) + 0; m = substr(s, 6, 2) + 0; d = substr(s, 9, 2) + 0
      if (m <= 2) { y--; m += 12 }
      return 365 * y + int(y / 4) - int(y / 100) + int(y / 400) + int((153 * (m - 3) + 2) / 5) + d
    }
    function drop(k,  i) {
      if (k in gone) return
      gone[k] = 1; total -= size[k]
      for (i = 1; i <= files[k]; i++) print name[k, i]
    }
    {
      total += $1
      if (!match($2, /_[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9]/)) next
      stamp = substr($2, RSTART + 1, 15)
      folder = $2; sub(/\/.*/, "", folder)
      if (folder != "daily" && folder != "intraday" && folder != "monthly") next
      k = folder SUBSEP stamp
      if (!(k in size)) { n[folder]++; list[folder, n[folder]] = stamp }
      size[k] += $1; files[k]++; name[k, files[k]] = $2
    }
    END {
      # Newest first, by the stamp, which sorts as text.
      for (f in n) for (i = 2; i <= n[f]; i++) {
        s = list[f, i]
        for (j = i - 1; j >= 1 && list[f, j] < s; j--) list[f, j + 1] = list[f, j]
        list[f, j + 1] = s
      }
      for (i = keep_intraday + 1; i <= n["intraday"]; i++) drop("intraday" SUBSEP list["intraday", i])
      for (i = keep_monthly + 1; i <= n["monthly"]; i++) drop("monthly" SUBSEP list["monthly", i])
      for (i = 1; i <= n["daily"]; i++) {
        s = list["daily", i]; w = int((day(s) + 1) / 7)
        if (i <= min_nightly) { kept[i] = 1; continue }
        if (!(w in seen) && weeks < weekly) { seen[w] = 1; weeks++; kept[i] = 1; continue }
        if (day(today) - day(s) > max_days) drop("daily" SUBSEP s)
      }
      for (i = n["daily"]; i >= 1 && total > limit; i--) if (!(i in kept)) drop("daily" SUBSEP list["daily", i])
      printf "%d\n", total > "/dev/stderr"
    }'
}
if [ "${1:-}" = "--plan-prune" ]; then plan_prune "$2" "$3" "$4"; exit 0; fi

cd "$APP_DIR"

if [ "${1:-}" = "--install-cron" ]; then
  # The host runs UTC, so the cron entries do too.
  #
  # 20:45 UTC = 02:15 IST, AFTER the nightly (20:13 UTC), so the night's dump
  # holds the recomputed caches rather than a database half-way between two
  # days. One daytime dump, at 20:15 IST, after the working day: that is
  # when the data no spreadsheet can give back has been written — calls,
  # visits, receipts, approvals — and a nightly alone loses up to a whole day
  # of it. None lands between 09:30 and 20:00, because a dump on this box
  # stalls every screen while it reads the photographs and GPS tables; one at
  # 14:15 ran through the busiest hours of the day. The 08:15 and 22:15 dumps
  # were dropped on 21 Dec 2026 (owner's decision): six hours after a quiet
  # night and two hours after 20:15, each nearly repeated its neighbour and
  # cost the box three and a half minutes of load. The verify is Monday 04:00
  # IST, the quietest hour of the week.
  lines=(
    "45 20 * * * /usr/bin/env bash ${APP_DIR}/backup.sh >> ${APP_DIR}/backups/backup.log 2>&1"
    "45 14 * * * /usr/bin/env bash ${APP_DIR}/backup.sh --intraday >> ${APP_DIR}/backups/backup.log 2>&1"
    "30 22 * * 0 /usr/bin/env bash ${APP_DIR}/backup.sh --verify >> ${APP_DIR}/backups/backup.log 2>&1"
  )
  # Both `|| true`s are load-bearing under `set -o pipefail`, and both fire on
  # a FRESH box — which is the only box this is ever run on. `crontab -l` fails
  # when there is no crontab yet, and `grep -v` exits 1 when it is handed no
  # lines at all. Either one aborts the script before it installs anything, and
  # the failure looks like a permissions problem rather than what it is.
  existing=$(crontab -l 2>/dev/null || true)
  printf '%s\n' "$(printf '%s\n' "$existing" | grep -v 'backup.sh' || true)" "${lines[@]}" \
    | grep -v '^$' | crontab -
  printf 'Installed: %s\n' "${lines[@]}"
  exit 0
fi

MODE=daily
case "${1:-}" in
  "") ;;
  --intraday) MODE=intraday ;;
  --verify) MODE=verify ;;
  *) echo "unknown option: $1" >&2; exit 2 ;;
esac

set -a
# shellcheck disable=SC1091
. "${APP_DIR}/.env"
set +a

log() { echo "[$(date -Is)] ${MODE}: $*"; }

# One at a time. A verify restoring while a dump runs doubles the load on a
# 1 GiB box for no reason, and a daytime run that overruns must not race the
# next one. Taken BEFORE any healthcheck ping, so a run that steps aside
# reports nothing either way — the run holding the lock will.
exec 9>/tmp/mahekone-backup.lock
if ! flock -n 9; then
  log "another backup is running — stepping aside"
  exit 0
fi

# ----------------------------------------------------------------- alerting
# A failure that only reaches a log file is a failure nobody reads until the
# day they need the backup. Every exit that is not a success pings /fail with
# the reason; a run that never starts at all is caught by the check's own
# schedule, which is the half no script can ever report about itself.
hc() {
  [ -n "${BACKUP_HEALTHCHECK_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "${2:-}" \
    "${BACKUP_HEALTHCHECK_URL%/}${1}" || log "could not reach the healthcheck"
}
REASON="exited early"
LOCAL=""
DUMP_OK=0
FILES=()
finish() {
  local rc=${1:-$?}
  # The encrypted copy exists only to be uploaded. Left behind by a failed
  # upload it matches no prune pattern below and would sit there for ever.
  local f
  for f in "${FILES[@]:-}"; do [ -n "$f" ] && rm -f "${APP_DIR}/backups/${f}.gpg"; done
  if [ "$rc" -eq 0 ]; then hc "" "${MODE} ok"; return; fi
  log "FAILED: ${REASON}"
  hc "/fail" "${MODE} failed: ${REASON}"
  # A dump that never passed its own checks is removed, or it sits in
  # backups/ as the newest file — the one a restore in a hurry, and
  # `--verify`, would both reach for first. A dump that passed and only
  # failed to UPLOAD is kept: it is a good backup that is merely not offsite.
  if [ -n "$LOCAL" ] && [ "$DUMP_OK" -eq 0 ]; then rm -f "$LOCAL"; fi
}
trap finish EXIT
hc "/start"

pg() { docker compose exec -T postgres psql -U mahek -v ON_ERROR_STOP=1 -q "$@"; }

r2() {
  docker run --rm \
    -e RCLONE_CONFIG_R2_TYPE=s3 \
    -e RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
    -e RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
    -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
    -e RCLONE_CONFIG_R2_ENDPOINT="$R2_ENDPOINT" \
    -v "${APP_DIR}/backups:/backups:ro" \
    rclone/rclone:latest "$@" --s3-no-check-bucket
}

# What the other buckets hold, or nothing at all where one will not say: a
# total that is missing a bucket would keep too much and call it a success.
bucket_bytes() {
  r2 size "R2:$1" --json 2>/dev/null | sed -nE 's/.*"bytes":([0-9]+).*/\1/p'
}

prune_to_limit() {
  local other=0 b bytes files left list="${APP_DIR}/backups/.prune-list"
  for b in "${R2_ATTACHMENTS_BUCKET:-}" "${R2_DOWNLOADS_BUCKET:-mahekone-downloads}"; do
    [ -n "$b" ] || continue
    bytes=$(bucket_bytes "$b") || return 1
    [ -n "$bytes" ] || return 1
    other=$((other + bytes))
  done
  files=$(r2 lsf "R2:${R2_BUCKET}" -R --files-only --format sp --separator $'\t' 2>/dev/null) || return 1
  [ -n "$files" ] || return 1
  printf '%s\n' "$files" | plan_prune "$(date -u +%F)" "$R2_LIMIT_BYTES" "$other" >"$list" 2>"${list}.total" || return 1
  left=$(cat "${list}.total")
  if [ -s "$list" ]; then
    log "deleting $(wc -l <"$list" | tr -d ' ') old copies from R2"
    r2 delete "R2:${R2_BUCKET}" --files-from /backups/.prune-list >/dev/null 2>&1 || log "R2 refused some of the deletes"
  fi
  rm -f "$list" "${list}.total"
  log "R2 holds $((left / 1000000)) MB in all buckets, limit $((R2_LIMIT_BYTES / 1000000)) MB"
  [ "$left" -le "$R2_LIMIT_BYTES" ] || log "WARNING: over the R2 limit with only the protected copies left — the photographs or the old app installers need attention"
}

# =================================================================== verify
if [ "$MODE" = "verify" ]; then
  # A backup that restores without error and holds a database recognisably
  # like the live one is the only definition of "the backup works" worth
  # having. A file existing is not one; a file of the right size is not one.
  REASON="no dump on the droplet to verify"
  DUMP=$(ls -1t "${APP_DIR}"/backups/mahekone_*.sql.gz 2>/dev/null | head -1 || true)
  [ -n "$DUMP" ]

  # A newest dump older than a day and a half means the schedule stopped,
  # whatever the dump itself says. The healthcheck asks the same question
  # from the other end; this asks it on a box where nobody set one up.
  REASON="newest dump $(basename "$DUMP") is more than 36 hours old"
  [ "$(( $(date +%s) - $(stat -c %Y "$DUMP") ))" -lt $(( 36 * 3600 )) ]

  # Dropped on the way out whatever happens — a scratch copy of every
  # customer's ledger left lying in the server is exactly the debris this
  # exists to prevent. The exit status is captured FIRST and PASSED to
  # `finish`, or the drop's own success would report a failed verify as a
  # passing one. Not `(exit $rc); finish`: under `set -e` that subshell ends
  # the trap on the spot, and a failed verify then pings nothing at all.
  trap 'rc=$?; pg -d postgres -c "drop database if exists ${VERIFY_DB}" </dev/null || true; finish "$rc"' EXIT
  log "restoring $(basename "$DUMP") into ${VERIFY_DB}"
  pg -d postgres -c "drop database if exists ${VERIFY_DB}" </dev/null
  pg -d postgres -c "create database ${VERIFY_DB}" </dev/null
  REASON="$(basename "$DUMP") did not restore cleanly"
  start=$(date +%s)
  gunzip -c "$DUMP" | pg -d "$VERIFY_DB" >/dev/null
  log "restored in $(( $(date +%s) - start ))s"

  # Tables that only grow, or nearly. A restored count far below the live
  # one is a dump missing data — truncated, or taken from the wrong database —
  # and that is the failure that restores "successfully".
  REASON="the restored copy is missing rows the live database has"
  bad=0
  for t in customers orders bills payment_receipts calls users audit_log attachments; do
    restored=$(pg -d "$VERIFY_DB" -Atc "select count(*) from ${t}" </dev/null)
    live=$(pg -d mahekone -Atc "select count(*) from ${t}" </dev/null)
    flag=ok
    if [ "$live" -gt 0 ] && [ $(( restored * 100 )) -lt $(( live * 90 )) ]; then flag=SHORT; bad=1; fi
    log "  ${t}: restored ${restored}, live ${live} ${flag}"
  done
  [ "$bad" -eq 0 ]

  # And the offsite half: a good dump on the droplet says nothing about R2.
  if [ -n "${R2_ACCESS_KEY_ID:-}" ]; then
    REASON="nothing in R2 daily/ from the last 36 hours"
    recent=$(r2 lsf "R2:${R2_BUCKET}/daily/" --max-age 36h)
    [ -n "$recent" ]
    log "R2 daily/ has: ${recent//$'\n'/ }"
  fi
  log "verified"
  exit 0
fi

# ===================================================================== dump
# Old local dumps go BEFORE this one is written, as well as after. Swept only
# at the end, a full disk stopped every run before it got there, so the disk
# could never empty itself again.
# Before the dump this leaves the previous one (so a dump that fails still
# leaves a good copy); after a good dump, only the new one.
sweep_local() {
  local f prefix
  for prefix in $(cd "${APP_DIR}/backups" && ls -1 mahekone_*.sql.gz db-*.sql.gz 2>/dev/null | sed -E 's/_[0-9]{4}-[0-9]{2}-[0-9]{2}_.*//' | sort -u); do
    ls -1t "${APP_DIR}/backups/${prefix}"_*.sql.gz 2>/dev/null | tail -n +$((KEEP_LOCAL + 1)) \
      | while read -r f; do rm -f "$f"; done
  done
}
sweep_local

STAMP=$(date +%Y-%m-%d_%H%M)
if [ "$MODE" = "intraday" ]; then FILE="mahekone_${STAMP}_intraday.sql.gz"; else FILE="mahekone_${STAMP}.sql.gz"; fi
LOCAL="${APP_DIR}/backups/${FILE}"

log "dumping"
REASON="pg_dump failed"
# --no-owner so the dump restores cleanly into a database whose role names
# differ — which is exactly the case when restoring onto a fresh box, or back
# into a managed service if this decision is ever reversed.
docker compose exec -T postgres \
  pg_dump -U mahek -d mahekone --no-owner --clean --if-exists \
  | gzip -9 > "$LOCAL"
log "wrote ${FILE} ($(du -h "$LOCAL" | cut -f1))"

# A dump that is suspiciously small is how a broken backup looks: pg_dump
# writing an error into a gzip stream produces a file, and a file is what a
# careless check looks for. This one refuses to call that a success.
MIN_BYTES=1000000
ACTUAL=$(stat -c%s "$LOCAL")
REASON="${ACTUAL} bytes is too small to be the database"
[ "$ACTUAL" -ge "$MIN_BYTES" ]
# And gzip has to agree the stream is whole: a dump cut off by a full disk is
# large, plausible, and missing everything after the point it stopped.
REASON="${FILE} is not a complete gzip stream"
gzip -t "$LOCAL"
DUMP_OK=1
FILES=("$FILE")

# EVERY OTHER DATABASE ON THE SERVER, found rather than listed. The public
# website keeps its enquiries, quotes and job applications in `mahek_website`
# in this same Postgres, and for its first month nothing backed it up at all:
# the dump named one database and the server held two. Discovered at run time
# so the third one is covered the day it is created, not the day somebody
# remembers. No size floor — a small database is a real one — but gzip still
# has to agree the stream is whole. Named `db-<name>_…`, never `mahekone_…`,
# so `--verify` and restore.sh, which are about MahekOne, never pick one up.
OTHERS=$(pg -d postgres -Atc "select datname from pg_database where not datistemplate and datname not in ('postgres', 'mahekone', '${VERIFY_DB}') order by 1" </dev/null)
#
# One of these failing must not cost MahekOne its offsite copy, so it is
# noted and the run carries on — and still ends in a failure, with the name.
FAILED_DBS=""
for db in $OTHERS; do
  if [ "$MODE" = "intraday" ]; then f="db-${db}_${STAMP}_intraday.sql.gz"; else f="db-${db}_${STAMP}.sql.gz"; fi
  if ! { docker compose exec -T postgres pg_dump -U mahek -d "$db" --no-owner --clean --if-exists \
         | gzip -9 > "${APP_DIR}/backups/${f}" && gzip -t "${APP_DIR}/backups/${f}"; }; then
    rm -f "${APP_DIR}/backups/${f}"
    log "pg_dump of ${db} FAILED — carrying on with the rest"
    FAILED_DBS="${FAILED_DBS} ${db}"
    continue
  fi
  log "wrote ${f} ($(du -h "${APP_DIR}/backups/${f}" | cut -f1))"
  FILES+=("$f")
done

# ------------------------------------------------------------------ offsite
if [ -n "${R2_ACCESS_KEY_ID:-}" ]; then
  # ENCRYPTED BEFORE IT LEAVES. The dump is every customer's ledger, the HR
  # master with salaries in it, and every API key in `app_secrets` — so the
  # bucket holding a month of them is the most valuable thing MahekOne keeps
  # on somebody else's computer. Encrypted to a public key, a stolen R2 token
  # yields ciphertext. The private key lives with a person and never on this
  # box: a backup an intruder here could decrypt protects nothing from them.
  #
  # The LOCAL copy stays plain. It sits beside the live database it was taken
  # from, so encrypting it protects nothing, and it is what a restore in a
  # hurry reaches for first.
  ENCRYPT=0
  if [ -n "${BACKUP_GPG_RECIPIENT_FILE:-}" ]; then
    ENCRYPT=1
  else
    # Said loudly rather than passed over, like the missing-R2 warning below.
    log "WARNING: BACKUP_GPG_RECIPIENT_FILE not set — the R2 copy is NOT encrypted"
  fi
  for f in "${FILES[@]}"; do
    SEND="$f"
    if [ "$ENCRYPT" -eq 1 ]; then
      REASON="encryption failed — is ${BACKUP_GPG_RECIPIENT_FILE} a public key?"
      # A throwaway keyring per run: nothing is imported into the deploy
      # user's own, so there is no keyring here for anybody to find a key in.
      GNUPGHOME=$(mktemp -d)
      export GNUPGHOME
      gpg --batch --yes --quiet --trust-model always --compress-algo none \
        --recipient-file "$BACKUP_GPG_RECIPIENT_FILE" \
        --output "${APP_DIR}/backups/${f}.gpg" --encrypt "${APP_DIR}/backups/${f}"
      rm -rf "$GNUPGHOME"; unset GNUPGHOME
      SEND="${f}.gpg"
    fi

    REASON="upload of ${SEND} to R2 failed"
    log "uploading ${SEND} to R2 ${MODE}/"
    r2 copy "/backups/${SEND}" "R2:${R2_BUCKET}/${MODE}/"
    # The first nightly of each month is also kept for a year. Thirty days
    # is how long a mistake can go unnoticed before it becomes
    # unrecoverable, and "the customer master has been wrong since August" is
    # found in October.
    if [ "$MODE" = "daily" ] && [ "$(date -u +%d)" = "01" ]; then
      log "first of the month — also to monthly/"
      r2 copy "/backups/${SEND}" "R2:${R2_BUCKET}/monthly/"
    fi
  done
  log "uploaded"

  # Pruned by age, each prefix on its own clock. These deletes are EXPECTED
  # to be refused once the bucket has lock rules (DEPLOY.md) — the lock is
  # what stops anybody holding this box's token from deleting the backups,
  # and it stops this script too until an object is old enough. Hence
  # `|| true`. Root-level files are the layout from before the prefixes.
  r2 delete "R2:${R2_BUCKET}/" --max-depth 1 --min-age "${KEEP_REMOTE_DAYS}d" >/dev/null 2>&1 || true
  if [[ "$(date -u +%F)" < "$BUDGET_FROM" ]]; then
    r2 delete "R2:${R2_BUCKET}/daily/" --min-age "${KEEP_REMOTE_DAYS}d" >/dev/null 2>&1 || true
    r2 delete "R2:${R2_BUCKET}/intraday/" --min-age "${KEEP_REMOTE_INTRADAY_DAYS}d" >/dev/null 2>&1 || true
    r2 delete "R2:${R2_BUCKET}/monthly/" --min-age "${KEEP_REMOTE_MONTHLY_DAYS}d" >/dev/null 2>&1 || true
  else
    prune_to_limit || log "WARNING: could not work out what to prune — nothing was deleted"
  fi
else
  # A backup that only exists on the droplet is one power event away from not
  # existing, and the whole point of this file is to not be in that position.
  log "WARNING: R2 not configured — this backup exists ONLY on the droplet"
fi

sweep_local

REASON="pg_dump failed for:${FAILED_DBS} (mahekone itself was backed up)"
[ -z "$FAILED_DBS" ]
log "done"
