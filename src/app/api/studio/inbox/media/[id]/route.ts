import { studioCaller, notFound } from "@/lib/studio/http";
import { messageFile } from "@/lib/studio/inbox-service";
import { fetchMedia } from "@/lib/studio/kapso";
import { resolveStudioScope } from "@/lib/studio/scope";

/* A file somebody sent on the company number, streamed from Kapso to whoever may read the conversation. Nothing is
   stored here. A photograph, a PDF, audio and video are shown; anything else is handed over as a download, because
   "a document" can be an HTML page and must never run on this site's origin. */
export const dynamic = "force-dynamic";

const SHOWN = /^(image\/(jpeg|png|gif|webp)|application\/pdf|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/;

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await studioCaller("studio.inbox");
  if ("response" in caller) return caller.response;
  const { id } = await ctx.params;
  const { scope } = await resolveStudioScope();
  const file = await messageFile(id, scope.userIds);
  if (!file) return notFound();
  const got = await fetchMedia(file.url);
  if (!got.ok) return new Response("The file could not be fetched from Kapso.", { status: 502 });
  const type = got.contentType.split(";")[0]!.trim().toLowerCase();
  const safe = SHOWN.test(type);
  return new Response(new Uint8Array(got.bytes), {
    headers: {
      "Content-Type": safe ? type : "application/octet-stream",
      "Content-Disposition": safe ? "inline" : "attachment",
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
