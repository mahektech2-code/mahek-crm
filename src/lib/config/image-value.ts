/* ---------------------------------------------------------------------------
 * A SETTING WHOSE VALUE IS A SMALL PICTURE, held as a data: URL. Pure and
 * client-safe: the registry validates with it, the console's upload box sizes
 * to it, and every screen that writes a setting's value out in words asks it
 * first, or it would print tens of thousands of characters of base64.
 * ------------------------------------------------------------------------- */

/** The most a stored picture may weigh. The console shrinks an upload well under this. */
export const IMAGE_SETTING_MAX_BYTES = 300 * 1024;

const DATA_URL = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Why this cannot be stored as a picture, or null if it can. Judged on the bytes, not the label. */
export function imageSettingError(value: string): string | null {
  const m = DATA_URL.exec(value);
  if (!m) return "must be a PNG or JPEG image.";
  const b64 = m[2];
  if ((b64.length * 3) / 4 > IMAGE_SETTING_MAX_BYTES + 2) return "is too large. Use an image under 300 KB.";
  let head: string;
  try {
    head = atob(b64.slice(0, 16));
  } catch {
    return "must be a PNG or JPEG image.";
  }
  const png = head.startsWith("\x89PNG\r\n\x1a\n");
  const jpeg = head.startsWith("\xff\xd8\xff");
  return (m[1] === "png" ? png : jpeg) ? null : "must be a PNG or JPEG image.";
}

/** "an image" for a stored picture, or null for any other value. */
export function imageValueLabel(value: unknown): string | null {
  return typeof value === "string" && value.startsWith("data:image/") ? "an image" : null;
}
