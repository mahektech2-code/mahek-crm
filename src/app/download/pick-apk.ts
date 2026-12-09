/**
 * WHICH APK A BROWSER SHOULD BE HANDED, from what the browser says it runs as.
 *
 * A browser does not say which Android a phone runs — only what the BROWSER
 * was built for (`navigator.platform`). That is still enough to never hand a
 * phone a file it cannot install:
 *
 *  - `aarch64` is a 64-bit browser, so the phone runs 64-bit code: the main
 *    APK.
 *  - `armv7l` / `armv8l` is a 32-bit browser. Either the phone runs only
 *    32-bit code (an "Android Go" handset, which refused the main APK with
 *    "App not installed"), or it is a 64-bit phone carrying a 32-bit Chrome.
 *    The 32-bit APK installs on BOTH, so that is the answer — a 64-bit phone
 *    that gets it runs it fine, and the app's own update check
 *    (`runs32BitOnly`, `mbos-app/src/engines/app-update.ts`) moves it to the
 *    64-bit build at the next release. A phone that cannot run 32-bit code at
 *    all cannot run a 32-bit browser either, so it never lands here.
 *  - Anything else (a laptop, a browser that will not say) is not known: the
 *    main APK, with the "App not installed?" line beside it as the way out.
 *
 * Pure, so the rule is tested without a phone.
 */
export type ApkChoice = { href: string; known: boolean };

export function pickApk(
  platform: string | null | undefined,
  apk: string,
  apk32: string | null | undefined,
): ApkChoice {
  const p = (platform ?? "").toLowerCase();
  if (/\b(aarch64|arm64)\b/.test(p)) return { href: apk, known: true };
  if (/\barmv[78]l?\b/.test(p)) {
    /* With no 32-bit build published, the main one is all there is — and
       whether it installs is not known. */
    return apk32 ? { href: apk32, known: true } : { href: apk, known: false };
  }
  return { href: apk, known: false };
}
