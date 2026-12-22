import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { hireVault } from "@/db/schema";
import { hid } from "./core";
import { decrypt, encrypt, keySource, vaultAvailable } from "./vault-cipher";

export { vaultAvailable };

/* ---------------------------------------------------------------------------
 * THE PII VAULT — the fix for D2 (spec §2.8, §9.1).
 *
 * Aadhaar, PAN and bank account numbers are stored here, encrypted with
 * AES-256-GCM, and nowhere else: not on the candidate, not in a document's
 * extraction, not in a log, never in another model context. A list reads
 * `last4` and nothing more; the plaintext is decrypted only by `reveal`, which
 * its caller must audit as a PII access.
 *
 * WHICH KEY. One, derived from the deployment's app signing secret — the
 * secret MBOS sign-in already depends on (`MBOS_JWT_SECRET`, or `JWT_SECRET`
 * where that is the name it was given), so the vault works on every
 * deployment with nothing to set up. There is deliberately no second,
 * Hire-only variable: a key that can be added later is a key that, once
 * added, silently makes every number stored before it unreadable. Rotating
 * the app secret therefore needs the vault re-encrypted in the same breath.
 *
 * A database dump alone does not open the vault: the key lives in the
 * environment, not in a table.
 * ------------------------------------------------------------------------- */

export type VaultKind = "aadhaar" | "pan" | "bank";

/** For the Documents screen: how the vault is protected, in words. */
export function vaultKeyLine(): string {
  return keySource()
    ? "Identity and bank numbers are encrypted (AES-256-GCM) with this deployment’s own key."
    : "This deployment has no app signing secret, so identity numbers cannot be stored — only the documents themselves.";
}


/** Digits and letters only, upper-cased — what is compared and kept. */
export function cleanNumber(kind: VaultKind, raw: string): string | null {
  const v = raw.replace(/[\s-]/g, "").toUpperCase();
  if (kind === "aadhaar") return /^\d{12}$/.test(v) ? v : null;
  if (kind === "pan") return /^[A-Z]{5}\d{4}[A-Z]$/.test(v) ? v : null;
  return /^\d{9,18}$/.test(v) ? v : null;
}

export const NUMBER_HINT: Record<VaultKind, string> = {
  aadhaar: "12 digits",
  pan: "5 letters, 4 digits, 1 letter",
  bank: "9 to 18 digits",
};

/** Store a number; returns the vault id. The caller has already validated it with `cleanNumber`. */
export async function storeNumber(candidateId: string, kind: VaultKind, value: string, actorId: string | null): Promise<{ id: string; last4: string }> {
  const id = hid("hvt");
  const last4 = value.slice(-4);
  await db.insert(hireVault).values({ id, candidateId, kind, ciphertext: encrypt(value), last4, createdById: actorId });
  return { id, last4 };
}

/**
 * Store a piece of restricted TEXT — a background-check remark — the way a
 * number is stored. `last4` carries nothing of it; a list shows only that a
 * remark exists.
 */
export async function storeSecret(candidateId: string, kind: "bgv_remark", text: string, actorId: string | null): Promise<{ id: string }> {
  const id = hid("hvt");
  await db.insert(hireVault).values({ id, candidateId, kind, ciphertext: encrypt(text), last4: "", createdById: actorId });
  return { id };
}

export async function vaultEntry(id: string) {
  const [v] = await db
    .select({ id: hireVault.id, candidateId: hireVault.candidateId, kind: hireVault.kind, last4: hireVault.last4 })
    .from(hireVault)
    .where(and(eq(hireVault.id, id), isNull(hireVault.purgedAt)))
    .limit(1);
  return v ?? null;
}

/** The plaintext. ONLY for an unmask the caller has checked and is about to audit. */
export async function reveal(id: string): Promise<string | null> {
  const [v] = await db.select({ c: hireVault.ciphertext }).from(hireVault).where(and(eq(hireVault.id, id), isNull(hireVault.purgedAt))).limit(1);
  if (!v) return null;
  try {
    return decrypt(v.c);
  } catch {
    return null;
  }
}
