/* ---------------------------------------------------------------------------
 * MEETINGS — the rules, pure.
 *
 * A meeting is the words somebody pasted or uploaded, read by AI into a
 * summary, the decisions and SUGGESTED tasks. Three things here are decisions
 * rather than plumbing:
 *
 *  - A SUGGESTION IS NEVER A TASK. It waits until a person adds it, and adding
 *    it goes through the Tasks app's own `createTask`, so a suggestion can do
 *    nothing a person could not do by hand (team, cover, who can see it).
 *  - WHETHER A MEETING NEEDS REVIEW IS DERIVED, never stored: it is "a
 *    suggestion nobody has decided". Only the reading itself is a state.
 *  - WHO MAY DECIDE is the meeting's owner, a Meetings admin or a platform
 *    administrator (`canDecide`), asked again by every action.
 *
 * No I/O; the clock and the configuration arrive as arguments.
 * ------------------------------------------------------------------------- */

export const MEETING_KINDS = [
  { key: "sales_review", label: "Sales review" },
  { key: "customer_call", label: "Customer call" },
  { key: "standup", label: "Stand-up" },
  { key: "collections", label: "Collections" },
  { key: "planning", label: "Planning" },
  { key: "hiring", label: "Hiring" },
  { key: "review", label: "Review" },
  { key: "internal", label: "Internal" },
  { key: "other", label: "Other" },
] as const;
export type MeetingKind = (typeof MEETING_KINDS)[number]["key"];
export const KIND_LABEL: Record<string, string> = Object.fromEntries(MEETING_KINDS.map((k) => [k.key, k.label]));
export const isMeetingKind = (k: string): k is MeetingKind => MEETING_KINDS.some((x) => x.key === k);

/** What the reading dialog shows, one line per stage, in order. */
export const READ_STAGES = [
  "Reading the text",
  "Finding the title, date and time",
  "Matching names to MahekOne people",
  "Writing the summary, decisions and risks",
  "Pulling out action items",
  "Suggesting tasks with their source",
] as const;

export const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_LABEL: Record<Priority, string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
export const isPriority = (p: string): p is Priority => (PRIORITIES as readonly string[]).includes(p);

export const CONFIDENCES = ["high", "medium", "low"] as const;
export type Confidence = (typeof CONFIDENCES)[number];
export const CONFIDENCE_LABEL: Record<Confidence, string> = { high: "High confidence", medium: "Medium confidence", low: "Low confidence" };
export const isConfidence = (c: string): c is Confidence => (CONFIDENCES as readonly string[]).includes(c);

export type SuggestionStatus = "pending" | "added" | "dismissed";
export type AiState = "reading" | "read" | "failed";

/* ------------------------------------------------------------ state */

export type MeetingState = "reading" | "failed" | "needs_review" | "reviewed";

export const STATE_LABEL: Record<MeetingState, string> = {
  reading: "AI reading",
  failed: "Couldn't read",
  needs_review: "Needs review",
  reviewed: "Reviewed",
};

/** Where a meeting stands: its reading first, then whether anything is undecided. */
export function meetingState(aiState: AiState, pending: number): MeetingState {
  if (aiState === "reading") return "reading";
  if (aiState === "failed") return "failed";
  return pending > 0 ? "needs_review" : "reviewed";
}

/**
 * The four-step flow over a record: Logged, Read by AI, Reviewed, Tasks sent.
 * The index is the step in hand; everything before it is done.
 */
export function flowStep(state: MeetingState, added: number): number {
  if (state === "reading" || state === "failed") return 1;
  if (state === "needs_review") return 2;
  return added > 0 ? 4 : 3;
}

/* ------------------------------------------------------------ who decides */

export type Decider = { userId: string; meetingsLevel: "associate" | "manager" | "admin" | null; platformAdmin: boolean };

/** May this person add or dismiss what a meeting suggested? */
export function canDecide(who: Decider, ownerId: string): boolean {
  return who.platformAdmin || who.meetingsLevel === "admin" || who.userId === ownerId;
}

/** May they change the app's AI and defaults? */
export function canConfigure(who: Decider): boolean {
  return who.platformAdmin || who.meetingsLevel === "admin";
}

/* ------------------------------------------------------------ the words */

export type Line = { seq: number; at: string | null; speaker: string | null; body: string };

const TIME = String.raw`(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)`;
const NAME = String.raw`([A-Zऀ-ॿ][\p{L}\p{M}.'’ -]{0,40}?)`;
const PATTERNS: Array<{ re: RegExp; at: number; who: number; body: number }> = [
  // [00:14:32] Deepa: …   (00:14) Deepa - …
  { re: new RegExp(String.raw`^[\[(]${TIME}[\])]\s*${NAME}\s*[:\-–—]\s+(.+)$`, "u"), at: 1, who: 2, body: 3 },
  // 00:14:32 Deepa: …   00:14 - Deepa: …
  { re: new RegExp(String.raw`^${TIME}\s*[-–—]?\s*${NAME}\s*:\s+(.+)$`, "u"), at: 1, who: 2, body: 3 },
  // Deepa (00:14:32): …   Deepa [00:14]: …
  { re: new RegExp(String.raw`^${NAME}\s*[\[(]${TIME}[\])]\s*:?\s+(.+)$`, "u"), at: 2, who: 1, body: 3 },
  // [00:14:32] …   (a timestamp, no speaker)
  { re: new RegExp(String.raw`^[\[(]${TIME}[\])]\s*(.+)$`, "u"), at: 1, who: 0, body: 2 },
  // Deepa: …
  { re: new RegExp(String.raw`^${NAME}\s*:\s+(.+)$`, "u"), at: 0, who: 1, body: 2 },
];

const CUE_TIME = /^(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*/;
const VOICE = /^<v(?:\.[^ >]*)?\s+([^>]+)>(.*?)(?:<\/v>)?$/;

/** "00:14:32.120" → "00:14:32"; "1:05" → "01:05". */
function tidyTime(t: string): string {
  const core = t.split(/[.,]/)[0];
  const parts = core.split(":");
  parts[0] = parts[0].padStart(2, "0");
  return parts.join(":");
}

/** Words that look like a speaker label but are a heading or a field ("Note:", "Agenda:"). */
const NOT_A_SPEAKER = /^(note|notes|agenda|date|time|attendees?|present|absent|action|actions|action items?|decision|decisions|summary|minutes|subject|re|todo|to do|next steps?|venue|location|where|when|topic|topics|risks?|questions?|follow[- ]?ups?|owner|due|status|https?|www)$/i;

function speakerOk(name: string): boolean {
  const n = name.trim();
  if (!n || n.length > 40) return false;
  if (NOT_A_SPEAKER.test(n)) return false;
  if (n.split(/\s+/).length > 4) return false;
  return true;
}

/**
 * The meeting's words as numbered lines. A transcript (timestamps, speakers,
 * WebVTT or SRT) keeps its speakers and times; notes become one line per
 * non-empty line. Empty input is no lines. Pure — the same text always gives
 * the same lines, which is what lets a suggestion point at one.
 */
/** The most transcript lines kept. Past it the end is cut, and the reading says so. */
export const LINES_MAX = 20000;

export function parseLines(text: string, max = LINES_MAX): Line[] {
  const raw = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Line[] = [];
  let cueAt: string | null = null;
  for (let i = 0; i < raw.length && out.length < max; i++) {
    let s = raw[i].trim();
    if (!s) continue;
    if (/^WEBVTT/i.test(s) || /^NOTE\b/.test(s)) continue;
    // A cue number on its own line before a cue time (SRT).
    if (/^\d+$/.test(s) && i + 1 < raw.length && CUE_TIME.test(raw[i + 1].trim())) continue;
    if (CUE_TIME.test(s)) {
      cueAt = tidyTime(s.split("-->")[0].trim());
      continue;
    }
    s = s.replace(/^[-*•·]\s+/, "");
    const voice = s.match(VOICE);
    if (voice) {
      out.push({ seq: out.length + 1, at: cueAt, speaker: voice[1].trim(), body: voice[2].replace(/<[^>]+>/g, "").trim() });
      cueAt = null;
      continue;
    }
    let line: Line | null = null;
    for (const p of PATTERNS) {
      const m = s.match(p.re);
      if (!m) continue;
      const who = p.who ? m[p.who].trim() : null;
      if (who && !speakerOk(who)) continue;
      line = { seq: out.length + 1, at: p.at ? tidyTime(m[p.at]) : cueAt, speaker: who, body: m[p.body].trim() };
      break;
    }
    if (!line) line = { seq: out.length + 1, at: cueAt, speaker: null, body: s.replace(/<[^>]+>/g, "") };
    cueAt = null;
    /* A subtitle's text split over two lines is one turn. */
    const prev = out[out.length - 1];
    if (prev && !line.at && !line.speaker && prev.speaker && /[^.?!…:]$/.test(prev.body) && raw[i - 1]?.trim()) {
      prev.body = `${prev.body} ${line.body}`;
      continue;
    }
    out.push(line);
  }
  return out;
}

export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

/* ------------------------------------------------------------ dates and times */

/** "3pm", "15:00", "3:30 PM", "10.30" → "HH:MM"; anything else is null. */
export function normaliseTime(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = input.trim().toLowerCase().replace(/\s+/g, "");
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  if (!m[3] && !m[2]) return null; // a bare "3" is not a time
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** A real calendar date as YYYY-MM-DD. 2026-02-30 parses in JavaScript and is refused by Postgres, so the date is built and compared back. */
export const isIsoDate = (d: string | null | undefined): d is string => {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && utcDay(t) === d;
};

/** `day` plus `n` days, as a calendar date (no zone involved). */
export function addDaysIso(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return utcDay(d);
}

/** A UTC-midnight Date back to its calendar date. Only for dates built at UTC midnight here, never a stored instant (that is `calendarDate`). */
export function utcDay(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** When a suggested task is due: what the meeting said, else the default days after it. A day before the meeting is a misreading. */
export function dueFor(said: string | null | undefined, heldOn: string, defaultDays: number): string {
  if (isIsoDate(said) && said >= heldOn) return said;
  return addDaysIso(heldOn, defaultDays);
}

/** "1 h 10 min", "40 min". */
export function durationLabel(min: number | null | undefined): string {
  if (!min || min <= 0) return "—";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}

/** "14:30" plus 70 minutes → "15:40". */
export function endTime(start: string, min: number): string {
  const [h, m] = start.split(":").map(Number);
  const t = h * 60 + m + min;
  return `${String(Math.floor(t / 60) % 24).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

/* ------------------------------------------------------------ files */

export type SourceKind = "PDF" | "TXT" | "MD" | "DOCX" | "VTT" | "SRT" | "IMG" | "Pasted" | "Link" | "CSV";

/** What the files tab and the source column call a file, from its name and type. */
export function fileKind(filename: string, contentType: string): SourceKind {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (contentType === "application/pdf" || ext === "pdf") return "PDF";
  if (contentType.startsWith("image/")) return "IMG";
  if (ext === "docx") return "DOCX";
  if (ext === "vtt") return "VTT";
  if (ext === "srt") return "SRT";
  if (ext === "md" || ext === "markdown") return "MD";
  if (ext === "csv") return "CSV";
  return "TXT";
}

/** The file types a meeting may be read from — text by extension, the rest by what the bytes are. */
export const TEXT_EXTENSIONS = ["txt", "md", "markdown", "vtt", "srt", "csv", "json", "log", "html", "htm", "rtf"];
export const BINARY_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

/** Whether these bytes read as text: valid UTF-8 with almost no control characters. */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (!bytes.length) return true;
  const sample = bytes.subarray(0, 8192);
  let control = 0;
  for (const b of sample) if (b === 0) return false;
  else if (b < 9 || (b > 13 && b < 32)) control++;
  if (control / sample.length > 0.02) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample.length < bytes.length ? sample.subarray(0, lastWholeChar(sample)) : sample);
    return true;
  } catch {
    return false;
  }
}

/** Cut a UTF-8 sample before a character the cut split in two. */
function lastWholeChar(b: Uint8Array): number {
  let i = b.length - 1;
  while (i > 0 && (b[i] & 0xc0) === 0x80) i--;
  return i;
}

/** Strip an HTML or RTF document down to its words. */
export function plainFrom(filename: string, text: string): string {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (ext === "html" || ext === "htm") {
    return text
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  if (ext === "rtf") {
    return text
      .replace(/\\par[d]?/g, "\n")
      .replace(/\{\\\*[^}]*\}/g, "")
      .replace(/\\[a-z]+-?\d* ?/gi, "")
      .replace(/[{}]/g, "")
      .trim();
  }
  return text;
}

/* ------------------------------------------------------------ people */

/** "Deepa Kulkarni" → "DK"; "Priya" → "PR". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/* ------------------------------------------------------------ the task a suggestion becomes */

/** The note a task carries back to where it came from. */
export function taskNote(input: { note?: string | null; ref: string; title: string; at?: string | null; speaker?: string | null; quote?: string | null }): string {
  const where = [input.at, input.speaker].filter(Boolean).join(", ");
  const said = input.quote ? `\n“${input.quote}”${where ? ` — ${where}` : ""}` : "";
  const own = input.note?.trim() ? `${input.note.trim()}\n\n` : "";
  return `${own}From meeting ${input.ref} · ${input.title}.${said}`;
}

/** What is wrong with a suggestion before it can be added. */
export function addProblems(s: { title: string; assigneeId: string | null; dueDate: string; priority: string; app: string }, fileApps: readonly string[]): string[] {
  const out: string[] = [];
  if (!s.title.trim()) out.push("Give the task a title.");
  if (!s.assigneeId) out.push("Choose who it is for — the meeting named nobody AI could match to an account.");
  if (!isIsoDate(s.dueDate)) out.push("Give it a due date.");
  if (!isPriority(s.priority)) out.push("Choose a priority.");
  if (!fileApps.includes(s.app)) out.push("Choose where it goes.");
  return out;
}

/* ------------------------------------------------------------ links */

function privateV4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * Whether an address is anywhere but the open internet: loopback, private,
 * link-local (169.254 — the cloud metadata service), carrier NAT, multicast,
 * and the IPv6 spellings of all of them, including an IPv4 address wrapped in
 * IPv6 (::ffff:169.254.169.254 or ::ffff:a9fe:a9fe). Anything that does not
 * parse counts as private: refusing a strange address costs nothing.
 */
export function privateAddress(ip: string): boolean {
  const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) return privateV4(raw);
  if (!raw.includes(":")) return true;
  const mappedDotted = raw.match(/^(?:0{0,4}:){0,5}(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/) ?? raw.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedDotted) return privateV4(mappedDotted[1]);
  const mappedHex = raw.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (raw === "::" || raw === "::1") return true;
  const first = parseInt(raw.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (raw.startsWith("64:ff9b:")) return true; // NAT64 — reaches IPv4, possibly private
  if (first === 0x2002) return true; // 6to4 — embeds an IPv4
  if (first === 0) return true; // ::/8 and the rest of the reserved low block
  return false;
}

/* ------------------------------------------------------------ a re-read */

/** A title reduced to its words, for telling whether two suggestions are the same piece of work. */
export function sameWork(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Whether a freshly read suggestion is one somebody has already decided —
 * added to Tasks or dismissed. A re-read must not bring it back as new: it
 * would ask for a second task for work already in Tasks, or put a dismissed
 * one back in the queue. The same words, or the same line said to the same
 * person, is the same work.
 */
export function alreadyDecided(
  fresh: { title: string; assigneeId: string | null; lineSeq: number | null },
  decided: Array<{ title: string; assigneeId: string | null; lineSeq: number | null }>,
): boolean {
  const w = sameWork(fresh.title);
  return decided.some((d) => (w && sameWork(d.title) === w) || (fresh.lineSeq != null && d.lineSeq === fresh.lineSeq && d.assigneeId === fresh.assigneeId));
}
