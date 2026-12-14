import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { getConfig } from "@/lib/config/store";
import { authorizeParams, checkAuthorize, mayConnect } from "@/lib/mcp/oauth-service";
import { parseScopes } from "@/lib/mcp/oauth-rules";
import { Button, buttonClass } from "@/components/ui/primitives";

/* ---------------------------------------------------------------------------
 * "Claude wants to connect to your MahekOne account."
 *
 * The consent screen says in words what the assistant will be able to do —
 * the same rule as every review page here — and lets the person keep it to
 * reading even when the assistant asked for more. The answer posts to
 * `./decide`, which checks everything again.
 * ------------------------------------------------------------------------- */

export const metadata = { title: "Connect an assistant - MahekOne" };
export const dynamic = "force-dynamic";

const KEYS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state"] as const;

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-6 py-12">
      <div className="animate-slide-in w-full max-w-[460px] rounded-[6px] border border-line bg-surface p-7">{children}</div>
    </div>
  );
}

export default async function ConsentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = await searchParams;
  const sp = new URLSearchParams();
  for (const k of KEYS) {
    const v = raw[k];
    if (typeof v === "string") sp.set(k, v);
  }
  const user = await getCurrentUser();
  if (!user) redirect(`/oauth/authorize?${sp.toString()}`);

  const p = authorizeParams(sp);
  const check = await checkAuthorize(p);
  if (!check.ok) {
    return (
      <Shell>
        <h1 className="text-[20px] leading-7 font-semibold text-ink">This connection cannot go ahead</h1>
        <p className="mt-2 text-[15px] leading-[23px] text-muted">
          {check.fatal ? check.message : check.description} Nothing was shared. Close this tab and try connecting again from the assistant.
        </p>
      </Shell>
    );
  }

  const refused = await mayConnect(user.id);
  const config = await getConfig();
  const askedToWrite = parseScopes(p.scope).includes("write");
  const writesOn = config["mcp.writesEnabled"];
  const decline = new URL(check.redirectUri);
  decline.searchParams.set("error", "access_denied");
  if (p.state) decline.searchParams.set("state", p.state);

  return (
    <Shell>
      <div className="text-[11px] font-medium tracking-[0.04em] text-brand uppercase">AI connector</div>
      <h1 className="mt-2 text-[20px] leading-7 font-semibold text-ink">
        {check.client.name} wants to connect to your MahekOne account
      </h1>
      <p className="mt-1.5 text-[15px] leading-[23px] text-muted">
        Signed in as <span className="font-medium text-ink">{user.name}</span>. It will act as you, and only ever as far as your own access goes.
      </p>

      {refused ? (
        <>
          <div className="mt-5 rounded-[4px] border border-warn-soft border-l-[3px] border-l-warn bg-warn-soft px-3 py-2.5 text-sm text-ink">{refused}</div>
          <a href={decline.toString()} className={buttonClass({ className: "mt-5" })}>
            Back to {check.client.name}
          </a>
        </>
      ) : (
        <form method="post" action="/oauth/consent/decide" className="mt-5">
          {KEYS.map((k) => (sp.get(k) !== null ? <input key={k} type="hidden" name={k} value={sp.get(k)!} /> : null))}
          <div className="text-sm font-medium text-ink">It will be able to</div>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm leading-[21px] text-body">
            <li>Read what you can see in MahekOne — your customers or your team&rsquo;s, orders, dues, stock, tasks — in the apps you hold.</li>
            <li>Send what it reads to {check.client.name}&rsquo;s provider to answer you. Salaries, home locations, live tracking and passwords are never shared.</li>
          </ul>
          <label
            className="mt-4 flex items-start gap-2.5 rounded-[4px] border border-line px-3 py-2.5 text-sm"
            title={writesOn ? undefined : "Changes from assistants are switched off for everybody at the moment. Allowing them now means they work once an administrator switches them on."}
          >
            <input type="checkbox" name="allow_changes" defaultChecked={askedToWrite} className="mt-0.5" />
            <span>
              <span className="block font-medium text-ink">Also let it make changes</span>
              <span className="block text-muted">
                Log calls, add reminders and notes, raise complaints and orders for approval, and update tasks — as you, recorded as you. It asks before each change.
                {writesOn ? null : " Changes are switched off for everybody right now."}
              </span>
            </span>
          </label>
          <div className="mt-5 flex gap-2.5">
            <Button type="submit" name="decision" value="allow" variant="primary">
              Allow
            </Button>
            <Button type="submit" name="decision" value="deny">
              Cancel
            </Button>
          </div>
          <p className="mt-4 text-[13px] leading-5 text-muted">You can disconnect it at any time from your account page, and an administrator can too.</p>
        </form>
      )}
    </Shell>
  );
}
