import "server-only";

/* ---------------------------------------------------------------------------
 * A PHONE PHOTOGRAPH, AT THE SIZE ANYBODY LOOKS AT IT.
 *
 * Nearly every file stored is a few hundred kilobytes; a camera's full-size
 * photograph is three to eight megabytes, and storage is shared with the
 * backups. 2400 px on the long side still reads a batch number off a can or a
 * figure off an invoice, and is more than any model is shown.
 *
 * The type never changes, so a name and its bytes go on agreeing. Anything it
 * cannot improve by a fifth, cannot read, or was told to leave alone is stored
 * as it came: this saves space and must never be why an upload fails.
 * ------------------------------------------------------------------------- */

const OVER_BYTES = 1_000_000;
const LONG_SIDE = 2400;
const MAX_PIXELS = 60_000_000;

export async function smallerForStorage(bytes: Uint8Array, contentType: string): Promise<Uint8Array> {
  if (bytes.byteLength <= OVER_BYTES || (contentType !== "image/jpeg" && contentType !== "image/png")) return bytes;
  try {
    /* Loaded only when there is something to shrink: this file is reached from
       every upload route, and sharp is a native library. */
    const { default: sharp } = await import("sharp");
    /* `rotate()` with no angle turns the picture the way the camera was held:
       the tag that says so does not survive being written out again. */
    const image = sharp(bytes, { limitInputPixels: MAX_PIXELS }).rotate().resize({
      width: LONG_SIDE,
      height: LONG_SIDE,
      fit: "inside",
      withoutEnlargement: true,
    });
    const out = await (contentType === "image/jpeg" ? image.jpeg({ quality: 82, mozjpeg: true }) : image.png({ compressionLevel: 9 })).toBuffer();
    return out.byteLength < bytes.byteLength * 0.8 ? new Uint8Array(out) : bytes;
  } catch {
    return bytes;
  }
}
