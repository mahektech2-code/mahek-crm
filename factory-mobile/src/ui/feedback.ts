import { Platform } from "react-native";
import * as Haptics from "expo-haptics";

/**
 * WHAT A TAP FEELS LIKE. Four touches, one meaning each, so a worker in gloves
 * knows the phone took the press without looking:
 *
 *   tap      a button was pressed
 *   pick     one thing chosen out of several, a digit typed
 *   done     the office has it
 *   refused  it did not go through
 *
 * A SCAN is not here: its buzz and beep are `camera.tsx` and `beep.ts`, which
 * the loader hears over a running machine. A phone with no vibrator says
 * nothing, and nothing here may ever fail a press.
 */
const go = (f: () => Promise<unknown>) => {
  if (Platform.OS === "web") return;
  try {
    void f().catch(() => {});
  } catch {}
};

export const feel = {
  tap: () => go(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  pick: () => go(() => Haptics.selectionAsync()),
  done: () => go(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  refused: () => go(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
};
