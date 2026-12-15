"use client";

import * as React from "react";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, Callout, Field, Input, checkboxClass, cx } from "@/components/ui/primitives";
import { Icon } from "@/components/shell/icons";
import { useToast } from "@/components/ui/toast";
import { linkCustomersAsThirdParty, searchLinkCandidates } from "@/lib/actions/third-party-customer";
import { linkNote, linkRefusal, type LinkCandidate } from "@/lib/third-party-customer-rules";
import { accountTypeLabel } from "@/lib/account-types";

/**
 * LINK AN EXISTING CUSTOMER under a parent customer — the "no duplicates" door.
 *
 * Every customer on the book is searched; a row that cannot be linked is drawn
 * disabled with the reason, from the SAME rule the action refuses on. Picking
 * opens a review that says what linking does before anything is written.
 */
export function LinkDialog({
  parentId,
  parentName,
  preselect,
  onClose,
  onDone,
}: {
  parentId: string;
  parentName: string;
  preselect?: LinkCandidate | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { run, push } = useToast();
  const [q, setQ] = React.useState(preselect?.name ?? "");
  const [rows, setRows] = React.useState<LinkCandidate[]>(preselect ? [preselect] : []);
  const [picked, setPicked] = React.useState<Map<string, LinkCandidate>>(
    () => new Map(preselect && !linkRefusal(preselect, parentId) ? [[preselect.id, preselect]] : []),
  );
  const [note, setNote] = React.useState("");
  const [stage, setStage] = React.useState<"pick" | "review">("pick");
  const [busy, setBusy] = React.useState(false);
  const [searching, setSearching] = React.useState(false);

  /* Search as the person types, a quarter-second behind them. */
  React.useEffect(() => {
    if (q.trim().length < 2) return;
    let alive = true;
    const t = setTimeout(async () => {
      setSearching(true);
      const r = await searchLinkCandidates(parentId, q);
      if (!alive) return;
      setSearching(false);
      if (r.ok) setRows(r.data);
      else push(r.error, "error");
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, parentId, push]);

  const list = [...picked.values()];

  if (stage === "review") {
    return (
      <Modal
        open
        onClose={onClose}
        title={`Link ${list.length} customer${list.length === 1 ? "" : "s"} under ${parentName}?`}
        width={680}
        footer={
          <div className="flex w-full justify-between gap-2">
            <Button onClick={() => setStage("pick")}>Back</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const r = await run(
                    linkCustomersAsThirdParty({ parentId, customerIds: list.map((c) => c.id), note: note.trim() || undefined }),
                  );
                  if (r.ok) onDone();
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Linking…" : `Link ${list.length} customer${list.length === 1 ? "" : "s"}`}
            </Button>
          </div>
        }
      >
        <div className="mb-3 overflow-hidden rounded-[6px] border border-line">
          {list.map((c) => (
            <div key={c.id} className="flex items-center gap-3 border-b border-divider px-4 py-3 last:border-0">
              <div className="min-w-0 flex-1">
                <span className="font-medium text-ink">{c.name}</span>{" "}
                <Badge tone={c.thirdParty ? "muted" : "neutral"}>{accountTypeLabel(c)}</Badge>
                <div className="text-[12px] text-muted">
                  {c.city ?? "-"} · {c.phone ?? "-"}
                </div>
              </div>
              <span className="text-right text-[12px] text-muted">
                {c.primaryParentName ? `stays primary under ${c.primaryParentName}` : `${parentName} becomes primary`}
                {c.thirdParty ? "" : " · becomes third-party"}
              </span>
            </div>
          ))}
        </div>
        <Callout tone="brand" className="mb-3">
          <span>
            <b className="text-ink">Each stays the same customer.</b> Orders, bills, payments, outstanding, calls, targets and
            its sales seat are untouched. It gains the third-party identity and {parentName} as a parent customer. “No longer
            third party” on its record undoes it.
          </span>
        </Callout>
        {note.trim() ? <p className="text-[13px] text-muted">Note on the link: “{note.trim()}”</p> : null}
        <p className="text-[12px] text-muted">No customer record is created. Each link is written to the audit log.</p>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`Link an existing customer under ${parentName}`}
      width={680}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-[13px] text-muted">{picked.size} selected</span>
          <div className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={picked.size === 0} onClick={() => setStage("review")}>
              Review
            </Button>
          </div>
        </div>
      }
    >
      <p className="mb-3 text-[13px] text-muted">Pick one or more customers already on the book. Nothing new is created.</p>
      <Field label="Find a customer">
        <div className="relative">
          <Icon name="search" size={16} className="pointer-events-none absolute top-2.5 left-2.5 text-muted" />
          <Input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Name, town or mobile"
            className="pl-8"
          />
        </div>
      </Field>
      <div className="mt-3 max-h-[330px] overflow-y-auto">
        {q.trim().length < 2 && rows.length === 0 ? (
          <p className="px-1 py-4 text-[13px] text-muted">Type two letters of a name, a town, or four digits of a mobile.</p>
        ) : rows.length === 0 ? (
          <p className="px-1 py-4 text-[13px] text-muted">
            {searching ? "Searching…" : `No customer matches “${q}”. For a shop not on the book, use Add new third party.`}
          </p>
        ) : (
          rows.map((c) => {
            const refusal = linkRefusal(c, parentId);
            const info = refusal ? null : linkNote(c);
            const on = picked.has(c.id);
            return (
              <label
                key={c.id}
                className={cx(
                  "mb-2 flex items-center gap-3 rounded-[6px] border px-3 py-2.5",
                  refusal ? "cursor-not-allowed border-line bg-canvas opacity-70" : "cursor-pointer",
                  on ? "border-brand bg-brand-soft" : !refusal ? "border-line hover:border-line-strong" : "",
                )}
              >
                <input
                  type="checkbox"
                  className={checkboxClass}
                  checked={on}
                  disabled={Boolean(refusal)}
                  onChange={(e) =>
                    setPicked((m) => {
                      const next = new Map(m);
                      if (e.target.checked) next.set(c.id, c);
                      else next.delete(c.id);
                      return next;
                    })
                  }
                />
                <div className="min-w-0 flex-1">
                  <div>
                    <span className="font-medium text-ink">{c.name}</span>{" "}
                    <Badge tone={c.kind === "lead" && !c.thirdParty ? "brand" : c.thirdParty ? "muted" : "neutral"}>
                      {accountTypeLabel(c)}
                    </Badge>
                  </div>
                  <div className="text-[12px] text-muted">
                    {c.city ?? "-"} · {c.phone ?? "-"}
                  </div>
                </div>
                {refusal ? (
                  <span className="max-w-[260px] text-right text-[12px] text-muted">{refusal}</span>
                ) : info ? (
                  <span className="max-w-[260px] text-right text-[12px] text-muted">{info}</span>
                ) : null}
              </label>
            );
          })
        )}
      </div>
      <Field label="Note on the link" optional className="mt-2">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="A route, a rate, a caveat" maxLength={500} />
      </Field>
    </Modal>
  );
}
