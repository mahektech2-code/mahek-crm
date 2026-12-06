import { inflateRawSync } from "node:zlib";

/* ---------------------------------------------------------------------------
 * A Word document's words, without a library.
 *
 * A .docx is a ZIP holding `word/document.xml`. Reading it takes the ZIP's
 * central directory (to find that one entry), inflating it, and keeping the
 * text of its runs with a line per paragraph. Tables come out a cell to a
 * line. Anything else — a .doc, an encrypted file, a ZIP without the entry —
 * is null, and the screen asks for a PDF or the text instead.
 * ------------------------------------------------------------------------- */

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function findEntry(buf: Buffer, name: string): Buffer | null {
  // The end-of-central-directory record is in the last 64 KB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== CENTRAL) return null;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    const entry = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (entry === name) {
      if (buf.readUInt32LE(localAt) !== LOCAL) return null;
      const lName = buf.readUInt16LE(localAt + 26);
      const lExtra = buf.readUInt16LE(localAt + 28);
      const start = localAt + 30 + lName + lExtra;
      const data = buf.subarray(start, start + compSize);
      if (method === 0) return Buffer.from(data);
      /* Capped: a few MB of zip can inflate to gigabytes and take the server down with it. */
      if (method === 8) {
        try {
          return inflateRawSync(data, { maxOutputLength: 50 * 1024 * 1024 });
        } catch {
          return null;
        }
      }
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => (Number(d) <= 0x10ffff ? String.fromCodePoint(Number(d)) : ""))
    .replace(/&amp;/g, "&");

/** The paragraphs of a .docx as plain text, or null when it is not one. */
export function docxText(bytes: Uint8Array): string | null {
  try {
    const xml = findEntry(Buffer.from(bytes), "word/document.xml");
    if (!xml) return null;
    const doc = xml.toString("utf8");
    const paragraphs = doc.split(/<\/w:p>|<\/w:tc>/);
    const lines: string[] = [];
    for (const para of paragraphs) {
      const parts: string[] = [];
      const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(para))) parts.push(m[1] !== undefined ? decode(m[1]) : m[0] === "<w:tab/>" ? "\t" : "\n");
      const line = parts.join("").trim();
      if (line) lines.push(line);
    }
    return lines.join("\n");
  } catch {
    return null;
  }
}
