import sharp, { type Sharp } from "sharp";
import { RenderError } from "./errors";
import type { OutputFormat } from "./types";

// Encoding and size limits (RENDERER_SPEC.md section 9). The limits are the renderer's defaults, not
// designer rules, and artwork with fine texture or a photograph goes past what the sample art needed. So an
// oversized file is made smaller before it is ever refused, and the PICTURE'S DIMENSIONS NEVER CHANGE.
// PNG is the default: lossless where it fits, reduced to a 256-colour palette (dithered) where it does not.
// JPEG aims for a small file by lowering its quality; where the lowest acceptable quality is still over the
// aim it is kept at that quality, up to the hard limit, which is well inside WhatsApp's 5 MB.
export const MAX_PNG_BYTES = 3_000_000;
export const JPEG_TARGET_BYTES = 400_000;
export const MAX_JPEG_BYTES = 2_000_000;
export const DEFAULT_JPEG_QUALITY = 90;
const MIN_JPEG_QUALITY = 60;
const PALETTE_QUALITIES = [100, 80, 60];

export async function encode(pipeline: Sharp, format: OutputFormat, jpegQuality = DEFAULT_JPEG_QUALITY): Promise<Buffer> {
  if (format === "png") {
    const png = await pipeline.png({ compressionLevel: 9 }).toBuffer();
    if (png.length <= MAX_PNG_BYTES) return png;
    let smallest = png.length;
    for (const quality of PALETTE_QUALITIES) {
      const reduced = await sharp(png).png({ compressionLevel: 9, palette: true, quality, dither: 1 }).toBuffer();
      if (reduced.length <= MAX_PNG_BYTES) return reduced;
      smallest = Math.min(smallest, reduced.length);
    }
    throw new RenderError("OutputTooLarge", `PNG is ${smallest} bytes after compressing; the limit is ${MAX_PNG_BYTES}`);
  }
  const flat = pipeline.flatten({ background: "#FFFFFF" });
  for (let q = Math.max(1, Math.min(100, Math.round(jpegQuality))); ; q -= 5) {
    const jpg = await flat.clone().jpeg({ quality: Math.max(q, 1), mozjpeg: true }).toBuffer();
    if (jpg.length <= JPEG_TARGET_BYTES) return jpg;
    if (q - 5 < MIN_JPEG_QUALITY) {
      if (jpg.length <= MAX_JPEG_BYTES) return jpg;
      throw new RenderError("OutputTooLarge", `JPEG is ${jpg.length} bytes at quality ${q}; the limit is ${MAX_JPEG_BYTES}`);
    }
  }
}
