"use client";

import { useSyncExternalStore } from "react";
import { pickApk } from "./pick-apk";

/**
 * THE DOWNLOAD BUTTON THAT PICKS ITS OWN FILE, and the "older phones" line
 * that is only drawn when it could not.
 *
 * The server draws the main APK — a page rendered for a browser it cannot see
 * — and the browser, once it is running, swaps in the file `pickApk` says
 * from `navigator.platform`. Read through `useSyncExternalStore` with an empty
 * server snapshot, so the first paint matches the server's and the swap is a
 * re-render, not a hydration mismatch.
 */
const noSubscribe = () => () => {};
const browserPlatform = () => (typeof navigator === "undefined" ? "" : navigator.platform ?? "");
const serverPlatform = () => "";

function useChoice(apk: string, apk32: string | null) {
  const platform = useSyncExternalStore(noSubscribe, browserPlatform, serverPlatform);
  return pickApk(platform, apk, apk32);
}

export function PickedDownloadLink({
  apk,
  apk32,
  className,
  children,
}: {
  apk: string;
  /** Only when a release has published one — before that it is a 404. */
  apk32: string | null;
  className: string;
  children: React.ReactNode;
}) {
  const { href } = useChoice(apk, apk32);
  return (
    <a href={href} download className={className}>
      {children}
    </a>
  );
}

/** The way out for a phone the page could not read. Says the symptom, not "32-bit". */
export function OlderPhonesLine({
  apk,
  apk32,
  className,
  linkClassName,
}: {
  apk: string;
  apk32: string;
  className: string;
  linkClassName: string;
}) {
  const { known } = useChoice(apk, apk32);
  if (known) return null;
  return (
    <p className={className}>
      Phone says “App not installed” or “not compatible”?{" "}
      <a href={apk32} download className={linkClassName}>
        Download for older phones
      </a>
    </p>
  );
}
