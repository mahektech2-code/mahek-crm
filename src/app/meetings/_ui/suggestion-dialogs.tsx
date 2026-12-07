"use client";

import { CardGrid } from "@/components/ui/card-grid";
import { useState } from "react";
import { CustomerSearchField, type PickedCustomer } from "@/components/crm/customer-search-field";
import { useToast } from "@/components/ui/toast";
import { addSuggestion, dismissSuggestion } from "@/lib/actions/meetings";
import type { SuggestionView } from "@/lib/meetings/service";
import { Av, ConfBadge, dueWords, XIcon } from "./kit";

/* ---------------------------------------------------------------------------
 * THE TWO DIALOGS A DECISION GOES THROUGH, in Meetings and in Tasks alike:
 * one suggestion, edited before it is added; and several, confirmed together,
 * grouped by the person each lands on.
 * ------------------------------------------------------------------------- */

export type PersonOption = { id: string; name: string; role: string | null };
export type AppOption = { key: string; label: string };

const PRIOS = [
  { key: "low", label: "Low" },
  { key: "normal", label: "Normal" },
  { key: "high", label: "High" },
  { key: "urgent", label: "Urgent" },
];

export function TaskEditor({
  sug,
  people,
  apps,
  onClose,
  onDone,
  onTranscript,
}: {
  sug: SuggestionView;
  people: PersonOption[];
  apps: AppOption[];
  onClose: () => void;
  /** After it was added or dismissed. */
  onDone: () => void;
  /** Open the meeting on this line, where the editor is over the record. */
  onTranscript?: () => void;
}) {
  const toast = useToast();
  const [title, setTitle] = useState(sug.title);
  const [note, setNote] = useState(sug.note ?? "");
  const [assigneeId, setAssigneeId] = useState(sug.assigneeId ?? "");
  const [dueDate, setDueDate] = useState(sug.dueDate);
  const [dueTime, setDueTime] = useState(sug.dueTime ?? "");
  const [priority, setPriority] = useState(sug.priority);
  const [app, setApp] = useState(sug.app);
  const [customer, setCustomer] = useState<PickedCustomer | null>(null);
  const [remark, setRemark] = useState(true);
  const [proof, setProof] = useState(false);
  const [busy, setBusy] = useState<null | "add" | "dismiss">(null);
  const [error, setError] = useState<string | null>(null);
  const who = people.find((p) => p.id === assigneeId);
  const decided = sug.status !== "pending";

  async function add() {
    setBusy("add");
    setError(null);
    const r = await addSuggestion(sug.id, { title, note: note.trim() || null, assigneeId: assigneeId || null, dueDate, dueTime: dueTime || null, priority, app, remarkRequired: remark, proofRequired: proof, customerId: customer?.id ?? null });
    setBusy(null);
    if (!r.ok) return setError(r.error);
    toast.push(r.message ?? "Added to Tasks");
    onDone();
  }
  async function dismiss() {
    setBusy("dismiss");
    const r = await dismissSuggestion(sug.id);
    setBusy(null);
    if (!r.ok) return setError(r.error);
    toast.push("Suggestion dismissed");
    onDone();
  }

  return (
    <div className="scrim over" role="dialog" aria-modal="true" aria-label="Suggested task" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg md">
        <div className="dh">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="eb">
              Suggested task · from <span className="mono">{sug.meetingRef}</span>
            </div>
            <div className="dt" style={{ marginTop: 2 }}>{title || sug.title}</div>
            <div style={{ fontSize: 13, color: "#33415c", marginTop: 2 }}>{sug.meetingTitle}</div>
          </div>
          <ConfBadge confidence={sug.confidence} />
          <button className="ix" aria-label="Close" onClick={onClose}>
            <XIcon />
          </button>
        </div>
        <div className="dbody">
          {sug.quote ? (
            <div style={{ padding: "12px 14px", background: "#f7f9fc", border: "1px solid #e8edf4", borderRadius: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#5e6b85" }}>
                <span>
                  Where it came from{sug.at ? <> · <span className="mono">{sug.at}</span></> : null}
                  {sug.speaker ? ` · ${sug.speaker}` : ""}
                </span>
                {onTranscript ? (
                  <button onClick={onTranscript} style={{ marginLeft: "auto", border: 0, background: "none", padding: 0, color: "#5223e0", fontSize: 12 }}>
                    Open in the transcript
                  </button>
                ) : (
                  <a href={`/meetings/all?open=${sug.meetingId}&tab=transcript${sug.lineSeq ? `&line=${sug.lineSeq}` : ""}`} style={{ marginLeft: "auto", fontSize: 12 }}>
                    Open in the transcript
                  </a>
                )}
              </div>
              <div className="serif" style={{ fontSize: 15.5, color: "#0f1b33", marginTop: 3 }}>“{sug.quote}”</div>
            </div>
          ) : null}
          <label>
            <span className="fl">Task</span>
            <input className="ctl" value={title} onChange={(e) => setTitle(e.target.value)} disabled={decided} />
          </label>
          <label>
            <span className="fl">
              Note <span className="opt">optional</span>
            </span>
            <textarea className="ctl" rows={3} value={note} onChange={(e) => setNote(e.target.value)} disabled={decided} placeholder="Anything the person needs to know. The meeting and the quote are added for them." />
          </label>
          <CardGrid min={180} gap="gap-3">
            <label>
              <span className="fl">
                Assign to <span style={{ color: "#b3261e" }}>*</span>
              </span>
              <select className="ctl" value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} disabled={decided}>
                <option value="">{sug.saidName ? `Choose — the notes said “${sug.saidName}”` : "Choose a person"}</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.role ? ` · ${p.role}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="fl">
                Due <span style={{ color: "#b3261e" }}>*</span>
              </span>
              <input type="date" className="ctl" value={dueDate} onChange={(e) => setDueDate(e.target.value)} disabled={decided} />
            </label>
            <label>
              <span className="fl">
                Time <span className="opt">optional</span>
              </span>
              <input type="time" className="ctl" value={dueTime} onChange={(e) => setDueTime(e.target.value)} disabled={decided} />
            </label>
          </CardGrid>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-end" }}>
            <div>
              <span className="fl">Priority</span>
              <div className="seg" role="group" aria-label="Priority">
                {PRIOS.map((p) => (
                  <button key={p.key} type="button" className={priority === p.key ? "on" : ""} onClick={() => setPriority(p.key)} disabled={decided}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <label style={{ flex: "1 1 160px" }}>
              <span className="fl">Goes to</span>
              <select className="ctl" value={app} onChange={(e) => setApp(e.target.value)} disabled={decided}>
                {apps.map((a) => (
                  <option key={a.key} value={a.key}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            <div style={{ flex: "1 1 220px" }}>
              <span className="fl">
                Customer <span className="opt">optional</span>
              </span>
              {decided ? <input className="ctl" disabled value="—" /> : <CustomerSearchField value={customer} onChange={setCustomer} />}
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 20, fontSize: 13.5, color: "#0f1b33" }}>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={remark} onChange={(e) => setRemark(e.target.checked)} disabled={decided} />
              Closing needs a remark
            </label>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={proof} onChange={(e) => setProof(e.target.checked)} disabled={decided} />
              Closing needs a screenshot
            </label>
          </div>
          {error ? (
            <div role="alert" style={{ padding: "10px 12px", borderRadius: 7, background: "#fcebea", color: "#b3261e", fontSize: 13 }}>
              {error}
            </div>
          ) : null}
        </div>
        <div className="dfoot">
          <div style={{ flex: 1, minWidth: 0, fontSize: 13, color: "#5e6b85" }}>
            {decided ? (sug.status === "added" ? `Already in ${sug.assigneeName ?? "their"}’s Tasks` : "Dismissed") : who ? `Goes to ${who.name.split(" ")[0]}’s Tasks with this meeting as its source` : "Choose who it is for"}
          </div>
          {!decided && sug.canDecide ? (
            <button className="btn ghost" onClick={dismiss} disabled={!!busy} style={{ color: "#b3261e" }}>
              {busy === "dismiss" ? <span className="spin" /> : null}Dismiss
            </button>
          ) : null}
          <button className="btn" onClick={onClose}>
            {decided ? "Close" : "Cancel"}
          </button>
          {!decided ? (
            <button className="btn pri" onClick={add} disabled={!!busy || !sug.canDecide} title={sug.canDecide ? undefined : "Only whoever logged the meeting, or a Meetings admin, can add it"}>
              {busy === "add" ? <span className="spin" /> : null}Add to Tasks
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function BulkConfirm({
  items,
  today,
  busy,
  onClose,
  onConfirm,
}: {
  items: SuggestionView[];
  today: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const groups = new Map<string, { name: string; ini: string; items: SuggestionView[] }>();
  for (const s of items) {
    const k = s.assigneeId ?? "none";
    const g = groups.get(k) ?? { name: s.assigneeName ?? "Nobody chosen yet", ini: s.initials, items: [] };
    g.items.push(s);
    groups.set(k, g);
  }
  const unassigned = items.filter((s) => !s.assigneeId).length;
  return (
    <div className="scrim over" role="dialog" aria-modal="true" aria-label="Add tasks" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dlg sm">
        <div className="dh">
          <div style={{ flex: 1 }}>
            <div className="eb">Task suggestions</div>
            <div className="dt" style={{ marginTop: 2 }}>
              Add {items.length} task{items.length === 1 ? "" : "s"}?
            </div>
          </div>
          <button className="ix" aria-label="Close" onClick={onClose} disabled={busy}>
            <XIcon />
          </button>
        </div>
        <div className="dbody" style={{ gap: 10 }}>
          <div style={{ fontSize: 13.5, color: "#33415c" }}>Each person sees these in their Tasks straight away, with the meeting each one came from.</div>
          {unassigned ? (
            <div style={{ fontSize: 13, padding: "8px 12px", borderRadius: 7, background: "#fdf3dc", color: "#8a5c05" }}>
              {unassigned} {unassigned === 1 ? "has" : "have"} nobody to go to and will be left waiting — open {unassigned === 1 ? "it" : "them"} and choose a person.
            </div>
          ) : null}
          {[...groups.values()].map((g) => (
            <div key={g.name} className="card" style={{ padding: "10px 14px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, color: "#0f1b33" }}>
                <Av ini={g.ini} small />
                {g.name}
                <span className="cnt" style={{ marginLeft: "auto" }}>{g.items.length}</span>
              </div>
              {g.items.map((i) => (
                <div key={i.id} style={{ fontSize: 13, color: "#33415c", padding: "4px 0 0 30px" }}>
                  {i.title} <span style={{ color: "#5e6b85" }}>· due {dueWords(i.dueDate, today)}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="dfoot">
          <div style={{ flex: 1 }} />
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn pri" onClick={onConfirm} disabled={busy}>
            {busy ? <span className="spin" /> : null}Add {items.length} task{items.length === 1 ? "" : "s"}
          </button>
        </div>
      </div>
    </div>
  );
}
