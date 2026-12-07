"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { askMeetings } from "@/lib/actions/meetings";
import { Sparkle, XIcon } from "./kit";
import { NewMeetingDialog } from "./new-meeting";
import { MeetingRecord, type RecordTab } from "./record-dialog";
import type { AppOption, PersonOption } from "./suggestion-dialogs";

/* ---------------------------------------------------------------------------
 * The dialogs every Meetings screen opens, in one place. The meeting record
 * lives in the URL (`?open=<id>&tab=…`), so a link from Tasks, a bell or a
 * colleague opens the same meeting on the same tab; the new-meeting dialog
 * and the Ask AI drawer are moments, and live in state.
 * ------------------------------------------------------------------------- */

type Ctx = {
  openMeeting: (id: string, tab?: RecordTab, line?: number | null) => void;
  openNew: () => void;
  openAsk: (q?: string) => void;
  people: PersonOption[];
  apps: AppOption[];
  today: string;
};

const MeetingsCtx = createContext<Ctx | null>(null);

export function useMeetingsUI() {
  const c = useContext(MeetingsCtx);
  if (!c) throw new Error("useMeetingsUI outside MeetingsUIProvider");
  return c;
}

const TABS: RecordTab[] = ["overview", "summary", "actions", "tasks", "transcript", "files"];

export function MeetingsUIProvider({ people, apps, today, children }: { people: PersonOption[]; apps: AppOption[]; today: string; children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [newOpen, setNewOpen] = useState(false);
  const [newKey, setNewKey] = useState(0);
  const [ask, setAsk] = useState<{ open: boolean; seed: string | null; n: number }>({ open: false, seed: null, n: 0 });

  const openId = sp.get("open");
  const tabParam = sp.get("tab") as RecordTab | null;
  const tab: RecordTab = tabParam && TABS.includes(tabParam) ? tabParam : "overview";
  const lineParam = Number.parseInt(sp.get("line") ?? "", 10);
  const line = Number.isFinite(lineParam) ? lineParam : null;

  const withParams = useCallback(
    (set: Record<string, string | null>) => {
      const next = new URLSearchParams(sp.toString());
      for (const [k, v] of Object.entries(set)) {
        if (v == null) next.delete(k);
        else next.set(k, v);
      }
      const q = next.toString();
      return q ? `${pathname}?${q}` : pathname;
    },
    [sp, pathname],
  );

  const openMeeting = useCallback(
    (id: string, t: RecordTab = "overview", l: number | null = null) => {
      setNewOpen(false);
      router.push(withParams({ open: id, tab: t === "overview" ? null : t, line: l ? String(l) : null }), { scroll: false });
    },
    [router, withParams],
  );

  const value = useMemo<Ctx>(
    () => ({
      openMeeting,
      openNew: () => {
        setNewKey((k) => k + 1);
        setNewOpen(true);
      },
      openAsk: (q?: string) => setAsk((a) => ({ open: true, seed: q ?? null, n: a.n + 1 })),
      people,
      apps,
      today,
    }),
    [openMeeting, people, apps, today],
  );

  return (
    <MeetingsCtx.Provider value={value}>
      {children}
      <div data-mt>
        {openId ? (
          <MeetingRecord
            key={openId}
            id={openId}
            tab={tab}
            line={line}
            today={today}
            people={people}
            apps={apps}
            onTab={(t, l) => router.replace(withParams({ tab: t === "overview" ? null : t, line: l ? String(l) : null }), { scroll: false })}
            onClose={() => router.replace(withParams({ open: null, tab: null, line: null }), { scroll: false })}
            onOpenAsk={() => setAsk((a) => ({ open: true, seed: null, n: a.n + 1 }))}
          />
        ) : null}
        {newOpen ? <NewMeetingDialog key={newKey} people={people} today={today} onClose={() => setNewOpen(false)} onOpenMeeting={(id) => openMeeting(id, "tasks")} /> : null}
        {ask.open ? <AskDrawer key={ask.n} seed={ask.seed} onClose={() => setAsk((a) => ({ ...a, open: false }))} onOpen={(id) => openMeeting(id, "summary")} /> : null}
      </div>
    </MeetingsCtx.Provider>
  );
}

/* ------------------------------------------------------------ Ask AI */

const CHIPS = ["What did we decide this week?", "What is still waiting on Deepa?", "Which customers came up as a risk?", "What did we promise customers this month?"];

type Turn = { q: string; a: string | null; refs: Array<{ id: string; ref: string }>; error?: boolean };

function AskDrawer({ seed, onClose, onOpen }: { seed: string | null; onClose: () => void; onOpen: (id: string) => void }) {
  const [log, setLog] = useState<Turn[]>(() => (seed ? [{ q: seed, a: null, refs: [] }] : []));
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(!!seed);

  const send = useCallback(async (question: string) => {
    const text = question.trim();
    if (!text) return;
    setBusy(true);
    setQ("");
    setLog((l) => [...l, { q: text, a: null, refs: [] }]);
    const r = await askMeetings(text);
    setLog((l) => l.map((t, i) => (i === l.length - 1 ? (r.ok ? { ...t, a: r.data.answer, refs: r.data.refs } : { ...t, a: r.error, error: true }) : t)));
    setBusy(false);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  /* A question asked from elsewhere (the digest's "Ask a follow-up") is in the log already; answer it. */
  useEffect(() => {
    if (!seed) return;
    let alive = true;
    askMeetings(seed).then((r) => {
      if (!alive) return;
      setLog((l) => l.map((t, i) => (i === 0 ? (r.ok ? { ...t, a: r.data.answer, refs: r.data.refs } : { ...t, a: r.error, error: true }) : t)));
      setBusy(false);
    });
    return () => {
      alive = false;
    };
  }, [seed]);

  return (
    <aside className="drawer" aria-label="Ask AI about meetings">
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 18px", borderBottom: "1px solid #dce3ee" }}>
        <span style={{ width: 28, height: 28, borderRadius: 8, background: "#eef0fb", color: "#343e96", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Sparkle size={15} />
        </span>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 700, color: "#0f1b33" }}>Ask about meetings</div>
          <div style={{ fontSize: 12, color: "#5e6b85" }}>Answers cite the meeting they came from</div>
        </div>
        <button className="ix" aria-label="Close" onClick={onClose}>
          <XIcon />
        </button>
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "16px 18px", display: "grid", gap: 12, alignContent: "start" }}>
        {log.map((c, i) => (
          <div key={i} style={{ display: "grid", gap: 12 }}>
            <div style={{ justifySelf: "end", maxWidth: "85%", background: "#6835fb", color: "#fff", padding: "9px 12px", borderRadius: "12px 12px 4px 12px", fontSize: 13.5 }}>{c.q}</div>
            <div className="aibox" style={{ maxWidth: "92%", padding: "10px 12px", fontSize: 13.5, lineHeight: 1.55, color: c.error ? "#b3261e" : "#1e2660", whiteSpace: "pre-wrap" }}>
              {c.a ?? (
                <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                  <span className="spin" /> Reading the meetings…
                </span>
              )}
              {c.refs.length ? (
                <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {c.refs.map((r) => (
                    <button key={r.id} onClick={() => onOpen(r.id)} className="mono" style={{ border: "1px solid #dce0f6", background: "#fff", color: "#343e96", borderRadius: 5, padding: "1px 6px", fontSize: 11.5 }}>
                      {r.ref}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ))}
        {!log.length ? <div style={{ fontSize: 13, color: "#5e6b85" }}>Try one of these, or ask your own.</div> : null}
        {!log.length ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {CHIPS.map((c) => (
              <button key={c} onClick={() => send(c)} className="btn sm" style={{ height: "auto", minHeight: 30, padding: "5px 10px", whiteSpace: "normal", textAlign: "left", fontWeight: 500 }}>
                {c}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <form
        style={{ padding: "12px 18px", borderTop: "1px solid #dce3ee", display: "flex", gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void send(q);
        }}
      >
        <input className="ctl" placeholder="Ask about any meeting…" aria-label="Ask about any meeting" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <button className="btn pri" disabled={busy || !q.trim()}>
          Ask
        </button>
      </form>
    </aside>
  );
}

/* ------------------------------------------------------------ buttons any screen can drop in */

export function OpenMeetingButton({ id, tab, children, style, className }: { id: string; tab?: RecordTab; children: React.ReactNode; style?: React.CSSProperties; className?: string }) {
  const { openMeeting } = useMeetingsUI();
  return (
    <button type="button" className={className} onClick={() => openMeeting(id, tab)} style={className ? style : { border: 0, background: "none", padding: 0, textAlign: "left", font: "inherit", color: "inherit", ...style }}>
      {children}
    </button>
  );
}

export function NewMeetingButton({ label = "New meeting", className = "btn pri", style }: { label?: string; className?: string; style?: React.CSSProperties }) {
  const { openNew } = useMeetingsUI();
  return (
    <button type="button" className={className} onClick={openNew} style={style}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
        <path d="M12 5v14M5 12h14" />
      </svg>
      {label}
    </button>
  );
}

export function AskButton({ label = "Ask AI", className = "btn", style, seed }: { label?: string; className?: string; style?: React.CSSProperties; seed?: string }) {
  const { openAsk } = useMeetingsUI();
  return (
    <button type="button" className={className} onClick={() => openAsk(seed)} style={{ color: "#343e96", ...style }}>
      <Sparkle />
      {label}
    </button>
  );
}
