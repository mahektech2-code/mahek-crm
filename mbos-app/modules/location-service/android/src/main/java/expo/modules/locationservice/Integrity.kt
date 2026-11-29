package expo.modules.locationservice

import android.content.Context
import android.provider.Settings
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityTokenRequest

/**
 * WHAT THE PHONE CAN PROVE ABOUT ITSELF, which is what IMEI used to be
 * wanted for. IMEI and serial are unreadable to an ordinary app since
 * Android 10, so the office gets these instead:
 *
 *   - a Play Integrity token: Google's signed verdict that this is the
 *     genuine MBOS, installed as published, on a real phone that has not
 *     been rooted. It is NOT read here — the office sends it to Google and
 *     stores the answer — so a tampered app cannot forge a good one;
 *   - whether Developer options are on, which is where a fake-location app is
 *     chosen. On is not proof of anything; it is the setting every fake-GPS
 *     guide starts with, and worth a manager knowing.
 *
 * docs/agents/home-time-and-field-integrity.md.
 */
internal object Integrity {
  fun devOptionsOn(context: Context): Boolean =
    try {
      Settings.Global.getInt(context.contentResolver, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1
    } catch (e: Throwable) {
      false
    }

  /** Ask Google for a token bound to the office's nonce. Calls back with the token or the error's name. */
  fun token(context: Context, nonce: String, cloudProject: Long, done: (String?, String?) -> Unit) {
    try {
      IntegrityManagerFactory.create(context.applicationContext)
        .requestIntegrityToken(
          IntegrityTokenRequest.builder().setNonce(nonce).setCloudProjectNumber(cloudProject).build(),
        )
        .addOnSuccessListener { done(it.token(), null) }
        .addOnFailureListener { done(null, it.javaClass.simpleName + ": " + (it.message ?: "")) }
    } catch (e: Throwable) {
      done(null, e.javaClass.simpleName)
    }
  }
}
