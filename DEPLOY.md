# Running MahekOne on one droplet

Everything on one machine in Bangalore: Caddy, the app, Postgres. About $7.80
a month, and the database sits on the same box as the app — which is the whole
reason it is cheap, and also why it is fast. Every query is a loopback instead
of a round trip to Virginia.

This replaces Vercel + Neon. Nothing about the application changed to make it
possible: the driver was already `postgres-js`, and only `DATABASE_URL` differs.

---

## What you need before you start

- A droplet: **Regular, 2 GiB / 1 vCPU / 25 GiB disk (resized from 1 GiB, RAM and CPU only), Bangalore (BLR1), Ubuntu 24.04
  LTS**, with **daily backups** and **monitoring** enabled at creation.
- A **reserved IP** attached to it. Free while attached, and it means rebuilding
  the droplet later does not mean editing DNS under pressure.
- Your SSH public key added to the droplet at creation.
- The domain's DNS, at whoever holds it.
- A **DigitalOcean Container Registry** (free tier: one repository, 500 MB),
  named `mahekone`.
- A **Cloudflare R2** bucket, `mahekone-backups`, with an S3 API token.

Keep the Vercel project and the Neon database alive throughout. They are the
rollback, and they stay the rollback for a week after cutover.

---

## 1. Prepare the box

```bash
ssh root@<droplet-ip> 'bash -s' < deploy/bootstrap.sh
```

Swap, sysctls, Docker, the firewall, automatic security updates, `/opt/mahekone`.
Idempotent — run it again if you are unsure it finished.

Then a user for deploys, so CI is not root:

```bash
ssh root@<droplet-ip>
  adduser --disabled-password --gecos "" deploy
  usermod -aG docker deploy
  mkdir -p /home/deploy/.ssh && cp /root/.ssh/authorized_keys /home/deploy/.ssh/
  chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
  chown -R deploy:deploy /opt/mahekone
```

## 2. Put the files on it

```bash
scp deploy/docker-compose.yml Caddyfile \
    deploy/restart.sh deploy/backup.sh deploy/restore.sh deploy/sheet-sync.sh \
    deploy/page-speed.sh deploy@<droplet-ip>:/opt/mahekone/
scp .env.production.example deploy@<droplet-ip>:/opt/mahekone/.env
ssh deploy@<droplet-ip> 'chmod 600 /opt/mahekone/.env'
```

Now fill in `/opt/mahekone/.env`. Generate the Postgres password with
`openssl rand -base64 32 | tr -d '/+=' | head -c 32` and keep a copy — the
deploy workflow needs the same value as a GitHub secret.

The application's own variables come across from Vercel. Run `vercel env pull`
**while the project still exists** and move the values over. A missed one does
not error: the microphone silently stops being drawn, the sheet sync reports
"not configured".

## 3. Point the domain at it

An `A` record for your domain to the reserved IP. **Do this before the first
start** — Caddy asks Let's Encrypt for a certificate on boot, and Let's Encrypt
verifies by connecting to the name. Wrong order means a failed challenge and a
rate limit you then wait out.

Check it has propagated before continuing: `dig +short crm.mahek.in`.

## 4. Secrets in GitHub

`Settings → Secrets and variables → Actions`:

| Secret | What it is |
|---|---|
| `DROPLET_HOST` | the reserved IP |
| `SSH_PRIVATE_KEY` | private key whose public half is on the droplet |
| `SSH_KNOWN_HOSTS` | output of `ssh-keyscan <ip>` — pinned, not trust-on-first-use |
| `POSTGRES_PASSWORD` | same value as in `.env` |
| `DOCR_TOKEN` | DigitalOcean registry token, read/write — pushes the image |
| `DO_API_TOKEN` | DigitalOcean **account** API token, read/write — prunes the registry |
| `DOMAIN` | `crm.mahek.in` |

**`DO_API_TOKEN` is a second token on purpose, and the deploy still runs
without it.** `DOCR_TOKEN` is registry-scoped, which is exactly right for
pushing and is why it is not the account token — but a registry credential
cannot list tags or start a garbage collection, and the prune step needs
both. Where it is missing the step logs a warning and the deploy carries on;
what you get instead is the quota, three or four deploys later.

**The registry is 500 MB and an image is about 130 MB.** Nothing used to
remove one, so it filled and the next push failed with `denied: quota
exceeded` — a green test job, a failed build, and the `deploy` job skipped
underneath without a word about storage. It has happened twice: once when the
build cache lived here as `buildcache` tags, and again from the images
themselves. The `prune` job keeps `latest`, the tag production is on and the
one before it, and it runs LAST — after the deploy it is housekeeping for,
never before the build.

**Builds start warm.** Each deploy's `sourcemaps` job saves Next's compile cache
to GitHub's cache as `next-cache-<sha>`, and the next deploy and every PR's
`stack` job restore the newest one. To force a cold build, delete the
`next-cache-*` entries under Actions › Caches.

**It starts a garbage collection only when the next pushes might not fit.** A
pending collection refuses pushes for up to a quarter of an hour, so starting
one after every deploy made any merge inside that window wait for it — 7m55s
on 26 October 2026, two merges fourteen minutes apart. The job reads the
registry's usage and plan from the API, measures what a push adds (the layers
the newest image has that the one before it does not), and collects when the
free space would not hold the pushes the reading has not counted plus the next
two. Anything it cannot read is answered "collect", as it was before. That is
also why it keeps one tag rather than three: with three kept the registry was
nearly full again right after a collection, and every deploy needed one.

It used to run first, on the reasoning that a push into a full registry is the
failure it exists to prevent. That reasoning was backwards: DigitalOcean will
not begin collecting until every write-scoped push token has expired, so
starting a collection immediately before this run's own push is asking for the
`401 Unauthorized` that appeared three times in one day. Ordering fixed it —
and the wait that came with it was then deleted too, because it was watching
DigitalOcean's fifteen-minute token TTL for fifteen minutes on every deploy,
after production was already serving. See the comments on the job.

A deploy is therefore GREEN in about four minutes, and the garbage collection
finishes on DigitalOcean's side some quarter of an hour later without anything
here waiting on it. `doctl registry garbage-collection list` says how it went.

If a deploy has already failed on the quota, the fix is to add the secret and
clear the space by hand — the prune runs after the build, so it cannot unblock
the run it is inside:

```bash
doctl auth init
doctl registry repository list-tags app
doctl registry repository delete-tag app <old-sha> --force
doctl registry garbage-collection start --include-untagged-manifests
```

## 5. First start

```bash
ssh deploy@<droplet-ip>
  cd /opt/mahekone
  docker compose up -d postgres     # let it initialise alone first
  docker compose logs -f postgres   # wait for "ready to accept connections"
```

Then push to `main`, or run the **Deploy** workflow by hand. It builds, pushes
the image, migrates over an SSH tunnel, and starts the app.

---

## 6. Move the data

**This is the step that has to be right.** Practise it with a copy of the data
days before the real cutover, so the only new thing on the night is the DNS
change.

```bash
# From your laptop, with the Neon connection string:
pg_dump "$NEON_URL" --no-owner --clean --if-exists | gzip -9 > mahek.sql.gz
scp mahek.sql.gz deploy@<droplet-ip>:/opt/mahekone/backups/

ssh deploy@<droplet-ip>
  cd /opt/mahekone
  bash restore.sh backups/mahek.sql.gz
```

Then check it arrived, against numbers you know:

```bash
docker compose exec postgres psql -U mahek -d mahekone -c \
  "select (select count(*) from customers) as customers,
          (select count(*) from bills) as bills,
          (select count(*) from orders) as orders,
          (select count(*) from payment_receipts) as receipts"
```

At the time of writing that should be roughly 557 customers and 10,460 bills.
Numbers materially below that mean the dump was truncated — do not continue.

Then use the app on the droplet's IP before any customer traffic reaches it:
sign in, open the accounts queue, open a customer statement, record a payment
against a bill and confirm the ledger moves.

---

## 7. Cutover

Evening IST, after the telecallers have stopped. About twenty minutes.

**There is no DNS switch in this cutover, and that makes it much safer than it
would otherwise be.** MahekOne never had a custom domain — it lived on
`*.vercel.app`. `one.mahekindia.com` is a NEW name pointing at the droplet from
the day it was created, so nothing has to be moved and nothing has to
propagate. The two systems can serve side by side, and going live is a sentence
you say to the team rather than a record you edit.

1. **Freeze writes.** Tell the team to stop, and pause the Apps Script trigger
   on the workbook (`Extensions → Apps Script → Triggers`) so no sync writes to
   Neon while you are copying.
2. **Final dump** from Neon and restore it, exactly as in step 6. Anything
   written today is in this one.
3. **Repoint the syncs.** `SYNC_URL` in the Apps Script properties, and the
   secret the nightly GitHub workflow uses — note the droplet has its own,
   newly generated `CRON_SECRET`, so both the URL *and* the secret change.
   *This is the step that gets forgotten* — a sync still pointed at Vercel
   writes orders into the abandoned Neon database, and nobody notices for days
   because both systems look fine.
4. **Unpause the trigger.** Watch one sync cycle land.
5. Sign in at `https://one.mahekindia.com`, check the certificate, and tell the
   team the new address.

### If it goes wrong

Tell everyone to use the Vercel URL again. It is still deployed, Neon is still
there, and there is no DNS to wait on — the fallback is immediate. The only
thing lost is whatever was written on the droplet in between, which is why you
cut over in the evening.

### After a week

Only once a full week has passed with nobody complaining: cancel Neon, delete
the Vercel project. Not before. The cost of keeping them a week is a few
dollars; the cost of not having them is the accounts team's month.

---

## Backups

Two, doing different jobs.

- **DigitalOcean daily backups** snapshot the whole droplet. They restore the
  *machine* — good for "the box is gone", useless for "someone deleted a row".
  They are also the only copy of `/opt/mahekone/.env` — keep that file in a
  password manager as well, because a snapshot is a week old at best.
- **`backup.sh`** dumps the database and restores the *data*:

| Kind | When (IST) | Droplet keeps | R2 keeps |
|---|---|---|---|
| nightly | 02:15 | the newest dump only, of either kind | `daily/`, up to 30 days, fewer when space is short |
| daytime | 20:15 | (same) | `intraday/`, the newest 3 (7 days until 23 Jan 2027) |
| first nightly of the month | 02:15 on the 2nd | — | `monthly/`, the newest 3 (~13 months until 23 Jan 2027) |
| verify | Monday 04:00 | restores the newest dump into a scratch database, compares it with the live one, drops it | — |

Every OTHER database on the server — today `mahek_website`, the public site's
enquiries and applications — is dumped alongside as `db-<name>_<stamp>.sql.gz`,
found at run time rather than listed. Restore one by hand:
`gunzip -c backups/db-mahek_website_<stamp>.sql.gz | docker compose exec -T
postgres psql -U mahek -d mahek_website` (it was dumped with `--clean`).

So the most a disk failure can lose is one working day, between the 02:15
and 20:15 dumps (08:15 and 22:15 were dropped on 21 Dec 2026 as near-repeats
of their neighbours), and a mistake noticed after a month still has a monthly
copy to go back to. There is deliberately no dump in the working day: on this
box one stalls every screen while it runs, and the 14:15 one landed in the
busiest hours.

**Staying inside R2's free 10 GB.** The backups, the photographs
(`mahekone-attachments`) and the app installers (`mahekone-downloads`) share
one allowance. From 23 Jan 2027, when the last dumps that carry photographs
have aged out, `backup.sh` keeps all three together under 9 GB by deleting the
oldest nightlies first. The newest 7 nightlies, one for each of 5 weeks, 3
daytime and 3 monthly copies are never deleted for space; over the limit with
only those left, it says so in `backup.log`. See what it would do, touching
nothing: pipe `bytes<TAB>folder/name` lines into
`backup.sh --plan-prune <today> 9000000000 <bytes in the other buckets>`.

**Photographs are not in the dump once `R2_ATTACHMENTS_BUCKET` is set.** They
are in that bucket, once each. A restore on a new server needs the same
variable, or every file answers "could not be read". Moving the ones already
in the database, by hand and once:

```bash
# on the droplet; repeat with &after=<name> while the answer says MORE
curl -H "Authorization: Bearer $CRON_SECRET" "https://$DOMAIN/api/sheets/sync?mode=attachments-to-bucket"
# then a backup, and only then the pass that deletes what the bucket is proven to hold
bash backup.sh
curl -H "Authorization: Bearer $CRON_SECRET" "https://$DOMAIN/api/sheets/sync?mode=attachments-to-bucket&clear=1"
```

Install the schedule (re-run after changing `backup.sh`; it replaces its own
lines and leaves everything else in the crontab alone):

```bash
ssh deploy@<droplet-ip> 'bash /opt/mahekone/backup.sh --install-cron'
```

### Setting it up — four things, once

**1. The encryption key.** On YOUR machine, never the droplet:

```bash
brew install gnupg                     # if gpg is missing
gpg --quick-gen-key "MahekOne backups" rsa4096 encr never   # set a passphrase
gpg --armor --export "MahekOne backups"             > backup-public.asc
gpg --armor --export-secret-keys "MahekOne backups" > backup-private.asc
```

Put `backup-private.asc` AND its passphrase in the password manager, with a
second person able to reach them. Lose both and every R2 copy is unreadable
for ever; that is the price of an intruder not being able to read them either.
Then send only the public half up:

```bash
scp backup-public.asc deploy@<droplet-ip>:/opt/mahekone/
# and in /opt/mahekone/.env:
BACKUP_GPG_RECIPIENT_FILE=/opt/mahekone/backup-public.asc
```

**2. The alert.** Create a free check at healthchecks.io — period 6 hours,
grace 1 hour, email to two people — and set its ping URL as
`BACKUP_HEALTHCHECK_URL` in `.env`. It emails when a run fails AND when no
run arrives at all; the second is the one a log file can never report.

**3. Lock the bucket, so the droplet cannot delete its own backups.** (Not
set. Locks for the ages below would refuse the space rule above, so shorten
`daily/` to 7 days and `intraday/` to 1 if they are ever added.) The R2
token in `.env` can delete — `backup.sh` prunes with it — so anybody who gets
onto the box could otherwise wipe the database and every backup of it in one
sitting. In Cloudflare: R2 → `mahekone-backups` → Settings → **Bucket lock
rules**, add one rule per prefix:

| Prefix | Retain for |
|---|---|
| `daily/` | 30 days |
| `intraday/` | 7 days |
| `monthly/` | 365 days |

A locked object cannot be deleted or overwritten by anybody, this token
included, until it is that old. `backup.sh`'s own prune is refused until then
and says nothing about it, which is expected. Add an **Object lifecycle rule**
per prefix deleting at the same ages plus a day, so the bucket is pruned even
if the script's prune never succeeds.

**4. Check it.** `bash backup.sh --intraday` then `bash backup.sh --verify`
by hand. The first should end `uploaded` with a `.gpg` file in
`restore.sh --list-r2`; the second should list eight tables `ok`, and the
healthcheck should show both pings.

### Restoring

```bash
bash restore.sh --list-r2
bash restore.sh backups/mahekone_<stamp>.sql.gz            # from the droplet: no key
bash restore.sh --from-r2 daily/<file>.sql.gz.gpg --key /tmp/backup-private.asc
```

An R2 copy needs the private key. Either scp it to `/tmp` for the restore and
`shred -u` it straight after, or — better — fetch and decrypt the file on your
own machine (`gpg --decrypt`) and scp the plain `.sql.gz` across instead, so the
private key never touches the droplet at all.

## Tailscale, to reach Tally

The droplet is on the company Tailscale network so the app can read TallyPrime
on the office PCs (docs/agents/tally.md). It was joined once, as root, with a
single-use auth key:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up --authkey=<tskey-auth-…> --hostname=mahekone-droplet --accept-dns=false
```

`--accept-dns=false` leaves the droplet's name resolution alone, so Docker and
the app are untouched; the Tally PCs are addressed by their `100.x` addresses
(the `tally.hosts` setting). Key expiry is disabled for the droplet and both
PCs in the Tailscale admin page — with it on, the read stops after 180 days
with nothing failing loudly. A rebuilt droplet needs this again.

## What the droplet runs on a schedule

The host clock is **UTC**, so the crontab is written in UTC.

| UTC | IST | What |
|---|---|---|
| `:07`, `:37` hourly | — | `sheet-sync.sh cycle` — the punch-out reminders, then the Tally read (read-only, over Tailscale; only between `tally.readFrom` and `tally.readUntil`, 10:00–17:30 India time — outside that it asks nobody), then `mbos-outbox-watch` (a silent push to quiet phones still holding unsent records; their manager told past `mbos.sync.outboxAlertHours`) |
| `:22` hourly | — | `sheet-sync.sh hourly` — the salesman score, the MBOS sweeps and escalations |
| `20:13` | 01:43 | `sheet-sync.sh nightly` — reconcile, project, the activity tab's full compare, then the recomputes |
| `20:45` | 02:15 | `backup.sh` — dump to R2, after the nightly has settled |
| `14:45` | 20:15 | `backup.sh --intraday` — the day's work, so a disk failure loses hours, not a day |
| `22:30` Sunday | 04:00 Monday | `backup.sh --verify` — restore the newest dump into a scratch database and compare |
| `04:30` on the 1st | 10:00 on the 1st | `sheet-sync.sh monthly` — the Top customers report for the month just finished |

`sheet-sync.sh` itself is copied to the droplet by the **Ship sync schedule**
workflow whenever it changes on `main`, so a change to what the cron runs
lands without anybody remembering to scp it. The crontab LINES are not
copied — a new row below still has to be added by hand.

The hourly row is newer than the other two and a deployment installed before it
**will not have it** — check with `crontab -l` and add it if it is missing:

```
22 * * * * /usr/bin/env bash /opt/mahekone/sheet-sync.sh hourly >> /var/log/mahekone-sync.log 2>&1
```

The monthly row is newer still. Without it the hourly pass generates the
report at 10:52 instead of 10:00, so a missing line is late rather than lost:

```
30 4 1 * * /usr/bin/env bash /opt/mahekone/sheet-sync.sh monthly >> /var/log/mahekone-sync.log 2>&1
```

The hourly row had no caller at all until then: `runHourly` shipped with the MBOS module,
the crontab knew `cycle` and `nightly`, and nothing asked for what sits between
them. The visible cost was a handset showing yesterday's score — it reads the
cache rather than deriving anything — and an attendance selfie retention window
of "72 hours" that was really as long as the nightly took to come round. A
minute of its own rather than a place in the `cycle` chain, because it reads
nothing the read modes land and so has no ordering against them.

The sync used to live in GitHub Actions. `schedule:` there is best-effort: on a
private repo under a free account it delivered five or six of forty-eight
promised runs a day, in gaps of three to four hours, with every run green — so
the workbook and the CRM drifted hours apart and nothing ever reported a
problem. The workflows are still there for `workflow_dispatch`, which is how
you run a sync by hand from a browser without SSH.

### The restore drill — do this before cutover

An untested backup is a belief. Ten minutes:

```bash
ssh deploy@<droplet-ip>
  cd /opt/mahekone
  bash backup.sh                        # take one now
  docker compose exec postgres psql -U mahek -d mahekone \
    -c "create table drill as select 1 as x"   # something to lose
  bash restore.sh --list-r2
  bash restore.sh --from-r2 <the file you just made>
  docker compose exec postgres psql -U mahek -d mahekone \
    -c "select * from drill"            # must now say: relation does not exist
```

If the drill table is gone, the restore replaced the database with the dump and
your backups work. If it is still there, nothing was restored — stop and find
out why before you rely on it.

---

## Releasing the handset app

**The APK is built and published by the `MBOS APK` workflow, never from a
laptop.** Actions → MBOS APK → Run workflow, or:

```bash
gh workflow run "MBOS APK" --ref main \
  -f api_base=https://one.mahekindia.com -f publish=true
```

`workflow_dispatch` and not a push trigger, deliberately: sideloading has no
staged rollout and no rollback, so the person pressing the button is the
release. `publish: false` builds it and attaches it to the run without putting
it in front of anybody, which is how you try one before shipping it.

**BUMP `expo.version` AND `android.versionCode` FIRST, in the same PR as the
change or in one of its own.** It stayed at `1.0.0` for the first year, so
every handset in the field reported the same string whatever it was running and
`mbos_devices.app_version` could not answer the only question it exists for —
"is this the bug we fixed, or has that fix not reached him". The first release
where that bit was the check-in radius: it refuses a salesman at a shop door,
so "it will not let me check in" is a support call, and the first thing the
office needs is which build is in his hand. `versionCode` is what Android
itself compares, and it is what `nativeBuildVersion` reports beside the
version, so move both. Nothing pins either — `runtimeVersion` is the
`fingerprint` policy precisely so that it does not.

**One run makes TWO APKs**, one per processor (`plugins/withLeanAndroid.js`):
`/downloads/mbos.apk` is 64-bit ARM, as it always was, and
`/downloads/mbos-32bit.apk` is for the cheap 32-bit "Android Go" phones that
answered the 64-bit file with "App not installed". Both are signed, checked
and published by the same steps, and `mbos.json` names both (`url`, `url32`),
so the in-app update check hands each phone the file it can install and the
download page offers the 32-bit one under "Download for older phones". Android
older than 7.0 cannot run MBOS at all — that is React Native's own floor.

**`api_base` is baked into the bundle** and cannot be changed after the build,
so a build made against the wrong one is a broken binary rather than a wrong
setting. The workflow refuses anything that is not https or that ends in a
slash, before it builds.

**The signature is checked against the committed keystore in the run**, with
`apksigner` rather than `keytool -printcert -jarfile` — a modern release APK
carries no JAR signature at all, so keytool finds nothing and a check written
that way silently verifies nothing. A wrong key installs perfectly on a clean
phone and fails only on the salesman who already has the app, so this is the
step that must not be skipped.

Publishing writes to two places, answering two questions: R2 keeps every
release under a versioned name and outlives any one droplet, and the droplet
holds the single stable file `/downloads/mbos.apk`. Caddy serves that off the
droplet's own disk — nothing serves `/downloads` from R2. The link people are
given is the page, `https://one.mahekindia.com/download/mbos`, which carries the
download button, how to sign in and the version read from `mbos.json`.

**Do not build a release by hand and `scp` it up.** It skips the signature
check, the versioned archive and the record of what was shipped, and it puts
the release back on whichever laptop has a JDK — which is the situation this
workflow exists to end. Local `gradlew assembleRelease` is for trying a change
on your own phone.

## Releasing the Factory app (Android)

The Factory app is a native Android app (`factory-mobile/`, Expo). Its
screens are on the phone, so a change to them reaches the floor only through
a release; what the server accepts and posts to the ERP changes with every
deploy, because every job goes through `/api/factory/rpc`.

```bash
gh workflow run "Factory APK" --ref main -f site=https://one.mahekindia.com -f version=2.0.0 -f publish=true
```

`site` is baked into the APK and cannot be changed afterwards. It signs with
the MBOS release key and puts `factory.apk` and `factory.json` on the droplet
beside `mbos.apk`. Every build's versionCode is 100 + the run number, so it
installs over the earlier Trusted Web Activity build (same package, same key)
as an update. Floor staff install it from
`https://one.mahekindia.com/download/factory`.

### Over the air, from 2.1.1

Every Factory APK from 2.1.1 carries expo-updates (EAS project
`@dasabhinaba34/mahek-factory`, channel `production`). It checks on launch,
downloads in the background and applies on the NEXT launch. 2.1.0 and older
have no updates at all and need the APK.

The runtime is the APP VERSION (`runtimeVersion.policy: appVersion`), which the
workflow stamps from its `version` input. An update reaches exactly the APKs
built with the version it was published under, so a JS-only fix for 2.1.1
phones is published with `version` still `2.1.1` in `app.json`:

```bash
cd factory-mobile
EXPO_PUBLIC_SITE=https://one.mahekindia.com npx eas-cli@latest update \
  --branch production --platform android --environment production \
  --message "what changed" --non-interactive
```

Forgetting `EXPO_PUBLIC_SITE` falls back to `extra.site`, which is production
too, but say it anyway.

**The update carries `app.json` as the repo has it, `versionCode` 100 included**
— the workflow stamps the real code only into the APK. A phone running an
update used to read its own code from the update, believe it was build 100,
and ask for the APK it already had after every install (9 December 2026;
fixed by `apkCode` in `factory-mobile/src/update.ts`, which reads the code
built into the APK). Phones still on a bundle from before that fix need the
update published with the APK's code stamped in, so set
`expo.android.versionCode` to the one `/downloads/factory.json` names before
`eas update`, and do not commit it. ANY native change (a new Expo module, a plugin, a
permission) needs a new version and a new APK: an update cannot carry native
code, and published under the old version it would load on a binary without it.

### Making the Factory app ring

The same Firebase setup as MBOS below, for a second app. In the SAME Firebase
project: Your apps → Add app → Android, package **`in.mahek.factory`**, download
its `google-services.json`, and store the whole file as the repository secret
**`FACTORY_GOOGLE_SERVICES_JSON`**. Then give Expo the Google service account key
for the `mahek-factory` project (`npx eas-cli@latest credentials -p android`
from `factory-mobile/`). It takes a new APK. Without it the app works and does
not ring, and the workflow's log carries a warning.

**Deploy the server before releasing an APK** that calls a new op.

## Push notifications

**Until this is done, no handset can receive a push.** Every notification the
office sends still lands on the in-app bell, but nothing reaches the lock
screen: on Android a push token needs Firebase built into the APK, and on
2026-10-03 not one active handset held a token. It takes two credentials, both
from one Firebase project, and someone with the Google account has to create
it.

1. **Create the Firebase project.** console.firebase.google.com → Add project
   (e.g. `mahek-mbos`). Analytics is not needed.
2. **Register the Android app.** Project settings → Your apps → Add app →
   Android, package name **`in.mahek.mbos`** (it must match `app.json`
   exactly). Download `google-services.json`.
3. **Give it to the APK build.** GitHub → Settings → Secrets and variables →
   Actions → New repository secret, named **`MBOS_GOOGLE_SERVICES_JSON`**,
   with the whole file pasted as the value. The `MBOS APK` workflow writes it
   into the build and names it in `app.json` for that build only.
4. **Let Expo send through it.** Firebase → Project settings → Service
   accounts → Generate new private key (a JSON file). Then, from `mbos-app/`:
   `npx eas-cli@latest credentials -p android` → production → Google Service
   Account → *Manage your Google Service Account Key for Push Notifications
   (FCM V1)* → upload that file. Or the same from expo.dev → the `mbos`
   project → Credentials. Without this the handsets get tokens and Expo
   refuses to deliver to them.
5. **Ship an APK** (`MBOS APK` workflow, after the version bump — see
   "Releasing the handset app"). This is native, so an over-the-air update
   cannot carry it. Its run log says "Firebase configured for this build";
   a warning instead means the secret was not found.
6. **Check it worked.** Once salesmen have installed it and opened the app,
   `mbos_devices.push_token` fills in, and Profile on the handset says push is
   on. The handset's own punch-out reminder then switches itself off, because
   the office's notification has taken over.

## Shipping to the handset without reinstalling it

**Most changes to MBOS no longer need an APK.** `expo-updates` is wired in:
JavaScript, assets, copy and engine rules travel over the air, and a handset
picks the new bundle up in the background and runs it the next time it opens.

The project is `@dasabhinaba34/mbos`
(`713eb7ff-b462-48c8-9b6a-b89d60bc9bbd`), and the same project id is what makes
PUSH NOTIFICATIONS work — `registerForPush` reads `extra.eas.projectId` and
returned early for as long as it was missing, which is why nine devices held
zero push tokens between them.

```bash
cd mbos-app && npx eas-cli@latest update --branch production --message "what changed"
```

**THE CHANNEL IS PINNED IN `app.json`, and it has to be.** A build made by
`eas build` gets its channel stamped in by EAS; ours are built by gradle in the
`MBOS APK` workflow, so nothing stamps anything. Without
`updates.requestHeaders["expo-channel-name"]` the handset asks for updates on no
channel at all and quietly receives none — a publish that goes green and
reaches nobody, which is the same failure mode as a run dispatched with
`publish: false`. It is set to `production`, and `eas update --branch
production` is what feeds it.

**What can never go over the air:** anything native — a new native module, a
permission, an Expo SDK bump, and `EXPO_PUBLIC_API_BASE`, which is inlined into
the bundle at build time. Those are an APK, always.

**`runtimeVersion` is what enforces that**, and it is the `fingerprint` policy
rather than `appVersion` on purpose. The version is bumped by hand at release
time, which means it is bumped when somebody remembers — it sat at `1.0.0`
through the whole first year — so tying the runtime to it would let a native
change keep the same runtime and an update would happily push JS to a build
that cannot run it. A fingerprint hashes the native project, so it changes when
the native side does, whether or not anybody remembered anything.

**An update never delays a launch.** `fallbackToCacheTimeout` is 0 and the check
is not awaited: the app opens on the bundle it has, downloads the new one
behind it, and runs it next time. It deliberately does not `reloadAsync()` —
restarting the app under somebody with a half-filled order form on screen would
lose real work to deliver a cosmetic change.

**Which build a handset is running is printed on its Sync screen.** "Running the
build that was installed" means the embedded bundle; anything else names the
update. Without that, "the fix is not on my phone" and "the fix does not work"
look identical from the office.

## Protecting main

Every push to `main` deploys to the app the accounts team is using, so `main`
only moves through a pull request whose CI is green. That is a repository
ruleset, and its whole definition is `.github/rulesets/main.json`:

- **No direct pushes, no force-pushes, no deleting the branch.**
- **A pull request is the only way in**, merged as a merge commit or a squash.
  It needs no approving review — this is a one-account repository and GitHub
  does not let anybody approve their own PR — but every review thread has to be
  resolved first.
- **All five CI jobs must pass**: `ci`, `image`, `stack`, `bootstrap-packages`
  and `links`, reported by GitHub Actions. The branch does not have to be up to
  date with `main` first: with many branches open at once that is a rebase per
  merge, and the deploy runs the checks again on the merged commit anyway.
- **A repository admin may bypass it through a pull request only** — the way
  out on the day a check is broken for a reason that is not the change, never a
  way to push straight to `main`.

Apply it, or re-apply it after changing the file, with `gh` signed in as an
admin:

```bash
scripts/apply-branch-ruleset.sh
```

It creates the ruleset the first time and updates it in place after that. On
the web it is Settings → Rules → Rulesets → New ruleset → Import a ruleset,
with the same file. Edit the FILE, not the settings page — a change made only
in the browser is overwritten the next time somebody runs the script.

**Renaming or adding a CI job means editing the ruleset in the same PR.** A
required check is matched by job id, and one that never reports leaves every
pull request waiting for it with nothing saying why. `branch-ruleset.test.ts`
fails the build when the two files disagree.

## The customer-facing host (track.mahekindia.com)

Tracking links (`/t/…`, `/track/…`) and vendor POs (`/po/…`) go to people
outside Mahek, so they go out on their own host instead of the workspace's.
The same app answers both; on the public host it refuses every other path with
a 404, and on the workspace host it sends those three paths to the public one
(308), so links already sent keep working. Until `PUBLIC_LINK_HOST` is set the
app behaves exactly as before. In this order:

1. **DNS** — an `A` record `track` → the droplet's IP in the mahekindia.com
   zone (DigitalOcean → Networking → Domains). Wait until
   `dig +short track.mahekindia.com` answers.
2. **Caddy** — the Caddyfile and docker-compose.yml on the droplet are copied
   by hand, not deployed: copy both, then
   `docker compose up -d caddy` (it fetches the certificate on the first request).
   Check `https://track.mahekindia.com/t/<a real token>` opens and
   `https://track.mahekindia.com/login` answers 404.
3. **The app** — add `PUBLIC_LINK_HOST=track.mahekindia.com` to
   `/opt/mahekone/.env` and `docker compose up -d app`. New WhatsApp links are
   written on the public host from then on.

Undo is step 3 in reverse: remove the line and restart the app.

## Day to day

```bash
docker compose ps                      # what is running
docker compose logs -f app             # the app
docker compose logs --tail=100 postgres
docker compose restart app
free -h                                # memory — the number to watch
docker stats --no-stream
```

**Rolling back** is naming the previous image:

```bash
sed -i 's|^IMAGE=.*|IMAGE=registry.digitalocean.com/mahekone/app:<sha>|' .env
docker compose up -d app
```

The droplet keeps its newest three images plus the live one, and that is what
a rollback uses — `docker compose up -d app` runs a tag already on the box
without asking the registry. The registry itself keeps `latest`, the tag
production is on and the one before it (it kept three until October 2026; see
the registry quota above). This used to read "old tags stay in the registry for a week", which
sounded like a policy and was only a description of what nobody had got round
to deleting; the registry filled up twice on the strength of it. Three is what
500 MB holds at ~130 MB an image, and the droplet's three local images are
what a rollback reaches now. A rollback that also has to
undo a migration is a different and harder thing — restore the dump.

**Jobs by hand** still work; they run on your laptop against the droplet
through a tunnel:

```bash
ssh -N -L 5433:127.0.0.1:5432 deploy@<droplet-ip> &
DATABASE_URL="postgres://mahek:<password>@127.0.0.1:5433/mahekone" \
  npx tsx --conditions=react-server scripts/run-job.ts nightly
```

---

## When to resize again

The box was 1 GiB until 16 Nov 2026, when the app's 320 MB heap filled every
30-60 minutes under a busy day and the process died mid-request — the team saw
"This screen could not be drawn" each time. It is 2 GiB / 1 vCPU now ($12),
with the heap at 704 MB and `shared_buffers` at 256 MB. Resizing changes
nothing on its own: those two numbers in `deploy/docker-compose.yml` are what
use the memory, and the droplet's copy is edited by hand. The next step is
4 GiB / 2 vCPU ($24) — one reboot, about five minutes, reversible — when any of
these appear:

- swap sitting above ~500 MB rather than spiking and clearing
- the DigitalOcean memory alert firing more than occasionally
- the sheet projection or the nightly job starting to time out

Resize **RAM and CPU only**. Growing the disk is permanent and cannot be
undone.

### Why more memory did not make the pages faster

Memory stopped the crashes; it was never what made a page slow. **Every page is
drawn on the server by one Node process, and a Node process draws one thing at
a time.** With 1 vCPU, Node, Postgres and Caddy also share that one core. So
when ten people click at once, nine of them wait in a queue behind whichever
page is being drawn. Measured on 16 Nov 2026 (demo data, the production build,
Node and Postgres pinned to one core, then given two):

| People opening the CRM dashboard at once | 1 core, 1 Node | 2 cores, 1 Node | 2 cores, 2 Node |
|---|---|---|---|
| 1  | 0.25 s | 0.12 s | — |
| 10 | 1.41 s | 0.72 s | 0.60 s |
| 20 | 2.29 s | 1.35 s | 0.99 s |

The production book is far larger than the demo one, so the real numbers are
bigger, but the shape is the same: the wait grows with how many people are
working, not with which screen they are on. That is the signature of too little
CPU, and no amount of RAM changes it.

**See it on the real box first.** `bash page-speed.sh` (copied with the other
files in step 2) reads Caddy's access log and prints every screen's p50 and
p95 for the last 24 hours, sorted by the total time the team spent waiting on
it. Run it before and after the resize; it is the only measurement that
includes everybody else's requests.

### Going to 2 vCPU with two Node processes

1. **Resize** to a 4 GiB / 2 vCPU droplet — **Premium AMD or Premium Intel**
   (faster cores than Regular, a few dollars more), or **CPU-Optimized** if the
   budget allows (dedicated cores, nobody else's workload on them). RAM and CPU
   only, as above. A Regular 2 vCPU droplet still helps; the CPU-Optimized one
   is the only kind whose CPU time is never shared with other customers.
2. **Copy the three files** this needs: `deploy/docker-compose.yml`,
   `Caddyfile`, `deploy/restart.sh` (and `deploy/page-speed.sh`) to
   `/opt/mahekone/`, as in step 2.
3. **Add to `/opt/mahekone/.env`:**

   ```bash
   COMPOSE_PROFILES=scale
   APP_UPSTREAMS=app:3000 app2:3000
   APP_HEAP_MB=768
   DATABASE_POOL_MAX=8
   PG_MAX_CONNECTIONS=30
   PG_SHARED_BUFFERS=1GB
   PG_EFFECTIVE_CACHE=2GB
   ```

   Two processes × 8 connections is 16, under 30 with room for `psql` and the
   nightly job. With nothing added, every value stays exactly what it was on
   the 2 GiB box, so copying the files alone changes nothing.
4. **`cd /opt/mahekone && bash restart.sh`.** Postgres restarts once for the new
   memory settings (a few seconds); `app2` starts; Caddy starts sending each
   request to whichever process is less busy.

From then on every deploy replaces the two **one at a time** (`restart.sh`), so
the few seconds with no app at each deploy are gone too.

**Do not set `COMPOSE_PROFILES=scale` on a 1 vCPU or 2 GiB box.** Two processes
on one core take turns on it and are no faster; two 768 MB heaps beside
Postgres do not fit in 2 GiB.

To undo it: delete those lines from `.env`, then

```bash
cd /opt/mahekone && docker compose rm -sf app2 && bash restart.sh
```

(Compose does not stop a service whose profile was switched off; `rm -sf`
stops and removes it, and `restart.sh` puts Caddy back on `app` alone.)

## What you gave up

Worth remembering when something is missing rather than broken:

- **No preview deployments.** One environment, and `main` is it.
- **A few seconds of downtime per deploy** while the container swaps. Someone
  mid-save sees an error and retries.
- **Rollback is a minute, not a click.**
- **Nobody else is watching this machine.** Automatic security updates are on,
  it reboots at 03:30 if a patch needs it, and the rest is yours.
