"use client";

import * as React from "react";
import { Button } from "@/components/ui/primitives";
import { IMAGE_SETTING_MAX_BYTES } from "@/lib/config/image-value";

/**
 * The upload box for a setting whose value is a small picture. The file is
 * redrawn in the browser before it becomes the draft — no more than 600 × 240,
 * PNG so a transparent background survives, JPEG on white where a photograph
 * is still too heavy — and nothing is stored until the page is saved.
 */
export function ImageSetting({ label, value, locked, set }: { label: string; value: string; locked: boolean; set: (v: string) => void }) {
  const input = React.useRef<HTMLInputElement>(null);
  const [error, setError] = React.useState<string | null>(null);

  async function pick(file: File) {
    setError(null);
    try {
      set(await shrink(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : "That file could not be read.");
    }
  }

  return (
    <div className="grid justify-items-start gap-2">
      {value ? (
        // eslint-disable-next-line @next/next/no-img-element -- a data: URL; next/image has nothing to optimise
        <img src={value} alt={label} className="max-h-24 max-w-[300px] rounded-control border border-line bg-surface object-contain p-2" />
      ) : (
        <div className="text-meta text-muted">No image uploaded</div>
      )}
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        aria-label={label}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void pick(file);
        }}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={locked} onClick={() => input.current?.click()}>
          {value ? "Replace photo" : "Upload photo"}
        </Button>
        {value ? (
          <Button size="sm" disabled={locked} onClick={() => set("")}>
            Remove
          </Button>
        ) : null}
      </div>
      {error ? <div className="text-meta text-danger">{error}</div> : null}
    </div>
  );
}

async function shrink(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("That file is not an image. Choose a PNG or JPEG.");
  });
  const scale = Math.min(1, 600 / bitmap.width, 240 / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const g = canvas.getContext("2d");
  if (!g) throw new Error("This browser could not prepare the image.");
  g.imageSmoothingQuality = "high";
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const fits = (url: string) => ((url.length - url.indexOf(",") - 1) * 3) / 4 <= IMAGE_SETTING_MAX_BYTES;
  const png = canvas.toDataURL("image/png");
  if (fits(png)) return png;
  g.globalCompositeOperation = "destination-over";
  g.fillStyle = "white";
  g.fillRect(0, 0, canvas.width, canvas.height);
  const jpeg = canvas.toDataURL("image/jpeg", 0.85);
  if (fits(jpeg)) return jpeg;
  throw new Error("That image is too large. Crop it to just the signature and try again.");
}
