import { stamp } from "@/lib/format";
import { ADMIN } from "@/lib/admin-routes";
import { activePeople, connections, personRules, reach, recentCalls, toolUse, usageOn } from "@/lib/mcp/admin-service";
import { mcpSettings } from "@/lib/mcp/access-snapshot";
import { today } from "@/lib/recompute";
import { PersonRules } from "@/components/connector/person-rules";
import { DisconnectButton } from "@/components/connector/disconnect-button";
import { AdminPage } from "../_shell/admin-page";
import { requirePlatformAdmin } from "../_shell/context";
import { BtnLink, Card, CardHead, DataTable, Pill, TD, TH } from "../_shell/kit";

/**
 * AI CONNECTOR — who has connected Claude or ChatGPT, what their assistants
 * did this week, and what it cost the server. Any connection can be ended
 * here; who MAY connect is the `connector` grant on the Access screen, and
 * the switches are in Settings → AI assistants.
 */
export default async function ConnectorAdminPage() {
  await requirePlatformAdmin();
  const day = await today();
  const [{ config, settings }, rows, calls, tools, rules, everybody, usage, consent] = await Promise.all([
    mcpSettings(),
    connections(),
    recentCalls(),
    toolUse(),
    personRules(),
    activePeople(),
    usageOn(day),
    reach(),
  ]);
  const who = settings.audience === "everyone" ? "Everyone on the web apps" : "People given the AI connector app";
  const changes = { nobody: "Nobody", managers: "Managers and admins", everyone: "Everyone who may connect" }[settings.writesAudience];
  const people = new Set(rows.map((r) => r.userId)).size;
  const total = tools.reduce((n, t) => n + t.calls, 0);
  const errors = tools.reduce((n, t) => n + t.errors, 0);
  const changesWeek = rows.reduce((n, r) => n + r.changes7d, 0);

  return (
    <AdminPage
      title="AI connector"
      actions={
        <>
          {/* Only meaningful while the audience is "given the app": with "everyone" the grant decides nothing. */}
          {settings.audience === "granted" ? <BtnLink href={ADMIN.accessFor("connector")}>Who holds it</BtnLink> : null}
          <BtnLink href={ADMIN.settingsFor("ai", "assistants")} kind="primary">
            Switches &amp; limits
          </BtnLink>
        </>
      }
      figures={[
        { label: "AI assistant", value: settings.enabled ? "On" : "Off", dot: settings.enabled ? "ok" : "muted", sub: who },
        { label: "Changes", value: settings.writesEnabled ? "On" : "Off", dot: settings.writesEnabled ? "ok" : "muted", sub: settings.writesEnabled ? changes : "read only for all" },
        { label: "Connections", value: String(rows.length), sub: `${people} ${people === 1 ? "person" : "people"}` },
        {
          label: "Requests this week",
          value: String(total),
          sub: `${errors} refused or failed${consent.oldAddressWeek ? ` · ${consent.oldAddressWeek} still on the old /api/mcp address` : ""}`,
        },
        { label: "Changes this week", value: String(changesWeek), sub: `${consent.consented} ${consent.consented === 1 ? "person has" : "people have"} accepted the notice` },
      ]}
    >
      <Card flush>
        <CardHead title="Connections" />
        <DataTable>
          <thead>
            <tr>
              <TH>Person</TH>
              <TH>Assistant</TH>
              <TH>Allowed</TH>
              <TH>Connected</TH>
              <TH>Last used</TH>
              <TH align="right">This week</TH>
              <TH />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <TD colSpan={7} className="text-muted">
                  Nobody has connected an assistant yet.
                </TD>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.id}>
                  <TD className="font-semibold text-ink">{r.person}</TD>
                  <TD>{r.assistant}</TD>
                  <TD>{r.scopes.includes("write") ? <Pill tone="warn">Reads &amp; changes</Pill> : <Pill>Reads</Pill>}</TD>
                  <TD>{stamp(r.connectedAt)}</TD>
                  <TD>{r.lastUsedAt ? stamp(r.lastUsedAt) : "never"}</TD>
                  <TD align="right">
                    {r.calls7d} requests · {r.changes7d} changes{r.errors7d ? ` · ${r.errors7d} failed` : ""}
                  </TD>
                  <TD align="right">
                    <DisconnectButton grantId={r.id} assistant={r.assistant} person={r.person} mine={false} />
                  </TD>
                </tr>
              ))
            )}
          </tbody>
        </DataTable>
      </Card>

      <Card flush>
        <CardHead title="Today, per person" />
        <DataTable>
          <thead>
            <tr>
              <TH>Person</TH>
              <TH align="right">Requests</TH>
              <TH align="right">Rows read</TH>
              <TH align="right">Changes</TH>
              <TH align="right">Orders</TH>
              <TH align="right">Refused</TH>
            </tr>
          </thead>
          <tbody>
            {usage.length === 0 ? (
              <tr>
                <TD colSpan={6} className="text-muted">
                  Nobody has used an assistant today.
                </TD>
              </tr>
            ) : (
              usage.map((u) => (
                <tr key={u.userId}>
                  <TD className="font-semibold text-ink">{u.person}</TD>
                  <TD align="right">{u.calls}</TD>
                  <TD align="right">
                    {u.rows >= config["mcp.dailyRowBudget"] ? <Pill tone="warn">{`${u.rows} · at the limit`}</Pill> : `${u.rows} of ${config["mcp.dailyRowBudget"]}`}
                  </TD>
                  <TD align="right">{`${u.writes} of ${config["mcp.dailyWriteCap"]}`}</TD>
                  <TD align="right">{`${u.orders} of ${config["mcp.dailyOrderCap"]}`}</TD>
                  <TD align="right">{u.refused ? <Pill tone="warn">{String(u.refused)}</Pill> : "0"}</TD>
                </tr>
              ))
            )}
          </tbody>
        </DataTable>
      </Card>

      <Card flush>
        <CardHead title="People with a rule of their own" />
        <PersonRules rules={rules} people={everybody} />
      </Card>

      <Card flush>
        <CardHead title="Tools used this week" />
        <DataTable>
          <thead>
            <tr>
              <TH>Tool</TH>
              <TH align="right">Requests</TH>
              <TH align="right">Failed</TH>
              <TH align="right">Average</TH>
              <TH align="right">Slowest</TH>
            </tr>
          </thead>
          <tbody>
            {tools.length === 0 ? (
              <tr>
                <TD colSpan={5} className="text-muted">
                  No requests this week.
                </TD>
              </tr>
            ) : (
              tools.map((t) => (
                <tr key={t.tool}>
                  <TD className="font-mono text-ink">{t.tool}</TD>
                  <TD align="right">{t.calls}</TD>
                  <TD align="right">{t.errors}</TD>
                  <TD align="right">{t.avgMs} ms</TD>
                  <TD align="right">{t.slowestMs} ms</TD>
                </tr>
              ))
            )}
          </tbody>
        </DataTable>
      </Card>

      <Card flush>
        <CardHead title="Latest requests" />
        <DataTable>
          <thead>
            <tr>
              <TH>When</TH>
              <TH>Person</TH>
              <TH>Tool</TH>
              <TH>Result</TH>
              <TH align="right">Time</TH>
            </tr>
          </thead>
          <tbody>
            {calls.map((c, i) => (
              <tr key={i}>
                <TD>{stamp(c.at)}</TD>
                <TD>{c.person}</TD>
                <TD className="font-mono">
                  {c.tool}
                  {c.write ? " (change)" : ""}
                </TD>
                <TD>{c.ok ? <Pill tone="ok">Done</Pill> : <span title={c.error ?? undefined}><Pill tone="danger">{c.error ? c.error.slice(0, 60) : "Failed"}</Pill></span>}</TD>
                <TD align="right">{c.ms} ms</TD>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </Card>
    </AdminPage>
  );
}
