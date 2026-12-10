"use client";

import * as React from "react";
import Link from "next/link";
import { SalesIcon } from "@/components/console/icons";
import type { AskVoice } from "@/lib/ask-voice";
import { blockMention } from "@/lib/team-ask/blocks";
import { AskMic, SpokenQuestion } from "./ask-mic";
import { AskBlockView } from "./ask-blocks";

import type { AskEvent, AskSetup, Message } from "./ask-panel";

/* The Ask AI drawer, loaded when it opens — see `Drawer` in ask-panel.tsx. */

type AiMessage = Extract<Message, { role: "ai" }>;
type Turn = { role: "user" | "assistant"; text: string };

/** What the History list and a reopened conversation look like on the wire (`/api/ask/history`). */
type Summary = { id: string; title: string; turns: number; updatedAt: string };
type StoredTurn = {
  q: string;
  spoken?: string;
  a: string;
  blocks: NonNullable<AiMessage["blocks"]>;
  links: NonNullable<AiMessage["links"]>;
  at: string;
};

/** "3 Dec, 4:12 pm" in India — an absolute time, so no clock is read to draw it. */
const when = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});
const stampOf = (iso: string) => when.format(new Date(iso));

/** An answer as the next question's context: its words, and a line for each block it showed. */
function turnText(m: AiMessage): string {
  return [m.text, ...(m.blocks ?? []).map(blockMention)].filter((s) => s.trim()).join("\n");
}

/**
 * Mounted only while open, so it starts empty every time rather than resetting
 * itself in an effect — the React Compiler rule every drawer in this codebase
 * follows.
 */
export function Drawer({ setup, initial, onClose }: { setup: AskSetup; initial: string | null; onClose: () => void }) {
  /* Opened on a question, the drawer starts mid-answer: the thread and the
     spinner are its initial state, and the mount effect only starts reading. */
  const [thread, setThread] = React.useState<Message[]>(() =>
    initial ? [{ role: "user", text: initial }, { role: "ai", text: "", steps: [], done: false }] : [],
  );
  const [q, setQ] = React.useState("");
  const [thinking, setThinking] = React.useState(Boolean(initial));
  const [problem, setProblem] = React.useState<string | null>(null);
  /** Reopened from History: when that conversation was last asked. */
  const [reopened, setReopened] = React.useState<string | null>(null);
  const [history, setHistory] = React.useState<null | { loading: boolean; on: boolean; items: Summary[]; error?: string }>(null);
  const bottom = React.useRef<HTMLDivElement>(null);
  const abort = React.useRef<AbortController | null>(null);
  /** The conversation the next answer is kept in — named by the server's `saved` event. */
  const conversation = React.useRef<string | null>(null);

  // Warm the server's memory of what this person may read, and stop any
  // answer still streaming when the drawer closes.
  React.useEffect(() => {
    if (initial) void run(initial, []);
    else
      fetch(setup.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ warm: true }),
      }).catch(() => undefined);
    return () => abort.current?.abort();
    // Once, on mount: the drawer is keyed per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scroll = () => requestAnimationFrame(() => bottom.current?.scrollIntoView({ block: "end" }));

  /** Apply one change to the answer being written — always the last message. */
  const patchLast = (fn: (m: AiMessage) => AiMessage) =>
    setThread((t) => {
      const last = t[t.length - 1];
      if (!last || last.role !== "ai") return t;
      return [...t.slice(0, -1), fn(last)];
    });

  const ask = async (question: string, voice: AskVoice | null = null) => {
    const text = question.trim();
    if (!text || thinking) return;
    // Earlier finished turns, so a follow-up keeps its meaning.
    const turns: Turn[] = thread
      .filter((m) => m.role === "user" || m.done)
      .map((m) => (m.role === "user" ? { role: "user" as const, text: m.text } : { role: "assistant" as const, text: turnText(m) }))
      .filter((m) => m.text.trim());
    setQ("");
    setProblem(null);
    setHistory(null);
    setThread((t) => [
      ...t,
      { role: "user", text, spoken: voice?.spoken || undefined },
      { role: "ai", text: "", steps: [], done: false },
    ]);
    setThinking(true);
    scroll();
    await run(text, turns.slice(-16), voice);
  };

  /** Read the answer into the last message. Every state change waits on the network. */
  async function run(text: string, turns: Turn[], voice: AskVoice | null = null) {
    const controller = new AbortController();
    abort.current = controller;
    let failed: string | null = null;
    try {
      const res = await fetch(setup.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: text, history: turns, voice, conversationId: conversation.current }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        failed = j?.error ?? "Could not answer just now. Try again in a moment.";
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
            if (!line) continue;
            const e = JSON.parse(line) as AskEvent;
            if (e.type === "step") patchLast((m) => ({ ...m, steps: [...m.steps, e.text] }));
            else if (e.type === "delta") patchLast((m) => ({ ...m, text: m.text + e.text }));
            else if (e.type === "block") patchLast((m) => ({ ...m, blocks: [...(m.blocks ?? []), e.block] }));
            else if (e.type === "links") patchLast((m) => ({ ...m, links: e.links }));
            else if (e.type === "saved") conversation.current = e.id;
            else if (e.type === "done")
              patchLast((m) => ({ ...m, done: true, meta: { queries: e.queries, dbQueries: e.dbQueries, cached: e.cached, ms: e.ms } }));
            else if (e.type === "error") failed = e.message;
            scroll();
          }
        }
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        failed = "Lost the connection while answering. Try again.";
      }
    } finally {
      abort.current = null;
      setThinking(false);
    }

    if (failed) {
      /*
       * A refusal is shown as itself and NOT as a message in the thread. "No AI
       * account is connected" is a fact about the deployment, and dressing it
       * as an answer would put it under the "from your team's data" label.
       */
      setThread((t) => {
        const last = t[t.length - 1];
        return last?.role === "ai" && !last.text && !last.blocks?.length ? t.slice(0, -1) : t;
      });
      setProblem(failed);
    } else {
      patchLast((m) => ({ ...m, done: true }));
    }
    scroll();
  }

  /* ---------------------------------------------------------- history */

  const historyUrl = (id?: string) => `/api/ask/history?app=${setup.app}${id ? `&id=${encodeURIComponent(id)}` : ""}`;

  async function openHistory() {
    if (thinking) return;
    setProblem(null);
    setHistory({ loading: true, on: true, items: [] });
    try {
      const res = await fetch(historyUrl(), { cache: "no-store" });
      const j = (await res.json()) as { ok: boolean; on?: boolean; conversations?: Summary[]; error?: string };
      setHistory(j.ok ? { loading: false, on: Boolean(j.on), items: j.conversations ?? [] } : { loading: false, on: true, items: [], error: j.error });
    } catch {
      setHistory({ loading: false, on: true, items: [], error: "Could not load your conversations. Try again." });
    }
  }

  async function reopen(id: string) {
    setHistory((h) => (h ? { ...h, loading: true } : h));
    try {
      const res = await fetch(historyUrl(id), { cache: "no-store" });
      const j = (await res.json()) as { ok: boolean; conversation?: { id: string; turns: StoredTurn[]; updatedAt: string }; error?: string };
      if (!j.ok || !j.conversation) {
        setHistory((h) => (h ? { ...h, loading: false, error: j.error ?? "That conversation is no longer kept." } : h));
        return;
      }
      const c = j.conversation;
      conversation.current = c.id;
      setThread(
        c.turns.flatMap((t): Message[] => [
          { role: "user", text: t.q, spoken: t.spoken },
          { role: "ai", text: t.a, steps: [], done: true, blocks: t.blocks, links: t.links.length ? t.links : undefined, asOf: t.at },
        ]),
      );
      setReopened(c.updatedAt);
      setHistory(null);
      scroll();
    } catch {
      setHistory((h) => (h ? { ...h, loading: false, error: "Could not open that conversation. Try again." } : h));
    }
  }

  async function forget(id: string) {
    setHistory((h) => (h ? { ...h, items: h.items.filter((c) => c.id !== id) } : h));
    if (conversation.current === id) conversation.current = null;
    await fetch(historyUrl(id), { method: "DELETE" }).catch(() => undefined);
  }

  function fresh() {
    if (thinking) return;
    conversation.current = null;
    setThread([]);
    setReopened(null);
    setProblem(null);
    setHistory(null);
  }

  const empty = thread.length === 0;

  return (
    <div
      onClick={onClose}
      className="animate-fade-in fixed inset-0 z-60 flex justify-end bg-[rgba(26,30,40,0.45)]"
      role="dialog"
      aria-modal="true"
      aria-label={setup.title}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-drawer-in flex w-[600px] max-w-[calc(100vw-48px)] flex-col bg-surface shadow-[0_8px_24px_rgba(22,22,22,0.12)]"
      >
        {/* ---------------------------------------------------------- head */}
        <div className="flex flex-none items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <div className="flex items-center gap-2 text-lg font-semibold text-ink">
              <span className="flex text-[#5223E0]">
                <SalesIcon name="spark" size={16} />
              </span>
              {setup.title}
            </div>
            <div className="mt-0.5 text-[13px] text-muted">{setup.intro}</div>
          </div>
          <div className="flex flex-none items-center gap-1">
            {!empty || history ? (
              <button
                type="button"
                onClick={fresh}
                disabled={thinking}
                title={thinking ? "Wait for this answer to finish" : "Start a new conversation"}
                className="h-8 cursor-pointer rounded-[4px] px-2 text-[13px] font-medium text-muted hover:bg-canvas hover:text-body disabled:cursor-not-allowed disabled:opacity-50"
              >
                New
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => (history ? setHistory(null) : void openHistory())}
              disabled={thinking}
              aria-pressed={Boolean(history)}
              title={thinking ? "Wait for this answer to finish" : "Your earlier conversations"}
              className={`flex h-8 cursor-pointer items-center gap-1.5 rounded-[4px] px-2 text-[13px] font-medium hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-50 ${history ? "bg-canvas text-body" : "text-muted hover:text-body"}`}
            >
              <SalesIcon name="clock" size={15} />
              History
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-[4px] text-muted hover:bg-canvas hover:text-body"
            >
              <SalesIcon name="close" size={16} />
            </button>
          </div>
        </div>

        {/* --------------------------------------------------------- thread */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {history ? (
            <HistoryList history={history} onOpen={reopen} onForget={forget} />
          ) : (
            <>
              {empty ? (
                <div>
                  <div className="mb-2.5 text-xs font-medium tracking-[0.04em] text-muted uppercase">Try one of these</div>
                  {setup.chips.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => ask(c)}
                      className="mb-2 block min-h-11 w-full cursor-pointer rounded-[6px] border border-line bg-surface px-3 py-2.5 text-left text-sm text-ink hover:border-brand hover:bg-canvas"
                    >
                      {c}
                    </button>
                  ))}
                </div>
              ) : null}

              {reopened ? (
                <div className="mb-3 rounded-[6px] border border-line bg-canvas px-3 py-2 text-[12.5px] text-muted">
                  From {stampOf(reopened)}. These answers are as the book stood then — use <b className="font-medium text-body">Ask again</b> on a
                  question for today&rsquo;s figures, or carry on below.
                </div>
              ) : null}

              {thread.map((m, i) =>
                m.role === "user" ? (
                  <div key={i} className="mb-3 text-right">
                    <span className="inline-block max-w-[86%] rounded-[10px_10px_2px_10px] border border-brand-softer bg-brand-soft px-3 py-2.5 text-left text-sm leading-5 text-ink">
                      {m.spoken ? <SpokenQuestion spoken={m.spoken} english={m.text} /> : m.text}
                    </span>
                    {(thread[i + 1] as AiMessage | undefined)?.asOf ? (
                      <button
                        type="button"
                        onClick={() => ask(m.text)}
                        disabled={thinking}
                        title={thinking ? "Wait for this answer to finish" : "Ask this again, against today's book"}
                        className="mt-1 block w-full cursor-pointer text-right text-[11px] font-medium text-brand hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Ask again
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <AiAnswer key={i} m={m} source={setup.source} onOpen={onClose} />
                ),
              )}

              {problem ? (
                <div className="mt-3 rounded-[6px] border border-warn-line bg-warn-soft px-3 py-2.5 text-[13px] text-warn-ink">{problem}</div>
              ) : null}
            </>
          )}

          <div ref={bottom} />
        </div>

        {/* ----------------------------------------------------------- ask */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            ask(q);
          }}
          className="flex flex-none gap-2.5 border-t border-line px-5 py-3"
        >
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            disabled={thinking}
            placeholder={setup.placeholder}
            autoFocus
            className="h-10 min-w-0 flex-1 rounded-[6px] border border-line bg-surface px-3 text-sm text-ink outline-none focus:border-brand"
          />
          <AskMic disabled={thinking} onAsk={(english, voice) => void ask(english, voice)} />
          <button
            type="submit"
            disabled={thinking || !q.trim()}
            className="h-10 flex-none cursor-pointer rounded-[6px] border border-brand bg-brand px-4 text-sm font-medium text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            Ask
          </button>
        </form>
      </div>
    </div>
  );
}

/** The person's own conversations in this app, newest first. */
function HistoryList({
  history,
  onOpen,
  onForget,
}: {
  history: { loading: boolean; on: boolean; items: Summary[]; error?: string };
  onOpen: (id: string) => void;
  onForget: (id: string) => void;
}) {
  const [confirming, setConfirming] = React.useState<string | null>(null);
  if (history.loading && !history.items.length) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted">
        <span className="block h-4 w-4 animate-spin rounded-full border-2 border-brand-softer border-t-brand" />
        Loading your conversations…
      </div>
    );
  }
  return (
    <div>
      <div className="mb-2.5 text-xs font-medium tracking-[0.04em] text-muted uppercase">Your conversations</div>
      {history.error ? (
        <div className="mb-3 rounded-[6px] border border-warn-line bg-warn-soft px-3 py-2.5 text-[13px] text-warn-ink">{history.error}</div>
      ) : null}
      {!history.on ? (
        <div className="text-sm text-muted">Conversations are not kept on this workspace — an administrator can turn this on in Admin Console → Settings → AI assistants.</div>
      ) : !history.items.length ? (
        <div className="text-sm text-muted">Nothing kept yet. Every question you ask here is kept for you to come back to.</div>
      ) : (
        history.items.map((c) => (
          <div key={c.id} className="group mb-2 flex items-stretch rounded-[6px] border border-line hover:border-brand">
            <button
              type="button"
              onClick={() => onOpen(c.id)}
              disabled={history.loading}
              className="min-w-0 flex-1 cursor-pointer px-3 py-2.5 text-left disabled:cursor-wait"
            >
              <span className="block truncate text-sm text-ink">{c.title}</span>
              <span className="mt-0.5 block text-[11px] text-muted">
                {stampOf(c.updatedAt)} · {c.turns} {c.turns === 1 ? "question" : "questions"}
              </span>
            </button>
            {confirming === c.id ? (
              <span className="flex flex-none items-center gap-1 pr-2 text-[12px]">
                <button type="button" onClick={() => onForget(c.id)} className="cursor-pointer rounded-[4px] px-2 py-1 font-medium text-warn-ink hover:bg-warn-soft">
                  Delete
                </button>
                <button type="button" onClick={() => setConfirming(null)} className="cursor-pointer rounded-[4px] px-2 py-1 text-muted hover:bg-canvas">
                  Keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(c.id)}
                aria-label={`Delete "${c.title}"`}
                title="Delete this conversation"
                className="flex w-9 flex-none cursor-pointer items-center justify-center text-muted opacity-0 group-hover:opacity-100 hover:text-body focus:opacity-100"
              >
                <SalesIcon name="close" size={14} />
              </button>
            )}
          </div>
        ))
      )}
    </div>
  );
}

/** One answer: the reads it is making, then the words, the tables and charts as they arrive. */
function AiAnswer({ m, source, onOpen }: { m: AiMessage; source: string; onOpen: () => void }) {
  const writing = !m.done;
  const blocks = m.blocks ?? [];
  return (
    <div className="mb-4">
      <span className="mb-1.5 flex items-center gap-1.5">
        <span className="flex text-[#5223E0]">
          <SalesIcon name="spark" size={14} />
        </span>
        <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">{source}</span>
      </span>

      {/* While it works, every read is listed as it is made; once the answer
          has started, they fold into the line underneath it. */}
      {writing && !m.text ? (
        <div className="mb-1.5 space-y-1">
          {m.steps.map((s, i) => (
            <div key={i} className="flex items-center gap-2 text-[13px] text-muted">
              <span className="block h-1.5 w-1.5 flex-none rounded-full bg-brand-softer" />
              {s}
            </div>
          ))}
          <div className="flex items-center gap-2">
            <span className="block h-4 w-4 animate-spin rounded-full border-2 border-brand-softer border-t-brand" />
            <span className="text-sm text-muted">{m.steps.length ? "Reading…" : "Thinking…"}</span>
          </div>
        </div>
      ) : null}

      {/* The sentence leads; the blocks it is about follow it. */}
      {m.text ? (
        <span className="block text-sm leading-[21px] whitespace-pre-wrap text-ink">
          {m.text}
          {writing ? <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-brand-softer align-middle" /> : null}
        </span>
      ) : null}

      {blocks.map((b, i) => (
        <AskBlockView key={i} block={b} onOpen={onOpen} />
      ))}

      {m.links?.length ? (
        <div className="mt-2 flex flex-col items-start gap-1">
          {m.links.map((l) => (
            <Link key={l.href + l.label} href={l.href} onClick={onOpen} className="text-[13px] text-brand hover:underline">
              {l.label} →
            </Link>
          ))}
        </div>
      ) : null}

      {m.asOf ? (
        <span className="mt-1.5 block text-[11px] text-muted">Answered {stampOf(m.asOf)}</span>
      ) : m.done && m.meta ? (
        <span className="mt-1.5 block text-[11px] text-muted" title={m.steps.join(" · ")}>
          {m.meta.cached
            ? "Answered from a moment ago"
            : m.meta.queries
              ? `Looked at ${m.meta.queries} ${m.meta.queries === 1 ? "thing" : "things"}${
                  m.meta.queries > m.meta.dbQueries ? ` (${m.meta.queries - m.meta.dbQueries} from memory)` : ""
                }`
              : "No data needed"}{" "}
          · {(m.meta.ms / 1000).toFixed(1)}s
        </span>
      ) : null}
    </div>
  );
}
