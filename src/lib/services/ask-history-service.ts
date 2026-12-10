import "server-only";
import { randomUUID } from "node:crypto";
import { sql as pg } from "@/db";
import { getConfig } from "@/lib/config/store";
import type { AskBlock } from "@/lib/team-ask/blocks";

/* ---------------------------------------------------------------------------
 * ASK AI REMEMBERS ITS CONVERSATIONS, for the person who asked.
 *
 * The drawer used to forget everything the moment it closed, on purpose — a
 * stored answer is a sentence about a number that has since moved. People
 * wanted it back anyway: the table of who owes what they built at ten, to
 * work down at three. So it is kept, and the drawer is honest about its age:
 * a reopened conversation says when it was asked and offers to ask again.
 *
 * THE SERVER WRITES IT, never the browser. Each app's route wraps its stream
 * in a recorder that watches the events it sends — the words, the blocks, the
 * links — and appends the finished turn to the conversation. What is stored
 * is therefore exactly what the server answered, under the asker's access at
 * the time. A failed or abandoned answer is not stored.
 *
 * Only its owner reads it, and only while the app is still theirs (the route
 * checks the grant on every read). It is kept for `askHistory.days` after the
 * last question; 0 keeps nothing.
 * ------------------------------------------------------------------------- */

export const ASK_APPS = ["crm", "sales", "erp", "admin"] as const;
export type AskApp = (typeof ASK_APPS)[number];

type Link = { label: string; href: string };

export type StoredTurn = {
  q: string;
  /** The words as spoken, when the question was asked by voice. */
  spoken?: string;
  a: string;
  blocks: AskBlock[];
  links: Link[];
  /** When it was answered, ISO. */
  at: string;
};

export type ConversationSummary = { id: string; title: string; turns: number; updatedAt: string };
export type Conversation = { id: string; title: string; turns: StoredTurn[]; updatedAt: string };

/** Turns in one conversation; past this a new question starts a new one. */
const MAX_TURNS = 40;
/** Conversations kept per person per app, whatever their age. */
const MAX_CONVERSATIONS = 100;
const MAX_ANSWER_CHARS = 20_000;

/** The wire events a recorder watches — the shared stream's, by shape. */
type Observed =
  | { type: "delta"; text: string }
  | { type: "block"; block: AskBlock }
  | { type: "links"; links: Link[] }
  | { type: "done" }
  | { type: "error" }
  | { type: string };

/**
 * Watch one answer's events and, once it has finished, add it to the
 * conversation. `send` is the route's own emitter: a successful save sends
 * `{ type: "saved", id }` so the drawer knows which conversation it is in.
 */
export function askRecorder(input: {
  app: AskApp;
  userId: string;
  conversationId: string | null;
  question: string;
  spoken?: string | null;
}) {
  let text = "";
  const blocks: AskBlock[] = [];
  let links: Link[] = [];
  let finished = false;

  return {
    observe(e: Observed) {
      if (e.type === "delta" && "text" in e) text += e.text;
      else if (e.type === "block" && "block" in e) blocks.push(e.block);
      else if (e.type === "links" && "links" in e) links = e.links;
      else if (e.type === "done") finished = true;
      else if (e.type === "error") finished = false;
    },
    /** Never throws: a lost history entry must not cost the answer. */
    async save(send: (e: { type: "saved"; id: string }) => void): Promise<void> {
      if (!finished || (!text.trim() && !blocks.length)) return;
      try {
        const id = await appendTurn(input.app, input.userId, input.conversationId, {
          q: input.question.slice(0, 1000),
          ...(input.spoken ? { spoken: input.spoken.slice(0, 1000) } : {}),
          a: text.slice(0, MAX_ANSWER_CHARS),
          blocks,
          links: links.slice(0, 12),
          at: new Date().toISOString(),
        });
        if (id) send({ type: "saved", id });
      } catch (e) {
        console.error("Ask AI history not saved:", e instanceof Error ? e.message : e);
      }
    },
  };
}

async function keepDays(): Promise<number> {
  return Math.max(0, Math.floor((await getConfig())["askHistory.days"]));
}

/** Append to the conversation, or start one. Returns its id, or null when history is off. */
async function appendTurn(app: AskApp, userId: string, conversationId: string | null, turn: StoredTurn): Promise<string | null> {
  const days = await keepDays();
  if (days <= 0) return null;
  const json = JSON.stringify([turn]);

  let id: string | null = null;
  if (conversationId) {
    const rows = await pg<{ id: string }[]>`
      update ask_conversations
         set turns = turns || ${json}::text::jsonb, updated_at = now()
       where id = ${conversationId} and user_id = ${userId} and app = ${app}
         and jsonb_array_length(turns) < ${MAX_TURNS}
      returning id
    `;
    id = rows[0]?.id ?? null;
  }
  if (!id) {
    id = randomUUID();
    await pg`
      insert into ask_conversations (id, user_id, app, title, turns)
      values (${id}, ${userId}, ${app}, ${titleOf(turn.q)}, ${json}::text::jsonb)
    `;
  }

  // Prune this person's drawer: past the window, and past the count.
  await pg`
    delete from ask_conversations
     where user_id = ${userId} and app = ${app}
       and (updated_at < now() - make_interval(days => ${days})
            or id in (select id from ask_conversations
                       where user_id = ${userId} and app = ${app}
                       order by updated_at desc offset ${MAX_CONVERSATIONS}))
  `;
  return id;
}

export function titleOf(question: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  return q.length > 90 ? `${q.slice(0, 87)}…` : q;
}

/** Whether History is offered at all. */
export async function askHistoryOn(): Promise<boolean> {
  return (await keepDays()) > 0;
}

export async function listConversations(app: AskApp, userId: string, limit = 50): Promise<ConversationSummary[]> {
  const days = await keepDays();
  if (days <= 0) return [];
  const rows = await pg<{ id: string; title: string; turns: number; updated_at: Date }[]>`
    select id, title, jsonb_array_length(turns) as turns, updated_at
      from ask_conversations
     where user_id = ${userId} and app = ${app}
       and updated_at >= now() - make_interval(days => ${days})
     order by updated_at desc
     limit ${limit}
  `;
  return rows.map((r) => ({ id: r.id, title: r.title, turns: Number(r.turns), updatedAt: r.updated_at.toISOString() }));
}

export async function getConversation(app: AskApp, userId: string, id: string): Promise<Conversation | null> {
  const days = await keepDays();
  if (days <= 0) return null;
  const rows = await pg<{ id: string; title: string; turns: StoredTurn[]; updated_at: Date }[]>`
    select id, title, turns, updated_at
      from ask_conversations
     where id = ${id} and user_id = ${userId} and app = ${app}
       and updated_at >= now() - make_interval(days => ${days})
  `;
  const r = rows[0];
  return r ? { id: r.id, title: r.title, turns: r.turns, updatedAt: r.updated_at.toISOString() } : null;
}

export async function deleteConversation(app: AskApp, userId: string, id: string): Promise<boolean> {
  const rows = await pg<{ id: string }[]>`
    delete from ask_conversations where id = ${id} and user_id = ${userId} and app = ${app} returning id
  `;
  return rows.length > 0;
}
