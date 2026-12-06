"use client";

import { CardGrid } from "@/components/ui/card-grid";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { keepSuggestions, loadMeeting, meetingProgress, rereadMeeting, saveMeetingDetails, startFromLink, startFromText } from "@/lib/actions/meetings";
import { READ_STAGES, wordCount } from "@/lib/meetings/rules";
import type { MeetingDetail } from "@/lib/meetings/service";
import { Av, ConfBadge, dayShort, dueWords, FileTag, fmtBytes, PrioBadge, Sparkle, XIcon } from "./kit";
import { DetailFields, type WhoRow } from "./record-dialog";
import type { PersonOption } from "./suggestion-dialogs";

/* ---------------------------------------------------------------------------
 * A NEW MEETING, IN FIVE STEPS: where it comes from, AI reading it, the
 * details AI found, the tasks it found, and what will be saved.
 *
 * The meeting exists from the moment reading starts — closing this dialog
 * part-way loses nothing, it just stays "needs review" with every suggestion
 * waiting. Several files make several meetings; those are read side by side
 * and reviewed from the list afterwards.
 * ------------------------------------------------------------------------- */

type Src = "paste" | "upload" | "link";
type Step = 0 | 1 | 2 | 3 | 4;
const STEPS = ["Source", "AI reads it", "Details", "Tasks", "Review"];
const ACCEPT = ".pdf,.txt,.md,.markdown,.docx,.vtt,.srt,.csv,.html,.htm,.rtf,.json,.log,image/*,text/*,application/pdf";

type Batch = { name: string; size: number; state: "waiting" | "uploading" | "reading" | "read" | "failed"; id?: string; error?: string; stage?: number };

export function NewMeetingDialog({ people, today, onClose, onOpenMeeting }: { people: PersonOption[]; today: string; onClose: () => void; onOpenMeeting: (id: string) => void }) {
  const router = useRouter();
  const toast = useToast();
  const [step, setStep] = useState<Step>(0);
  const [src, setSrc] = useState<Src>("paste");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const [id, setId] = useState<string | null>(null);
  const [stage, setStage] = useState(0);
  const [readError, setReadError] = useState<string | null>(null);
  const [batch, setBatch] = useState<Batch[] | null>(null);
  const [d, setD] = useState<MeetingDetail | null>(null);

  /* Details step */
  const [fTitle, setFTitle] = useState("");
  const [kind, setKind] = useState("internal");
  const [heldOn, setHeldOn] = useState(today);
  const [startsAt, setStartsAt] = useState("");
  const [len, setLen] = useState("");
  const [place, setPlace] = useState("");
  const [summary, setSummary] = useState("");
  const [who, setWho] = useState<WhoRow[]>([]);
  /* Tasks step */
  const [on, setOn] = useState<Record<string, boolean>>({});

  /* Poll the single meeting's reading. */
  useEffect(() => {
    if (step !== 1 || !id || readError) return;
    let alive = true;
    const t = setInterval(async () => {
      const r = await meetingProgress(id);
      if (!alive || !r.ok) return;
      setStage(r.data.aiStage);
      if (r.data.aiState === "failed") setReadError(r.data.aiError ?? "AI could not read it.");
      if (r.data.aiState === "read") {
        clearInterval(t);
        const m = await loadMeeting(id);
        if (!alive || !m.ok) return;
        const x = m.data;
        setD(x);
        setFTitle(x.title);
        setKind(x.kind);
        setHeldOn(x.heldOn);
        setStartsAt(x.startsAt ?? "");
        setLen(x.durationMin ? String(x.durationMin) : "");
        setPlace(x.place ?? "");
        setSummary(x.summary ?? "");
        setWho(x.people.map((p) => ({ name: p.name, userId: p.userId, role: p.role })));
        setOn(Object.fromEntries(x.suggestions.filter((s) => s.status === "pending").map((s) => [s.id, true])));
        setStep(2);
        router.refresh();
      }
    }, 1500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [step, id, readError, router]);

  /* Poll a batch of files. */
  const batchIds = batch?.map((b) => b.id ?? "").join(",") ?? "";
  const batchOpen = !!batch?.some((b) => b.state === "reading");
  useEffect(() => {
    if (!batchOpen) return;
    const t = setInterval(async () => {
      const ids = batchIds.split(",");
      const states = await Promise.all(ids.map((x) => (x ? meetingProgress(x) : Promise.resolve(null))));
      setBatch((cur) =>
        cur?.map((b, i) => {
          const s = states[i];
          if (!s || !s.ok || b.state !== "reading") return b;
          return { ...b, stage: s.data.aiStage, state: s.data.aiState === "read" ? "read" : s.data.aiState === "failed" ? "failed" : "reading", error: s.data.aiError ?? undefined };
        }) ?? null,
      );
    }, 2000);
    return () => clearInterval(t);
  }, [batchOpen, batchIds]);

  async function uploadOne(f: File): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
    const body = new FormData();
    body.append("file", new Blob([await f.arrayBuffer()], { type: f.type }), f.name);
    if (title.trim() && files.length === 1) body.append("title", title.trim());
    if (date) body.append("heldOn", date);
    try {
      const res = await fetch("/api/meetings/upload", { method: "POST", body });
      const j = (await res.json()) as { ok: boolean; error?: string; data?: { id: string } };
      return j.ok && j.data ? { ok: true, id: j.data.id } : { ok: false, error: j.error ?? "The upload failed." };
    } catch {
      return { ok: false, error: "The upload did not reach the server. Check the connection and try again." };
    }
  }

  async function start() {
    setError(null);
    if (src === "paste") {
      if (text.trim().length < 20) return setError("Paste the notes or transcript first.");
      setBusy(true);
      const r = await startFromText({ text, title: title || undefined, heldOn: date || undefined });
      setBusy(false);
      if (!r.ok) return setError(r.error);
      setId(r.data.id);
      setStage(0);
      setStep(1);
      return;
    }
    if (src === "link") {
      if (!url.trim()) return setError("Paste the link first.");
      setBusy(true);
      const r = await startFromLink({ url, title: title || undefined, heldOn: date || undefined });
      setBusy(false);
      if (!r.ok) return setError(r.error);
      setId(r.data.id);
      setStage(0);
      setStep(1);
      return;
    }
    if (!files.length) return setError("Choose a file first.");
    setBusy(true);
    if (files.length === 1) {
      const r = await uploadOne(files[0]);
      setBusy(false);
      if (!r.ok) return setError(r.error);
      setId(r.id);
      setStage(0);
      setStep(1);
      return;
    }
    const list: Batch[] = files.map((f) => ({ name: f.name, size: f.size, state: "waiting" }));
    setBatch(list);
    setStep(1);
    for (let i = 0; i < files.length; i++) {
      setBatch((cur) => cur?.map((b, j) => (j === i ? { ...b, state: "uploading" } : b)) ?? null);
      const r = await uploadOne(files[i]);
      setBatch((cur) => cur?.map((b, j) => (j === i ? (r.ok ? { ...b, state: "reading", id: r.id, stage: 0 } : { ...b, state: "failed", error: r.error }) : b)) ?? null);
    }
    setBusy(false);
    router.refresh();
  }

  async function save() {
    if (!d) return;
    setBusy(true);
    setError(null);
    const r = await saveMeetingDetails(d.id, { title: fTitle, kind, heldOn, startsAt: startsAt || null, durationMin: len ? Number.parseInt(len, 10) : null, place: place || null, summary: summary || null, people: who });
    if (!r.ok) {
      setBusy(false);
      setStep(2);
      return setError(r.error);
    }
    const k = await keepSuggestions(d.id, Object.keys(on).filter((x) => on[x]));
    setBusy(false);
    if (!k.ok) return setError(k.error);
    const n = Object.values(on).filter(Boolean).length;
    toast.push(`Meeting saved · ${n} suggestion${n === 1 ? "" : "s"} waiting for review`);
    router.refresh();
    onOpenMeeting(d.id);
  }

  const pendingSugs = d?.suggestions.filter((s) => s.status === "pending") ?? [];
  const ticked = pendingSugs.filter((s) => on[s.id]).length;
  const words = wordCount(text);
  const foot =
    step === 0
      ? "Paste it or upload it — AI reads the rest."
      : step === 1
        ? batch
          ? `${batch.filter((b) => b.state === "read").length} of ${batch.length} read — each file is its own meeting`
          : "It is saved already — you can close this and come back to it."
        : step === 2
          ? "Correct anything AI got wrong."
          : step === 3
            ? `${ticked} of ${pendingSugs.length} will wait for review in Tasks`
            : "Nothing reaches anybody’s Tasks until it is added.";

  return (
    <div className="scrim" role="dialog" aria-modal="true" aria-label="New meeting">
      <div className="dlg tall" style={{ width: "min(920px,100%)" }}>
        <div className="dh">
          <div style={{ flex: 1 }}>
            <div className="eb">Meetings</div>
            <div className="dt" style={{ marginTop: 2 }}>New meeting</div>
            <div style={{ fontSize: 13, color: "#33415c", marginTop: 2 }}>Paste it or upload it — AI reads the rest. Nothing reaches Tasks until you add it.</div>
          </div>
          <button className="ix" aria-label="Close" onClick={onClose}>
            <XIcon />
          </button>
        </div>
        <ol className="steps" aria-label="Steps">
          {STEPS.map((l, i) => {
            const done = i < step || (d != null && i <= 1);
            const can = d != null && i >= 2 && i !== step;
            return (
              <li key={l}>
                <button className={`st${i === step ? " on" : ""}${done ? " done" : ""}${can ? " can" : ""}`} disabled={!can} onClick={() => can && setStep(i as Step)}>
                  <span className="n">{done ? "✓" : i + 1}</span>
                  {l}
                </button>
              </li>
            );
          })}
        </ol>

        {step === 0 ? (
          <>
            <div className="dtabs" role="tablist" style={{ padding: "0 20px" }}>
              {(
                [
                  ["paste", "Paste"],
                  ["upload", "Upload"],
                  ["link", "Link"],
                ] as const
              ).map(([k, l]) => (
                <button key={k} role="tab" aria-selected={src === k} className={`dtab${src === k ? " on" : ""}`} onClick={() => { setSrc(k); setError(null); }}>
                  {l}
                </button>
              ))}
            </div>
            <div className="dbody">
              {src === "paste" ? (
                <>
                  <label>
                    <span className="fl">Notes, summary or transcript</span>
                    <textarea
                      className="ctl mono"
                      rows={13}
                      style={{ fontSize: 12.5 }}
                      autoFocus
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      placeholder={"Call with Nashik Lubes — Sat 6 Dec, 3pm, phone\nVikram, Mahesh; Sunil from Nashik Lubes\n\n[02:10] Sunil: We can take 300 L a month to start if the price holds.\n[06:45] Vikram: Mahesh, get them sample stock by Wednesday.\n…"}
                    />
                  </label>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#5e6b85" }}>
                    <span>Any length. Hindi, Marathi or English. Speaker names and timestamps let AI cite the source of each task.</span>
                    <span>{words.toLocaleString("en-IN")} words</span>
                  </div>
                </>
              ) : null}
              {src === "upload" ? (
                <>
                  <button
                    type="button"
                    className={`drop${drag ? " on" : ""}`}
                    onClick={() => fileInput.current?.click()}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDrag(true);
                    }}
                    onDragLeave={() => setDrag(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDrag(false);
                      setFiles((cur) => [...cur, ...Array.from(e.dataTransfer.files)]);
                    }}
                    style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, padding: "36px 16px", border: "1.5px dashed #c9d3e2", borderRadius: 10, background: "#f7f9fc", width: "100%", font: "inherit" }}
                  >
                    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#6835fb" strokeWidth="1.8" aria-hidden>
                      <path d="M12 16V4M7 9l5-5 5 5M4 20h16" />
                    </svg>
                    <span style={{ fontWeight: 600, color: "#0f1b33" }}>Drop files here, or choose them</span>
                    <span style={{ fontSize: 12, color: "#5e6b85" }}>PDF · TXT · MD · DOCX · VTT · SRT · images of handwritten notes — up to 25 MB each. Several files make several meetings.</span>
                  </button>
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    accept={ACCEPT}
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const picked = Array.from(e.target.files ?? []);
                      setFiles((cur) => [...cur, ...picked]);
                      e.target.value = "";
                    }}
                  />
                  {files.map((f, i) => {
                    const ext = (f.name.split(".").pop() ?? "").toUpperCase();
                    const kind = f.type.startsWith("image/") ? "IMG" : ext || "TXT";
                    const big = f.size > 25 * 1024 * 1024;
                    return (
                      <div key={`${f.name}-${i}`} className="card" style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px" }}>
                        <FileTag kind={kind} />
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span style={{ display: "block", fontWeight: 600, color: "#0f1b33", overflowWrap: "anywhere" }}>{f.name}</span>
                          <span style={{ display: "block", fontSize: 12, color: "#5e6b85" }}>{fmtBytes(f.size)}</span>
                        </span>
                        <span className={big ? "bd b-red" : "bd b-ok"}>{big ? "Over 25 MB" : "Ready"}</span>
                        <button className="ix" aria-label={`Remove ${f.name}`} onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}>
                          <XIcon size={15} />
                        </button>
                      </div>
                    );
                  })}
                </>
              ) : null}
              {src === "link" ? (
                <>
                  <label>
                    <span className="fl">Link to a transcript or document</span>
                    <input className="ctl" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.google.com/document/d/… or any page anyone with the link can open" />
                  </label>
                  <CardGrid min={200} gap="gap-2.5">
                    <div className="card" style={{ padding: "12px 14px" }}>
                      <div style={{ fontWeight: 600, color: "#0f1b33" }}>Google Docs &amp; Drive</div>
                      <div style={{ fontSize: 12.5, color: "#5e6b85" }}>A Doc, PDF or Meet transcript shared as “anyone with the link”</div>
                    </div>
                    <div className="card" style={{ padding: "12px 14px" }}>
                      <div style={{ fontWeight: 600, color: "#0f1b33" }}>A public page</div>
                      <div style={{ fontSize: 12.5, color: "#5e6b85" }}>Notes published from Notion, a wiki or a shared transcript page</div>
                    </div>
                    <div className="card" style={{ padding: "12px 14px" }}>
                      <div style={{ fontWeight: 600, color: "#0f1b33" }}>A file link</div>
                      <div style={{ fontSize: 12.5, color: "#5e6b85" }}>PDF, text or subtitle file up to 10 MB — a scan is transcribed first</div>
                    </div>
                  </CardGrid>
                </>
              ) : null}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12, paddingTop: 4, borderTop: "1px solid #eef2f7" }}>
                <label style={{ flex: "1 1 260px" }}>
                  <span className="fl">
                    Title <span className="opt">optional — AI finds it</span>
                  </span>
                  <input className="ctl" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={files.length > 1 && src === "upload" ? "Each file is titled from its own notes" : "Detected from the notes"} disabled={files.length > 1 && src === "upload"} />
                </label>
                <label style={{ flex: "1 1 170px" }}>
                  <span className="fl">
                    Date <span className="opt">optional</span>
                  </span>
                  <input type="date" className="ctl" value={date} onChange={(e) => setDate(e.target.value)} max={today} />
                </label>
              </div>
              {error ? (
                <div role="alert" style={{ padding: "10px 12px", borderRadius: 7, background: "#fcebea", color: "#b3261e", fontSize: 13 }}>
                  {error}
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {step === 1 && !batch ? (
          <div className="dbody" style={{ placeContent: "center", justifyItems: "center", textAlign: "center", gap: 18 }}>
            <div style={{ width: 56, height: 56, borderRadius: "50%", background: readError ? "#fcebea" : "#eef0fb", color: readError ? "#b3261e" : "#343e96", display: "flex", alignItems: "center", justifyContent: "center" }}>
              <Sparkle size={26} />
            </div>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700, color: "#0f1b33" }}>{readError ? "AI could not read it" : "Reading the meeting"}</div>
              <div style={{ fontSize: 13, color: "#5e6b85" }}>{readError ?? "Usually under a minute · it is saved already"}</div>
            </div>
            <div style={{ width: "min(440px,100%)", textAlign: "left", display: "grid", gap: 4 }}>
              {READ_STAGES.map((l, i) => {
                const done = i + 1 < Math.max(stage, 1) || (stage >= READ_STAGES.length && !readError);
                const cur = !done && i + 1 === Math.max(stage, 1);
                return (
                  <div key={l} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 10px", borderRadius: 7, fontSize: 13.5, ...(cur ? (readError ? { background: "#fcebea", color: "#b3261e", fontWeight: 600 } : { background: "#eef0fb", color: "#343e96", fontWeight: 600 }) : done ? { color: "#0f1b33" } : { color: "#9aa5ba" }) }}>
                    <span style={{ width: 20, height: 20, borderRadius: "50%", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, ...(done ? { background: "#1d7a45", color: "#fff" } : cur ? { background: readError ? "#b3261e" : "#343e96", color: "#fff" } : { background: "#e8edf4", color: "#9aa5ba" }) }}>
                      {done ? "✓" : cur ? (readError ? "!" : "…") : ""}
                    </span>
                    {l}
                  </div>
                );
              })}
            </div>
            <div className="bar" style={{ width: "min(440px,100%)" }}>
              <span style={{ height: "100%", background: readError ? "#b3261e" : "#343e96", borderRadius: 999, transition: "width .4s", width: `${Math.min(100, Math.round((Math.max(stage, 1) - 1) / READ_STAGES.length * 100))}%` }} />
            </div>
          </div>
        ) : null}

        {step === 1 && batch ? (
          <div className="dbody" style={{ gap: 10 }}>
            <div style={{ fontSize: 13.5, color: "#33415c" }}>Each file becomes its own meeting. They are read side by side — review each from All meetings when it is done.</div>
            {batch.map((b, i) => (
              <div key={`${b.name}-${i}`} className="card" style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px" }}>
                <FileTag kind={(b.name.split(".").pop() ?? "").toUpperCase() || "TXT"} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontWeight: 600, color: "#0f1b33", overflowWrap: "anywhere" }}>{b.name}</span>
                  <span style={{ display: "block", fontSize: 12, color: b.state === "failed" ? "#b3261e" : "#5e6b85" }}>
                    {b.state === "failed" ? b.error : b.state === "reading" ? READ_STAGES[Math.min(Math.max((b.stage ?? 1) - 1, 0), READ_STAGES.length - 1)] : b.state === "uploading" ? "Uploading…" : b.state === "read" ? "Read — waiting for your review" : fmtBytes(b.size)}
                  </span>
                </span>
                {b.state === "read" && b.id ? (
                  <button className="btn sm" onClick={() => onOpenMeeting(b.id!)}>
                    Open
                  </button>
                ) : (
                  <span className={b.state === "failed" ? "bd b-red" : b.state === "waiting" ? "bd b-mute" : "bd b-ai"}>
                    {b.state === "failed" ? "Failed" : b.state === "waiting" ? "Waiting" : <span className="spin" style={{ width: 10, height: 10 }} />}
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : null}

        {step === 2 && d ? (
          <div className="dbody">
            <div className="aibox" style={{ padding: "10px 14px", fontSize: 13 }}>✦ Everything here was read from the notes. Fields AI was unsure of are marked — check them.</div>
            <DetailFields ai {...{ title: fTitle, setTitle: setFTitle, kind, setKind, heldOn, setHeldOn, startsAt, setStartsAt, len, setLen, place, setPlace, summary, setSummary, who, setWho, people }} />
            {error ? <div className="err">{error}</div> : null}
          </div>
        ) : null}

        {step === 3 && d ? (
          <div className="dbody" style={{ gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ flex: 1, fontSize: 13.5, color: "#33415c" }}>
                {pendingSugs.length ? `AI found ${pendingSugs.length} task${pendingSugs.length === 1 ? "" : "s"}. Untick any you don’t want suggested — the ticked ones wait for review in the queue.` : "AI found no tasks in this meeting. The summary and decisions are still saved."}
              </div>
              <span className="bd b-brand">{ticked} ticked</span>
            </div>
            {pendingSugs.map((s) => (
              <label key={s.id} className="card" style={{ display: "flex", gap: 12, padding: "12px 14px", alignItems: "flex-start", cursor: "pointer", ...(on[s.id] ? {} : { opacity: 0.6 }) }}>
                <input type="checkbox" checked={!!on[s.id]} onChange={(e) => setOn((cur) => ({ ...cur, [s.id]: e.target.checked }))} style={{ marginTop: 3 }} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    <span style={{ fontWeight: 700, color: "#0f1b33" }}>{s.title}</span>
                    <ConfBadge confidence={s.confidence} />
                  </span>
                  <span style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 4, fontSize: 13, color: "#33415c" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Av ini={s.initials} small guest={!s.assigneeId} />
                      {s.assigneeName ?? (s.saidName ? `“${s.saidName}” — choose later` : "Nobody named")}
                    </span>
                    <span>Due {dueWords(s.dueDate, today)}</span>
                    <PrioBadge priority={s.priority} />
                    <span className="bd b-mute">{s.appLabel}</span>
                  </span>
                  {s.quote ? (
                    <span className="serif" style={{ display: "block", marginTop: 6, fontSize: 14, color: "#33415c" }}>
                      “{s.quote}” {s.at ? <span className="mono" style={{ fontSize: 11.5, color: "#5e6b85" }}>{s.at}</span> : null}
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        ) : null}

        {step === 4 && d ? (
          <div className="dbody">
            <div className="dt" style={{ fontSize: 17 }}>This is what will be saved</div>
            <CardGrid min={200} gap="gap-2.5">
              {[
                ["Meeting", fTitle || "Untitled meeting", "#0f1b33"],
                ["When", `${heldOn ? dayShort(heldOn) : "—"}${startsAt ? `, ${startsAt}` : ""}${len ? ` · ${len} min` : ""}`, "#0f1b33"],
                ["People", `${who.filter((w) => w.userId).length}${who.some((w) => !w.userId) ? ` + ${who.filter((w) => !w.userId).length} guest${who.filter((w) => !w.userId).length === 1 ? "" : "s"}` : ""}`, "#0f1b33"],
                ["Suggested tasks", `${ticked} for review`, "#5223e0"],
              ].map(([l, v, c]) => (
                <div key={l} style={{ border: "1px solid #e8edf4", borderRadius: 7, padding: "10px 12px" }}>
                  <div className="eb">{l}</div>
                  <div style={{ fontWeight: 600, color: c, marginTop: 2 }}>{v}</div>
                </div>
              ))}
            </CardGrid>
            <div className="next">
              <div style={{ flex: 1 }}>
                <div className="eb" style={{ color: "#5223e0" }}>After saving</div>
                <div style={{ fontSize: 15, fontWeight: 600, color: "#0f1b33", marginTop: 2 }}>The meeting opens on its suggestions</div>
                <div style={{ fontSize: 13, color: "#33415c" }}>Add, edit or dismiss each one — here, or in Tasks › Suggested. Until then nobody’s Tasks change.</div>
              </div>
            </div>
            {error ? <div className="err">{error}</div> : null}
          </div>
        ) : null}

        <div className="dfoot">
          <div style={{ flex: 1, minWidth: 0, fontSize: 13, color: "#5e6b85", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{foot}</div>
          {step >= 2 ? (
            <button className="btn" onClick={() => setStep((s) => (s === 2 ? 2 : ((s - 1) as Step)))} disabled={step === 2}>
              Back
            </button>
          ) : null}
          {step === 0 ? (
            <button className="btn pri" onClick={start} disabled={busy}>
              {busy ? <span className="spin" /> : <Sparkle />}
              {src === "upload" && files.length > 1 ? `Read ${files.length} meetings` : "Read with AI"}
            </button>
          ) : null}
          {step === 1 && readError && id ? (
            <>
              <button className="btn" onClick={() => onOpenMeeting(id)}>
                Open the meeting
              </button>
              <button
                className="btn pri"
                onClick={async () => {
                  const r = await rereadMeeting(id);
                  if (!r.ok) return setReadError(r.error);
                  setReadError(null);
                  setStage(0);
                }}
              >
                Try again
              </button>
            </>
          ) : null}
          {step === 1 && batch ? (
            <button
              className="btn pri"
              onClick={() => {
                onClose();
                router.push("/meetings/all");
              }}
            >
              {batch.some((b) => b.state === "reading" || b.state === "uploading" || b.state === "waiting") ? "Close — they keep reading" : "Done"}
            </button>
          ) : null}
          {step === 1 && !batch && !readError ? (
            <button className="btn" onClick={onClose}>
              Close — it keeps reading
            </button>
          ) : null}
          {step === 2 || step === 3 ? (
            <button className="btn pri" onClick={() => setStep((s) => (s + 1) as Step)}>
              Next
            </button>
          ) : null}
          {step === 4 ? (
            <button className="btn pri" onClick={save} disabled={busy}>
              {busy ? <span className="spin" /> : null}Save meeting
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
