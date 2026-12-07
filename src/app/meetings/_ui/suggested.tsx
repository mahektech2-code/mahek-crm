"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { addSuggestion, addSuggestions, dismissSuggestion, dismissSuggestions, undoSuggestion } from "@/lib/actions/meetings";
import type { SuggestionView } from "@/lib/meetings/service";
import { Av, ConfBadge, dueWords, PageHead, PrioBadge, SearchIcon, SUG_STATUS } from "./kit";
import { BulkConfirm, TaskEditor, type AppOption, type PersonOption } from "./suggestion-dialogs";

/* ---------------------------------------------------------------------------
 * Tasks › Suggested › From meetings. Each row keeps the meeting and the line
 * it came from; nothing is anybody's task until it is added here, one at a
 * time, edited first, or several at once after a confirm that says who gets
 * what.
 * ------------------------------------------------------------------------- */

export type SugTab = "pending" | "added" | "dismissed" | "all";
const TAB_LABEL: Record<SugTab, string> = { pending: "Waiting for review", added: "Added", dismissed: "Dismissed", all: "All" };
const PRIO_FILTER = [
  ["", "Any"],
  ["high", "High"],
  ["normal", "Normal"],
  ["low", "Low"],
] as const;

export function SuggestedScreen({
  rows,
  tab,
  counts,
  people,
  meetings,
  apps,
  filters,
  today,
}: {
  rows: SuggestionView[];
  tab: SugTab;
  counts: { pending: number; added: number; dismissed: number };
  people: PersonOption[];
  meetings: Array<{ id: string; label: string }>;
  apps: AppOption[];
  filters: { q: string; person: string; meeting: string; priority: string };
  today: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const toast = useToast();
  const [text, setText] = useState(filters.q);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<SuggestionView | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const query = (set: Record<string, string | null>) => {
    const n = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(set)) {
      if (!v) n.delete(k);
      else n.set(k, v);
    }
    return n.toString();
  };
  const go = (set: Record<string, string | null>) => {
    setSel(new Set());
    const q = query(set);
    router.replace(q ? `${pathname}?${q}` : pathname, { scroll: false });
  };
  const tabHref = (t: SugTab) => {
    const q = query({});
    return `/tasks/suggested${t === "pending" ? "" : `/${t}`}${q ? `?${q}` : ""}`;
  };
  const filtered = !!(filters.q || filters.person || filters.meeting || filters.priority);
  const pendingRows = rows.filter((r) => r.status === "pending" && r.canDecide);
  const selRows = pendingRows.filter((r) => sel.has(r.id));
  const allSel = pendingRows.length > 0 && selRows.length === pendingRows.length;

  async function run(id: string, p: Promise<{ ok: boolean; message?: string; error?: string }>) {
    setBusy(id);
    const r = await p;
    setBusy(null);
    if (r.ok) toast.push(r.message ?? "Done");
    else toast.push(r.error ?? "That didn't work.", "error");
    setSel((s) => {
      const n = new Set(s);
      n.delete(id);
      return n;
    });
    router.refresh();
  }

  async function addSelected() {
    setBusy("bulk");
    const r = await addSuggestions(selRows.filter((s) => s.assigneeId).map((s) => s.id));
    setBusy(null);
    setConfirm(false);
    if (r.ok) {
      toast.push(r.message ?? "Added");
      for (const f of r.data.failed.slice(0, 3)) toast.push(f.error, "error");
    } else toast.push(r.error, "error");
    setSel(new Set());
    router.refresh();
  }

  async function dismissSelected() {
    setBusy("bulk");
    const r = await dismissSuggestions(selRows.map((s) => s.id));
    setBusy(null);
    if (r.ok) toast.push(r.message ?? "Dismissed");
    else toast.push(r.error, "error");
    setSel(new Set());
    router.refresh();
  }

  return (
    <>
      <PageHead
        eyebrow="Tasks · Suggested"
        title="Suggested from meetings"
        sub="The Meetings app read these out of what was said. Nothing lands in anybody’s list until it is added, and every task keeps the meeting and the moment it came from."
      >
        <Link className="btn" href="/meetings/all">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <path d="M8 3h8l4 4v14H4V3h4z" />
          </svg>
          Open Meetings
        </Link>
      </PageHead>
      <div className="ptabs" role="tablist">
        {(Object.keys(TAB_LABEL) as SugTab[]).map((t) => (
          <Link key={t} role="tab" aria-selected={tab === t} className={`ptab${tab === t ? " on" : ""}`} href={tabHref(t)} scroll={false}>
            {TAB_LABEL[t]}
            <span className="cnt">{t === "all" ? counts.pending + counts.added + counts.dismissed : counts[t]}</span>
          </Link>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 14 }}>
        <form
          style={{ position: "relative", width: 280, maxWidth: "100%" }}
          onSubmit={(e) => {
            e.preventDefault();
            go({ q: text.trim() || null });
          }}
        >
          <label>
            <span className="vh">Find a task</span>
            <SearchIcon />
            <input className="ctl" style={{ paddingLeft: 30 }} placeholder="Find a task or a quote" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() !== filters.q && go({ q: text.trim() || null })} />
          </label>
        </form>
        <label style={{ width: 170 }}>
          <span className="vh">For</span>
          <select className="ctl" value={filters.person} onChange={(e) => go({ person: e.target.value || null })}>
            <option value="">Everyone</option>
            {people.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ width: 250 }}>
          <span className="vh">Meeting</span>
          <select className="ctl" value={filters.meeting} onChange={(e) => go({ meeting: e.target.value || null })}>
            <option value="">Every meeting</option>
            {meetings.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <div className="seg" role="group" aria-label="Priority">
          {PRIO_FILTER.map(([k, l]) => (
            <button key={k} className={filters.priority === k ? "on" : ""} onClick={() => go({ priority: k || null })}>
              {l}
            </button>
          ))}
        </div>
        {filtered ? (
          <button
            className="btn sm ghost"
            onClick={() => {
              setText("");
              go({ q: null, person: null, meeting: null, priority: null });
            }}
          >
            Clear filters
          </button>
        ) : null}
      </div>
      <div className="tw">
        <table className="t" style={{ minWidth: 1080 }}>
          <thead>
            <tr>
              <th style={{ width: 36 }}>
                <input
                  type="checkbox"
                  aria-label="Select every waiting row"
                  checked={allSel}
                  disabled={!pendingRows.length}
                  onChange={() => setSel(allSel ? new Set() : new Set(pendingRows.map((r) => r.id)))}
                />
              </th>
              <th>Suggested task</th>
              <th>For</th>
              <th className="sorted">Due ↑</th>
              <th>Priority</th>
              <th>Goes to</th>
              <th>Source meeting</th>
              <th>AI confidence</th>
              <th style={{ textAlign: "right" }}>Decision</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const pending = s.status === "pending";
              const late = pending && s.dueDate < today;
              return (
                <tr key={s.id} className={sel.has(s.id) ? "sel" : s.status === "dismissed" ? "gone" : undefined}>
                  <td>
                    {pending && s.canDecide ? (
                      <input
                        type="checkbox"
                        aria-label={`Select ${s.title}`}
                        checked={sel.has(s.id)}
                        onChange={() =>
                          setSel((cur) => {
                            const n = new Set(cur);
                            if (n.has(s.id)) n.delete(s.id);
                            else n.add(s.id);
                            return n;
                          })
                        }
                      />
                    ) : null}
                  </td>
                  <td style={{ maxWidth: 340 }}>
                    <button onClick={() => setEditing(s)} style={{ border: 0, background: "none", padding: 0, textAlign: "left", fontWeight: 600, color: "#0f1b33", fontSize: 13.5 }}>
                      {s.title}
                    </button>
                    {s.quote ? (
                      <div className="serif" style={{ fontSize: 13, color: "#5e6b85", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        “{s.quote}”
                      </div>
                    ) : null}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }} title={s.assigneeId ? undefined : "No MahekOne account matched — choose one in Edit"}>
                      <Av ini={s.initials} small guest={!s.assigneeId} />
                      {s.assigneeName ?? <span style={{ color: "#8a5c05" }}>{s.saidName ? `“${s.saidName}”?` : "Nobody"}</span>}
                    </span>
                  </td>
                  <td style={{ whiteSpace: "nowrap", color: late ? "#b3261e" : undefined, fontWeight: late ? 600 : undefined }}>
                    {dueWords(s.dueDate, today)}
                    {s.dueTime ? `, ${s.dueTime}` : ""}
                  </td>
                  <td>
                    <PrioBadge priority={s.priority} />
                  </td>
                  <td>
                    <span className="bd b-mute">{s.appLabel}</span>
                  </td>
                  <td>
                    <Link href={`/meetings/all?open=${s.meetingId}&tab=transcript${s.lineSeq ? `&line=${s.lineSeq}` : ""}`} style={{ fontSize: 13 }}>
                      {s.meetingTitle.length > 34 ? `${s.meetingTitle.slice(0, 33)}…` : s.meetingTitle}
                    </Link>
                    <div style={{ fontSize: 12, color: "#5e6b85" }}>
                      <span className="mono">{s.at ?? s.meetingRef}</span>
                      {s.speaker ? ` · ${s.speaker}` : ""}
                    </div>
                  </td>
                  <td>
                    <ConfBadge confidence={s.confidence} />
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {pending && s.canDecide ? (
                      <span style={{ display: "inline-flex", gap: 6 }}>
                        <button className="btn sm" onClick={() => setEditing(s)}>
                          Edit
                        </button>
                        <button className="btn sm ghost" disabled={busy === s.id} onClick={() => run(s.id, dismissSuggestion(s.id))}>
                          Dismiss
                        </button>
                        <button
                          className="btn sm pri"
                          disabled={busy === s.id || !s.assigneeId}
                          title={s.assigneeId ? undefined : "Choose who it is for first — Edit"}
                          onClick={() => run(s.id, addSuggestion(s.id))}
                        >
                          {busy === s.id ? <span className="spin" /> : null}Add
                        </button>
                      </span>
                    ) : !pending ? (
                      <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                        <span className={SUG_STATUS[s.status].cls} title={s.decidedByName ? `By ${s.decidedByName}` : undefined}>
                          {s.status === "added" ? "In Tasks" : "Dismissed"}
                        </span>
                        {s.canDecide ? (
                          <button className="btn sm ghost" disabled={busy === s.id} onClick={() => run(s.id, undoSuggestion(s.id))}>
                            Undo
                          </button>
                        ) : null}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length ? (
          <div style={{ padding: 40, textAlign: "center", color: "#5e6b85" }}>
            <div style={{ fontWeight: 600, color: "#0f1b33", marginBottom: 4 }}>Nothing here</div>
            {filtered ? "No suggestion matches this tab and these filters." : tab === "pending" ? "Every suggestion is decided. New ones arrive as meetings are read." : "No suggestion in this tab yet."}
          </div>
        ) : null}
        <div style={{ display: "flex", alignItems: "center", padding: "10px 14px", fontSize: 12, color: "#5e6b85", borderTop: "1px solid #e8edf4" }}>
          {rows.length} suggestion{rows.length === 1 ? "" : "s"} · sorted by when they are due
        </div>
      </div>

      {selRows.length ? (
        <div className="bulk" role="region" aria-label="Selected suggestions">
          <span style={{ fontWeight: 600 }}>{selRows.length} selected</span>
          <span style={{ width: 1, height: 20, background: "#3a4763" }} />
          <button className="btn" onClick={dismissSelected} disabled={busy === "bulk"}>
            Dismiss
          </button>
          <button className="btn" onClick={() => setSel(new Set())}>
            Clear
          </button>
          <button className="btn pri" onClick={() => setConfirm(true)} disabled={busy === "bulk"}>
            Add {selRows.length} task{selRows.length === 1 ? "" : "s"}
          </button>
        </div>
      ) : null}

      {confirm ? <BulkConfirm items={selRows} today={today} busy={busy === "bulk"} onClose={() => setConfirm(false)} onConfirm={addSelected} /> : null}
      {editing ? (
        <TaskEditor
          key={editing.id}
          sug={editing}
          people={people}
          apps={apps}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            router.refresh();
          }}
        />
      ) : null}
    </>
  );
}
