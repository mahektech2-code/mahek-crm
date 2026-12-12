import type { CheckStage, CheckUnit, Proc, ReqDept } from "@/lib/factory/types";
import type { Lang } from "@/lib/factory/i18n";
import type { ReactNode } from "react";
import { calendarDate } from "@/lib/business-date";
import type { PhotoSend } from "../api";
import { art } from "../art";

/**
 * What a photo that did not upload is CALLED on the screen. "No network" only
 * where there was none — it used to be said of every failure, a fault in the
 * app included, which sent people to check Wi-Fi that was working. Every one
 * of these has already been reported to the server's log.
 */
export function photoProblem(r: Extract<PhotoSend, { ok: false }>, again: string): { title: string; text: string; fix: string } {
  if (r.kind === "network") return { title: "No network", text: "The photo is not uploaded yet. " + r.why, fix: `Check the Wi-Fi, then press ${again}. The photo is kept.` };
  if (r.kind === "refused") return { title: "The photo was not taken", text: r.why, fix: "Take the photo again. This has been reported." };
  return { title: "The photo did not upload", text: r.why, fix: `Press ${again}. If it fails again, take the photo again — this has been reported.` };
}

export type Props = Record<string, never>;

/** The calendar day n days ago, in the factory's zone — an LR's date. */
export const calendarDay = (n: number) => calendarDate(new Date(Date.now() - n * 86_400_000));

export const DEV = typeof __DEV__ !== "undefined" && __DEV__;

/** When Update later lets the update popup come back — one per phone, not per person. */
export const UPDATE_SNOOZE = "factory.updateSnoozedUntil";

export const PC: Record<Proc, string> = { mixing: "flask", filling: "fill", packing: "box", dispatch: "truck" };

export const ONE: Record<string, string> = { boxes: "box", drums: "drum", cans: "can" };

/* Purchase requirement: each buying department, as the More row names it. */
export const REQ_WORD: Record<ReqDept, string> = { mixing: "Mixing", filling: "Refilling", packing: "Packing" };

/* Stock check: how a unit and a kind of stock are said on the floor. */
export const UNIT_WORD: Record<CheckUnit, string> = { Ltr: "litres", Pcs: "pieces", Cans: "cans", Boxes: "boxes" };

export const UNIT_SHORT: Record<CheckUnit, string> = { Ltr: "L", Pcs: "pcs", Cans: "cans", Boxes: "boxes" };

export const STAGE_WORD: Record<CheckStage, string> = { rm: "Raw material", sfg: "Semi-finished", fg: "Filled cans", pack: "Packed boxes" };

export const MISMATCH_REASONS = ["Not entered yet", "Used in production", "Moved to another place", "Damaged or leaked", "Counted wrong before", "Not sure"];

export const LI: Record<Lang, number> = { en: 0, hi: 1, mr: 2 };

export const LANG_SPEECH: Record<Lang, string> = { en: "en-IN", hi: "hi-IN", mr: "mr-IN" };

export const HELP: [string, string, string, string, string[]][] = [
  ["scan", "How to scan a label", "0:40", "qr", ["Hold the phone 20 cm from the label.", "Keep the QR inside the green box.", 'If it is torn, tap "Choose by photo".']],
  ["mixing", "Saving a mixing batch", "1:20", "flask", ["Scan each drum before you pour.", "Enter how many litres you poured.", "Read the tank gauge and enter litres made."]],
  ["filling", "Choosing the right can size", "0:50", "fill", ["Look at the task sheet for the size.", "Tap the same size picture.", "Scan the empty-can stack."]],
  ["packing", "Why some boxes wait", "0:45", "box", ["A batch is full at 50 boxes.", "Extra boxes wait.", "They wait for the next batch."]],
  ["dispatch", "Wrong lot warning", "0:35", "truck", ["Scan every pallet before loading.", "A red screen means stop.", "Load only the lots on the order."]],
  ["sync", "Waiting to send", "0:30", "clock", ["No network? Keep working.", "Your jobs wait on the phone.", "They send by themselves later."]],
];

/** A lorry opened before its first scan: the job is made on the server by that scan. */
export const NEW_LORRY = "new-lorry:";

/** At most this many queued loading scans go in one call; the server takes up to 50. */
export const LORRY_BATCH = 25;

export type LotRow = {
  art: ReactNode;
  name: string;
  need: string;
  lot: string | null;
  manual?: boolean;
  scan: () => void;
  scanL?: string;
  /** A tank already scanned to start the job: drawn as done, with a full-width button to scan another instead. */
  swapL?: string;
  qtyL?: string;
  qtyV?: string;
  qtyDone?: boolean;
  qtyOpen?: () => void;
  done?: boolean;
  err?: string;
  /** A line under the row — how much of the sheet this material still owes. */
  note?: string;
  /** Another drum of this material, for what this one could not give. */
  add?: () => void;
  /** Take off a drum the worker added. */
  remove?: () => void;
};

export type QField = {
  l: string;
  v: number | null;
  unit: string;
  open: () => void;
  step?: boolean;
  minus?: () => void;
  plus?: () => void;
  sub?: string;
  err?: string;
};
