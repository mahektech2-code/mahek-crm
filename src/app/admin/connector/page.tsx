import { stamp } from "@/lib/format";
import { ADMIN } from "@/lib/admin-routes";
import { getConfig } from "@/lib/config/store";
import { connections, recentCalls, toolUse } from "@/lib/mcp/admin-service";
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
  const [config, rows, calls, tools] = await Promise.all([getConfig(), connections(), recentCalls(), toolUse()]);
  const people = new Set(rows.map((r) => r.userId)).size;
  const total = tools.reduce((n, t) => n + t.calls, 0);
  const errors = tools.reduce((n, t) => n + t.errors, 0);
  const changes = rows.reduce((n, r) => n + r.changes7d, 0);

  return (
    <AdminPage
      title="AI connector"
      actions={
        <>
          <BtnLink href={ADMIN.accessFor("connector")}>Who holds it</BtnLink>
          <BtnLink href={ADMIN.settingsFor("ai", "assistants")} kind="primary">
            Switches &amp; limits
          </BtnLink>
        </>
      }
      figures={[
        { label: "Connector", value: config["mcp.enabled"] ? "On" : "Off", dot: config["mcp.enabled"] ? "ok" : "muted", sub: config["mcp.writesEnabled"] ? "changes allowed" : "read only" },
        { label: "Connections", value: String(rows.length), sub: `${people} ${people === 1 ? "person" : "people"}` },
        { label: "Requests this week", value: String(total), sub: `${errors} refused or failed` },
        { label: "Changes this week", value: String(changes) },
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
