"use client";

import * as React from "react";
import { isStaleBuildError } from "@/lib/version-skew";

/* ---------------------------------------------------------------------------
 * WHAT BREAKS IN THE BROWSER, SENT BACK.
 *
 * Errors on the server are kept by `onRequestError`. One that happens in the
 * browser — a screen that throws after it has loaded, a click handler that
 * fails, a promise nobody caught — showed the person an error screen with no
 * code to quote, or nothing at all, and left no trace anywhere. This listens
 * for both on every page, and the error screens call `reportClientError` for
 * what they catch, so it lands beside the server's in Admin Console → Server
 * errors and goes through the same fix loop.
 *
 * Restrained on purpose: a tab older than the server is not a fault (the
 * version guard reloads it), one error is sent once per page load, at most
 * ten per page load, and the request is fire-and-forget with keepalive so a
 * navigation does not cut it off. A failure to send is silent — the reporter
 * must never itself be what breaks a screen.
 * ------------------------------------------------------------------------- */

const BUILD = process.env.MAHEK_BUILD ?? "dev";
const sent = new Set<string>();
let count = 0;

type Kind = "boundary" | "window" | "rejection";

export function reportClientError(error: unknown, kind: Kind, componentStack?: string): void {
  try {
    if (typeof window === "undefined") return;
    /* A server error already has its row, under the code the screen shows. */
    if (error && typeof error === "object" && "digest" in error && (error as { digest?: unknown }).digest) return;
    if (isStaleBuildError(error)) return;
    const e = error instanceof Error ? error : null;
    const message = e?.message ?? (typeof error === "string" ? error : (() => {
      try {
        return JSON.stringify(error);
      } catch {
        return String(error);
      }
    })());
    if (!message) return;
    const key = `${e?.name ?? ""}|${message}|${(e?.stack ?? "").split("\n")[1] ?? ""}`;
    if (sent.has(key) || count >= 10) return;
    sent.add(key);
    count += 1;
    void fetch("/api/client-errors", {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind,
        name: e?.name?.slice(0, 100),
        message: message.slice(0, 4000),
        stack: e?.stack?.slice(0, 16_000),
        componentStack: componentStack?.slice(0, 8000),
        path: window.location.pathname,
        build: BUILD,
      }),
    }).catch(() => {});
  } catch {
    /* never the reporter's own fault on the screen */
  }
}

export function ErrorReporter() {
  React.useEffect(() => {
    const onError = (ev: ErrorEvent) => reportClientError(ev.error ?? ev.message, "window");
    const onRejection = (ev: PromiseRejectionEvent) => reportClientError(ev.reason, "rejection");
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);
  return null;
}
