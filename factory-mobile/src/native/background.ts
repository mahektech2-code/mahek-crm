import { Platform } from "react-native";
import { isRunningInExpoGo } from "expo";
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { flushQueue } from "../logic/job";
import { pumpOut } from "../logic/lorry";
import { get } from "../state/store";

/**
 * WORK LEFT ON THE PHONE GOES WITHOUT THE APP BEING OPENED AGAIN.
 *
 * A timer stops when the app is put away, so a job saved with no signal used to
 * wait for the next time somebody opened the app, which for the last job of a
 * shift was the next morning. Android wakes this about every fifteen minutes
 * when there is a network, whether or not the app is open. Every job and scan
 * carries its own key, so one sent here and again from the screen is counted
 * once.
 *
 * Defined as the bundle loads (`index.ts`), because Android may run it with no
 * screen ever drawn. It only sends: nothing here may speak, buzz or beep.
 */
const TASK = "factory-send";

if (Platform.OS !== "web") {
  TaskManager.defineTask(TASK, async () => {
    try {
      if (get().me) {
        await flushQueue();
        await pumpOut();
      }
      return BackgroundTask.BackgroundTaskResult.Success;
    } catch {
      return BackgroundTask.BackgroundTaskResult.Failed;
    }
  });
}

export async function sendInBackground(): Promise<void> {
  if (Platform.OS === "web" || isRunningInExpoGo()) return;
  try {
    await BackgroundTask.registerTaskAsync(TASK, { minimumInterval: 15 });
  } catch (e) {
    console.warn("[background] not set up; work goes while the app is open", e);
  }
}
