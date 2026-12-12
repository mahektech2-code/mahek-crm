import { clock12 } from "./time";

/* ---------------------------------------------------------------------------
 * WHAT THE FACTORY APP RINGS ABOUT, and it is three things only:
 *
 *   - a job has been given to you, or you were put on one;
 *   - a lot your work depends on was approved or rejected by quality;
 *   - the supervisor decided something you sent.
 *
 * Each is something a worker would otherwise walk across the floor to ask.
 * Nothing is sent to the person who did it, and nothing else is sent at all:
 * a phone that rings for everything is a phone nobody looks at.
 *
 * PURE: who and what, decided without a database (`push-words.test.ts`).
 * ------------------------------------------------------------------------- */

/** `open` is what a tap on it opens: a job by its number, or a page of the app. */
export type Ring = { title: string; body: string; open: { task: string } | { page: "home" | "sync" } };

export const RING = {
  given: (task: string, proc: string, item: string, due: string): Ring => ({ title: "New " + proc + " job", body: item + " · do by " + clock12(due), open: { task } }),
  added: (task: string, proc: string, item: string): Ring => ({ title: "You are on a " + proc + " job", body: item + " · " + task, open: { task } }),
  approved: (lot: string, item: string): Ring => ({ title: "Lot " + lot + " approved", body: item + " can be filled now.", open: { page: "home" } }),
  rejected: (lot: string, item: string, why: string | null): Ring => ({ title: "Lot " + lot + " rejected", body: item + " cannot be filled." + (why ? " " + why : ""), open: { page: "home" } }),
  posted: (task: string): Ring => ({ title: "Your work is saved in ERP", body: task + " was checked by the supervisor. You do not need to do anything.", open: { page: "sync" } }),
  again: (task: string, why: string): Ring => ({ title: "Do this job again", body: task + " was not saved. " + why, open: { task } }),
  answered: (task: string, act: string, why: string): Ring => ({ title: "Supervisor answered: " + act, body: task + " · " + why, open: { page: "home" } }),
};

/** What the person who raised a review item hears when it is decided; null where they need to hear nothing. */
export function decisionRing(it: { kind: string; taskId: string }, approved: boolean, act: string, reason: string): Ring | null {
  if (it.kind === "unposted") return approved ? RING.posted(it.taskId) : RING.again(it.taskId, reason);
  if (it.kind === "issue" || it.kind === "correction") return RING.answered(it.taskId, act, reason);
  return null;
}

/** Everybody once, and never the person whose press caused it. */
export const hearers = (ids: readonly (string | null | undefined)[], by: string): string[] => [...new Set(ids.filter((x): x is string => !!x && x !== by))];
