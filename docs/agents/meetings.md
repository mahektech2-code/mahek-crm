# Meetings

<!-- Read AGENTS.md first. Tests: lib/meetings/rules.test.ts (engine), lib/meetings/meetings.integration.test.ts (real DB). This file loads only when you touch src/lib/meetings, src/app/meetings or Tasks › Suggested. -->

**A MEETING IS READ, NEVER TRUSTED.** A pasted note, an uploaded file (PDF,
image, DOCX, TXT/MD/VTT/SRT) or a link is stored first, as
`meetings.ai_state = 'reading'`, and `after(() => runRead(...))` in
`lib/meetings/create.ts` reads it once the response has gone. The dialog polls
`meetingProgress` for `ai_stage`. A read still `reading` after 15 minutes is
shown as failed (`STALE_STATE` in the service), because a deploy kills the
process doing it. The queue (`QUEUE_READY`) hides a meeting's suggestions only
while it is being read right now; a failed or killed re-read leaves the earlier
pending ones in Tasks › Suggested. `.doc` is refused: nothing here reads it.

**AI SUGGESTS. A PERSON ADDS.** `runRead` writes `meeting_suggestions` as
`pending` and nothing else. A task exists only after somebody who can decide
(the meeting's owner, a Meetings admin, or a platform admin: `canDecide`)
presses Add, in the record dialog or in **Tasks › Suggested**
(`/tasks/suggested`). `addSuggestion` claims the row (`pending → added`, where
it is still pending) BEFORE calling `createTask`, and rolls the claim back if
the task is refused. Two people pressing Add make one task. The task is made by `createTask` AS
THE DECIDER, under their own Tasks permissions: a Meetings admin who is
ordinary in Tasks can add only for the people below them on the org chart.
That is deliberate — Meetings never widens who somebody can give tasks to; the
answer is the Tasks "give to anyone" permission (a Tasks admin holds it). Each task carries
a `task_events` note naming the meeting and the quoted line.

**UNDO IS ONLY SAFE WHILE NOTHING HAS HAPPENED.** A dismissed suggestion goes
back to the queue. An added one deletes its task only while the task is still
`todo` with no events beyond `created`/`note`. Otherwise Undo is refused and
the task stays.

**WHAT THE PERSON TYPED BEATS WHAT AI READ.** `title_given` and `date_given`
are set when somebody types a title or date (at the source step or in Edit
details). Read again keeps them, and replaces only PENDING suggestions, so a
re-read never undoes a decision. Nor does it bring one back: a fresh suggestion
matching one already added or dismissed (same words, or the same line for the
same person, `alreadyDecided`) is dropped. Read again is claimed in one
`update … where ai_state <> 'reading'`, so a double click starts one read.
Only a CHANGED title or date counts as typed: the new-meeting dialog saves the
AI's own values back through `saveMeetingDetails`.

**PEOPLE ARE MATCHED, NEVER INVENTED.** The model returns names. They become
accounts through the same staff resolver the rest of the suite uses, and a
name it cannot match is a guest (`user_id` null). The model never sees an id.

**THE PROVIDER IS CONFIGURATION, AND STRUCTURED OUTPUT IS NOT TOOL CHOICE.**
`meetings.ai.provider`, `.anthropicModel` and `.openaiModel` are settings;
`ask()` in `lib/meetings/reader.ts` tries the chosen provider, then the other.
Anthropic is called with `output_config.format` (JSON schema): current models
(Sonnet 5.5, Opus 5.5) answer a forced `tool_choice` with a 400. Structured
outputs accept a subset of JSON Schema, so `strictSchema` drops number and
length limits and closes every object. The zod schema still checks the answer
afterwards.

**WHO SEES A MEETING.** `seesAll` (Meetings admin or platform admin) sees
every meeting; everyone else sees the meetings they logged, attended, or have
a suggestion in (`visibleSql`). Files are attachments with parent type
`meeting`; `canRead` asks `canReadMeetingFile`.

**THE RECORD IS A URL.** `?open=<id>&tab=<tab>&line=<seq>` opens the meeting
dialog on any Meetings screen, so a bell or a Tasks row links straight to the
moment. The All meetings list uses `show` for its own tab, because `tab`
belongs to the dialog.

**THE HEADER IS v4.** The v4 header greys every button inside it.
`meetings.css` restores the primary button's white type. Everything else is
scoped under `[data-mt]`, and a card shelf is `CardGrid`
(`layout-rules.test.ts`).

**A LINK IS FETCHED FROM THE OPEN INTERNET ONLY.** `lib/meetings/link-fetch.ts`
puts the private-address check (`privateAddress` in rules) in the socket's own
`lookup`, so the address checked is the address connected to (no DNS
rebinding), follows redirects by hand with every hop checked (five at most),
and counts the body as it arrives (10 MB). Never go back to `fetch()` with
`redirect: "follow"`: a 302 to 169.254.169.254 is the droplet's metadata.
A .docx is inflated with `maxOutputLength`, and the upload route refuses an
oversized `content-length` before reading the body.

**A FILE ADDED LATER JOINS THE TEXT.** Its words are appended to `raw_text`
under a `--- filename ---` line, so Read again reads them. A scan added later
has no words until transcribed, which happens only to a meeting's first file.
