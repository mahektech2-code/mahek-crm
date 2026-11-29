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
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices

/**
 * THE HOME GEOFENCE — Android's own word that he crossed the home circle.
 *
 * The trail is the record of where he was; this is a second, independent
 * witness that the OS delivers even with MBOS killed, which is exactly when
 * the trail is weakest. One fence, around the APPROVED home pin, ENTER and
 * EXIT, never expiring. Every crossing is kept in `FixStore.home_events` and
 * goes up to `/api/mbos/home-events`, where the office counts it beside the
 * trail. It decides nothing on its own: the home-time rule still reads the
 * trail, and a crossing is evidence a manager can read.
 *
 * Geofences do not survive a reboot or an app update, so `BootReceiver` and
 * the service's start redraw it from the pin kept in preferences.
 * docs/agents/home-time-and-field-integrity.md.
 */
internal object HomeFence {
  private const val TAG = "MbosHomeFence"
  private const val FENCE_ID = "mbos-home"
  private const val REQUEST = 4711

  private fun intent(context: Context): PendingIntent {
    val i = Intent(context, HomeFenceReceiver::class.java)
    /* MUTABLE because Play services writes the transition INTO this intent;
       an immutable one arrives empty on API 31+. */
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    return PendingIntent.getBroadcast(context, REQUEST, i, flags)
  }

  private fun allowed(context: Context): Boolean {
    val fine = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
    val background = Build.VERSION.SDK_INT < 29 ||
      context.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
    return fine && background
  }

  /** Draw (or redraw) the fence around the pin kept in preferences. Answers the state. */
  @SuppressLint("MissingPermission")
  fun apply(context: Context): String {
    val fence = FixStore.of(context).homeFence() ?: return "no_pin"
    if (!allowed(context)) return "no_permission"
    return try {
      val geofence = Geofence.Builder()
        .setRequestId(FENCE_ID)
        .setCircularRegion(fence.lat, fence.lng, fence.radiusM)
        .setExpirationDuration(Geofence.NEVER_EXPIRE)
        .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT)
        /* Responsiveness is a battery trade: a minute late is fine for a
           record a manager reads afterwards. */
        .setNotificationResponsiveness(60_000)
        .build()
      val request = GeofencingRequest.Builder()
        /* No transition on drawing it: being inside when the fence is drawn
           is not the same as walking in. */
        .setInitialTrigger(0)
        .addGeofence(geofence)
        .build()
      LocationServices.getGeofencingClient(context).addGeofences(request, intent(context))
      "active"
    } catch (e: Throwable) {
      Log.w(TAG, "could not draw the fence: ${e.javaClass.simpleName}")
      "error"
    }
  }

  fun clear(context: Context) {
    try {
      LocationServices.getGeofencingClient(context).removeGeofences(listOf(FENCE_ID))
    } catch (e: Throwable) {
      Log.w(TAG, "could not remove the fence: ${e.javaClass.simpleName}")
    }
    FixStore.of(context).clearHomeFence()
  }
}

/** Where Play services delivers a crossing. Not exported: only it may call. */
class HomeFenceReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    try {
      val event = GeofencingEvent.fromIntent(intent) ?: return
      if (event.hasError()) return
      val kind = when (event.geofenceTransition) {
        Geofence.GEOFENCE_TRANSITION_ENTER -> "enter"
        Geofence.GEOFENCE_TRANSITION_EXIT -> "exit"
        Geofence.GEOFENCE_TRANSITION_DWELL -> "dwell"
        else -> return
      }
      val where = event.triggeringLocation
      val store = FixStore.of(context)
      store.keepHomeEvent(
        kind,
        where?.time ?: System.currentTimeMillis(),
        where?.latitude,
        where?.longitude,
        if (where != null && where.hasAccuracy()) Math.round(where.accuracy) else null,
        store.homeFence()?.pinId,
      )
    } catch (e: Throwable) {
      Log.w("MbosHomeFence", "could not keep a crossing: ${e.javaClass.simpleName}")
    }
  }
}
