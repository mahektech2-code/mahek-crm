"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Select, Textarea, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import type { Result } from "@/lib/result";
import { monLabel } from "@/lib/hrms/time";
import { appealAction } from "../scorecard/actions";

/* ---------------------------------------------------------------------------
 * MY SCORECARD (HRMS PRD §7): each published month with what every part is
 * made of and where its figure came from, and a way to question one part. A
 * part nothing could score says so and its weight is shared out, and a figure
 * HR corrected after an appeal shows the original beside the correction.
 * ------------------------------------------------------------------------- */

export type CardView = {
  id: string;
  month: string;
  version: number;
  total: number | null;
  dropped: string[];
  components: { key: string; label: string; weight: number; score: number | null; source: string; evidence: string; corrected: { score: number; reason: string } | null }[];
  appeals: { id: string; component: string; body: string; status: string; response: string | null; correctedScore: number | null; by: string | null }[];
};

const CARD = "rounded-[8px] border border-line bg-surface p-4";

function Appeal({ card }: { card: CardView }) {
  const toast = useToast();
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [component, setComponent] = React.useState(card.components[0]?.key ?? "");
  const [body, setBody] = React.useState("");
  const [err, setErr] = React.useState<string | null>(null);
  const open = card.appeals.some((a) => a.status === "open");
  if (open) return <p className="mt-3 text-[12px] text-muted">Your appeal is with HR. They will answer here.</p>;
  return (
    <div className="mt-4 border-t border-line pt-3">
      <div className="text-[13px] font-bold text-ink">Think a figure is wrong?</div>
      <div className="mt-2 grid gap-2 sm:max-w-[520px]">
        <Field label="The part you are questioning">
          <Select value={component} onChange={(e) => setComponent(e.target.value)}>
            {card.components.map((k) => (
              <option key={k.key} value={k.key}>
                {k.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="What is wrong, and why">
          <Textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} />
        </Field>
        {err ? <div className="text-[12px] text-danger">{err}</div> : null}
        <div>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                const res: Result = await toast.run(appealAction(card.id, { component, body }));
                if (res.ok) {
                  setBody("");
                  router.refresh();
                } else setErr(res.fieldErrors?.[0]?.message ?? res.error);
              } finally {
                setBusy(false);
              }
            }}
          >
            Send to HR
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ScorecardPage({ cards }: { cards: CardView[] | null }) {
  if (!cards) return <div className={cx(CARD, "text-[13px] text-muted")}>Your account is not linked to an employee record yet, so there is no scorecard to show. Ask HR to link it.</div>;
  return (
    <div className="flex max-w-[760px] flex-col gap-4">
      <div>
        <h1 className="text-[20px] font-bold text-ink">My scorecard</h1>
        <p className="mt-1 text-[13px] text-muted">Each month HR has published, what every part is made of, and where its figure came from.</p>
      </div>
      {!cards.length ? <div className={cx(CARD, "text-[13px] text-muted")}>HR has not published a scorecard for you yet.</div> : null}
      {cards.map((c) => (
        <section key={c.id} className={CARD}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[15px] font-bold text-ink">{monLabel(c.month)}</h2>
            <span className="text-[18px] font-bold text-ink">{c.total == null ? "—" : `${c.total} / 100`}</span>
          </div>
          {c.version > 1 ? <p className="mt-1 text-[12px] text-muted">Corrected after an appeal (version {c.version}).</p> : null}
          <table className="mt-3 w-full border-separate border-spacing-0 text-[13px]">
            <tbody>
              {c.components.map((k) => (
                <tr key={k.key}>
                  <td className="border-b border-line py-2 pr-3 align-top">
                    <div className="font-medium text-ink">
                      {k.label} <span className="text-[12px] font-normal text-muted">({k.weight}% of the card)</span>
                    </div>
                    <div className="text-[12px] text-muted">
                      {k.source}
                      {k.evidence ? ` — ${k.evidence}` : ""}
                    </div>
                    {k.corrected ? <div className="mt-0.5 text-[12px] text-success">Corrected after your appeal: {k.corrected.reason}</div> : null}
                  </td>
                  <td className="border-b border-line py-2 text-right align-top tabular-nums">
                    {k.score == null ? <span className="text-[12px] text-muted">Not scored — its weight is shared out</span> : k.corrected ? <span>{k.corrected.score} <span className="text-[12px] text-muted line-through">{k.score}</span></span> : k.score}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {c.appeals.map((a) => (
            <div key={a.id} className="mt-3 rounded-[7px] border border-line p-3 text-[13px]">
              <div className="text-[11px] text-muted">You questioned {a.component} · {a.status}</div>
              <div className="mt-0.5 text-ink">{a.body}</div>
              {a.response ? (
                <div className="mt-2 rounded-[6px] bg-wash p-2">
                  <div className="text-[11px] text-muted">{a.by} answered{a.correctedScore != null ? ` — corrected to ${a.correctedScore}` : ""}</div>
                  <div className="mt-0.5 text-ink">{a.response}</div>
                </div>
              ) : null}
            </div>
          ))}
          <Appeal card={c} />
        </section>
      ))}
    </div>
  );
}
