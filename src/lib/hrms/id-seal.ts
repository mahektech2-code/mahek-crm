import "server-only";
import { decrypt, encrypt, vaultAvailable } from "@/lib/hire/services/vault-cipher";

/* ---------------------------------------------------------------------------
 * AADHAAR, PAN AND BANK ACCOUNT NUMBERS ARE ENCRYPTED AT REST (HRMS PRD §2, §15).
 *
 * The employee record kept them as plain text in `employees.aadhaar_number`,
 * `pan_number` and `account_number`, and again, for a person who came from the
 * HR sheet, in the `raw` snapshot of that row. A database dump or backup read
 * every one of them. They are now sealed with the Hire vault's own cipher —
 * AES-256-GCM under a key derived from the deployment's signing secret, which
 * lives in the environment and not in any table — and written as
 * `enc:v1:<vault format>`.
 *
 * READ IS TOLERANT, WRITE IS NOT. `openId` returns a value that is not sealed
 * as it is, so a row nobody has converted yet keeps working and deploying this
 * moves no figure and breaks no bank file; `sealId` always seals. The backfill
 * (`npm run jobs -- hrms-seal-ids`) converts what is already stored, and can be
 * run again safely.
 *
 * A DATABASE DUMP ALONE NO LONGER OPENS A NUMBER, which is the point. What it
 * costs is stated rather than hidden: rotating the app signing secret now needs
 * these re-sealed in the same breath, exactly as the Hire vault already does.
 *
 * Never hash a sealed value: its IV is random, so two seals of one number
 * differ. Anything that hashes or compares a number opens it first.
 * ------------------------------------------------------------------------- */

const PREFIX = "enc:v1:";

export const isSealed = (v: unknown): v is string => typeof v === "string" && v.startsWith(PREFIX);

let warned = false;

/** Seal a number for storage. Blank is nothing. Already sealed is left alone. */
export function sealId(v: string | null | undefined): string | null {
  const t = (v ?? "").trim();
  if (!t) return null;
  if (isSealed(t)) return t;
  if (!vaultAvailable()) {
    /* A real deployment always has the signing secret (MBOS sign-in cannot work without it). Refusing to write is the only honest answer there. */
    if (process.env.NODE_ENV === "production") throw new Error("This deployment has no app signing secret, so identity numbers cannot be stored securely.");
    if (!warned) {
      warned = true;
      console.warn("[hrms] no app signing secret: identity numbers are stored UNSEALED (development only)");
    }
    return t;
  }
  return PREFIX + encrypt(t);
}

/** The number as typed: opens a sealed value, passes a not-yet-converted one through, and answers null for one it cannot open. */
export function openId(v: string | null | undefined): string | null {
  if (v == null || v === "") return null;
  if (!isSealed(v)) return v;
  try {
    return decrypt(v.slice(PREFIX.length));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------- raw */

/** The sheet headers (spaced and cased however the sheet spells them) whose cell is an identity number. */
const RAW_KEYS = new Set(["account_number", "adhar_number", "pan_number"]);
const norm = (k: string) => k.trim().toLowerCase().replace(/\s+/g, "_");

/** A sheet row's cells with the identity-number cells sealed — what the `raw` snapshot may hold. */
export function sealRaw(cells: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...cells };
  for (const [k, v] of Object.entries(out)) if (RAW_KEYS.has(norm(k)) && v && v.trim()) out[k] = sealId(v) ?? "";
  return out;
}

/** The cells as the sheet had them — for the one place that parses or reads a number back out of `raw`. */
export function openRaw(raw: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = { ...(raw ?? {}) };
  for (const [k, v] of Object.entries(out)) if (RAW_KEYS.has(norm(k)) && isSealed(v)) out[k] = openId(v) ?? "";
  return out;
}
