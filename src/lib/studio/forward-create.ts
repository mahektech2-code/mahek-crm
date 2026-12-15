import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, products, studioForwards } from "@/db/schema";
import { fileStorage } from "@/lib/storage";
import type { ForwardKind } from "./domain/product-share";
import { checkFinishedPoster } from "./forward-image";
import { posterProductName } from "./recipients";

/* ---------------------------------------------------------------------------
 * MAKING A FORWARD — one way in, whether the picture was uploaded or drawn from
 * one of My posters. The picture is checked as a finished poster, stored, and
 * the row and its audit entry are written in one transaction; the file goes
 * only if there is no row.
 * ------------------------------------------------------------------------- */

const EXT = { png: "png", jpeg: "jpg", webp: "webp" } as const;
const TYPE = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" } as const;

/** A catalogue product a product share can be about: active, and named the way the Studio names a product (no pack). */
export async function shareProduct(productId: string): Promise<{ id: string; name: string } | null> {
  if (!productId) return null;
  const [p] = await db.select({ id: products.id, name: products.name }).from(products).where(and(eq(products.id, productId), eq(products.active, true))).limit(1);
  if (!p) return null;
  const name = posterProductName(p.name);
  return name ? { id: p.id, name } : null;
}

export type StoreForwardResult = { ok: true; id: string } | { ok: false; status: 400 | 500; error: string };

export async function storeForward(input: { userId: string; title: string; bytes: Buffer; kind: ForwardKind; product: { id: string; name: string } | null; source?: Record<string, string> }): Promise<StoreForwardResult> {
  if (input.kind === "product_share" && !input.product) return { ok: false, status: 400, error: "Choose the product to share." };
  const checked = await checkFinishedPoster(input.bytes);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error };
  const p = checked.data;
  const id = `fwd_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const product = input.kind === "product_share" ? input.product : null;
  let ref: string | null = null;
  try {
    const stored = await fileStorage.upload({ key: `studio/forwards/${id}/poster.${EXT[p.format]}`, body: p.bytes, contentType: TYPE[p.format] });
    ref = stored.ref;
    await db.transaction(async (tx) => {
      await tx.insert(studioForwards).values({ id, createdById: input.userId, title: input.title, sourceRef: stored.ref, format: p.format, sha256: p.sha256, width: p.width, height: p.height, kind: input.kind, productId: product?.id ?? null, productName: product?.name ?? null });
      await tx.insert(auditLog).values({
        id: `aud_${id}`,
        actorId: input.userId,
        action: "studio.forward.created",
        entityType: "studio_forward",
        entityId: id,
        afterState: { title: input.title, format: p.format, width: p.width, height: p.height, ...(product ? { kind: input.kind, productId: product.id, productName: product.name } : {}), ...(input.source ?? {}) } as never,
      });
    });
  } catch (e) {
    if (ref) await fileStorage.remove(ref).catch(() => undefined);
    console.error("[studio] forward upload failed:", e instanceof Error ? e.message : e);
    return { ok: false, status: 500, error: "The upload could not be stored. Try again." };
  }
  return { ok: true, id };
}
