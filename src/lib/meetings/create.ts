import "server-only";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { after } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, meetingFiles, meetings, type User } from "@/db/schema";
import { today } from "@/lib/recompute";
import { docxText } from "./docx";
import { meetingAudit, runRead } from "./pipeline";
import { BINARY_TYPES, isIsoDate, looksLikeText, plainFrom, TEXT_EXTENSIONS } from "./rules";

/* ---------------------------------------------------------------------------
 * A NEW MEETING: written as "reading" at once, then read after the answer has
 * gone back (`after`), so the person sees it in the list straight away and the
 * dialog can show the reading as it happens. Pasted text, a link's text and
 * every uploaded file arrive here; each FILE is its own meeting.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

export type NewMeeting = {
  sourceKind: "paste" | "upload" | "link";
  text: string;
  sourceName?: string | null;
  sourceUrl?: string | null;
  title?: string | null;
  heldOn?: string | null;
  file?: { filename: string; contentType: string; sizeBytes: number; attachmentId: string | null; text: string | null } | null;
};

export async function createMeeting(user: User, input: NewMeeting): Promise<{ id: string; ref: string }> {
  const id = newId("mtg");
  const day = await today();
  const title = input.title?.trim() || "";
  const heldOn = isIsoDate(input.heldOn) ? input.heldOn : day;
  const ref = await db.transaction(async (tx) => {
    const [{ n }] = await tx.execute<{ n: string }>(sql`select nextval('meeting_ref_seq')::text as n`);
    const ref = `MTG-${String(n).padStart(4, "0")}`;
    await tx.insert(meetings).values({
      id,
      ref,
      title: title || (input.file?.filename ?? "New meeting"),
      titleGiven: !!title,
      heldOn,
      dateGiven: isIsoDate(input.heldOn),
      sourceKind: input.sourceKind,
      sourceName: input.sourceName ?? input.file?.filename ?? null,
      sourceUrl: input.sourceUrl ?? null,
      rawText: input.text,
      aiState: "reading",
      aiStage: 0,
      createdById: user.id,
    });
    if (input.file) {
      await tx.insert(meetingFiles).values({ id: newId("mfl"), meetingId: id, ...input.file });
      if (input.file.attachmentId) {
        await tx.update(attachments).set({ parentType: "meeting", parentId: id, updatedAt: new Date() }).where(eq(attachments.id, input.file.attachmentId));
      }
    }
    return ref;
  });
  const from = input.sourceKind === "paste" ? "pasted text" : input.sourceKind === "link" ? (input.sourceUrl ?? "a link") : (input.file?.filename ?? "a file");
  await meetingAudit(user.id, id, "meeting.logged", `Logged by ${user.name} from ${from}`);
  after(() => runRead(id, user.id));
  return { id, ref };
}

/* ------------------------------------------------------------ the words of a file */

export type FileWords =
  | { ok: true; text: string | null; contentType: string; needsStore: boolean }
  | { ok: false; error: string };

/**
 * What a file says, and whether it has to be kept as a file. Text, Markdown,
 * subtitles and HTML are read here; a Word document is unzipped; a PDF is
 * read for its text, and kept so a scan can be transcribed; an image is kept
 * and transcribed. Anything else is refused, by name.
 */
export async function wordsOf(filename: string, declared: string, bytes: Uint8Array): Promise<FileWords> {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  const pdf = bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
  const png = bytes[0] === 0x89 && bytes[1] === 0x50;
  const jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const webp = bytes.length > 12 && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP";
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (pdf) {
    try {
      const { extractText, getDocumentProxy } = await import("unpdf");
      const doc = await getDocumentProxy(bytes.slice());
      const r = await extractText(doc, { mergePages: true });
      const text = (Array.isArray(r.text) ? r.text.join("\n") : r.text).trim();
      return { ok: true, text: text.replace(/\s/g, "").length >= 80 ? text : null, contentType: "application/pdf", needsStore: true };
    } catch {
      return { ok: true, text: null, contentType: "application/pdf", needsStore: true };
    }
  }
  if (png || jpg || webp) return { ok: true, text: null, contentType: png ? "image/png" : jpg ? "image/jpeg" : "image/webp", needsStore: true };
  if (zip && ext === "docx") {
    const text = docxText(bytes);
    if (!text?.trim()) return { ok: false, error: `${filename} has no words a reader can find. Save it as a PDF or paste the text.` };
    return { ok: true, text, contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", needsStore: false };
  }
  if (ext === "doc") return { ok: false, error: `${filename} is an old Word file. Save it as .docx or PDF, or paste the text.` };
  if ((TEXT_EXTENSIONS.includes(ext) || declared.startsWith("text/") || !ext) && looksLikeText(bytes)) {
    const text = plainFrom(filename, new TextDecoder().decode(bytes)).trim();
    if (!text) return { ok: false, error: `${filename} is empty.` };
    return { ok: true, text, contentType: declared && declared.startsWith("text/") ? declared : "text/plain", needsStore: false };
  }
  if (looksLikeText(bytes)) {
    const text = new TextDecoder().decode(bytes).trim();
    if (text) return { ok: true, text, contentType: "text/plain", needsStore: false };
  }
  return { ok: false, error: `${filename} isn't something a meeting can be read from. Upload a PDF, a Word document, a text or subtitle file, or a photo of the notes.` };
}

export const STORED_TYPES = BINARY_TYPES;

/* ------------------------------------------------------------ a link */

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const l = ip.toLowerCase();
    return l === "::1" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("::ffff:127.") || l.startsWith("::ffff:10.") || l.startsWith("::ffff:192.168.");
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** A Google Doc or Drive link, turned into the URL that downloads its text. */
function exportUrl(u: URL): URL {
  const doc = u.pathname.match(/^\/document\/d\/([^/]+)/);
  if (u.hostname === "docs.google.com" && doc) return new URL(`https://docs.google.com/document/d/${doc[1]}/export?format=txt`);
  const file = u.pathname.match(/^\/file\/d\/([^/]+)/);
  if (u.hostname === "drive.google.com" && file) return new URL(`https://drive.google.com/uc?export=download&id=${file[1]}`);
  return u;
}

/**
 * The words behind a link: a public page, a shared Google Doc or Drive file, a
 * transcript. Only the open internet — never an address inside the network the
 * server sits in — and at most 10 MB.
 */
export async function fetchLink(raw: string): Promise<{ ok: true; text: string | null; bytes: Uint8Array; contentType: string; filename: string; url: string } | { ok: false; error: string }> {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: "That isn't a link. It should start with https://" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "Only web links (https://) can be read." };
  const target = exportUrl(u);
  try {
    const addrs = isIP(target.hostname) ? [{ address: target.hostname }] : await lookup(target.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => privateAddress(a.address))) return { ok: false, error: "That link points inside a private network, so it can't be read from here." };
  } catch {
    return { ok: false, error: `${target.hostname} could not be found.` };
  }
  let res: Response;
  try {
    res = await fetch(target, { redirect: "follow", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "MahekOne-Meetings/1.0" } });
  } catch {
    return { ok: false, error: "The link did not answer. Check it opens without signing in." };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, error: "The link needs a sign-in. Share it so anyone with the link can view, or download it and upload the file." };
  if (!res.ok) return { ok: false, error: `The link answered ${res.status}.` };
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > 10 * 1024 * 1024) return { ok: false, error: "That file is over 10 MB. Download it and upload it instead." };
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  const name = decodeURIComponent(target.pathname.split("/").filter(Boolean).pop() ?? target.hostname) || target.hostname;
  const ext = type === "text/html" ? "html" : type === "application/pdf" ? "pdf" : type.startsWith("text/") ? "txt" : (name.split(".").pop() ?? "");
  const filename = name.includes(".") ? name : `${name}.${ext || "txt"}`;
  const words = await wordsOf(filename, type, buf);
  if (!words.ok) return { ok: false, error: words.error };
  if (type === "text/html" && /accounts\.google\.com|ServiceLogin/.test(words.text ?? "")) {
    return { ok: false, error: "Google asked for a sign-in. Share the document so anyone with the link can view, or download it and upload the file." };
  }
  return { ok: true, text: words.text, bytes: buf, contentType: words.contentType, filename, url: u.toString() };
}
