import "server-only";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { fileStorage, readFromBucket } from "../storage";

/* ---------------------------------------------------------------------------
 * PHOTOGRAPHS OUT OF THE DATABASE, INTO THE BUCKET.
 *
 * Files stored before a bucket was configured sit in `attachment_bytes`, and
 * so in every dump: on 21 Dec 2026 they were 950 MB of a 1.1 GB backup, copied
 * afresh into each of the fifty-odd kept in R2.
 *
 * TWO PASSES, and the second is never a side effect of the first:
 *
 *   copy   puts each file in the bucket and READS IT BACK. Nothing leaves the
 *          database, so it can be run, stopped and run again at any time.
 *   clear  uploads nothing. It reads each file from the bucket again and
 *          deletes the database's copy only where the two are byte for byte
 *          the same. Run it after a backup taken since the copy.
 *
 * THE BUCKET WINS A DISAGREEMENT. Once it is on, every upload goes there, so a
 * file under the same name with other bytes is a newer upload: it is neither
 * overwritten nor used as grounds to delete the older one. It is named in the
 * report for a person to look at.
 *
 * Bounded by time, because it is called over HTTP on the box that serves the
 * app. It returns the name it stopped at; the caller passes that back.
 * ------------------------------------------------------------------------- */

const AT_ONCE = 3;
const PAGE = 60;
const BUDGET_MS = 200_000;

export type AttachmentMove = {
  copied: number;
  /** In the bucket already, and the same. */
  same: number;
  cleared: number;
  /** Clear only: not in the bucket, so the database's copy was left alone. */
  missing: string[];
  differ: string[];
  failed: string[];
  bytes: number;
  /** Pass back as `after`. Null once every file has been looked at. */
  next: string | null;
};

const sha = (b: ArrayBuffer | Uint8Array) => createHash("sha256").update(new Uint8Array(b)).digest("hex");

async function inDatabase(ref: string) {
  const [row] = await db.execute<{ bytes: Buffer; contentType: string | null }>(sql`
    select b.bytes, (select a.content_type from attachments a where a.stored_ref = b.ref limit 1) as "contentType"
      from attachment_bytes b where b.ref = ${ref}`);
  return row ?? null;
}

export async function moveAttachments(o: { clear?: boolean; after?: string; budgetMs?: number } = {}): Promise<AttachmentMove> {
  if (fileStorage.kind !== "s3") throw new Error("No attachments bucket is configured, so there is nowhere to move files to.");
  const stopAt = Date.now() + (o.budgetMs ?? BUDGET_MS);
  const r: AttachmentMove = { copied: 0, same: 0, cleared: 0, missing: [], differ: [], failed: [], bytes: 0, next: null };

  const one = async (ref: string) => {
    const row = await inDatabase(ref);
    if (!row) return; // removed since the page was read
    const want = sha(row.bytes);
    const there = await readFromBucket(ref);

    if (there) {
      if (sha(there) !== want) return void r.differ.push(ref);
      r.same++;
      if (!o.clear) return;
      await db.execute(sql`delete from attachment_bytes where ref = ${ref}`);
      r.cleared++;
      r.bytes += row.bytes.byteLength;
      return;
    }
    if (o.clear) return void r.missing.push(ref);

    await fileStorage.upload({ key: ref, body: row.bytes, contentType: row.contentType ?? "application/octet-stream" });
    const back = await readFromBucket(ref);
    if (!back || sha(back) !== want) throw new Error("what came back is not what was sent");
    /* Deleted by a sweep while it was in flight: the sweep found nothing in
       the bucket, so this copy would outlive the file for ever. */
    if (!(await inDatabase(ref))) return void (await fileStorage.remove(ref));
    r.copied++;
    r.bytes += row.bytes.byteLength;
  };

  let after = o.after ?? "";
  for (;;) {
    const page = await db.execute<{ ref: string }>(
      sql`select ref from attachment_bytes where ref > ${after} order by ref limit ${PAGE}`,
    );
    if (!page.length) return r;
    for (let i = 0; i < page.length; i += AT_ONCE) {
      const group = page.slice(i, i + AT_ONCE).map((p) => p.ref);
      await Promise.all(
        group.map((ref) => one(ref).catch((e) => void r.failed.push(`${ref}: ${e instanceof Error ? e.message : String(e)}`))),
      );
      after = group[group.length - 1]!;
      if (Date.now() > stopAt) {
        r.next = after;
        return r;
      }
    }
  }
}

const some = (label: string, refs: string[]) =>
  refs.length ? [`${refs.length} ${label}: ${refs.slice(0, 5).join(", ")}${refs.length > 5 ? ", …" : ""}`] : [];

export function attachmentMoveReport(r: AttachmentMove, clear: boolean): string {
  return [
    clear ? `${r.cleared} cleared from the database` : `${r.copied} copied, ${r.same} already there`,
    `${(r.bytes / 1_000_000).toFixed(1)} MB`,
    ...some("not in the bucket, kept", r.missing),
    ...some("different in the bucket, kept", r.differ),
    ...some("failed", r.failed),
    r.next ? `MORE after=${r.next}` : "finished",
  ].join(" · ");
}
