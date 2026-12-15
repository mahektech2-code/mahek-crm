# The Studio

<!-- Moved verbatim out of AGENTS.md so it loads only when needed. Read AGENTS.md first. -->

**THE STUDIO WAS A SEPARATE APP, AND IS ONE OF THESE NOW.** It began as
`mahek-promotional-studio`: its own repository, its own sign-in, SQLite files,
and a read-only HTTP feed out of this repo to learn who the leads and
customers were. Deploying it meant a second Node process on a droplet with one
CPU and a gigabyte already half a gigabyte into swap, plus a second copy of
MahekOne to serve the feed, plus a tunnel. Inside MahekOne all three go away:
the book is read through `scopedToUsers` like every other list, the grant is
`app_access`, and the only new process is none. `lib/studio/domain`,
`lib/studio/renderer` and `lib/studio/templates` are that repository's code,
carried over with their tests; what was rewritten is where things are stored
and who may see them.

**A POSTER IS STORED AS ITS RECIPE, never as its pixels.** `studio_posters`
holds the design id AND VERSION, the language, the wording, the poster-only
edits, the sender's name and a snapshot of the recipient as they stood. A
design version is immutable once published — a refresh is a new version and
the old one is kept as an archived folder — so the row redraws the same
picture next year, a CRM edit cannot repaint an old poster, and the database
does not grow by a megabyte every time somebody wishes a shop a happy Diwali.
The image routes draw on request and keep a small in-process cache.

**THE RENDERER DRAWS ONE POSTER AT A TIME.** `render-service.ts` sets sharp to
one thread and a small cache and runs every render through a limiter of one,
because the box is shared with the CRM, the ERP and Postgres. A bulk run
therefore stores recipes and draws nothing; the ZIP and the poster pages draw
when somebody asks, queued. Fifty posters in a ZIP take a minute; fifty
renders in parallel would push the CRM into swap.

**WHO A POSTER CAN BE MADE FOR is scope, and three lists.** Leads, customers
and LOST leads — a lost lead is greeted with the lead designs, because it has
never bought anything, and is listed apart because winning somebody back is a
different conversation from welcoming them. Do Not Contact still lets a
poster be made and downloaded and says in red not to send it; the WhatsApp
button is withheld for it and for `whatsapp_dnd`. Nothing is ever sent by
MahekOne: WhatsApp opens a chat with the message written, the phone's share
sheet takes the picture, and every way out is recorded in
`studio_poster_shares`.

**APPROVING A DESIGN IS A MODULE, OFF BY DEFAULT.** Anybody holding Designs
may upload artwork and place fields on it; the draft is theirs alone.
Publishing it to everybody is `studio.approve`, which the Access screen
starts unticked and `npm run app:grant` leaves out too — both write the
default modules as rows. Somebody has to tick it; a Studio administrator
holds it regardless, as every `offByDefault` module is held. Approval draws the design twice (sample
text, where anything not fitting is an ERROR; deliberately long names, where
shortening is a WARNING), stores the preview, and writes the manifest once.
An approved upload is never edited; a change is a new upload.

**An uploaded design lives in file storage and the database, and is read from
a folder.** The renderer and loader read files, so `registry-service.ts`
writes each approved upload out as the same folder format the shipped
designs use, under the OS temp directory, and rebuilds the registry when the
set of approved ids and versions changes. The folder is a cache; a wiped
`/tmp` or a second process rebuilds it from the row.

**SHARP IS IN THE IMAGE AGAIN, AND `studio/` IS COPIED BESIDE `server.js`.**
The Dockerfile used to delete sharp as weight for a switched-off image
optimiser; the renderer is sharp, so it stays, with fontconfig for Pango. The
designs and fonts are read by path, which no file trace sees, so they are
copied by hand — and the image build draws one line of Latin, Devanagari and
Gujarati and FAILS if any of them comes back empty, because the first person
to find out otherwise would be making a Hindi poster.

**The festival calendar is data, and it says what it does not know.**
`studio/templates/festival-calendar.json` lists dates per year with their
source; an entry with no source is drawn "Unverified date", and nothing is
extrapolated past its coverage. Birthdays and anniversaries are one shared
list, edited by version so two people cannot silently overwrite each other.
There is no birthday design yet, so those remind and do not make a poster.

**THE TEMPLATE LIBRARY PUBLISHES AT ONCE, AND NOTHING IS PUBLISHED THAT THE
REGISTRY WOULD REJECT.** `/studio/designs` is the shared library: every
published design, shipped or uploaded, searchable by name, occasion, language
and uploader. Whoever holds `studio.designs` uploads a JPG, JPEG, PNG or WebP
(no PDF; PSD is exported to JPG or PNG first) and publishes their own draft
(`publishDesign`) when `studio.publishImmediately` is on (the default);
off, only a holder of `studio.approve` publishes (`approveDesign`). Both
go through ONE function, `publishRow`, which runs the placement checks, draws
EVERY declared language with sample text and with long names, and then writes
the candidate as the folder it would be and runs the registry's own loader on
it (`validateCandidate`). A design the loader would exclude — a missing
language, wording that fails the copy or customer rules, a wrong-size
background — is refused with the reason and stays a draft. English is
mandatory; Hindi and Gujarati are optional per design, each with wording typed
for it (nothing is translated), drawn in its own script's font.

**ARCHIVE, RESTORE, VERSIONS, ORIGINALS.** The uploader archives their own
design; whoever holds `studio.approve` archives or restores anybody's. WHO
archived it is on the row (`archived_by_id`): an uploader restores only what
they archived themselves, so an approver's archive stays theirs to undo. An
archived design, and every earlier version of a design, is read by the
registry as an ARCHIVED COPY of its version (`<id>-v<version>`, `versionOf`),
never listed and never offered for a new poster, so every poster already made
keeps drawing. A NEW VERSION (`reviseDesign`, or new artwork of the same
shape through the upload route's `revisesId`) is a private draft that, on
publish, moves the design to its next version IN ONE TRANSACTION: the version
being replaced is saved whole in `studio_design_versions` first. A published
version is never edited. The ORIGINAL upload is kept in file storage beside the
normalised background (`source_ref`, `source_format`); `/tmp` holds only a
rebuildable cache, and a registry built after a folder could not be written is
never remembered, so the next request tries again.

**AN OVERSIZED PICTURE IS COMPRESSED BEFORE IT IS REFUSED, AND NEVER RESIZED**
(`renderer/output.ts`). A PNG over 3 MB is redrawn with a 256-colour palette; a
JPEG aims for 400 KB and, at its lowest quality, is kept up to 2 MB. Artwork
with a photograph or grain used to fail publishing with a byte count. Publishing
also draws JPEG, because sends and thumbnails use it and a design must not
publish and then fail at the first send.

## The WhatsApp Inbox

**THE INBOX SHOWS WHAT KAPSO SAID ABOUT THE COMPANY NUMBER, AND NOTHING ELSE.**
`/studio/inbox` (module `studio.inbox`, EXPLICIT ONLY — ticked for named people,
never carried by a whole-app grant or by being a Studio manager or admin) is
the inbox for the company WhatsApp number, read and answered inside the Studio — text replies, and a poster or an uploaded picture
sent with its caption. It replaces opening a chat in WhatsApp Web for normal
chat work, but the existing "Open WhatsApp" buttons are untouched until it has
been verified on real conversations. `kapso.ts` is the one place Kapso is
called; the project key (`kapso.apiKey`) and the webhook secret
(`kapso.webhookSecret`) are Admin Console credentials read on the server for
the request that spends them, and never reach a page. The company number is the
setting `studio.whatsapp.number`.

**A CONVERSATION IS SEEN ONLY BY SOMEBODY WHO MAY SEE ITS LEAD OR CUSTOMER.**
Every read (list, search, a thread, mark-read) and every send (text, poster,
forward, bulk) takes the viewer's reach (`resolveStudioScope().scope.userIds`,
`lib/studio/scope.ts`) and matches the conversation's number to a customer through
`scopedToUsers` — the CRM's own ownership and sharing rule. A number that matches
no record in reach is "not there" to the viewer; only the whole-book reader (a
platform administrator) sees an unmatched number. Admin or manager of the Studio
alone is read as a manager, never as the company. The scope rule is the Studio's
own resolver; `scopeForUser` and the other Studio screens are unchanged.
Every send also meets the CRM's contact safeguards in `gate()`: the founder's
WhatsApp switch, a staff-number refusal, `whatsapp.contactsPerWeekLimit` counted
across the CRM's `wa_messages` and the Studio's own sends, any record's do-not-contact
or WhatsApp-DND on the number (in reach or not), and the 24-hour window. Outside
the window a typed reply or a plain poster is refused; only an approved template goes
then (a single poster from its page, `studio.inbox.posterTemplate*`, and Product
Sharing below), and no template name is assumed except Product Sharing's own setting. A bulk send of an uploaded poster answers every recipient (sent,
skipped, failed) live on screen and stores nothing per recipient. "Refresh from Kapso"
answers only whether it ran, and runs at most once per `REFRESH_MIN_SECONDS`.
The Org Chart design-approval routing (`approval-routing.ts`, setting
`studio.approvalByOrgChart`, default OFF) is built but called by nothing.

**IS IT CONNECTED IS ANSWERED FROM KAPSO'S OWN LIST OF NUMBERS.** `connection()`
(`inbox-service.ts`) lists the project's numbers and finds the company number as
a LIVE one: a sandbox number is never shown as the company's WhatsApp, and a
missing key, a refused key, an unreachable Kapso and a number that is not there
each say so on the screen instead of drawing a chat. Nothing is seeded.

**ONE MESSAGE IS ONE ROW, AND A STATUS ONLY MOVES FORWARD.**
`studio_wa_messages` is unique on the WhatsApp message id; a webhook delivery
is remembered by Kapso's idempotency key (`studio_wa_events`), so a retry does
nothing; `/api/studio/whatsapp/webhook` verifies the HMAC-SHA256 signature of
the RAW body before reading anything, and a webhook for another number in the
project is ignored. A message the Studio is sending is reserved under the
browser's own key first, so a double press, a webhook that arrives before the
send call returns, and the refresh that reads the same message back all land on
one row. `mergeStatus` (`domain/inbox.ts`) never demotes read to delivered and
never un-delivers; a lost connection is marked failed AND says it is not known
whether the message went, and is never retried. "Refresh from Kapso" is the
catch-up under the webhook (Kapso retries for about fifty seconds), and brings
in messages written on the phone (`origin: business_app`).

**A REPLY IS REFUSED WHERE WHATSAPP OR THE CRM WOULD REFUSE IT.** A free-form
message or poster needs the customer's last message within 24 hours; a customer
marked do-not-contact or WhatsApp-DND is never messaged from here. The CRM name
is matched at read time on the last ten digits of any phone on the record, and
nothing about the match is stored; only the name and those two flags leave the
CRM.

**LOCAL PREVIEW — SAMPLE DATA IS FOR A DEVELOPER'S MACHINE AND FOR NOBODY ELSE.**
`STUDIO_INBOX_PREVIEW=1` draws invented, clearly labelled conversations and
generic sample pictures held in memory (`inbox-preview.ts`,
`inbox-preview-assets.ts`): nothing is stored, nothing is read from Kapso, and
Send only adds a line to the sample chat. It needs ALL of: not a production
build, the switch, and a database on localhost named `mahekone…`
(`previewAllowed`, `domain/inbox-preview-gate.ts`, pure and tested) — on the
droplet the database host is the container, so a stray variable there changes
nothing. `scripts/local-inbox-preview-posters.ts` makes a few real posters in a
local database for the picker's real-poster path and refuses any other.

**NOT BUILT YET, AND SAID SO ON THE SCREEN.** Starting a conversation from the Inbox screen itself (a poster's page and Product Sharing start one through a template), a preview of a customer's inbound photo, and a
link from an API send into My posters' forwarding history. Webhook events for
messages written on the phone, and whether the Free plan includes webhooks,
are unconfirmed until real conversations flow.

**CANCELLING IN THE STUDIO NEVER UNSENDS** (`0366`). A bulk run's maker may
Cancel run (`cancelBatch`): `studio_batches.cancelled_at` is stamped, its posters
with `share_count = 0` get `removed_at` (off My posters, the run's page and its
ZIP — `getBatch` reads non-removed only), and the shared ones stay. A forward's
uploader may Cancel forward (`cancelForward`, draft or started): status
`cancelled`, every recipient keeps the status the person gave it, and
`openRecipientChat` / `markRecipient` refuse. `alreadySentTo` counts cancelled
forwards too, so somebody already sent the same picture is still a repeat. Both
dialogs are `ConfirmDialog`s that say what already went stays gone.

**A BULK SEND GOES TO WHO WAS TICKED, AND EACH PERSON'S SEND IS READ BACK FROM
THE INBOX.** `sendForwardToRecipients(forwardId, recipientIds?)` takes at most
`SEND_BATCH` (50). With nobody named it leaves out everybody with a live send
BEFORE taking the fifty, never-tried first: it used to take the first fifty rows
every time, so a longer list never reached the rest. A send is reserved under
the client key `fwd-<recipient>`, and `fwd-<recipient>-<n>` for the n-th retry
after a refusal (`forwardSendKey`), so two presses at once make one message and
a refused send can be tried again — one fixed key answered "Sent" for a send
that had failed. Nothing is stored per recipient: `forwardSends` reads it.

**NO ANSWER IS NOT A FAILURE.** A timeout, a dropped line, a 5xx or a missing
message id on the SEND (never on the picture upload) is `unknown`
(`UNSURE_CODES`): nothing goes to them again until the sender presses "It did
not arrive" (`markSendNotArrived`). The forward screen's tabs are `bucketOf`:
"Sent" needs Kapso or the person to say so, an opened chat alone is "Not
confirmed", and an opened chat is sent to only when ticked by hand. A chat may
still be opened for somebody already sent to, with no message written.

**A DEACTIVATED CUSTOMER GETS NOTHING NEW.** Not listed in the Studio's pickers,
skipped with the reason by a new poster, a bulk run, a forward, the bulk send,
the poster send and the poster template. What was already made stays viewable,
and a free-text reply or a picture attached inside an Inbox chat is not blocked.

**A REPLY THAT IS ONLY "STOP" IS AN OPT-OUT.** `isStopMessage` takes the WHOLE
message (stop, unsubscribe, band karo, mat bhejo, बंद करो, मत भेजो), never a
sentence containing it. `optOut`, in the inbound message's own transaction, puts
every record holding the number on WhatsApp DND (which the CRM reads too),
writes `whatsapp_dnd_events` as "Customer reply" and tells the account's owner.
It runs on the webhook and on messages a refresh finds new, never on a first
fill's history.

**ONE PHONE GETS ONE FORWARD, AND A PLACEHOLDER IS NOT A PHONE.**
`sendableNumber` drops a leading 0 or 00 and answers nothing for one digit
repeated or 1234567890. A forward leaves out, with the reason shown on the
confirmation (`previewForward`), anybody on WhatsApp DND, without a usable
number, or on the same number as somebody chosen before them; the bulk send
checks the number again, because records change after a list is started. DND and
no-number rows cannot be ticked in the forward picker. Making a poster for them
is still allowed.

**A REPLY RINGS ONE BELL.** `tellAboutReply` tells whoever each record holding
the number is with, or for a number on no record whoever last wrote to it from
the Studio; one unread notification per person per chat. Without the Inbox the
bell opens the CRM record. A STOP rings its own bell instead.

**THE CRM SEES WHAT THE STUDIO SENT.** The customer timeline's WhatsApp kind and
its count read `studio_activities` handed to Kapso, with the status from the
message row. The CRM's weekly limit counts the Studio's pictures and templates
to that number, and deliberately not its typed replies, which would otherwise
block a bill reminder after an ordinary conversation.

**A RECEIVED FILE IS FETCHED, NEVER STORED.** `/api/studio/inbox/media/<id>`
asks the same gate as the thread and follows the message's link only to
`api.kapso.ai`; a redirect is followed once without the key. Only a picture, PDF,
audio or video is shown; anything else downloads. Kapso does not document how
long its link lasts, and the media id is not stored, so an expired file says so.
"Load older chats" adds a hundred, to a thousand.

**A NUMBER ON NO RECORD CAN STILL SAY STOP** (`studio_wa_stops`, `0385`). Its
last ten digits are kept; the Inbox, bulk sends, the manual chat button of a
forward and the CRM's automatic send all refuse it, including after a record is
added for it. "They want messages again" lifts it (confirmed, audited, never
deleted). A record's own STOP is still `whatsapp_dnd`, changed in the CRM.

**A CHAT WITH A DEACTIVATED CUSTOMER SENDS NOTHING**, typed replies included,
unless a live record shares the number.

## Product Sharing

**PRODUCT SHARING IS A KIND OF FORWARD, SENT AS THE APPROVED `product_sharing`
TEMPLATE.** `studio_forwards.kind` is `forward` (every older row) or
`product_share` (`0407`), which also carries `product_id` and `product_name`
(the name AS SENT, so a catalogue rename never rewrites history). It lives in
Upload & Bulk Forward as a second mode (`/studio/forward?mode=product`), shown
only to somebody holding `studio.inbox`, because the Inbox is what sends it; the
upload route and `createProductShare` check that too. The template is Meta's and
is never created, edited or re-approved from here: an IMAGE header and a fixed
body in which `{{1}}` is the customer's name and `{{2}}` the product's. So a
product share has NO caption — `startForward` stores an empty one whatever is
typed — and nothing about the wording can be edited. The name and language are
settings (`studio.productShare.template` = `product_sharing`,
`…templateLanguage` = `en_US`); blank sends nothing.

**WHAT FILLS THE TWO VALUES** (`domain/product-share.ts`, pure, tested).
`{{1}}` is the contact person where the record names one, else the business,
read from the record at SEND time. `{{2}}` is the catalogue product's name
without its pack (`posterProductName`, the Studio's convention). WhatsApp refuses
a whole template for an empty variable, a new line, a tab or more than four spaces
in a row, so values are folded onto one line, cut at a word (60 / 100
characters), and a person left with an empty one is SKIPPED with the reason —
never sent "-" or a blank.

**THE PICTURE** is uploaded, or taken from My posters (drawn then, as JPEG) or a
picture uploaded before (copied, so the share keeps its own). The catalogue has
no product images; none is invented. One way in: `forward-create.ts`
(`storeForward`), shared with the plain upload.

**EVERYTHING ELSE IS THE FORWARD'S OWN.** Who can be ticked, DND / do-not-contact /
no-number / same-number rules, the per-person Sent / Skipped / Failed answer,
"not confirmed" and `forwardSends`, cancel, and Kapso's later delivered / read /
failed all work unchanged. The send goes through `sendProductShareTemplate`
(`inbox-service.ts`), which reuses `dispatch` and `gate()`: the founder's switch,
DND and STOP on the number, a staff number and the weekly limit still apply; only
the 24-hour window is not asked, as for any approved template. A chat is
started in the Inbox for someone who never wrote. Timeline rows are kind
`product_info`. The manual "open the chat, attach, mark sent" route is hidden for
a share — a template cannot be sent by hand, and marking it would be a claim
nobody made. The plain forward is untouched. Each send still uploads the picture
once per person, as the plain bulk send does.

**LOCAL PREVIEW.** With `STUDIO_INBOX_PREVIEW=1` a product share "sends" into the
in-memory sample chat (`previewTemplateSend`): nothing is sent or stored, and the
run screen's per-person statuses, which are read from stored messages, stay empty.
