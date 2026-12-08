package expo.modules.locationservice

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.telephony.CellSignalStrengthCdma
import android.telephony.CellSignalStrengthGsm
import android.telephony.CellSignalStrengthLte
import android.telephony.CellSignalStrengthNr
import android.telephony.CellSignalStrengthTdscdma
import android.telephony.CellSignalStrengthWcdma
import android.telephony.TelephonyManager
import org.json.JSONObject

/**
 * WHAT THE PHONE IS LIKE RIGHT NOW — battery, network, signal, sound and Do
 * Not Disturb — read from the platform with no permission, no network call
 * and nothing woken.
 *
 * These answer the questions a manager rings a salesman about: why did he not
 * pick up (silent, or Do Not Disturb), why is there a hole in the trail (no
 * signal from 14:02 to 14:48), why did the phone die at four (the battery,
 * minute by minute). The service samples this on its own cadence into
 * `FixStore` and the uploader sends the samples, so a stretch with no signal
 * is RECORDED while it happens and explained once the signal comes back —
 * which is the only way it can ever be explained, because a phone with no
 * connection cannot report having none.
 *
 * EVERY FIELD IS NULLABLE AND NULL IS ABSENCE ON THE WIRE. A reading the
 * platform would not give is left out, never sent as a guess: zero battery or
 * "ringing" invented from a failed read would put a fact on the office's
 * screen that nobody established. Every read is in its own try, so one OEM
 * that throws from the telephony service costs that one field and nothing
 * else. NO PERMISSION is needed for any of it — the network operator's name,
 * the signal strength's level and its cell class, the ringer mode and the
 * interruption filter are all readable without one — and none may be added
 * for this: a new permission is a new prompt on every phone in the field.
 */
internal object PhoneState {

  class Reading(
    val at: Long,
    val batteryPercent: Int?,
    val batteryCharging: Boolean?,
    val network: String?,
    val cellGen: String?,
    val signalLevel: Int?,
    val carrier: String?,
    val ringer: String?,
    val dnd: Boolean?,
  ) {
    /**
     * Onto a JSON object under the wire's names, absent where null. Used for a
     * `readings[]` entry (with `at`) and for the current-state fields at the
     * top of the body (without it, where `ringer` is spelled `ringerMode` to
     * match the app's own report).
     */
    fun putInto(json: JSONObject, asReading: Boolean) {
      /* The battery has its own reader on the top-level body, kept exactly as
         it was; only a reading carries it from here. */
      if (asReading) {
        json.put("at", at)
        batteryPercent?.let { json.put("batteryPercent", it) }
        batteryCharging?.let { json.put("batteryCharging", it) }
      }
      network?.let { json.put("network", it) }
      cellGen?.let { json.put("cellGen", it) }
      signalLevel?.let { json.put("signalLevel", it) }
      carrier?.let { json.put("carrier", it) }
      ringer?.let { json.put(if (asReading) "ringer" else "ringerMode", it) }
      dnd?.let { json.put("dnd", it) }
    }
  }

  fun read(context: Context, at: Long = System.currentTimeMillis()): Reading {
    val app = context.applicationContext
    val (percent, charging) = battery(app)
    val network = network(app)
    val tm = try {
      app.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
    } catch (e: Throwable) {
      null
    }
    /* A generation describes the cell the phone is USING. On wifi it is
       somebody else's question, and on the strip it would read "on 4G" when
       he was not — so it rides a cellular reading only, the same rule
       `readingFrom` keeps in `engines/phone-conditions.ts`. The level is kept
       on "none" too, where a zero is exactly the point. */
    val cellGen = if (network == "cellular") cellGen(tm) else null
    val level = if (network != "wifi") signalLevel(tm) else null
    return Reading(
      at = at,
      batteryPercent = percent,
      batteryCharging = charging,
      network = network,
      cellGen = cellGen,
      signalLevel = level,
      carrier = carrier(tm),
      ringer = ringer(app),
      dnd = dnd(app),
    )
  }

  /** Off the sticky broadcast — the same read `Uploader.battery` makes. */
  private fun battery(app: Context): Pair<Int?, Boolean?> =
    try {
      val intent: Intent? = app.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
      if (intent == null) {
        Pair(null, null)
      } else {
        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        val percent = if (level >= 0 && scale > 0) Math.round(level * 100f / scale) else null
        val charging =
          when (intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)) {
            BatteryManager.BATTERY_STATUS_CHARGING, BatteryManager.BATTERY_STATUS_FULL -> true
            BatteryManager.BATTERY_STATUS_DISCHARGING, BatteryManager.BATTERY_STATUS_NOT_CHARGING -> false
            else -> null
          }
        Pair(percent, charging)
      }
    } catch (e: Throwable) {
      Pair(null, null)
    }

  /**
   * wifi, cellular or none. "none" is honest HERE in a way it never is on the
   * old `connectionType`: this is a reading taken on the phone and sent later,
   * so "no network at 14:02" is a thing the phone can truthfully say at 14:48.
   * A network that is neither (ethernet, a bare VPN) is left out.
   */
  private fun network(app: Context): String? =
    try {
      val manager = app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      if (manager == null) {
        null
      } else {
        val active = manager.activeNetwork
        val caps = if (active == null) null else manager.getNetworkCapabilities(active)
        when {
          caps == null -> "none"
          !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) -> "none"
          caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
          caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
          else -> null
        }
      }
    } catch (e: Throwable) {
      null
    }

  /**
   * 0-4, Android's own bars. `getSignalStrength` is API 28 and needs no
   * permission; before 28 there is no permission-free way, so it is absent.
   */
  private fun signalLevel(tm: TelephonyManager?): Int? {
    if (tm == null || Build.VERSION.SDK_INT < 28) return null
    return try {
      val level = tm.signalStrength?.level ?: return null
      if (level in 0..4) level else null
    } catch (e: Throwable) {
      null
    }
  }

  /**
   * The generation of the cell in use.
   *
   * From API 29 it is the CLASS of the signal strength the modem reports, which
   * needs no permission. `getDataNetworkType` would be the obvious call and is
   * refused without READ_PHONE_STATE from API 30, which this app will not ask
   * for. Before 29 the deprecated `networkType` still answers without one.
   */
  private fun cellGen(tm: TelephonyManager?): String? {
    if (tm == null) return null
    return try {
      if (Build.VERSION.SDK_INT >= 29) {
        val strengths = tm.signalStrength?.cellSignalStrengths ?: return null
        /* The strongest generation reported wins: a 5G non-standalone phone
           lists LTE and NR together and is on 5G. */
        var best: String? = null
        for (s in strengths) {
          val gen =
            when (s) {
              is CellSignalStrengthNr -> "5G"
              is CellSignalStrengthLte -> "4G"
              is CellSignalStrengthWcdma, is CellSignalStrengthTdscdma, is CellSignalStrengthCdma -> "3G"
              is CellSignalStrengthGsm -> "2G"
              else -> null
            }
          if (gen != null && (best == null || gen > best)) best = gen
        }
        best
      } else {
        @Suppress("DEPRECATION")
        genOfType(tm.networkType)
      }
    } catch (e: Throwable) {
      null
    }
  }

  @Suppress("DEPRECATION")
  private fun genOfType(type: Int): String? =
    when (type) {
      TelephonyManager.NETWORK_TYPE_GPRS,
      TelephonyManager.NETWORK_TYPE_EDGE,
      TelephonyManager.NETWORK_TYPE_CDMA,
      TelephonyManager.NETWORK_TYPE_1xRTT,
      TelephonyManager.NETWORK_TYPE_IDEN,
      TelephonyManager.NETWORK_TYPE_GSM,
      -> "2G"
      TelephonyManager.NETWORK_TYPE_UMTS,
      TelephonyManager.NETWORK_TYPE_EVDO_0,
      TelephonyManager.NETWORK_TYPE_EVDO_A,
      TelephonyManager.NETWORK_TYPE_HSDPA,
      TelephonyManager.NETWORK_TYPE_HSUPA,
      TelephonyManager.NETWORK_TYPE_HSPA,
      TelephonyManager.NETWORK_TYPE_EVDO_B,
      TelephonyManager.NETWORK_TYPE_EHRPD,
      TelephonyManager.NETWORK_TYPE_HSPAP,
      TelephonyManager.NETWORK_TYPE_TD_SCDMA,
      -> "3G"
      TelephonyManager.NETWORK_TYPE_LTE,
      TelephonyManager.NETWORK_TYPE_IWLAN,
      -> "4G"
      else -> null
    }

  /** The operator's name — "Jio", "Airtel" — trimmed and bounded, blank as null. */
  private fun carrier(tm: TelephonyManager?): String? =
    try {
      val name = tm?.networkOperatorName?.trim()?.replace(Regex("\\s+"), " ")
      if (name.isNullOrEmpty()) null else name.take(40)
    } catch (e: Throwable) {
      null
    }

  private fun ringer(app: Context): String? =
    try {
      val audio = app.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      when (audio?.ringerMode) {
        AudioManager.RINGER_MODE_NORMAL -> "normal"
        AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
        AudioManager.RINGER_MODE_SILENT -> "silent"
        else -> null
      }
    } catch (e: Throwable) {
      null
    }

  /**
   * Do Not Disturb: any filter stricter than ALL is on. Reading it needs no
   * policy access — only changing it does. UNKNOWN is absence, never "off".
   */
  private fun dnd(app: Context): Boolean? =
    try {
      val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      when (nm?.currentInterruptionFilter) {
        NotificationManager.INTERRUPTION_FILTER_ALL -> false
        NotificationManager.INTERRUPTION_FILTER_PRIORITY,
        NotificationManager.INTERRUPTION_FILTER_ALARMS,
        NotificationManager.INTERRUPTION_FILTER_NONE,
        -> true
        else -> null
      }
    } catch (e: Throwable) {
      null
    }
}
