# The AI connector (MCP) — Claude and ChatGPT on somebody's account

Read this before touching `src/lib/mcp/`, `src/app/mcp`, `src/app/api/mcp`, `src/app/api/oauth`,
`src/app/oauth`, `/connector` or `/admin/connector`.

## What it is

One remote MCP server inside the app at `/mcp` (https://one.mahekindia.com/mcp), speaking Streamable HTTP,
stateless, JSON replies (no SSE), one JSON-RPC message per POST. Claude (web,
desktop, mobile), Claude Code and ChatGPT all connect to the same address.
**No model runs on our server**: the person's own assistant does the thinking
and calls our tools, so the connector costs MahekOne no AI credit.

MahekOne is its own OAuth 2.1 authorization server:

- discovery: `/.well-known/oauth-protected-resource[/mcp]` and
  `/.well-known/oauth-authorization-server` (also answers
  `openid-configuration`), rewritten in `next.config.ts` to
  `/api/oauth/metadata/*`
- dynamic client registration `/api/oauth/register`; PKCE S256 only, public
  clients only (`token_endpoint_auth_method: none`)
- `/oauth/authorize` → sign-in if needed (the `mahekone_after_sign_in` cookie
  brings them back, `safeAfterSignIn` allows only `/oauth/consent?…`) →
  `/oauth/consent` → a plain form POST to `/oauth/consent/decide` (a route, not
  a server action: no action ids, no workday lock on *connecting*)
- `/api/oauth/token` (code and refresh), `/api/oauth/revoke`

A redirect URI must be on a host in `mcp.redirectHosts`; http only for a
loopback host (Claude Code).

## Its address — `/mcp`, and the old `/api/mcp`

The connector moved from `/api/mcp` to `/mcp` on 2026-12-15 (owner's call:
a cleaner address to hand out). `MCP_PATH` in `paths.ts` is the one people
are given — `/connector`, the metadata, the 401's `WWW-Authenticate`.
`/api/mcp` (`LEGACY_MCP_PATH`) still answers, the same handler and the same
tokens, so nobody connected before the move has to reconnect:

- `mcpPathOf` / `MCP_PATHS` decide "is this the connector" everywhere — the
  proxy's cookie-to-bearer swap, `mcpSessionAllows` in `getCurrentUser`.
  Never compare a path to `MCP_PATH` alone again.
- **Each address is its own OAuth resource.** A client checks that the
  protected-resource metadata names the URL it connected to (RFC 9728), so
  `/.well-known/oauth-protected-resource/api/mcp` says `/api/mcp` and `/…/mcp`
  says `/mcp` — next.config.ts passes the suffix as `?for=`, and the 401 from
  each address points at its own metadata. Tokens are not bound to a
  resource, so either address takes either token.
- Both route files write `dynamic` and `maxDuration` out: Next reads segment
  settings from the file, not through a re-export.
- `mcp_calls.via` records which address each call used. Remove `/api/mcp`
  only when it has had no calls for a good while.

## The security model — every part of it is load-bearing

- **An access token IS a `sessions` row** with `mcp_grant_id` set. `proxy.ts`
  deletes every cookie on the connector address and turns `Authorization: Bearer mcpa_…`
  into the session cookie, so everything downstream (`getCurrentUser`, scope,
  capabilities, audit) is the real thing. `getCurrentUser` refuses an MCP
  session on any other path (`mcpSessionAllows`), and a browser cookie can
  never reach it.
- Tokens are stored only as sha256 hashes. Refresh tokens rotate; using an old
  one again (`prev_refresh_hash`) revokes the whole grant.
- A refresh needs the previous access session to still exist — so every
  existing "end their sessions" path (deactivate, password change, Sign-ins
  screen) also ends their assistant connections. Keep it that way.
- **Who may connect is `refusal()` in `policy.ts`, and nothing else answers
  it** — `mayConnect` at consent, `handleMcpPost` on every request, the
  launcher card and `/connector` all call it. In order: `mcp.enabled`; not
  blocked (`mcp_people.blocked_at`); holds at least one WEB app
  (`webAppsHeld` — `field`, `factory` and `connector` do not count, so MBOS-
  and factory-only people are out, owner's rule 2026-12-15, while somebody
  with MBOS AND a web app gets only the web app's tools); and, while
  `mcp.audience` is `granted`, the `connector` app itself. `everyone` drops
  that last step.
- **Access is read fresh on every request** (`accessSnapshot`: four indexed
  reads — active + `access_version`, `app_access`, `app_module_access`,
  `mcp_people`), never cached past it. That is the whole of "an access change
  takes effect on the next call": an app removed, a screen narrowed, a level
  changed, an account closed, a block. The `mcp.*` switches are read straight
  from `app_settings` for the same reason, past `getConfig`'s 30 s cache.
- **`users.access_version`** is moved by triggers (0415) on `app_access`,
  `app_module_access`, `app_screen_access`, `mcp_people`, `employee_reporting`,
  and `users` (role, active, password, employee link, `reports_to_id` — the
  last also moves every manager up the chain, whose team just changed). It
  exists for the caches further down: the SQL views and answers in
  `team-ask-service.ts` key on it through `mcpAccessVersion()`, so a 300 s
  view cannot outlive the access it was built for. A new table that changes
  what somebody may see needs the trigger too.
- **A tool names its screens** (`modules`, per app; `"app"` = any screen of
  it). `toolAccess` lists a tool only if the person holds the app AND one of
  those screens is open to them (`moduleAllowed`, the screens' own rule) —
  a telecaller narrowed to Reminders loses Outstanding. The SQL tools need
  the screen that shows the whole book (`crm.customers`,
  `sales.activity-history`), since one query reaches all of it.
  `mcp-tools.test.ts` fails a tool without `modules` or with an unknown key.
- **Changes** need, in order: `mcp.writesEnabled`, the tool in
  `mcp.writeTools`, the `write` scope chosen at consent, and the person —
  their own rule in `mcp_people.writes` (allowed/denied) beats
  `mcp.writesAudience` (nobody / managers-by-level-in-that-app / everyone).
  A hidden tool called anyway is refused "Not available: <why>" and counted.
- **Which app a tool runs in**: `mcpAppContext` (AsyncLocalStorage). It is the
  first branch of `requestAppId()` in `access-control.ts`, so the level used
  is the one the person holds in THAT tool's app. It is safe because
  `requestHat` still requires a real grant. Requests are stateless and carry
  one tool each, so React's `cache` on `resolveScope` cannot carry one tool's
  app into another's.
- Every call lands in `mcp_calls` (tool, ok, ms, error, args hash). Every
  change also writes ONE audit code, `mcp.change`, with the tool in
  `after_state` — not a code per tool, which would be a sentence per tool in
  `audit-labels.ts`. The action's own audit row is written as well.
- The same change twice within `mcp.duplicateWriteSeconds` is answered from
  the first (assistants retry).
- The workday lock applies to writes exactly as in the app.
- **Money-like writes confirm first** (`preview` on the tool: `raise_order`,
  `record_payment_promise`). Without a valid `confirm_token` the call saves
  NOTHING and returns the preview plus a token (`mcp_previews`, hashed, one
  use, same grant + tool + args hash, `mcp.confirmMinutes`). Changed details
  mean a new preview, never a save.
- **Guardrails**: contact fields are masked in lists of `mcp.maskAboveRows`+
  rows for `mcp.maskContactsFor` (associates by default; one record is never
  masked); daily budgets per person in `mcp_daily` (`mcp.dailyRowBudget`,
  `dailyWriteCap`, `dailyOrderCap`); `mcp.maxConcurrentCalls` process-wide and
  one SQL question at a time per person.
- **The hourly `ai-assistant-watch` job** clears `mcp_calls` past
  `mcp.keepCallsDays`, spent codes and previews, and tells the platform
  admins (`platform.ai_assistant.unusual`, once a day per person and kind,
  plus `mcp.alert` in the audit) about five-times-usual reading, repeated
  refusals, a sweep of customers, or many addresses. Thresholds: `unusual.ts`.

## Never sent out

Pay (`hrms_salaries`, payslips), live location (`mbos_positions`,
`mbos_activity_locations`, `mbos_travel_legs`), handsets (`mbos_devices`),
home pins, secrets, passwords, the Locker vault. The SQL tools read Ask AI's
own temporary views built with `connectorTables()`, which drops
`CONNECTOR_NEVER_TABLES` even for a manager whose modules would let Ask AI
read them. `mcp-tools.test.ts` greps the tools for these names.

## Hiring

`tools/hire.ts`: openings, the pipeline, one candidate and the week's
interviews, read only. They go through `hireContext()` and the Hire screens'
own services, so the Hire role narrows them. Two rules are stricter than the
screens: a role must be set on the Access screen (the level fallback would make
an admin of another app a Hire admin), and an interviewer gets their own
interviews only. Hold reasons, interview places, phone, email, gender, age, CVs,
profiles, messages, documents and answers are never sent: build each answer
field by field, never by spreading a record. `hire-tools.db.test.ts` pins the
roles and the exact fields.

## Explaining an answer, and reading the rule code

Owner's call, 2026-12-15: documentation goes stale, so WHY is answered by the
app itself, and by the code.

- **`explain_call`, `explain_outstanding`, `explain_score`** (`tools/explain.ts`)
  report what the engine decided — its own reason sentence, the points, the
  bills — and never work a rule out again. Adding one for another feature: call
  the service the screen calls; if the engine does not hand back its reason,
  make the ENGINE return it rather than re-deriving it in the tool.
- What an engine does not return is which settings it read. `REASON_SETTINGS`
  and its neighbours in `explain.ts` say that, by key; a test fails a key the
  registry lost. A new `QueueReasonKind` does not compile without an entry.
- **`find_rules`, `read_rule`** give the source of the files named in
  `rule-files.json`, whole, cut by `scripts/docs-index.mjs` into
  `_generated/rules.json` at build — so it is always the code this deployment
  runs. `adminOnly`: administrators of the ADMIN CONSOLE, nobody else.
- `rule-files.json` is an allowlist. Pure rule files only; never sign-in,
  secrets, the Locker, fraud checks, payroll, tracking or handset control (a
  test refuses them). A new engine is not readable until somebody adds it.
  Renaming or deleting a listed file fails the docs index, hence the build:
  change the list in the same commit.

## The three tools that never change

Claude and ChatGPT keep their own copy of the tool list and choose when to read
it again; nothing here can make them, and neither documents acting on
`tools/list_changed` (checked 2026-12-16), which would need a held-open stream
besides. So a new tool is reached without anybody refreshing through
`gateway.ts` (owner's call, 2026-12-16):

- `mahekone_tools` — what this person may use now; with `names`, the fields
  those tools take. `run_lookup` and `run_change` — run one by name. Two, not
  one, because assistants decide whether to ask the person from the read-only
  mark: `run_lookup` refuses every tool with `write: true`.
- `callTool` swaps in the named tool BEFORE any check, so access, the daily
  limits, masking, previews, the duplicate window and the `mcp_calls` row are
  that tool's. Never give one of the three a rule or a power of its own.
- **Their names and inputs are frozen**, pinned in `mcp-tools.test.ts`.
  Changing one makes everybody refresh, the thing they exist to avoid.
- They are not in `TOOLS`, and so not on `/connector`: they open nothing.
- A connection made before they shipped needs one last refresh to get them.
- Input that does not fit is answered with the tool's current fields, for an
  assistant holding an old copy. Even so, prefer adding an optional field to
  renaming one.

## Adding a tool

1. `defineTool` in `src/lib/mcp/tools/<area>.ts`, add it to `tools/index.ts`.
2. `apps`: the apps it belongs to; the person must hold one or it is not even
   listed. `[]` only for something everybody may call.
3. **A read checks scope itself.** Most query and service functions do NOT
   (`getCustomer`, `customerRecordDetail`, contacts, timeline,
   `ratesForCustomer`, `stockForSku`, the ledger) — the screens did it. Use
   `inScope(customerId)` from `tools/customers.ts`, which answers "not found"
   for out-of-scope and missing alike.
4. **A write calls the action the app's own button calls** and `unwrap`s its
   `Result`; never write to the database from a tool. Where the action leaves
   scope to its screen (`logComplaint`), check `inScope` first.
5. Money leaves as `money(paise)` strings, never raw paise. Dates as
   `YYYY-MM-DD`. Lists go through `capped(rows, ctx.maxRows)`.
6. Choices the app validates (call outcomes, reasons) are described from the
   app's own lists (`fieldGuide`), so the tool cannot drift from the form.
7. Run `npm run test` — `mcp-tools.test.ts` checks names, apps, writes and
   the never-sent list.

## Operating it

- Off by default: `mcp.enabled` and `mcp.writesEnabled` live under Admin
  Console → Settings → AI → Other assistants.
- Who: `mcp.audience` — `everyone` on a web app (the default, owner's call
  2026-12-15) or `granted` (only people given the `connector` app,
  `npm run app:grant -- connector <email>`).
- The launcher shows an "AI assistant" card to anybody `refusal` lets in; it
  opens `/connector`, which shows the address, what the assistant can read
  and change for them RIGHT NOW (from `toolAccess`, with what is hidden and
  why), today's use against the limits, what it did, and their connections.
  Pressing Allow records consent (`mcp_people.consented_at`, `CONSENT_VERSION`).
- Admin Console → AI connector (`/admin/connector`): who it is on for,
  every connection, today's use per person, refusals, tool usage, Disconnect,
  and per-person rules — Block (ends their connections too), Allow / Refuse
  changes (`setConnectorRule`, audited as `mcp.rule`).
- Prod needs `APP_URL` set to the public origin (it already is, for password
  resets) — the metadata and the address on `/connector` are built from it.
  Caddy already proxies every path, `/.well-known/*` included.
