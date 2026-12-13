import type { LoadingPack } from "@/lib/factory/lorry-judge";
import type { LorryHalf } from "@/lib/factory/types";
import type { GeoWatch } from "../geo";
import type { LorryOut } from "../model";

/**
 * What the app holds between renders that no screen draws: timers, the scans
 * waiting their turn, the loading pack. Plain fields, read and written by the
 * logic modules.
 */
export const rt = {
  ivs: [] as ReturnType<typeof setInterval>[],
  tt: undefined as ReturnType<typeof setTimeout> | undefined,
  /* Loading scans waiting their turn: a gun scans faster than the server answers, and none may be lost to that. */
  /** Loading scans in the order they were made, with when each label was read. */
  scanQ: [] as { code: string; at: number }[],
  scanRunning: false as boolean,
  /** The server has no batch op (a build older than the phone): one at a time, as before. */
  noBatch: false as boolean,
  /* The half of a box-and-sticker pair the next scan is sent with. Held here as well as in state: queued scans are sent back to back, before a render. */
  held: null as LorryHalf | null,
  /*
   * SHADOW MODE (lib/factory/lorry-judge.ts). The phone judges every lorry scan
   * itself against a loading pack and sends that answer beside the scan; the
   * server still decides, and stores whether the two agreed. Nothing the loader
   * sees or hears comes from here, and nothing here may stop a scan: every
   * step is guarded, and a server without the op turns it off.
   */
  pack: null as LoadingPack | null,
  /** The half the pack's own chain holds — ahead of the server's while a burst is queued. */
  packHeld: null as string | null,
  /** Bumped by every local judgement: a pack read before it is already behind, and is dropped. */
  packSeq: 0 as number,
  noPack: false as boolean,
  /** When this phone last described itself to the server — every few minutes at most. */
  reportedAt: 0 as number,
  noReport: false as boolean,
  packTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  /*
   * OFFLINE FIRST (lib/factory/lorry-judge.ts). A lorry scan is judged HERE,
   * against the loading pack, and sounded the instant the label is read; it
   * then waits on disk in the outbox and goes to the server in `follow`
   * batches behind the loader. Nothing a loader scans is dropped for want of a
   * signal, a slow reply or a refused label before it.
   */
  ob: null as { me: string; items: LorryOut[] } | null,
  outRunning: false as boolean,
  outTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  staleTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  ot: undefined as ReturnType<typeof setInterval> | undefined,
  subs: [] as { remove: () => void }[],
  /* ================================================================ reached transporter
   * Logistics → To transporter, step 2, from the godown itself: pick the
   * transporter, the phone checks it is within reach of the godown's pin (or
   * saves the pin where there is none), and the bills are marked. The server
   * judges again with the same rule (lib/factory/reach-transporter.ts).
   */
  rtWatch: null as GeoWatch | null,
  /** The floor exactly as the office last sent it, part by part, and the mark it gave each. */
  floor: null as { parts: Record<string, unknown>; tags: Record<string, string> } | null,
  /** This server has no `sync`: the whole floor, as before. */
  noSync: false as boolean,
  /** The job queue is being sent; a second pass waits for the next one. */
  flushing: false as boolean,
};
