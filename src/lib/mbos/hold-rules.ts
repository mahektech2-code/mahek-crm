/**
 * WHAT A HANDSET'S REFUSED RECORD BECOMES WHEN THE OFFICE KEEPS IT.
 *
 * Pure: the service (`lib/services/mbos-held-service.ts`) does the reading and
 * writing, and these decide. The rule is short and it is the whole point —
 * nothing a salesman sends is left on his phone because a rule said no. A
 * record a rule would refuse is ACCEPTED off the phone and held for the back
 * office; a record that waits on a held one is held behind it, because it can
 * never land before its parent does and a `retry` would loop for ever.
 *
 * Accepted under the HANDSET'S OWN ID. Every APK understands `accepted`, so
 * no release is needed, and the id is the one the record lands under when the
 * office applies it — an order later queued against a held shop names the
 * same id, finds it held, and is held behind it.
 */
import type { SyncItem, SyncResult } from "./types";

/** The answer the phone gets for a held record: taken, nothing more to send. */
export function heldAnswer(item: SyncItem, receivedAt: number): SyncResult {
  return {
    queueId: item.queueId,
    status: "accepted",
    serverId: item.entityId,
    serverReceivedAt: receivedAt,
  };
}

/** The first record this one depends on that is held, or null. */
export function heldDependency(item: SyncItem, held: ReadonlySet<string>): string | null {
  return (item.dependsOn ?? []).find((d) => held.has(d)) ?? null;
}

/**
 * Splits a batch into the records that go to the rules and the ones held
 * before they get there, IN ORDER: a record held here makes its own
 * dependents later in the same batch held too.
 */
export function splitBatch(
  items: readonly SyncItem[],
  heldBefore: ReadonlySet<string>,
): { send: SyncItem[]; holdBehind: Array<{ item: SyncItem; behind: string }> } {
  const held = new Set(heldBefore);
  const send: SyncItem[] = [];
  const holdBehind: Array<{ item: SyncItem; behind: string }> = [];
  for (const item of items) {
    const behind = heldDependency(item, held);
    if (behind) {
      holdBehind.push({ item, behind });
      held.add(item.entityId);
    } else {
      send.push(item);
    }
  }
  return { send, holdBehind };
}

/** The sentence for a record held only because its parent is. */
export function heldBehindMessage(behind: string): string {
  return `Waits on ${behind}, which is held for the office to check. It goes in when that one does.`;
}

/* ═══════════════════════════════════════════ a retry that never comes good */

/** The two `retry` answers that are counted: the save threw, or the parent never came. */
export type RetryKind = "server_error" | "dependency_missing";

export function retryKind(code: string | undefined): RetryKind {
  return code === "dependency_missing" ? "dependency_missing" : "server_error";
}

/**
 * Is a record that keeps being answered "try again" now one to hold?
 *
 * A save that throws every time is a bug, not weather: after
 * `holdAfterServerErrors` failures in a row it is held for the office, where
 * somebody can see the error and apply it once it is fixed. A record waiting
 * on a parent is ordinary for minutes — the visit is a batch behind — so it is
 * held only once the parent has been missing for `holdMissingParentHours`
 * AND it has been asked about at least that many times, so one stray resend
 * a day later is not enough.
 */
export function shouldHoldRetry(
  f: { kind: RetryKind; failures: number; firstFailedAt: Date },
  now: number,
  rules: { holdAfterServerErrors: number; holdMissingParentHours: number },
): boolean {
  if (f.kind === "server_error") return f.failures >= rules.holdAfterServerErrors;
  return f.failures >= rules.holdAfterServerErrors && now - f.firstFailedAt.getTime() >= rules.holdMissingParentHours * 3_600_000;
}

/** The sentence a held retry carries on Sync health. */
export function heldRetryMessage(kind: RetryKind, failures: number, last: string): string {
  return kind === "server_error"
    ? `The server failed to save this ${failures} times in a row, so it was taken off the phone and kept here. Last error: ${last}`
    : `What this belongs to never reached the office, so it was taken off the phone and kept here. ${last}`;
}
