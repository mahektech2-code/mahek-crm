/**
 * Google Play Integrity's decoded payload, read as one word — pure, so the
 * reading is tested without Google. See `services/play-integrity-service.ts`.
 *
 * MBOS IS A PRIVATE APP, installed from the office's own APK link and never
 * published on Google Play, so Google cannot say "this is the app from the
 * Play Store" — `appRecognitionVerdict` is `UNRECOGNIZED_VERSION` or
 * `UNEVALUATED` for every genuine install. Requiring `PLAY_RECOGNIZED` would
 * call every phone fake. What Google DOES report is the certificate the
 * installed APK was signed with (`certificateSha256Digest`), and only the
 * office holds the release key: a modified copy cannot carry that signature.
 * So the app is judged on the package name AND the signing certificate
 * (`mbos.integrity.signingCertSha256`), and the phone on Google's device
 * verdict, which needs no Play listing at all.
 *
 * With no certificate configured, the app half is not judged and only the
 * phone is — said so in the verdict, never passed off as a full check.
 */
export const MBOS_PACKAGE = "in.mahek.mbos";

export type IntegrityVerdict = "strong" | "device" | "basic" | "failed" | "unverified" | "error";

/**
 * A certificate digest in any of the spellings people meet: keytool's
 * `AB:CD:…` hex, plain hex, or Google's base64url. Answers lowercase hex, or
 * null for something that is not a SHA-256.
 */
export function certHex(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const hex = t.replace(/^sha-?256:?\s*/i, "").replace(/[:\s]/g, "");
  if (/^[0-9a-f]{64}$/i.test(hex)) return hex.toLowerCase();
  try {
    const b = Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return b.length === 32 ? b.toString("hex") : null;
  } catch {
    return null;
  }
}

/** The configured list (comma or newline separated) as hex digests. */
export function allowedCerts(setting: string): string[] {
  return setting
    .split(/[,\n]/)
    .map(certHex)
    .filter((x): x is string => x != null);
}

export function verdictOf(payload: unknown, expectedNonce: string, allowed: readonly string[] = []): IntegrityVerdict {
  const p = (payload ?? {}) as {
    requestDetails?: { nonce?: string; requestPackageName?: string };
    appIntegrity?: { appRecognitionVerdict?: string; packageName?: string; certificateSha256Digest?: string[] };
    deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
  };
  if (p.requestDetails?.nonce !== expectedNonce) return "unverified";
  if (p.requestDetails?.requestPackageName !== MBOS_PACKAGE) return "failed";

  /* The app: our package, signed with our key. A Play listing is not needed. */
  if (p.appIntegrity?.packageName && p.appIntegrity.packageName !== MBOS_PACKAGE) return "failed";
  if (allowed.length) {
    const signed = (p.appIntegrity?.certificateSha256Digest ?? []).map(certHex).filter((x): x is string => x != null);
    if (!signed.some((d) => allowed.includes(d))) return "failed";
  }

  const device = p.deviceIntegrity?.deviceRecognitionVerdict ?? [];
  if (device.includes("MEETS_STRONG_INTEGRITY")) return "strong";
  if (device.includes("MEETS_DEVICE_INTEGRITY")) return "device";
  if (device.includes("MEETS_BASIC_INTEGRITY")) return "basic";
  return "failed";
}
