/* ---------------------------------------------------------------------------
 * WHERE THE PHONE IS — the native half (the web page has its own geo.ts with
 * the same shape, on navigator.geolocation). Foreground only: the position is
 * watched while Reached transporter is open and stopped when it closes; the
 * APK asks for no background location and blocks it in app.json.
 * ------------------------------------------------------------------------- */
import * as Location from "expo-location";
import { Linking } from "react-native";
import type { RtFix } from "@/lib/factory/types";

export type GeoWatch = () => void;

export function watchFix(onFix: (f: RtFix) => void, onErr: (why: string) => void): GeoWatch {
  let stopped = false;
  let sub: Location.LocationSubscription | null = null;
  void (async () => {
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (stopped) return;
      if (perm.status !== "granted") return onErr("Location is not allowed for this app. Allow it in the phone's settings, then try again.");
      if (!(await Location.hasServicesEnabledAsync())) return onErr("Location is off on this phone. Turn it on, then try again.");
      sub = await Location.watchPositionAsync({ accuracy: Location.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 0 }, (p) =>
        onFix({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: Math.round(p.coords.accuracy ?? 9999) }),
      );
      if (stopped) sub.remove();
    } catch {
      if (!stopped) onErr("The phone could not find where it is. Step outside and try again.");
    }
  })();
  return () => {
    stopped = true;
    sub?.remove();
  };
}

/** Directions in the phone's map app. */
export function openDirections(lat: number, lng: number) {
  void Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`);
}
