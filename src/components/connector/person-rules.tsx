"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Select } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { setConnectorRule } from "@/lib/actions/connector";

type Rule = { userId: string; person: string; blocked: boolean; blockedReason: string | null; writes: string };

const WRITES_WORDS: Record<string, string> = { default: "As the organisation says", allowed: "Allowed", denied: "Refused" };

/**
 * The console's per-person rules: block somebody from the AI assistant, or
 * allow or refuse changes for them alone. Takes effect on their next call.
 */
export function PersonRules({ rules, people }: { rules: Rule[]; people: { id: string; name: string }[] }) {
  const router = useRouter();
  const notify = useToast().push;
  const [who, setWho] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  async function apply(input: Parameters<typeof setConnectorRule>[0]) {
    setBusy(true);
    try {
      const r = await setConnectorRule(input);
      notify(r.ok ? (r.message ?? "Saved.") : r.error, r.ok ? "info" : "error");
      if (r.ok) {
        setWho("");
        setReason("");
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  const noOne = !who ? "Choose a person first" : undefined;
  return (
    <div className="flex flex-col gap-4 px-4 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={who} onChange={(e) => setWho(e.target.value)} className="min-w-[220px]" aria-label="Person">
          <option value="">Choose a person…</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (for a block)" className="min-w-[200px] flex-1" />
        <Button size="sm" variant="dangerOutline" disabled={!who || busy} title={noOne} onClick={() => apply({ userId: who, blocked: true, reason })}>
          Block
        </Button>
        <Button size="sm" disabled={!who || busy} title={noOne} onClick={() => apply({ userId: who, writes: "allowed" })}>
          Allow changes
        </Button>
        <Button size="sm" disabled={!who || busy} title={noOne} onClick={() => apply({ userId: who, writes: "denied" })}>
          Refuse changes
        </Button>
      </div>
      {rules.length === 0 ? (
        <p className="text-sm text-muted">Nobody has a rule of their own — everybody follows the organisation&rsquo;s settings.</p>
      ) : (
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left text-muted">
              <th className="py-1.5 font-medium">Person</th>
              <th className="py-1.5 font-medium">AI assistant</th>
              <th className="py-1.5 font-medium">Changes</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.userId} className="border-t border-divider">
                <td className="py-2 font-medium text-ink">{r.person}</td>
                <td className="py-2">{r.blocked ? `Blocked${r.blockedReason ? ` — ${r.blockedReason}` : ""}` : "Allowed"}</td>
                <td className="py-2">{WRITES_WORDS[r.writes] ?? r.writes}</td>
                <td className="py-2 text-right whitespace-nowrap">
                  {r.blocked ? (
                    <Button size="sm" disabled={busy} onClick={() => apply({ userId: r.userId, blocked: false })}>
                      Unblock
                    </Button>
                  ) : null}{" "}
                  {r.writes !== "default" ? (
                    <Button size="sm" disabled={busy} onClick={() => apply({ userId: r.userId, writes: "default" })}>
                      Back to the organisation&rsquo;s rule
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
