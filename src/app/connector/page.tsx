import Link from "next/link";
import { requireReader } from "@/lib/auth";
import { stamp } from "@/lib/format";
import { MCP_PATH } from "@/lib/mcp/paths";
import { connectorStatus } from "@/lib/mcp/status";
import { appOrigin } from "@/lib/password-reset";
import { DisconnectButton } from "@/components/connector/disconnect-button";
import { ToastProvider } from "@/components/ui/toast";

/* ---------------------------------------------------------------------------
 * /connector — the AI assistant's one web page, opened from the launcher card
 * and the account menu: how to connect Claude or ChatGPT, what the assistant
 * can see and do RIGHT NOW (from the same rule every tool call runs, so the
 * page and the assistant cannot disagree), today's use against the limits,
 * what it did, and the connections — each of which they can end.
 * ------------------------------------------------------------------------- */

export const metadata = { title: "AI assistant - MahekOne" };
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

function Section({ title, children, flush }: { title: string; children: React.ReactNode; flush?: boolean }) {
  return (
    <section className="rounded-[6px] border border-line bg-surface">
      <div className="border-b border-divider px-5 py-3.5 text-[15px] font-semibold text-ink">{title}</div>
      <div className={flush ? "" : "px-5 py-4"}>{children}</div>
    </section>
  );
}

function Chips({ items }: { items: string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((t) => (
        <span key={t} className="inline-flex h-6 items-center rounded-[4px] border border-line bg-canvas px-2 text-[12px] text-body">
          {t}
        </span>
      ))}
    </div>
  );
}

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div className="min-w-0">
      <div className="flex justify-between text-[13px]">
        <span className="text-body">{label}</span>
        <span className="font-medium text-ink tabular-nums">
          {used} of {limit}
        </span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-canvas">
        <div className={pct >= 90 ? "h-1.5 rounded-full bg-warn" : "h-1.5 rounded-full bg-brand"} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

const NEVER = [
  "Salaries and payslips",
  "Live location, trails and travel",
  "Home locations",
  "Passwords, sign-in codes and keys",
  "ID documents and bank details",
  "Anything your own access does not include",
];

export default async function ConnectorPage() {
  const user = await requireReader();
  const [s, origin] = await Promise.all([connectorStatus(user.id), appOrigin()]);
  const url = origin + MCP_PATH;

  return (
    <ToastProvider>
      <div className="min-h-screen bg-canvas px-6 py-10">
        <div className="mx-auto flex w-full max-w-[820px] flex-col gap-5">
          <div>
            <Link href="/apps" className="text-[13px] text-muted no-underline hover:underline">
              ← Your apps
            </Link>
            <h1 className="mt-2 text-[24px] leading-8 font-semibold text-ink">Use MahekOne from Claude or ChatGPT</h1>
            <p className="mt-1 text-[15px] leading-[23px] text-muted">
              Ask about your work in your own assistant. It sees exactly what you see in MahekOne — no more — and the moment your access changes, so does
              what it can do.
            </p>
          </div>

          {s.refused ? (
            <div className="rounded-[4px] border border-warn-soft border-l-[3px] border-l-warn bg-warn-soft px-3.5 py-3 text-sm text-ink">{s.refused}</div>
          ) : (
            <>
              <Section title="Connect your assistant">
                <div className="text-[13px] text-muted">The address to give it</div>
                <div className="mt-1 rounded-[4px] border border-line bg-canvas px-3 py-2 font-mono text-[13px] break-all text-ink select-all">{url}</div>
                <div className="mt-4 grid gap-5 md:grid-cols-3">
                  <div>
                    <div className="text-sm font-medium text-ink">Claude</div>
                    <ol className="mt-2 space-y-1.5 text-[13px] leading-5 text-body">
                      <Step n={1}>Settings → Connectors → Add custom connector.</Step>
                      <Step n={2}>Name it MahekOne and paste the address.</Step>
                      <Step n={3}>Connect, sign in here, and allow it.</Step>
                    </ol>
                  </div>
                  <div>
                    <div className="text-sm font-medium text-ink">ChatGPT</div>
                    <ol className="mt-2 space-y-1.5 text-[13px] leading-5 text-body">
                      <Step n={1}>Settings → Apps &amp; Connectors → Create (developer mode, or added by your workspace admin).</Step>
                      <Step n={2}>Paste the address, with OAuth sign-in.</Step>
                      <Step n={3}>Sign in here and allow it.</Step>
                    </ol>
                  </div>
                  <div>
                    <div className="text-sm font-medium text-ink">Claude Code</div>
                    <div className="mt-2 rounded-[4px] border border-line bg-canvas px-2.5 py-2 font-mono text-[12px] break-all text-ink">
                      claude mcp add --transport http mahekone {url}
                    </div>
                    <p className="mt-1.5 text-[13px] leading-5 text-muted">Then run /mcp and choose MahekOne to sign in.</p>
                  </div>
                </div>
                <p className="mt-4 text-[13px] leading-5 text-muted">
                  What it reads is sent to the assistant&rsquo;s company (Anthropic or OpenAI) to answer you, under your own account with them.
                </p>
              </Section>

              <Section title="What it can do for you right now">
                <div className="flex flex-col gap-4">
                  <div>
                    <div className="mb-1.5 text-[13px] font-medium text-ink">Read</div>
                    {s.reads.length ? <Chips items={s.reads.map((r) => r.title)} /> : <p className="text-sm text-muted">Nothing yet.</p>}
                  </div>
                  <div>
                    <div className="mb-1.5 text-[13px] font-medium text-ink">Change, after you agree</div>
                    {s.changes.length ? (
                      <Chips items={s.changes.map((r) => r.title)} />
                    ) : (
                      <p className="text-sm text-muted">
                        {s.writesEnabled ? "Nothing — changes through an assistant are not allowed for you." : "Nothing — changes through assistants are switched off."}
                      </p>
                    )}
                    {s.changes.length ? (
                      <p className="mt-1.5 text-[13px] text-muted">
                        Only if you tick &ldquo;Also let it make changes&rdquo; when you connect. Orders and payment promises are shown to you before they are saved.
                      </p>
                    ) : null}
                  </div>
                  {s.notOffered.length ? (
                    <details className="text-[13px]">
                      <summary className="cursor-pointer text-muted">Not available to you, and why</summary>
                      <ul className="mt-2 space-y-1.5 text-body">
                        {s.notOffered.map((g) => (
                          <li key={g.why}>
                            <span className="text-muted">{g.why[0].toUpperCase() + g.why.slice(1)}:</span> {g.titles.join(", ")}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  {s.examples.length ? (
                    <div>
                      <div className="mb-1.5 text-[13px] font-medium text-ink">Try asking</div>
                      <ul className="space-y-1 text-[13px] text-body">
                        {s.examples.map((e) => (
                          <li key={e}>&ldquo;{e}&rdquo;</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              </Section>

              <Section title="Today">
                <div className="grid gap-4 sm:grid-cols-3">
                  <Meter label="Rows read" used={s.usedToday.rows} limit={s.limits.rows} />
                  <Meter label="Changes" used={s.usedToday.writes} limit={s.limits.writes} />
                  <Meter label="Orders" used={s.usedToday.orders} limit={s.limits.orders} />
                </div>
                <p className="mt-3 text-[13px] text-muted">
                  Daily limits for assistants only — the app itself is never limited. Phone numbers in long lists are partly hidden; open one customer to see
                  theirs.
                </p>
              </Section>
            </>
          )}

          <Section title="Your connected assistants" flush>
            {s.connections.length === 0 ? (
              <p className="px-5 py-4 text-sm text-muted">None yet.</p>
            ) : (
              s.connections.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center gap-3 border-b border-divider px-5 py-3.5 last:border-b-0">
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-ink">{c.assistant}</span>
                    <span className="block text-[13px] text-muted">
                      {c.scopes.includes("write") ? "Reads and makes changes" : "Reads only"} · connected {stamp(c.connectedAt)} · last used{" "}
                      {c.lastUsedAt ? stamp(c.lastUsedAt) : "never"} · {c.calls7d} request{c.calls7d === 1 ? "" : "s"} this week
                    </span>
                  </span>
                  <DisconnectButton grantId={c.id} assistant={c.assistant} mine />
                </div>
              ))
            )}
          </Section>

          {s.recent.length ? (
            <Section title="What your assistant did" flush>
              {s.recent.map((r, i) => (
                <div key={i} className="flex items-baseline gap-3 border-b border-divider px-5 py-2.5 text-[13px] last:border-b-0">
                  <span className="w-[120px] flex-none text-muted tabular-nums">{stamp(r.at)}</span>
                  <span className="min-w-0 flex-1 text-ink">{r.title}</span>
                  <span className={r.ok ? "text-success" : "text-warn-ink"} title={r.error ?? undefined}>
                    {r.ok ? "Done" : (r.error ?? "Refused").slice(0, 70)}
                  </span>
                </div>
              ))}
            </Section>
          ) : null}

          <Section title="Never leaves MahekOne">
            <Chips items={NEVER} />
          </Section>
        </div>
      </div>
    </ToastProvider>
  );
}
