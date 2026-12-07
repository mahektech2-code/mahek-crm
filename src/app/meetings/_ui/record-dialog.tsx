"use client";

import { CardGrid } from "@/components/ui/card-grid";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { useToast } from "@/components/ui/toast";
import { addSuggestions, deleteMeeting, dismissSuggestion, loadMeeting, rereadMeeting, addSuggestion, undoSuggestion, saveMeetingDetails } from "@/lib/actions/meetings";
import { durationLabel, flowStep, KIND_LABEL, MEETING_KINDS, READ_STAGES } from "@/lib/meetings/rules";
import type { MeetingDetail, SuggestionView } from "@/lib/meetings/service";
import { Av, ConfBadge, dayLong, dueWords, FileTag, fmtBytes, instantShort, PrioBadge, Sparkle, StateBadge, SUG_STATUS, XIcon } from "./kit";
import { BulkConfirm, TaskEditor, type AppOption, type PersonOption } from "./suggestion-dialogs";

/* ---------------------------------------------------------------------------
 * ONE MEETING, WHOLE: what it was, what AI read out of it, what it suggested
 * and where each suggestion stands, the words themselves and the files.
 * It loads itself (keyed by meeting, so it opens clean), and while AI is
 * still reading it asks again every two seconds.
 * ------------------------------------------------------------------------- */

export type RecordTab = "overview" | "summary" | "actions" | "tasks" | "transcript" | "files";

export function MeetingRecord({
  id,
  tab,
  line,
  today,
  people,
  apps,
  onTab,
  onClose,
  onOpenAsk,
}: {
  id: string;
  tab: RecordTab;
  line: number | null;
  today: string;
  people: PersonOption[];
  apps: AppOption[];
  onTab: (t: RecordTab, line?: number | null) => void;
  onClose: () => void;
  onOpenAsk: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [d, setD] = useState<MeetingDetail | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [editing, setEditing] = useState<SuggestionView | null>(null);
  const [bulk, setBulk] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editDetails, setEditDetails] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await loadMeeting(id);
    if (r.ok) setD(r.data);
    else setFailed(r.error);
  }, [id]);

  useEffect(() => {
    let alive = true;
    loadMeeting(id).then((r) => {
      if (!alive) return;
      if (r.ok) setD(r.data);
      else setFailed(r.error);
    });
    return () => {
      alive = false;
    };
  }, [id]);

  const reading = d?.aiState === "reading";
  useEffect(() => {
    if (!reading) return;
    const t = setInterval(() => {
      loadMeeting(id).then((r) => r.ok && setD(r.data));
    }, 2000);
    return () => clearInterval(t);
  }, [reading, id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !editing && !bulk && !deleting && !editDetails) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editing, bulk, deleting, editDetails]);

  async function after(p: Promise<{ ok: boolean; message?: string; error?: string }>) {
    const r = await p;
    if (r.ok) {
      if (r.message) toast.push(r.message);
    } else toast.push(r.error ?? "That didn't work.", "error");
    await load();
    router.refresh();
    return r.ok;
  }

  if (failed) {
    return (
      <div className="scrim" role="dialog" aria-modal="true" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div className="dlg sm">
          <div className="dh">
            <div className="dt" style={{ flex: 1 }}>Meeting</div>
            <button className="ix" aria-label="Close" onClick={onClose}>
              <XIcon />
            </button>
          </div>
          <div className="dbody">{failed}</div>
        </div>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="scrim" role="dialog" aria-modal="true" aria-busy="true">
        <div className="dlg tall" style={{ alignItems: "center", justifyContent: "center", color: "#5e6b85", gap: 10 }}>
          <span className="spin" /> Opening the meeting…
        </div>
      </div>
    );
  }

  const pending = d.suggestions.filter((s) => s.status === "pending");
  const step = flowStep(d.state, d.added);
  const members = d.people.filter((p) => p.userId);
  const guests = d.people.filter((p) => !p.userId);
  const tabs: Array<{ key: RecordTab; label: string; count?: number }> = [
    { key: "overview", label: "Overview" },
    { key: "summary", label: "Summary" },
    { key: "actions", label: "Action items", count: d.actions.length },
    { key: "tasks", label: "Suggested tasks", count: pending.length },
    { key: "transcript", label: "Transcript" },
    { key: "files", label: "Files", count: d.files.length || (d.rawLength ? 1 : 0) },
  ];
  const model = d.aiModel ?? "AI";
  const sourceLabel = d.sourceKind === "paste" ? "pasted notes" : d.sourceLabel;
  const footNote = reading ? "AI is still reading this meeting" : d.state === "failed" ? "AI could not read it — read it again from More" : pending.length ? `${pending.length} of ${d.total} suggestions waiting` : d.total ? "Every suggestion from this meeting is decided" : "No tasks were suggested";

  function summaryText() {
    if (!d) return "";
    return [
      `${d.title} — ${dayLong(d.heldOn)}${d.startsAt ? `, ${d.startsAt}` : ""}`,
      d.people.length ? `People: ${d.people.map((p) => p.name).join(", ")}` : "",
      "",
      d.summary ?? "",
      d.decisions.length ? `\nDecisions:\n${d.decisions.map((x) => `• ${x}`).join("\n")}` : "",
      d.suggestions.filter((s) => s.status !== "dismissed").length
        ? `\nActions:\n${d.suggestions
            .filter((s) => s.status !== "dismissed")
            .map((s) => `• ${s.title} — ${s.assigneeName ?? s.saidName ?? "?"}, by ${dayLong(s.dueDate)}`)
            .join("\n")}`
        : "",
      `\n${d.ref}`,
    ]
      .filter((x) => x !== null)
      .join("\n")
      .trim();
  }

  async function share() {
    try {
      await navigator.clipboard.writeText(summaryText());
      toast.push("Summary copied — paste it anywhere");
    } catch {
      toast.push("Your browser would not copy it. Select the summary and copy it.", "error");
    }
  }

  function printPdf() {
    setMore(false);
    if (!d) return;
    const w = window.open("", "_blank", "width=820,height=1000");
    if (!w) return toast.push("Allow pop-ups to download the PDF.", "error");
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    const list = (h: string, xs: string[]) => (xs.length ? `<h2>${h}</h2><ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
    w.document.write(`<!doctype html><html><head><title>${esc(d.ref)} · ${esc(d.title)}</title><style>
      body{font-family:Geist,system-ui,sans-serif;color:#0f1b33;margin:40px;line-height:1.55;font-size:13.5px}
      h1{font-size:22px;margin:0}h2{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#5e6b85;margin:22px 0 6px}
      .m{color:#5e6b85;margin:4px 0 16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e8edf4;padding:6px 8px;text-align:left;font-size:12.5px}th{background:#0f1b33;color:#fff}
    </style></head><body>
      <div class="m">${esc(d.ref)} · ${esc(KIND_LABEL[d.kind] ?? d.kind)}</div><h1>${esc(d.title)}</h1>
      <div class="m">${esc(dayLong(d.heldOn))}${d.startsAt ? `, ${esc(d.startsAt)}` : ""}${d.durationMin ? ` · ${esc(durationLabel(d.durationMin))}` : ""}${d.place ? ` · ${esc(d.place)}` : ""}<br>${esc(d.people.map((p) => p.name).join(", "))}</div>
      <h2>Summary</h2><p>${esc(d.summary ?? "")}</p>
      ${list("Key points", d.keyPoints)}${list("Decisions", d.decisions)}${list("Risks raised", d.risks)}${list("Left open", d.questions)}
      ${d.suggestions.length ? `<h2>Tasks</h2><table><tr><th>Task</th><th>For</th><th>Due</th><th>Status</th></tr>${d.suggestions.map((s) => `<tr><td>${esc(s.title)}</td><td>${esc(s.assigneeName ?? s.saidName ?? "—")}</td><td>${esc(dayLong(s.dueDate))}</td><td>${esc(SUG_STATUS[s.status].label)}</td></tr>`).join("")}</table>` : ""}
    </body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 300);
  }

  function whatsapp() {
    setMore(false);
    window.open(`https://wa.me/?text=${encodeURIComponent(summaryText())}`, "_blank", "noopener");
  }

  return (
    <>
      <div className="scrim" role="dialog" aria-modal="true" aria-label={d.title} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div className="dlg tall">
          <div className="dh">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="eb">
                Meeting · <span className="mono">{d.ref}</span> · {d.kindLabel}
              </div>
              <div className="dt" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginTop: 2 }}>
                {d.title}
                <StateBadge state={d.state} />
              </div>
              <div style={{ fontSize: 13, color: "#33415c", marginTop: 2 }}>
                {[`${dayLong(d.heldOn)}${d.startsAt ? `, ${d.startsAt}` : ""}`, d.durationMin ? durationLabel(d.durationMin) : null, d.place].filter(Boolean).join(" · ")}
              </div>
              {d.people.length ? (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                  {members.map((p, i) => (
                    <span key={`m${i}`} className="chip">
                      <Av ini={p.initials} small />
                      {p.name}
                      {p.role ? <span style={{ color: "#5e6b85" }}>· {p.role}</span> : null}
                    </span>
                  ))}
                  {guests.map((g, i) => (
                    <span key={`g${i}`} className="chip" title="Not a MahekOne account">
                      <Av ini={g.initials} small guest />
                      {g.name}
                      <span style={{ color: "#8a5c05" }}>· {g.role ? `${g.role} · ` : ""}guest</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", position: "relative" }}>
              <button className="btn sm" onClick={share} disabled={!d.summary}>
                Share summary
              </button>
              <button className="btn sm" aria-haspopup="menu" aria-expanded={more} onClick={() => setMore((m) => !m)}>
                More{" "}
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              {more ? (
                <div className="pop menu" role="menu" style={{ top: 38, right: 40, width: 230, padding: "4px 0" }} onMouseLeave={() => setMore(false)}>
                  {d.canEdit ? (
                    <button role="menuitem" disabled={reading} onClick={() => { setMore(false); after(rereadMeeting(d.id)); }}>
                      Read again with AI
                    </button>
                  ) : null}
                  {d.canEdit ? (
                    <button role="menuitem" onClick={() => { setMore(false); setEditDetails(true); }}>
                      Edit details
                    </button>
                  ) : null}
                  <button role="menuitem" onClick={printPdf}>
                    Download as PDF
                  </button>
                  <button role="menuitem" onClick={whatsapp} disabled={!d.summary}>
                    Send on WhatsApp
                  </button>
                  <button role="menuitem" onClick={() => { setMore(false); onOpenAsk(); }}>
                    Ask AI about it
                  </button>
                  {d.canEdit ? (
                    <button role="menuitem" onClick={() => { setMore(false); setDeleting(true); }} style={{ color: "#b3261e" }}>
                      Delete meeting…
                    </button>
                  ) : null}
                </div>
              ) : null}
              <button className="ix" aria-label="Close" onClick={onClose}>
                <XIcon />
              </button>
            </div>
          </div>
          <div className="dtabs" role="tablist">
            {tabs.map((t) => (
              <button key={t.key} role="tab" aria-selected={tab === t.key} className={`dtab${tab === t.key ? " on" : ""}`} onClick={() => onTab(t.key)}>
                {t.label}
                {t.count ? <span className="cnt">{t.count}</span> : null}
              </button>
            ))}
          </div>

          {tab === "overview" ? (
            <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
              <div style={{ display: "grid", gridTemplateColumns: "280px minmax(0,1fr)", minHeight: "100%" }}>
                <dl style={{ background: "#edf1f7", padding: 20, margin: 0, borderRight: "1px solid #e8edf4", display: "grid", gap: 14, alignContent: "start" }}>
                  {[
                    ["Ref", d.ref],
                    ["Type", d.kindLabel],
                    ["When", `${dayLong(d.heldOn)}${d.startsAt ? `, ${d.startsAt}` : ""}`],
                    ["Length", d.durationMin ? durationLabel(d.durationMin) : "Not said"],
                    ["Where", d.place ?? "Not said"],
                    ["Source", d.sourceKind === "link" && d.sourceUrl ? d.sourceUrl : sourceLabel],
                    ["Read by", reading ? "Reading now" : d.aiState === "failed" ? "Could not be read" : d.aiModel ? `${d.aiModel}${d.readAt ? ` · ${instantShort(d.readAt)}` : ""}` : "Saved without AI"],
                    ["Logged by", `${d.createdByName} · ${instantShort(d.createdAt)}`],
                  ].map(([l, v]) => (
                    <div key={l}>
                      <dt className="eb">{l}</dt>
                      <dd style={{ margin: "2px 0 0", fontSize: 14, color: "#0f1b33", overflowWrap: "anywhere" }}>{v}</dd>
                    </div>
                  ))}
                </dl>
                <div style={{ padding: "20px 24px", display: "grid", gap: 18, alignContent: "start", minWidth: 0 }}>
                  <ol style={{ display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", gap: 4, margin: 0, padding: 0, listStyle: "none" }} aria-label="Meeting flow">
                    {["Logged", "Read by AI", "Reviewed", "Tasks sent"].map((l, i) => (
                      <li key={l} style={{ display: "grid", gap: 4 }}>
                        <span style={{ height: 6, borderRadius: 999, background: i < step ? "#1d7a45" : i === step ? (d.state === "failed" ? "#b3261e" : "#6835fb") : "#e8edf4" }} />
                        <span style={{ fontSize: 11.5, ...(i === step ? { fontWeight: 600, color: "#0f1b33" } : i < step ? { color: "#33415c" } : { color: "#9aa5ba" }) }}>{l}</span>
                      </li>
                    ))}
                  </ol>
                  {reading ? (
                    <div className="aibox" style={{ padding: "12px 14px", display: "flex", gap: 10, alignItems: "center" }}>
                      <span className="spin" />
                      <span style={{ flex: 1 }}>
                        <b>{READ_STAGES[Math.min(d.aiStage, READ_STAGES.length - 1)]}</b> — the summary and suggestions appear here when it is done.
                      </span>
                    </div>
                  ) : d.state === "failed" ? (
                    <div className="next" style={{ borderColor: "#efc9c5", background: "#fcebea" }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="eb" style={{ color: "#b3261e" }}>AI could not read it</div>
                        <div style={{ fontSize: 13.5, color: "#0f1b33", marginTop: 2 }}>{d.aiError ?? "Something went wrong while reading."}</div>
                      </div>
                      {d.canEdit ? (
                        <button className="btn pri" onClick={() => after(rereadMeeting(d.id))}>
                          Read again
                        </button>
                      ) : null}
                    </div>
                  ) : pending.length ? (
                    <div className="next">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="eb" style={{ color: "#5223e0" }}>Next step</div>
                        <div style={{ fontSize: 15, fontWeight: 600, color: "#0f1b33", marginTop: 2 }}>
                          Review {pending.length} suggested task{pending.length === 1 ? "" : "s"}
                        </div>
                        <div style={{ fontSize: 13, color: "#33415c" }}>Add each to the person’s Tasks, edit it first, or dismiss it.</div>
                      </div>
                      <button className="btn pri" onClick={() => onTab("tasks")}>
                        Review suggestions
                      </button>
                    </div>
                  ) : null}
                  <section>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                      <span className="eb">Summary</span>
                      <span className="bd b-ai" style={{ height: 18, fontSize: 11 }}>
                        ✦ AI
                      </span>
                    </div>
                    <p style={{ margin: 0, lineHeight: 1.65, color: d.summary ? "#0f1b33" : "#9aa5ba" }}>{d.summary ?? (reading ? "Being written…" : "No summary yet.")}</p>
                  </section>
                  {d.decisions.length ? (
                    <section>
                      <div className="eb" style={{ marginBottom: 6 }}>Decisions</div>
                      {d.decisions.map((x, i) => (
                        <div key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderTop: "1px solid #eef2f7" }}>
                          <span style={{ color: "#1d7a45", fontWeight: 700 }}>✓</span>
                          <span style={{ color: "#0f1b33" }}>{x}</span>
                        </div>
                      ))}
                    </section>
                  ) : null}
                  <section>
                    <div className="eb" style={{ marginBottom: 6 }}>History</div>
                    <ol style={{ margin: 0, padding: 0, listStyle: "none" }}>
                      {d.history.map((h, i, a) => (
                        <li key={i} style={{ display: "flex", gap: 12, padding: "6px 0", fontSize: 13.5 }}>
                          <span style={{ marginTop: 6, width: 10, height: 10, flex: "none", borderRadius: "50%", ...(i === a.length - 1 && (pending.length || reading) ? { border: "2px solid #6835fb", background: "#fff" } : { background: "#1d7a45" }) }} />
                          <span style={{ width: 130, flex: "none", color: "#5e6b85" }}>{instantShort(h.at)}</span>
                          <span style={{ color: "#0f1b33" }}>{h.text}</span>
                        </li>
                      ))}
                    </ol>
                  </section>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "summary" ? (
            <div className="dbody">
              <div className="aibox" style={{ padding: "10px 14px", fontSize: 13, display: "flex", gap: 10, alignItems: "center" }}>
                <span style={{ flex: 1 }}>
                  Written by {model} from <span className="mono">{sourceLabel}</span>. Check it — correct anything that is wrong.
                </span>
                {d.canEdit ? (
                  <>
                    <button className="btn sm" onClick={() => after(rereadMeeting(d.id))} disabled={reading} style={{ color: "#343e96", borderColor: "#dce0f6" }}>
                      Write again
                    </button>
                    <button className="btn sm" onClick={() => setEditDetails(true)} style={{ color: "#343e96", borderColor: "#dce0f6" }}>
                      Edit
                    </button>
                  </>
                ) : null}
              </div>
              <section>
                <h3 style={{ margin: "0 0 6px", fontSize: 15, fontWeight: 700, color: "#0f1b33" }}>What it was about</h3>
                <p style={{ margin: 0, lineHeight: 1.7, color: "#0f1b33", fontSize: 14.5 }}>{d.summary ?? "No summary yet."}</p>
              </section>
              <CardGrid min={280} gap="gap-3.5">
                <section className="card" style={{ padding: "14px 16px" }}>
                  <div className="eb" style={{ marginBottom: 8 }}>Key points</div>
                  {d.keyPoints.length ? (
                    <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.75, color: "#0f1b33" }}>
                      {d.keyPoints.map((x, i) => (
                        <li key={i}>{x}</li>
                      ))}
                    </ul>
                  ) : (
                    <Nothing />
                  )}
                </section>
                <ListCard title="Decisions" items={d.decisions} mark="✓" color="#1d7a45" />
                <ListCard title="Risks raised" items={d.risks} mark="!" color="#d9930d" warn />
                <ListCard title="Left open" items={d.questions} mark="?" color="#2b5cbf" />
              </CardGrid>
            </div>
          ) : null}

          {tab === "actions" ? (
            <div className="dbody">
              {d.actions.length ? (
                <div className="tw">
                  <table className="t">
                    <thead>
                      <tr>
                        <th style={{ width: 70 }}>At</th>
                        <th>Action item</th>
                        <th>Owner</th>
                        <th>Became</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.actions.map((a) => (
                        <tr key={a.id}>
                          <td className="mono" style={{ fontSize: 12, color: "#5e6b85" }}>
                            {a.lineSeq ? (
                              <button onClick={() => onTab("transcript", a.lineSeq)} className="mono" style={{ border: 0, background: "none", padding: 0, color: "#5223e0", fontSize: 12 }}>
                                {a.at}
                              </button>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td style={{ color: "#0f1b33" }}>{a.body}</td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {a.whoName ? (
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <Av ini={a.initials} small />
                                {a.whoName}
                              </span>
                            ) : (
                              <span style={{ color: "#9aa5ba" }}>Nobody named</span>
                            )}
                          </td>
                          <td>
                            <span className={a.became === "added" ? "bd b-ok" : a.became === "suggested" ? "bd b-brand" : "bd b-mute"}>
                              {a.became === "added" ? "Task in Tasks" : a.became === "suggested" ? "Suggested" : a.became === "dismissed" ? "Dismissed" : "Not suggested"}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty text={reading ? "AI is still reading it." : "AI found no action items in this meeting."} />
              )}
            </div>
          ) : null}

          {tab === "tasks" ? (
            <div className="dbody" style={{ gap: 12 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                <div className="aibox" style={{ padding: "9px 12px", fontSize: 13, flex: 1, minWidth: 260 }}>
                  These also wait in Tasks › Suggested › From meetings. Add one here or there — it lands in the person’s list with this meeting as its source.
                </div>
                {pending.length && d.canDecide ? (
                  <button className="btn pri" onClick={() => setBulk(true)}>
                    Add all {pending.length}
                  </button>
                ) : null}
              </div>
              {d.suggestions.length === 0 ? <Empty text={reading ? "AI is still reading it." : "AI suggested no tasks from this meeting."} /> : null}
              {d.suggestions.map((s) => (
                <div key={s.id} className="card" style={s.status === "pending" ? undefined : { opacity: 0.78, background: "#fbfcfe" }}>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 14, padding: "14px 16px", alignItems: "flex-start" }}>
                    <div style={{ flex: 1, minWidth: 260 }}>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                        <span style={{ fontWeight: 700, color: "#0f1b33", fontSize: 14.5 }}>{s.title}</span>
                        <span className={SUG_STATUS[s.status].cls}>{SUG_STATUS[s.status].label}</span>
                        {s.edited ? <span className="bd b-mute">Edited</span> : null}
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 6, fontSize: 13, color: "#33415c", alignItems: "center" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <Av ini={s.initials} small guest={!s.assigneeId} />
                          {s.assigneeName ?? (s.saidName ? `“${s.saidName}” — no account matched` : "Nobody named")}
                        </span>
                        <span>Due {dueWords(s.dueDate, today)}</span>
                        <PrioBadge priority={s.priority} />
                        <span className="bd b-mute">{s.appLabel}</span>
                        <ConfBadge confidence={s.confidence} />
                      </div>
                      {s.quote ? (
                        <div style={{ marginTop: 10, padding: "9px 12px", background: "#f7f9fc", border: "1px solid #e8edf4", borderRadius: 7 }}>
                          <div style={{ fontSize: 12, color: "#5e6b85" }}>
                            Source
                            {s.lineSeq ? (
                              <>
                                {" · "}
                                <button onClick={() => onTab("transcript", s.lineSeq)} className="mono" style={{ border: 0, background: "none", padding: 0, color: "#5223e0", fontSize: 12 }}>
                                  {s.at ?? `line ${s.lineSeq}`}
                                </button>
                              </>
                            ) : null}
                            {s.speaker ? ` · ${s.speaker}` : ""}
                          </div>
                          <div className="serif" style={{ fontSize: 14.5, color: "#0f1b33" }}>“{s.quote}”</div>
                        </div>
                      ) : null}
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 150 }}>
                      {s.status === "pending" && d.canDecide ? (
                        <>
                          <button
                            className="btn sm pri"
                            disabled={busyId === s.id || !s.assigneeId}
                            title={s.assigneeId ? undefined : "Choose who it is for first — Edit before adding"}
                            onClick={async () => {
                              setBusyId(s.id);
                              await after(addSuggestion(s.id));
                              setBusyId(null);
                            }}
                          >
                            {busyId === s.id ? <span className="spin" /> : null}
                            {s.assigneeName ? `Add to ${s.assigneeName.split(" ")[0]}’s Tasks` : "Add to Tasks"}
                          </button>
                          <button className="btn sm" onClick={() => setEditing(s)}>
                            Edit before adding
                          </button>
                          <button className="btn sm ghost" disabled={busyId === s.id} onClick={() => after(dismissSuggestion(s.id))}>
                            Dismiss
                          </button>
                        </>
                      ) : s.status !== "pending" ? (
                        <>
                          <span style={{ fontSize: 12, color: "#5e6b85", maxWidth: 180 }}>
                            {s.status === "added" ? `Added to ${s.assigneeName ?? "their"} Tasks` : "Dismissed"}
                            {s.decidedByName ? ` by ${s.decidedByName.split(" ")[0]}` : ""}
                            {s.decidedAt ? ` · ${instantShort(s.decidedAt)}` : ""}
                          </span>
                          {d.canDecide ? (
                            <button className="btn sm ghost" onClick={() => after(undoSuggestion(s.id))}>
                              Undo
                            </button>
                          ) : null}
                        </>
                      ) : (
                        <span style={{ fontSize: 12, color: "#5e6b85", maxWidth: 180 }}>Whoever logged the meeting, or a Meetings admin, decides this.</span>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {tab === "transcript" ? <Transcript d={d} focus={line} /> : null}

          {tab === "files" ? <Files d={d} onAdded={load} /> : null}

          <div className="dfoot">
            <div style={{ flex: 1, minWidth: 0, fontSize: 13, color: "#5e6b85", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{footNote}</div>
            <button className="btn" onClick={onClose}>
              Close
            </button>
            {pending.length ? (
              <a className="btn pri" href={`/tasks/suggested?meeting=${d.id}`} style={{ textDecoration: "none" }}>
                Review {pending.length} in Tasks
              </a>
            ) : null}
          </div>
        </div>
      </div>

      {editing ? (
        <TaskEditor
          key={editing.id}
          sug={editing}
          people={people}
          apps={apps}
          onClose={() => setEditing(null)}
          onTranscript={() => {
            const l = editing.lineSeq;
            setEditing(null);
            onTab("transcript", l);
          }}
          onDone={() => {
            setEditing(null);
            load();
            router.refresh();
          }}
        />
      ) : null}
      {bulk ? (
        <BulkConfirm
          items={pending}
          today={today}
          busy={bulkBusy}
          onClose={() => setBulk(false)}
          onConfirm={async () => {
            setBulkBusy(true);
            await after(addSuggestions(pending.filter((s) => s.assigneeId).map((s) => s.id)));
            setBulkBusy(false);
            setBulk(false);
          }}
        />
      ) : null}
      {deleting ? (
        <ImpactDialog
          key={d.id}
          kind="meeting-delete"
          id={d.id}
          onClose={() => setDeleting(false)}
          onConfirm={async (c) => {
            const r = await deleteMeeting(d.id, c);
            if (r.ok) {
              toast.push(r.message ?? "Deleted");
              setDeleting(false);
              onClose();
              router.refresh();
            }
            return r;
          }}
        />
      ) : null}
      {editDetails ? (
        <DetailsEditor
          d={d}
          people={people}
          onClose={() => setEditDetails(false)}
          onSaved={() => {
            setEditDetails(false);
            load();
            router.refresh();
          }}
        />
      ) : null}
    </>
  );
}

function Nothing() {
  return <div style={{ color: "#9aa5ba", fontSize: 13 }}>None</div>;
}

function Empty({ text }: { text: string }) {
  return <div style={{ padding: "36px 16px", textAlign: "center", color: "#5e6b85" }}>{text}</div>;
}

function ListCard({ title, items, mark, color, warn }: { title: string; items: string[]; mark: string; color: string; warn?: boolean }) {
  return (
    <section className="card" style={{ padding: "14px 16px", ...(warn ? { borderColor: "#f3dfa8", background: "#fffbf0" } : {}) }}>
      <div className="eb" style={{ marginBottom: 8, ...(warn ? { color: "#8a5c05" } : {}) }}>{title}</div>
      {items.length ? (
        items.map((x, i) => (
          <div key={i} style={{ display: "flex", gap: 8, padding: "4px 0", color: "#0f1b33" }}>
            <span style={{ color, fontWeight: 700 }}>{mark}</span>
            {x}
          </div>
        ))
      ) : (
        <Nothing />
      )}
    </section>
  );
}

function Transcript({ d, focus }: { d: MeetingDetail; focus: number | null }) {
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!focus || !ref.current) return;
    ref.current.querySelector(`[data-seq="${focus}"]`)?.scrollIntoView({ block: "center" });
  }, [focus]);
  const term = q.trim().toLowerCase();
  const lines = term ? d.lines.filter((l) => l.body.toLowerCase().includes(term) || (l.speaker ?? "").toLowerCase().includes(term)) : d.lines;
  return (
    <div className="dbody" style={{ gap: 10 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <input className="ctl" style={{ maxWidth: 320 }} placeholder="Find in the transcript" aria-label="Find in the transcript" value={q} onChange={(e) => setQ(e.target.value)} />
        <span style={{ fontSize: 12, color: "#5e6b85", flex: 1 }}>{term ? `${lines.length} line${lines.length === 1 ? "" : "s"} match` : "Highlighted lines are where a suggested task came from."}</span>
        <span className="bd b-mute">{d.words.toLocaleString("en-IN")} words</span>
      </div>
      <div ref={ref}>
        {lines.map((l) => (
          <div key={l.seq} data-seq={l.seq} className={`tl${l.source || l.seq === focus ? " src" : ""}`}>
            <span className="mono" style={{ fontSize: 12, color: "#5e6b85" }}>{l.at ?? `L${l.seq}`}</span>
            <span style={{ fontWeight: 600, color: "#0f1b33", fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis" }}>{l.speaker ?? ""}</span>
            <span className="serif" style={{ fontSize: 15, color: "#0f1b33", lineHeight: 1.55, whiteSpace: "pre-wrap" }}>
              {l.body}
              {l.source ? (
                <>
                  {" "}
                  <span className="bd b-brand" style={{ height: 18, fontSize: 11, fontFamily: "Geist,sans-serif", verticalAlign: 2 }}>
                    → task
                  </span>
                </>
              ) : null}
            </span>
          </div>
        ))}
        {!d.lines.length ? <Empty text={d.aiState === "reading" ? "The words appear here as soon as they are read." : "No words were read from this meeting."} /> : null}
      </div>
    </div>
  );
}

function Files({ d, onAdded }: { d: MeetingDetail; onAdded: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    for (const f of Array.from(files)) {
      const body = new FormData();
      body.append("file", new Blob([await f.arrayBuffer()], { type: f.type }), f.name);
      body.append("meetingId", d.id);
      const res = await fetch("/api/meetings/upload", { method: "POST", body });
      const j = (await res.json().catch(() => ({ ok: false, error: "The upload failed." }))) as { ok: boolean; error?: string; data?: { read?: boolean } };
      if (j.ok) toast.push(j.data?.read ? `${f.name} added — Read again to include it` : `${f.name} added and kept with the meeting`);
      else toast.push(j.error ?? "The upload failed.", "error");
    }
    setBusy(false);
    onAdded();
  }
  function downloadPasted() {
    const text = d.lines.map((l) => [l.at ? `[${l.at}]` : "", l.speaker ? `${l.speaker}:` : "", l.body].filter(Boolean).join(" ")).join("\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${d.ref}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div className="dbody">
      {d.files.map((f) => (
        <div key={f.id} className="card" style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 14px" }}>
          <FileTag kind={f.kind} />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontWeight: 600, color: "#0f1b33", overflowWrap: "anywhere" }}>{f.filename}</span>
            <span style={{ display: "block", fontSize: 12, color: "#5e6b85" }}>
              {fmtBytes(f.sizeBytes)} · added {instantShort(f.createdAt)}
              {f.hasText ? "" : " · no text read yet"}
            </span>
          </span>
          <a className="btn sm" href={`/api/meetings/files/${f.id}`} style={{ textDecoration: "none" }}>
            Download
          </a>
        </div>
      ))}
      {!d.files.length && d.lines.length ? (
        <div className="card" style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 14px" }}>
          <FileTag kind="Pasted" />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontWeight: 600, color: "#0f1b33" }}>Pasted notes</span>
            <span style={{ display: "block", fontSize: 12, color: "#5e6b85" }}>Kept with the meeting · {d.words.toLocaleString("en-IN")} words</span>
          </span>
          <button className="btn sm" onClick={downloadPasted}>
            Download
          </button>
        </div>
      ) : null}
      {d.canEdit ? (
        <label style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, padding: 22, border: "1.5px dashed #c9d3e2", borderRadius: 10, background: "#f7f9fc", color: "#5e6b85", fontSize: 13, cursor: "pointer", position: "relative" }}>
          {busy ? <span className="spin" /> : null}
          {busy ? "Uploading…" : "Add another file to this meeting — slides, photos of a whiteboard, a second transcript"}
          <input type="file" multiple disabled={busy} onChange={(e) => upload(e.target.files)} style={{ position: "absolute", width: 1, height: 1, opacity: 0 }} />
        </label>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------ edit what AI read */

export function DetailsEditor({ d, people, onClose, onSaved }: { d: MeetingDetail; people: PersonOption[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState(d.title);
  const [kind, setKind] = useState(d.kind);
  const [heldOn, setHeldOn] = useState(d.heldOn);
  const [startsAt, setStartsAt] = useState(d.startsAt ?? "");
  const [len, setLen] = useState(d.durationMin ? String(d.durationMin) : "");
  const [place, setPlace] = useState(d.place ?? "");
  const [summary, setSummary] = useState(d.summary ?? "");
  const [who, setWho] = useState(d.people.map((p) => ({ name: p.name, userId: p.userId, role: p.role })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setError(null);
    const r = await saveMeetingDetails(d.id, { title, kind, heldOn, startsAt: startsAt || null, durationMin: len ? Number.parseInt(len, 10) : null, place: place || null, summary: summary || null, people: who });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    toast.push("Saved");
    onSaved();
  }
  return (
    <div className="scrim over" role="dialog" aria-modal="true" aria-label="Edit meeting" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg md">
        <div className="dh">
          <div style={{ flex: 1 }}>
            <div className="eb">
              Meeting · <span className="mono">{d.ref}</span>
            </div>
            <div className="dt" style={{ marginTop: 2 }}>Edit details</div>
          </div>
          <button className="ix" aria-label="Close" onClick={onClose}>
            <XIcon />
          </button>
        </div>
        <div className="dbody">
          <DetailFields {...{ title, setTitle, kind, setKind, heldOn, setHeldOn, startsAt, setStartsAt, len, setLen, place, setPlace, summary, setSummary, who, setWho, people }} />
          {error ? <div className="err">{error}</div> : null}
        </div>
        <div className="dfoot">
          <div style={{ flex: 1, fontSize: 13, color: "#5e6b85" }}>A re-read keeps what you type here.</div>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn pri" onClick={save} disabled={busy}>
            {busy ? <span className="spin" /> : null}Save
          </button>
        </div>
      </div>
    </div>
  );
}

export type WhoRow = { name: string; userId: string | null; role: string | null };

export function DetailFields(p: {
  title: string;
  setTitle: (v: string) => void;
  kind: string;
  setKind: (v: string) => void;
  heldOn: string;
  setHeldOn: (v: string) => void;
  startsAt: string;
  setStartsAt: (v: string) => void;
  len: string;
  setLen: (v: string) => void;
  place: string;
  setPlace: (v: string) => void;
  summary: string;
  setSummary: (v: string) => void;
  who: WhoRow[];
  setWho: (v: WhoRow[]) => void;
  people: PersonOption[];
  ai?: boolean;
}) {
  const aiTag = p.ai ? <span className="bd b-ai" style={{ height: 18, fontSize: 11 }}>AI</span> : null;
  const addable = p.people.filter((x) => !p.who.some((w) => w.userId === x.id));
  const [guest, setGuest] = useState("");
  return (
    <>
      <CardGrid min={200} gap="gap-3">
        <label style={{ gridColumn: "1/-1" }}>
          <span className="fl">
            Title {aiTag}
          </span>
          <input className="ctl" value={p.title} onChange={(e) => p.setTitle(e.target.value)} />
        </label>
        <label>
          <span className="fl">
            Date {aiTag}
          </span>
          <input type="date" className="ctl" value={p.heldOn} onChange={(e) => p.setHeldOn(e.target.value)} />
        </label>
        <label>
          <span className="fl">
            Start {aiTag}
          </span>
          <input type="time" className="ctl" value={p.startsAt} onChange={(e) => p.setStartsAt(e.target.value)} />
        </label>
        <label>
          <span className="fl">
            Length, minutes{" "}
            {p.ai && !p.len ? (
              <span className="bd b-warn" style={{ height: 18, fontSize: 11 }}>
                Check
              </span>
            ) : null}
          </span>
          <input className="ctl" inputMode="numeric" value={p.len} onChange={(e) => p.setLen(e.target.value.replace(/\D/g, ""))} placeholder="Not said" style={p.ai && !p.len ? { borderColor: "#f3dfa8" } : undefined} />
        </label>
        <label>
          <span className="fl">Type</span>
          <select className="ctl" value={p.kind} onChange={(e) => p.setKind(e.target.value)}>
            {MEETING_KINDS.map((k) => (
              <option key={k.key} value={k.key}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="fl">Where</span>
          <input className="ctl" value={p.place} onChange={(e) => p.setPlace(e.target.value)} placeholder="Google Meet, phone, the office…" />
        </label>
      </CardGrid>
      <div>
        <span className="fl">Who was there</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          {p.who.map((w, i) => (
            <span key={`${w.userId ?? w.name}-${i}`} className="chip" title={w.userId ? undefined : "Not a MahekOne account"}>
              <Av ini={w.name.split(/\s+/).map((x) => x[0]).join("").slice(0, 2).toUpperCase()} small guest={!w.userId} />
              {w.name}
              <span style={{ color: w.userId ? "#5e6b85" : "#8a5c05" }}>· {w.userId ? (w.role ?? "MahekOne") : "guest"}</span>
              <button aria-label={`Remove ${w.name}`} onClick={() => p.setWho(p.who.filter((_, j) => j !== i))} style={{ border: 0, background: "none", padding: "0 0 0 2px", color: "#5e6b85", fontSize: 15, lineHeight: 1 }}>
                ×
              </button>
            </span>
          ))}
          <select
            className="ctl"
            style={{ width: 180, height: 30, borderRadius: 999, fontSize: 13 }}
            value=""
            onChange={(e) => {
              const x = p.people.find((q) => q.id === e.target.value);
              if (x) p.setWho([...p.who, { name: x.name, userId: x.id, role: x.role }]);
            }}
          >
            <option value="">+ Add a person</option>
            {addable.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <input
            className="ctl"
            style={{ width: 160, height: 30, borderRadius: 999, fontSize: 13 }}
            placeholder="+ A guest’s name"
            value={guest}
            onChange={(e) => setGuest(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && guest.trim()) {
                e.preventDefault();
                p.setWho([...p.who, { name: guest.trim(), userId: null, role: null }]);
                setGuest("");
              }
            }}
          />
        </div>
        {p.ai ? <div style={{ fontSize: 12, color: "#5e6b85", marginTop: 6 }}>Matched to MahekOne accounts by AI. Anybody named but not matched shows as a guest.</div> : null}
      </div>
      <section>
        <span className="fl">
          Summary {aiTag}
        </span>
        <textarea className="ctl" rows={4} value={p.summary} onChange={(e) => p.setSummary(e.target.value)} />
      </section>
    </>
  );
}

export { Sparkle };
