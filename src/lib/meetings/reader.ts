import "server-only";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, Output } from "ai";
import { z } from "zod";
import { readSecret } from "@/lib/secrets";
import type { Config } from "@/lib/config/registry";
import { TASK_APP_LABEL, TASK_FILE_APPS } from "@/lib/tasks/rules";
import { CONFIDENCES, MEETING_KINDS, PRIORITIES, type Line } from "./rules";

/* ---------------------------------------------------------------------------
 * ASKING A MODEL TO READ A MEETING.
 *
 * One model reads, the one chosen on the settings screen; if it has no key or
 * cannot answer, the other is asked, and the meeting records which one did.
 * The words go in as NUMBERED LINES so every action item and suggested task
 * can point at the line it came from, and the people go in as the ROSTER of
 * MahekOne accounts so a name in the notes ("Deepa ma'am") comes back as the
 * roster's exact name — which `staffAccountOf` then turns into an account, or
 * refuses. The model never sees an id and never decides who a person is.
 *
 * A file with no text in it (a scan, a photo of a whiteboard) is first
 * TRANSCRIBED by the same model, then read like any other text.
 *
 * AI IS ADVICE: nothing here writes. Every answer is checked against its
 * schema, and a model that cannot answer is an answer too ({ ok: false }).
 * ------------------------------------------------------------------------- */

export type Provider = "anthropic" | "openai";
export const PROVIDER_LABEL: Record<Provider, string> = { anthropic: "Anthropic", openai: "OpenAI" };

type Media = { bytes: Uint8Array; contentType: string };

type Asked<T> = { ok: true; provider: Provider; model: string; output: T; ms: number } | { ok: false; reason: string };

const MAX_TOKENS = 16000;
/* A scan is copied out word for word, so its answer is as long as the pages: a
   multi-page transcript ran past 16,000 and the whole read failed. */
const TRANSCRIBE_MAX_TOKENS = 48000;

/** Whether each provider has a key at all. */
export async function providerKeys(): Promise<Record<Provider, boolean>> {
  const [a, o] = await Promise.all([readSecret("anthropic.apiKey"), readSecret("openai.apiKey")]);
  return { anthropic: !!a, openai: !!o };
}

function order(config: Config): Provider[] {
  const first = config["meetings.ai.provider"] === "openai" ? "openai" : "anthropic";
  return first === "anthropic" ? ["anthropic", "openai"] : ["openai", "anthropic"];
}

export function modelFor(config: Config, p: Provider): string {
  return p === "anthropic" ? config["meetings.ai.anthropicModel"] : config["meetings.ai.openaiModel"];
}

function toolSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

/* Structured outputs take a subset of JSON Schema: no number or length
 * limits, no oneOf, minItems only 0 or 1, and every object closed. The zod
 * schema still checks the answer afterwards, so dropping a limit here loses
 * nothing — it moves the check from the sampler to safeParse. */
const DROPPED = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems", "pattern", "format"]);
function strictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (DROPPED.has(k)) continue;
    if (k === "minItems") {
      if (typeof v === "number" && v <= 1) out.minItems = v;
      else out.minItems = 1;
      continue;
    }
    if (k === "oneOf") {
      out.anyOf = strictSchema(v);
      continue;
    }
    if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, strictSchema(pv)]));
      continue;
    }
    out[k] = strictSchema(v);
  }
  if (out.type === "object" || out.properties) out.additionalProperties = false;
  return out;
}

async function viaAnthropic<S extends z.ZodTypeAny>(key: string, model: string, system: string, text: string, media: Media | null, schema: S, timeoutMs: number, maxTokens: number): Promise<z.infer<S>> {
  const content: unknown[] = [];
  if (media) {
    const data = Buffer.from(media.bytes).toString("base64");
    content.push(
      media.contentType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
        : { type: "image", source: { type: "base64", media_type: media.contentType, data } },
    );
  }
  content.push({ type: "text", text });
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content }],
      output_config: { format: { type: "json_schema", schema: strictSchema(toolSchema(schema)) } },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }
  const body = (await response.json()) as { stop_reason?: string; content?: Array<{ type: string; text?: string }> };
  if (body.stop_reason === "refusal") throw new Error("The model declined to read this.");
  if (body.stop_reason === "max_tokens") throw new Error("The answer was too long and was cut off.");
  const said = body.content?.filter((c) => c.type === "text").map((c) => c.text ?? "").join("") ?? "";
  if (!said.trim()) throw new Error("No answer came back.");
  let json: unknown;
  try {
    json = JSON.parse(said);
  } catch {
    throw new Error("The answer was not JSON.");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new Error("The answer did not fit the expected shape.");
  return parsed.data;
}

async function viaOpenAI<S extends z.ZodTypeAny>(key: string, model: string, system: string, text: string, media: Media | null, schema: S, timeoutMs: number): Promise<z.infer<S>> {
  /* No output cap here: OpenAI counts its reasoning against it, and the model's own limit has been enough. */
  const client = createOpenAI({ apiKey: key });
  const result = await generateText({
    model: client(model),
    system,
    messages: [
      {
        role: "user",
        content: [
          ...(media ? [{ type: "file" as const, data: media.bytes, mediaType: media.contentType }] : []),
          { type: "text" as const, text },
        ],
      },
    ],
    output: Output.object({ schema }),
    providerOptions: { openai: { reasoningEffort: "low" } },
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(timeoutMs),
  });
  const parsed = schema.safeParse(result.output);
  if (!parsed.success) throw new Error("The answer did not fit the expected shape.");
  return parsed.data;
}

/** The chosen provider, then the other: the first that answers. */
export async function ask<S extends z.ZodTypeAny>(config: Config, input: { system: string; text: string; media?: Media | null; schema: S; timeoutMs?: number; maxTokens?: number }): Promise<Asked<z.infer<S>>> {
  if (!config["meetings.ai.enabled"]) return { ok: false, reason: "Reading with AI is switched off on the AI & settings screen." };
  const reasons: string[] = [];
  for (const p of order(config)) {
    const key = await readSecret(p === "anthropic" ? "anthropic.apiKey" : "openai.apiKey");
    if (!key) {
      reasons.push(`No ${PROVIDER_LABEL[p]} key is set (Admin Console → Integrations).`);
      continue;
    }
    const model = modelFor(config, p);
    const started = Date.now();
    try {
      const run = p === "anthropic" ? viaAnthropic : viaOpenAI;
      const output = await run(key, model, input.system, input.text, input.media ?? null, input.schema, input.timeoutMs ?? 180_000, input.maxTokens ?? MAX_TOKENS);
      return { ok: true, provider: p, model, output, ms: Date.now() - started };
    } catch (e) {
      reasons.push(`${PROVIDER_LABEL[p]} could not answer: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { ok: false, reason: reasons.join(" ") };
}

/* ------------------------------------------------------------ transcribing a scan */

const TranscriptSchema = z.object({
  text: z.string().describe("Every word on the pages, in reading order, one line per line of the original. Keep speaker names and timestamps as written."),
});

export async function transcribe(config: Config, media: Media, filename: string) {
  return ask(config, {
    system:
      "You transcribe meeting notes, minutes and transcripts from documents and photographs — typed or handwritten, in English, Hindi or Marathi. Copy the words exactly; never summarise, translate or add anything.",
    text: `Transcribe ${filename}.`,
    media,
    schema: TranscriptSchema,
    maxTokens: TRANSCRIBE_MAX_TOKENS,
    timeoutMs: 600_000,
  });
}

/* ------------------------------------------------------------ reading a meeting */

const kindKeys = MEETING_KINDS.map((k) => k.key) as [string, ...string[]];
const appKeys = [...TASK_FILE_APPS] as [string, ...string[]];

export const ReadSchema = z.object({
  title: z.string().describe("A short title for the meeting, as people in the company would name it (\"West region sales review\"). Use the notes' own title when there is one."),
  kind: z.enum(kindKeys).describe("What kind of meeting it was."),
  heldOn: z.string().describe("The date it was held, YYYY-MM-DD, or \"\" when the notes do not say."),
  startsAt: z.string().describe("The time it started, HH:MM on the 24-hour clock, or \"\"."),
  durationMin: z.number().int().describe("How long it ran in minutes, 0 when unknown. From the last timestamp if there are timestamps."),
  place: z.string().describe("Where it happened: an office, \"Phone\", \"Google Meet\"… or \"\"."),
  attendees: z
    .array(
      z.object({
        name: z.string().describe("The name as the notes say it."),
        account: z.string().describe("The EXACT name from the roster this person is, or \"\" when they are not on it (a customer, a guest) or you are not sure."),
        role: z.string().describe("Their part in this meeting in one or two words (\"Chair\", \"Accounts\", \"Nashik Lubes\")."),
        present: z.boolean().describe("True if they took part; false if they were only named."),
      }),
    )
    .describe("Everybody who took part, and anybody given work who was not there."),
  summary: z.string().describe("Three to five sentences: what the meeting was about and what came of it. Plain, specific, no filler."),
  keyPoints: z.array(z.string()).describe("The main points discussed, one short sentence each."),
  decisions: z.array(z.string()).describe("What was decided, one sentence each."),
  risks: z.array(z.string()).describe("Risks or problems raised."),
  questions: z.array(z.string()).describe("Questions left open."),
  actions: z
    .array(
      z.object({
        text: z.string().describe("What somebody is to do."),
        who: z.string().describe("Who, as the notes name them, or \"\"."),
        account: z.string().describe("The exact roster name, or \"\"."),
        line: z.number().int().describe("The number of the line it was said on (the L number), 0 if none."),
      }),
    )
    .describe("Every action item, whether or not it should be a task."),
  tasks: z
    .array(
      z.object({
        title: z.string().describe("The task as an instruction to the person, starting with a verb (\"Call Patil Auto about the 60-day balance\")."),
        note: z.string().describe("Anything the person needs to do it, or \"\"."),
        who: z.string().describe("Who it is for, as the notes name them."),
        account: z.string().describe("The exact roster name of who it is for, or \"\" when they are not on the roster."),
        app: z.enum(appKeys).describe("Where the work happens — one of the app keys listed."),
        priority: z.enum(PRIORITIES as unknown as [string, ...string[]]),
        due: z.string().describe("The date it is due, YYYY-MM-DD, worked out from the meeting's date (\"by Wednesday\"), or \"\"."),
        dueTime: z.string().describe("HH:MM if a time was said, else \"\"."),
        line: z.number().int().describe("The L number of the line it came from."),
        quote: z.string().describe("The words on that line that give the task, copied exactly (a sentence at most)."),
        confidence: z.enum(CONFIDENCES as unknown as [string, ...string[]]).describe("How sure you are this is a real task for that person."),
      }),
    )
    .describe("Tasks to SUGGEST: concrete work a named person agreed or was asked to do. Not general discussion, not things already done."),
});
export type ReadOutput = z.infer<typeof ReadSchema>;

export type ReadInput = {
  lines: Line[];
  filename?: string | null;
  hints: { title?: string | null; heldOn?: string | null };
  roster: Array<{ name: string; role: string | null }>;
  today: string;
  maxChars: number;
};

export function numberedLines(lines: Line[], maxChars: number): { text: string; cut: boolean } {
  const out: string[] = [];
  let size = 0;
  for (const l of lines) {
    const s = `L${l.seq} ${l.at ? `[${l.at}] ` : ""}${l.speaker ? `${l.speaker}: ` : ""}${l.body}`;
    if (size + s.length + 1 > maxChars) return { text: out.join("\n"), cut: true };
    out.push(s);
    size += s.length + 1;
  }
  return { text: out.join("\n"), cut: false };
}

const SYSTEM = [
  "You read the notes, minutes or transcript of a business meeting at Mahek Marketing India, a lubricants manufacturer and distributor in Maharashtra, and write what a manager needs from it.",
  "The notes may mix English, Hindi and Marathi; answer in English and keep names as written.",
  "Only state what the notes support. Never invent a person, a figure, a date or a decision.",
  "Match people to the ROSTER only when you are sure — a first name that fits exactly one roster person is sure; two possible people is not.",
  "A task is SUGGESTED, not created: a person reviews every one, so prefer fewer, concrete tasks with an exact quote and line over vague ones.",
].join(" ");

export async function readMeeting(config: Config, input: ReadInput) {
  const { text, cut } = numberedLines(input.lines, input.maxChars);
  const roster = input.roster.map((r) => `- ${r.name}${r.role ? ` (${r.role})` : ""}`).join("\n");
  const apps = TASK_FILE_APPS.map((a) => `- ${a}: ${TASK_APP_LABEL[a]}${a === "tasks" ? " (personal, no particular app)" : ""}`).join("\n");
  const prompt = [
    `Today is ${input.today}.`,
    input.hints.heldOn ? `The person logging it says it was held on ${input.hints.heldOn}.` : "",
    input.hints.title ? `They call it "${input.hints.title}".` : "",
    input.filename ? `It came from the file ${input.filename}.` : "",
    "",
    "ROSTER (MahekOne accounts):",
    roster || "(nobody)",
    "",
    "APPS a task can go to:",
    apps,
    "",
    `THE MEETING${cut ? " (cut short — it was longer than can be read at once)" : ""}:`,
    text,
  ]
    .filter((l) => l !== "")
    .join("\n");
  const answer = await ask(config, { system: SYSTEM, text: prompt, schema: ReadSchema });
  return { answer, cut };
}

/* ------------------------------------------------------------ asking about meetings */

const AskSchema = z.object({
  answer: z.string().describe("The answer in two to four plain sentences, naming people and dates."),
  refs: z.array(z.string()).describe("The refs (MTG-0000) of the meetings the answer came from."),
});

export async function askAboutMeetings(config: Config, question: string, context: string) {
  return ask(config, {
    system:
      "You answer questions about a company's meetings from their summaries, decisions and tasks, given below. Answer only from them; if they do not say, say so plainly. Cite the meeting refs you used. Write dates as words (\"Fri 5 Dec\"), never as 2026-12-05.",
    text: `MEETINGS:\n${context}\n\nQUESTION: ${question}`,
    schema: AskSchema,
    timeoutMs: 60_000,
  });
}
