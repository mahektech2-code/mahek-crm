/* ---------------------------------------------------------------------------
 * A SCANNER BEEPS. A loader with a drum in both hands is not looking at the
 * phone, and on a factory floor a buzz in a pocket is easy to miss — so the
 * answer is said out loud as well, the way a shop's barcode gun says it: one
 * short high beep for taken, a double chirp for taken-with-a-warning, a low
 * harsh triple for refused. Nobody has to learn which is which.
 *
 * The players are made ONCE, kept, and left waiting at their start, so a beep
 * is one call and nothing is waited for (`beep-pool.ts`).
 *
 * "heard" is a soft tick for a label only the office can judge: the phone says
 * at once that it READ the label, and the answer has its own sound after. It is
 * never the ok beep, which promises the box was taken.
 *
 * An APK built before expo-audio was in it has no native module, and its
 * import throws at load — which would take the whole app with it. The OTA
 * runtime is the app version, so new JS should never reach an old binary;
 * this asks anyway, and an old build simply stays silent and still buzzes.
 * ------------------------------------------------------------------------- */
import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo";
import { pool } from "./beep-pool";
import type { Tone } from "./scan-sound";

type Sound = Tone | "heard";

const FILES: Record<Sound, number> = {
  heard: require("../assets/sounds/scan-heard.wav"),
  ok: require("../assets/sounds/scan-ok.wav"),
  warn: require("../assets/sounds/scan-warn.wav"),
  bad: require("../assets/sounds/scan-bad.wav"),
};

let players: Record<Sound, () => void> | null | undefined;

function load(): Record<Sound, () => void> | null {
  if (players !== undefined) return players;
  players = null;
  try {
    if (Platform.OS !== "web" && !requireOptionalNativeModule("ExpoAudio")) return null;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const audio = require("expo-audio") as typeof import("expo-audio");
    /* Mixed in, never taking the audio focus: a spoken refusal must not be cut off by its own beep. */
    void audio.setAudioModeAsync({ playsInSilentMode: true, interruptionMode: "mixWithOthers", shouldPlayInBackground: false }).catch(() => {});
    const make = (t: Sound, n: number) =>
      pool(Array.from({ length: n }, () => {
        const p = audio.createAudioPlayer(FILES[t]);
        p.volume = 1;
        return {
          play: () => p.play(),
          pause: () => p.pause(),
          seekTo: (at: number) => p.seekTo(at),
          onEnd: (done: () => void) => void p.addListener("playbackStatusUpdate", (s) => { if (s.didJustFinish) done(); }),
        };
      }));
    /* Two of the sounds that come in quick succession; a refusal is long enough to be on its own. */
    players = { heard: make("heard", 2), ok: make("ok", 2), warn: make("warn", 1), bad: make("bad", 1) };
  } catch {
    players = null;
  }
  return players;
}

/** Made at start-up rather than at the first scan, so the first beep is as quick as the hundredth. */
export function warmBeeps() {
  load();
}

export function beep(sound: Sound) {
  try {
    load()?.[sound]();
  } catch {
    /* No sound is never a reason to lose a scan: the buzz and the card still say it. */
  }
}
