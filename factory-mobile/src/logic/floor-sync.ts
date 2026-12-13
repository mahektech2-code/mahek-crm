import type { FactoryData } from "@/lib/factory/types";
import { call, NotReceived } from "../api";
import { rt } from "../state/runtime";
import { get } from "../state/store";
import type { Me } from "../types";

type Fresh = { ok: true; me?: Me; data: FactoryData } | { ok: false; error: string };

/**
 * THE FLOOR AS IT IS NOW, fetching only the parts this phone does not hold.
 *
 * A part is claimed only while the phone's copy is the very one the office
 * sent. A job just saved replaces the whole floor, and a box put on a lorry
 * moves its count here first; either way that part is asked for again, so what
 * the phone guessed is always written over by what the office says.
 */
export async function fetchFloor(): Promise<Fresh> {
  if (rt.noSync) return call("bootstrap");
  const db = get().db as unknown as Record<string, unknown> | null, sent = rt.floor;
  const known: Record<string, string> = {};
  if (db && sent) for (const [k, tag] of Object.entries(sent.tags)) if (db[k] === sent.parts[k]) known[k] = tag;
  let r;
  try {
    r = await call("sync", known);
  } catch (e) {
    if (!(e instanceof NotReceived) || e.message !== "unknown-op") throw e;
    rt.noSync = true;
    return call("bootstrap");
  }
  if (!r.ok) return r;
  const got = r.parts as Record<string, unknown>, parts: Record<string, unknown> = {};
  /* A part the office left out is the one the phone named when it asked, whatever has happened here since. */
  for (const k of Object.keys(r.tags)) parts[k] = k in got ? got[k] : db?.[k];
  rt.floor = { parts, tags: r.tags };
  return { ok: true, me: r.me, data: { ...parts } as unknown as FactoryData };
}
