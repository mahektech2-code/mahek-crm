import Link from "next/link";
import { listUserApps } from "@/lib/access";
import { requireReader } from "@/lib/auth";
import { getConfig } from "@/lib/config/store";
import { stamp } from "@/lib/format";
import { connections } from "@/lib/mcp/admin-service";
import { MCP_PATH } from "@/lib/mcp/paths";
import { appOrigin } from "@/lib/password-reset";
import { DisconnectButton } from "@/components/connector/disconnect-button";
import { ToastProvider } from "@/components/ui/toast";

/* ---------------------------------------------------------------------------
 * /connector — the AI connector's one web screen, opened from the account
 * menu: how to connect Claude or ChatGPT, and the connections this person
 * has, each of which they can end. The app itself has no screens (it is
 * `assistantOnly`), so this is a page on its own rather than an AppFrame.
 * ------------------------------------------------------------------------- */

export const metadata = { title: "AI assistants - MahekOne" };
export const dynamic = "force-dynamic";

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-brand-soft text-[11px] font-semibold text-brand-hover">
        {n}
      </span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}

export default async function ConnectorPage() {
  const user = await requireReader();
  const [apps, config, mine, origin] = await Promise.all([
    listUserApps(user.id),
    getConfig(),
    connections(user.id),
    appOrigin(),
  ]);
  const url = origin + MCP_PATH;
  const held = apps.includes("connector");
  const on = config["mcp.enabled"];

  return (
    <ToastProvider>
      <div className="min-h-screen bg-canvas px-6 py-10">
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-5">
          <div>
            <Link
              href="/apps"
              className="text-[13px] text-muted no-underline hover:underline"
            >
              ← Your apps
            </Link>
            <h1 className="mt-2 text-[24px] leading-8 font-semibold text-ink">
              Use MahekOne from Claude or ChatGPT
            </h1>
            <p className="mt-1 text-[15px] leading-[23px] text-muted">
              Ask about your customers, dues, orders and tasks in your own
              assistant — and, if you allow it, log calls, add reminders and
              raise orders from there. It sees only what you see here.
            </p>
          </div>

          {!on || !held ? (
            <div className="rounded-[4px] border border-warn-soft border-l-[3px] border-l-warn bg-warn-soft px-3.5 py-3 text-sm text-ink">
              {!on
                ? "The AI connector is switched off for everybody at the moment. An administrator can turn it on in Admin Console → Settings → AI assistants."
                : "The AI connector is not on your account. Ask an administrator to give it to you on the Access screen."}
            </div>
          ) : null}

          <section className="rounded-[6px] border border-line bg-surface p-5">
            <h2 className="text-[15px] font-semibold text-ink">
              The address to give your assistant
            </h2>
            <div className="mt-2 rounded-[4px] border border-line bg-canvas px-3 py-2 font-mono text-[13px] break-all text-ink select-all">
              {url}
            </div>
            <div className="mt-4 grid gap-5 md:grid-cols-3">
              <div>
                <div className="text-sm font-medium text-ink">Claude</div>
                <ol className="mt-2 space-y-1.5 text-[13px] leading-5 text-body">
                  <Step n={1}>
                    Settings → Connectors → Add custom connector.
                  </Step>
                  <Step n={2}>Name it MahekOne and paste the address.</Step>
                  <Step n={3}>Connect, sign in here, and allow it.</Step>
                </ol>
              </div>
              <div>
                <div className="text-sm font-medium text-ink">ChatGPT</div>
                <ol className="mt-2 space-y-1.5 text-[13px] leading-5 text-body">
                  <Step n={1}>
                    Settings → Apps &amp; Connectors → Create (developer mode,
                    or added by your workspace admin).
                  </Step>
                  <Step n={2}>Paste the address, with OAuth sign-in.</Step>
                  <Step n={3}>Sign in here and allow it.</Step>
                </ol>
              </div>
              <div>
                <div className="text-sm font-medium text-ink">Claude Code</div>
                <div className="mt-2 rounded-[4px] border border-line bg-canvas px-2.5 py-2 font-mono text-[12px] break-all text-ink">
                  claude mcp add --transport http mahekone {url}
                </div>
                <p className="mt-1.5 text-[13px] leading-5 text-muted">
                  Then run /mcp and choose MahekOne to sign in.
                </p>
              </div>
            </div>
          </section>

          <section className="rounded-[6px] border border-line bg-surface">
            <div className="border-b border-divider px-5 py-3.5 text-[15px] font-semibold text-ink">
              Your connected assistants
            </div>
            {mine.length === 0 ? (
              <p className="px-5 py-4 text-sm text-muted">None yet.</p>
            ) : (
              mine.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center gap-3 border-b border-divider px-5 py-3.5 last:border-b-0"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-ink">
                      {c.assistant}
                    </span>
                    <span className="block text-[13px] text-muted">
                      {c.scopes.includes("write")
                        ? "Reads and makes changes"
                        : "Reads only"}{" "}
                      · connected {stamp(c.connectedAt)} · last used{" "}
                      {c.lastUsedAt ? stamp(c.lastUsedAt) : "never"} ·{" "}
                      {c.calls7d} request{c.calls7d === 1 ? "" : "s"} this week
                    </span>
                  </span>
                  <DisconnectButton
                    grantId={c.id}
                    assistant={c.assistant}
                    mine
                  />
                </div>
              ))
            )}
          </section>
        </div>
      </div>
    </ToastProvider>
  );
}
