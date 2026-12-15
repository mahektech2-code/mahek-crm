import { createHash } from "node:crypto";
import type { FactoryData } from "./types";

/* ---------------------------------------------------------------------------
 * ONLY WHAT CHANGED GOES TO THE PHONE.
 *
 * Every phone asks for the floor every 45 seconds and nearly all of it is what
 * it already has: the products, the people, yesterday's lots. The server marks
 * each part of the floor with a hash of what it says, the phone sends the marks
 * it holds, and only the parts whose mark differs go back.
 *
 * THE FLOOR IS STILL BUILT WHOLE, the same way for every phone
 * (`bootstrap`). There is no "changed since" here to miss a change: a part is
 * left out only when its words are the same, letter for letter. A phone that
 * sends no marks, or marks from another life, simply gets everything.
 * ------------------------------------------------------------------------- */

export type FloorSync = {
  /** The mark of every part the floor has now. A part not named here is gone. */
  tags: Record<string, string>;
  /** The parts whose mark the phone did not send. */
  parts: Partial<FactoryData>;
};

const tagOf = (v: unknown) => createHash("sha1").update(JSON.stringify(v) ?? "").digest("base64url").slice(0, 16);

export function floorSince(data: FactoryData, known: unknown): FloorSync {
  const had = known && typeof known === "object" && !Array.isArray(known) ? (known as Record<string, unknown>) : {};
  const tags: Record<string, string> = {}, parts: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    tags[k] = tagOf(v);
    if (!Object.hasOwn(had, k) || had[k] !== tags[k]) parts[k] = v;
  }
  return { tags, parts: parts as Partial<FactoryData> };
}
