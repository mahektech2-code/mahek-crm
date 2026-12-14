# The AI connector (MCP) — Claude and ChatGPT on somebody's account

Read this before touching `src/lib/mcp/`, `src/app/api/mcp`, `src/app/api/oauth`,
`src/app/oauth`, `/connector` or `/admin/connector`.

## What it is

One remote MCP server inside the app at `/api/mcp`, speaking Streamable HTTP,
stateless, JSON replies (no SSE), one JSON-RPC message per POST. Claude (web,
desktop, mobile), Claude Code and ChatGPT all connect to the same address.
**No model runs on our server**: the person's own assistant does the thinking
and calls our tools, so the connector costs MahekOne no AI credit.

MahekOne is its own OAuth 2.1 authorization server:

- discovery: `/.well-known/oauth-protected-resource[/api/mcp]` and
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

## The security model — every part of it is load-bearing

- **An access token IS a `sessions` row** with `mcp_grant_id` set. `proxy.ts`
  deletes every cookie on `/api/mcp` and turns `Authorization: Bearer mcpa_…`
  into the session cookie, so everything downstream (`getCurrentUser`, scope,
  capabilities, audit) is the real thing. `getCurrentUser` refuses an MCP
  session on any other path (`mcpSessionAllows`), and a browser cookie can
  never reach `/api/mcp`.
- Tokens are stored only as sha256 hashes. Refresh tokens rotate; using an old
  one again (`prev_refresh_hash`) revokes the whole grant.
- A refresh needs the previous access session to still exist — so every
  existing "end their sessions" path (deactivate, password change, Sign-ins
  screen) also ends their assistant connections. Keep it that way.
- Who may connect: `mcp.enabled`, an active account, and the **`connector`
  app** granted on the Access screen. Writes need the `write` scope chosen at
  consent AND `mcp.writesEnabled`. All three are re-checked on every call.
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

## Never sent out

Pay (`hrms_salaries`, payslips), live location (`mbos_positions`,
`mbos_activity_locations`, `mbos_travel_legs`), handsets (`mbos_devices`),
home pins, secrets, passwords, the Locker vault. The SQL tools read Ask AI's
own temporary views built with `connectorTables()`, which drops
`CONNECTOR_NEVER_TABLES` even for a manager whose modules would let Ask AI
read them. `mcp-tools.test.ts` greps the tools for these names.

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
- Grant the `connector` app per person (`npm run app:grant -- connector
  <email>`). It has no web screens (`assistantOnly`: no launcher tile); its one
  page is `/connector`, linked from the account menu, which shows the address
  and lets a person end their own connections.
- Admin Console → AI connector (`/admin/connector`): every connection, tool
  usage and timings for the week, and Disconnect.
- Prod needs `APP_URL` set to the public origin (it already is, for password
  resets) — the metadata and the address on `/connector` are built from it.
  Caddy already proxies every path, `/.well-known/*` included.
