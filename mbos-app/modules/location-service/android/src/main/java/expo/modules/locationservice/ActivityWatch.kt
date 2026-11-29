package expo.modules.locationservice

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import com.google.android.gms.location.ActivityRecognition
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionRequest
import com.google.android.gms.location.ActivityTransitionResult
import com.google.android.gms.location.DetectedActivity

/**
 * WHAT HE WAS DOING WHEN EACH READING WAS TAKEN — Activity Recognition.
 *
 * Still, walking, running, on a bicycle or in a vehicle, from the phone's own
 * motion sensors, which cost almost nothing next to GPS. Only the TRANSITIONS
 * are asked for (entering each state), and the latest is kept in preferences;
 * `MbosLocationService.record` stamps it onto every reading it keeps, and the
 * office adds up "still" and "in a vehicle" time on the day. It tells a man
 * riding round his neighbourhood from a man sitting in it, which a position
 * alone cannot. Evidence only: nothing is decided from it on the phone.
 *
 * Needs ACTIVITY_RECOGNITION (a runtime permission from API 29), asked in the
 * setup walkthrough. Without it this does nothing and readings carry no
 * activity, which the office shows as "not known" rather than as still.
 * docs/agents/home-time-and-field-integrity.md.
 */
internal object ActivityWatch {
  private const val TAG = "MbosActivityWatch"
  private const val REQUEST = 4712

  private fun intent(context: Context): PendingIntent {
    val i = Intent(context, ActivityReceiver::class.java)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    return PendingIntent.getBroadcast(context, REQUEST, i, flags)
  }

  fun permission(context: Context): String {
    if (Build.VERSION.SDK_INT < 29) return "granted"
    return if (context.checkSelfPermission(Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED) {
      "granted"
    } else {
      "denied"
    }
  }

  @SuppressLint("MissingPermission")
  fun start(context: Context): Boolean {
    if (permission(context) != "granted") return false
    return try {
      val kinds = listOf(
        DetectedActivity.STILL,
        DetectedActivity.WALKING,
        DetectedActivity.RUNNING,
        DetectedActivity.ON_BICYCLE,
        DetectedActivity.IN_VEHICLE,
      )
      val transitions = kinds.map {
        ActivityTransition.Builder()
          .setActivityType(it)
          .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER)
          .build()
      }
      ActivityRecognition.getClient(context)
        .requestActivityTransitionUpdates(ActivityTransitionRequest(transitions), intent(context))
      true
    } catch (e: Throwable) {
      Log.w(TAG, "could not start: ${e.javaClass.simpleName}")
      false
    }
  }

  @SuppressLint("MissingPermission")
  fun stop(context: Context) {
    try {
      if (permission(context) == "granted") {
        ActivityRecognition.getClient(context).removeActivityTransitionUpdates(intent(context))
      }
    } catch (e: Throwable) {
      Log.w(TAG, "could not stop: ${e.javaClass.simpleName}")
    }
  }

  fun word(type: Int): String = when (type) {
    DetectedActivity.STILL -> "still"
    DetectedActivity.WALKING, DetectedActivity.ON_FOOT -> "walking"
    DetectedActivity.RUNNING -> "running"
    DetectedActivity.ON_BICYCLE -> "on_bicycle"
    DetectedActivity.IN_VEHICLE -> "in_vehicle"
    else -> "unknown"
  }
}

class ActivityReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    try {
      if (!ActivityTransitionResult.hasResult(intent)) return
      val result = ActivityTransitionResult.extractResult(intent) ?: return
      val latest = result.transitionEvents.lastOrNull() ?: return
      /* The event's own clock is elapsed-realtime nanoseconds; now is close
         enough for a state that changes over minutes. */
      FixStore.of(context).setActivity(ActivityWatch.word(latest.activityType), System.currentTimeMillis())
    } catch (e: Throwable) {
      Log.w("MbosActivityWatch", "could not read a transition: ${e.javaClass.simpleName}")
    }
  }
}
