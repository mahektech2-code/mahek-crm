import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/* ---------------------------------------------------------------------------
 * The six digits an authenticator app shows (RFC 6238), and recovery codes.
 * PURE: the clock and the last code used come in as arguments.
 *
 * SHA-1, six digits and thirty seconds are not choices: they are the only
 * settings every authenticator app honours, whatever the QR code asks for.
 * ------------------------------------------------------------------------- */

const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** No 0/O, 1/I/L: these are read off paper by somebody who has lost a phone. */
const RECOVERY_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const RECOVERY_CODES = 8;
const RECOVERY_LENGTH = 8;

/** 160 bits, as base32 — what the app is given. */
export function newSecret(): string {
  return base32(randomBytes(20));
}

export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of text) {
    value = (value << 5) | BASE32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_SECONDS);

export function codeForStep(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", unbase32(secret)).update(counter).digest();
  const at = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, "0");
}

/**
 * The time step this code belongs to, or null when it is wrong. One step
 * either side is allowed for a phone clock that is a little out. A step at or
 * before `lastStep` is refused: a code works once, so one read over a
 * shoulder is already spent.
 */
export function matchingStep(secret: string, code: string, nowMs: number, lastStep: number | null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = stepAt(nowMs);
  for (const step of [now, now - 1, now + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(codeForStep(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

/** What the QR code holds. */
export function otpauthUri(account: string, secret: string): string {
  return `otpauth://totp/MahekOne:${encodeURIComponent(account)}?secret=${secret}&issuer=MahekOne&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

/** Eight codes, "7KQ4-M2XP". */
export function newRecoveryCodes(): string[] {
  const one = () => {
    const c = Array.from({ length: RECOVERY_LENGTH }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join("");
    return `${c.slice(0, 4)}-${c.slice(4)}`;
  };
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODES) codes.add(one());
  return [...codes];
}

/** What somebody typed, read as an app code, a recovery code, or neither. */
export function readTyped(typed: string): { kind: "app" | "recovery"; code: string } | null {
  const bare = typed.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{6}$/.test(bare)) return { kind: "app", code: bare };
  if (bare.length === RECOVERY_LENGTH && [...bare].every((c) => RECOVERY_ALPHABET.includes(c))) {
    return { kind: "recovery", code: `${bare.slice(0, 4)}-${bare.slice(4)}` };
  }
  return null;
}
