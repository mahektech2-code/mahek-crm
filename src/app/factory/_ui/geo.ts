/* ---------------------------------------------------------------------------
 * WHERE THE PHONE IS — the browser's half (the native app has its own geo.ts
 * with the same shape, on expo-location). Reached transporter watches the
 * position while its screen is open and stops the moment it closes: nothing
 * here runs in the background, and nothing is sent until the loader presses.
 * ------------------------------------------------------------------------- */
import type { RtFix } from "@/lib/factory/types";

export type GeoWatch = () => void;

/** Calls `onFix` with every reading (they sharpen over a few seconds), `onErr` with a sentence the loader can act on. */
export function watchFix(onFix: (f: RtFix) => void, onErr: (why: string) => void): GeoWatch {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    onErr("This phone cannot tell where it is. Use the Factory app, or a phone with Location.");
    return () => {};
  }
  const id = navigator.geolocation.watchPosition(
    (p) => onFix({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: Math.round(p.coords.accuracy ?? 9999) }),
    (e) =>
      onErr(
        e.code === e.PERMISSION_DENIED
          ? "Location is not allowed for this app. Allow it in the phone's settings, then try again."
          : e.code === e.TIMEOUT
            ? "The phone could not find where it is. Step outside and try again."
            : "Location is off or not working. Turn it on and try again.",
      ),
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 },
  );
  return () => navigator.geolocation.clearWatch(id);
}

/** Directions in the phone's map app. */
export function openDirections(lat: number, lng: number) {
  window.open(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`, "_blank", "noopener");
}
