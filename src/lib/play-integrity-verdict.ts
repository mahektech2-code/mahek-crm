/**
 * Google Play Integrity's decoded payload, read as one word — pure, so the
 * reading is tested without Google. See `services/play-integrity-service.ts`.
 */
export const MBOS_PACKAGE = "in.mahek.mbos";

export type IntegrityVerdict = "strong" | "device" | "basic" | "failed" | "unverified" | "error";

/** Pure: Google's decoded payload, read as one word. */
export function verdictOf(payload: unknown, expectedNonce: string): IntegrityVerdict {
  const p = (payload ?? {}) as {
    requestDetails?: { nonce?: string; requestPackageName?: string };
    appIntegrity?: { appRecognitionVerdict?: string; packageName?: string };
    deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
  };
  if (p.requestDetails?.nonce !== expectedNonce) return "unverified";
  if (p.requestDetails?.requestPackageName !== MBOS_PACKAGE) return "failed";
  if (p.appIntegrity?.appRecognitionVerdict !== "PLAY_RECOGNIZED") return "failed";
  const device = p.deviceIntegrity?.deviceRecognitionVerdict ?? [];
  if (device.includes("MEETS_STRONG_INTEGRITY")) return "strong";
  if (device.includes("MEETS_DEVICE_INTEGRITY")) return "device";
  if (device.includes("MEETS_BASIC_INTEGRITY")) return "basic";
  return "failed";
}

