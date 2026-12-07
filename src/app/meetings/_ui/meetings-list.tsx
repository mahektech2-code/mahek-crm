"use client";

import { CardGrid } from "@/components/ui/card-grid";
import { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { durationLabel, MEETING_KINDS } from "@/lib/meetings/rules";
import type { MeetingRow } from "@/lib/meetings/service";
import { AvStack, dayShort, PageHead, SearchIcon, StateBadge } from "./kit";
import { NewMeetingButton, OpenMeetingButton } from "./meetings-ui";

export type ListTab = "all" | "review" | "reading" | "reviewed";

const TAB_LABEL: Record<ListTab, string> = { all: "All", review: "Needs review", reading: "AI reading", reviewed: "Reviewed" };
const inTab = (m: MeetingRow, t: ListTab) => t === "all" || (t === "review" ? m.state === "needs_review" : t === "reading" ? m.state === "reading" || m.state === "failed" : m.state === "reviewed");

export function MeetingsList({ rows, tab, view, q, kind, person, people }: { rows: MeetingRow[]; tab: ListTab; view: "table" | "cards"; q: string; kind: string; person: string; people: Array<{ id: string; name: string }> }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [text, setText] = useState(q);
  const href = (set: Record<string, string | null>) => {
    const n = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(set)) {
      if (!v) n.delete(k);
      else n.set(k, v);
    }
    n.delete("open");
    const s = n.toString();
    return s ? `${pathname}?${s}` : pathname;
  };
  const go = (set: Record<string, string | null>) => router.replace(href(set), { scroll: false });
  const shown = rows.filter((m) => inTab(m, tab));
  const filtered = !!(q || kind || person);

  function exportCsv() {
    const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const head = ["Ref", "Date", "Start", "Minutes", "Title", "Type", "People", "Source", "Action items", "Suggested", "In Tasks", "Waiting", "Status", "Summary"];
    const body = shown.map((m) => [m.ref, m.heldOn, m.startsAt ?? "", m.durationMin ?? "", m.title, m.kindLabel, m.people.map((p) => p.name).join("; "), m.sourceLabel, m.actionCount, m.total, m.added, m.pending, m.state, m.summary ?? ""].map((x) => esc(String(x))).join(","));
    const url = URL.createObjectURL(new Blob([[head.join(","), ...body].join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "meetings.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <PageHead title="All meetings" sub="Pasted notes and uploaded files, read by AI into summaries, decisions and suggested tasks.">
        <button className="btn" onClick={exportCsv} disabled={!shown.length}>
          Export
        </button>
        <NewMeetingButton />
      </PageHead>
      <div className="ptabs" role="tablist">
        {(Object.keys(TAB_LABEL) as ListTab[]).map((t) => (
          <Link key={t} role="tab" aria-selected={tab === t} className={`ptab${tab === t ? " on" : ""}`} href={href({ show: t === "all" ? null : t })} scroll={false}>
            {TAB_LABEL[t]}
            <span className="cnt">{rows.filter((m) => inTab(m, t)).length}</span>
          </Link>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 14 }}>
        <form
          style={{ position: "relative", width: 300, maxWidth: "100%" }}
          onSubmit={(e) => {
            e.preventDefault();
            go({ q: text.trim() || null });
          }}
        >
          <label>
            <span className="vh">Find a meeting</span>
            <SearchIcon />
            <input className="ctl" style={{ paddingLeft: 30 }} placeholder="Find by title, person or ref" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() !== q && go({ q: text.trim() || null })} />
          </label>
        </form>
        <label style={{ width: 180 }}>
          <span className="vh">Type</span>
          <select className="ctl" value={kind} onChange={(e) => go({ kind: e.target.value || null })}>
            <option value="">Every type</option>
            {MEETING_KINDS.map((k) => (
              <option key={k.key} value={k.key}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label style={{ width: 180 }}>
          <span className="vh">Person</span>
          <select className="ctl" value={person} onChange={(e) => go({ person: e.target.value || null })}>
            <option value="">Anyone</option>
            {people.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        {filtered ? (
          <button
            className="btn sm ghost"
            onClick={() => {
              setText("");
              go({ q: null, kind: null, person: null });
            }}
          >
            Clear filters
          </button>
        ) : null}
        <div style={{ marginLeft: "auto" }} className="seg" role="group" aria-label="View">
          <Link href={href({ view: null })} scroll={false} className={view === "table" ? "on" : ""}>
            Table
          </Link>
          <Link href={href({ view: "cards" })} scroll={false} className={view === "cards" ? "on" : ""}>
            Cards
          </Link>
        </div>
      </div>

      {view === "table" ? (
        <div className="tw">
          <table className="t" style={{ minWidth: 1000 }}>
            <thead>
              <tr>
                <th>Ref</th>
                <th className="sorted">When ↓</th>
                <th>Meeting</th>
                <th>Type</th>
                <th>Who was there</th>
                <th>Source</th>
                <th style={{ textAlign: "right" }}>Actions</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((m) => (
                <tr key={m.id}>
                  <td className="mono" style={{ fontSize: 12, color: "#5e6b85" }}>{m.ref}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {dayShort(m.heldOn)}
                    {m.startsAt ? `, ${m.startsAt}` : ""}
                    <div style={{ fontSize: 12, color: "#5e6b85" }}>{m.durationMin ? durationLabel(m.durationMin) : "—"}</div>
                  </td>
                  <td style={{ maxWidth: 320 }}>
                    <OpenMeetingButton id={m.id} style={{ fontWeight: 600, color: "#0f1b33", fontSize: 13.5 }}>
                      {m.title}
                    </OpenMeetingButton>
                    <div style={{ fontSize: 12, color: "#5e6b85", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{m.topic || m.summary || " "}</div>
                  </td>
                  <td>
                    <span className="bd b-mute">{m.kindLabel}</span>
                  </td>
                  <td>{m.people.length ? <AvStack people={m.people} /> : <span style={{ color: "#9aa5ba" }}>—</span>}</td>
                  <td>
                    <span className="mono" style={{ fontSize: 11.5, color: "#33415c", display: "inline-block", maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={m.sourceLabel}>
                      {m.sourceLabel}
                    </span>
                  </td>
                  <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{m.actionCount}</td>
                  <td>
                    <StateBadge state={m.state} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!shown.length ? (
            <div style={{ padding: 36, textAlign: "center", color: "#5e6b85" }}>
              {filtered ? "No meeting matches these filters. " : rows.length ? "Nothing in this tab. " : "No meetings yet. "}
              {filtered ? (
                <button className="btn sm" onClick={() => go({ q: null, kind: null, person: null })}>
                  Clear filters
                </button>
              ) : !rows.length ? (
                <NewMeetingButton className="btn sm pri" label="Add the first one" />
              ) : null}
            </div>
          ) : null}
          <div style={{ display: "flex", alignItems: "center", padding: "10px 14px", fontSize: 12, color: "#5e6b85", borderTop: "1px solid #e8edf4" }}>
            <span style={{ flex: 1 }}>
              Showing {shown.length} of {rows.length} meeting{rows.length === 1 ? "" : "s"}
            </span>
            <span>Sorted by when, newest first</span>
          </div>
        </div>
      ) : (
        <CardGrid min={300} gap="gap-3" fill>
          {shown.map((m) => (
            <OpenMeetingButton key={m.id} id={m.id} className="card" style={{ textAlign: "left", padding: 16, display: "flex", flexDirection: "column", gap: 10, font: "inherit", color: "inherit" }}>
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="mono" style={{ fontSize: 11.5, color: "#5e6b85" }}>{m.ref}</span>
                <span style={{ marginLeft: "auto" }}>
                  <StateBadge state={m.state} />
                </span>
              </span>
              <span style={{ fontSize: 15, fontWeight: 700, color: "#0f1b33", lineHeight: 1.3 }}>{m.title}</span>
              <span style={{ fontSize: 13, color: "#33415c", display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{m.summary ?? (m.state === "reading" ? "AI is still reading it." : "No summary yet.")}</span>
              <span style={{ display: "flex", alignItems: "center", gap: 8, marginTop: "auto", paddingTop: 10, borderTop: "1px solid #eef2f7", fontSize: 12, color: "#5e6b85" }}>
                <AvStack people={m.people} max={4} />
                <span>
                  {dayShort(m.heldOn)}
                  {m.startsAt ? `, ${m.startsAt}` : ""}
                </span>
                <span style={{ marginLeft: "auto" }}>{m.actionCount} actions</span>
              </span>
            </OpenMeetingButton>
          ))}
          {!shown.length ? <div style={{ padding: 36, textAlign: "center", color: "#5e6b85", gridColumn: "1/-1" }}>No meeting here.</div> : null}
        </CardGrid>
      )}
    </>
  );
}
