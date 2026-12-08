package expo.modules.locationservice

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * THE OUTBOX, DELIVERED WITH THE APP SHUT.
 *
 * Everything a salesman saves goes into the app's outbox, and only JavaScript
 * ever sent it — so on the phones whose battery manager kills the app, an
 * order taken at eleven sat in a pocket until somebody opened MBOS again.
 * The trail had the same problem and `Uploader` is its answer; this is the
 * same answer for records.
 *
 * **IT SENDS A COPY AND DECIDES NOTHING.** It cannot read the app's own
 * database: that is SQLite compiled into expo-sqlite, and opening the same
 * file through Android's SQLite as well is two copies of the library in one
 * process — the documented way to corrupt a database. So after every sync
 * pass the app hands over a MIRROR of what is still waiting, in the wire's
 * own shape (`setOutboxMirror`), and this posts it to `/api/mbos/sync` like
 * any other pass, asking for no pull. The app stays the authority: when it
 * next runs it sends the same records again, and the server answers each
 * from its receipt — "accepted", already — so nothing is written twice and
 * the app marks them done. All this does is get them to the office hours
 * earlier.
 *
 * **IT STAYS OUT OF THE APP'S WAY.** It runs only when the app has not synced
 * for `APP_IDLE_MS` (the app stamps every pass), and it marks itself busy
 * while posting so the app's next pass waits for it rather than racing it.
 * Two sends of one record could only cost a round trip — the server's
 * receipts make the second a replay — but there is no reason to pay it.
 *
 * **IT IS ASKED, IT DOES NOT TICK.** `Uploader` asks on every one of its ticks
 * while the trail service runs (all of a working day), and the watchdog
 * worker asks every quarter hour whenever WorkManager is let run. Each ask is
 * a preferences read unless something is due; the post itself goes on this
 * class's own thread so a slow 2G round trip never delays a position.
 *
 * **NOTHING HERE MAY THROW**, for the rule every file in this directory keeps.
 */
internal object OutboxCourier {

  private const val TAG = "MbosOutboxCourier"
  private const val PREFS = "mbos.outbox.courier"
  private const val FILE = "mbos-outbox-mirror.json"

  private const val APP_SYNC_AT = "appSyncAt"
  private const val BUSY_UNTIL = "busyUntil"
  private const val NEXT_AT = "nextAt"
  private const val FAILURES = "failures"
  private const val LAST_SENT_AT = "lastSentAt"

  private const val SYNC_PATH = "/api/mbos/sync"
  private const val REFRESH_PATH = "/api/mbos/auth/refresh"

  /** The app synced this recently: it is alive and doing this itself. */
  private const val APP_IDLE_MS = 5L * 60_000
  /** Between two batches when there is more, and the floor on any wait. */
  private const val EVERY_MS = 2L * 60_000
  /** The doubling's ceiling — the same fifteen minutes the app's own outbox uses. */
  private const val CEILING_MS = 15L * 60_000
  /** A post is allowed this long, and the busy mark outlives it a little. */
  private const val TIMEOUT_MS = 90_000
  private const val BUSY_MS = 150_000L

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "mbos-outbox-courier") }
  private val sending = AtomicBoolean(false)

  /* ----------------------------------------------------------- the app's side */

  /** The mirror, as the app wrote it after its last pass. Also stamps the app as alive. */
  fun setMirror(context: Context, json: String): Boolean =
    try {
      val app = context.applicationContext
      val target = File(app.filesDir, FILE)
      val tmp = File(app.filesDir, "$FILE.tmp")
      tmp.writeText(json, Charsets.UTF_8)
      /* Renamed into place, so a reader never meets half a file. */
      if (!tmp.renameTo(target)) {
        target.delete()
        tmp.renameTo(target)
      }
      noteAppSync(app)
      true
    } catch (e: Throwable) {
      false
    }

  /** The app is running a pass now: stay out of its way for a while. */
  fun noteAppSync(context: Context) {
    try {
      prefs(context).edit().putLong(APP_SYNC_AT, System.currentTimeMillis()).apply()
    } catch (e: Throwable) {
      /* A missing stamp costs at most one duplicate round trip. */
    }
  }

  /** Signed out: nothing of the last person's may be sent for anybody. */
  fun clear(context: Context) {
    try {
      val app = context.applicationContext
      File(app.filesDir, FILE).delete()
      prefs(app).edit().clear().apply()
    } catch (e: Throwable) {
      /* With no credentials nothing is sent anyway. */
    }
  }

  /** Is a courier post in flight? The app waits for it rather than racing it. */
  fun busy(context: Context): Boolean =
    try {
      prefs(context).getLong(BUSY_UNTIL, 0L) > System.currentTimeMillis()
    } catch (e: Throwable) {
      false
    }

  /** When the courier last had a batch taken, or 0. */
  fun lastSentAt(context: Context): Long =
    try {
      prefs(context).getLong(LAST_SENT_AT, 0L)
    } catch (e: Throwable) {
      0L
    }

  /* ------------------------------------------------------------- the asking */

  /** From `Uploader`'s tick: never blocks it. */
  fun maybeSendAsync(context: Context) {
    val app = context.applicationContext
    if (!due(app)) return
    try {
      executor.execute { sendIfDue(app) }
    } catch (e: Throwable) {
      /* Rejected by a shut-down executor: the next ask tries again. */
    }
  }

  /** From the watchdog worker, which has a thread of its own to spend. */
  fun sendIfDue(context: Context) {
    val app = context.applicationContext
    if (!due(app)) return
    if (!sending.compareAndSet(false, true)) return
    try {
      attempt(app)
    } catch (e: Throwable) {
      Log.w(TAG, "courier attempt failed: ${e.javaClass.simpleName}")
      later(app, failed = true, waitMs = null)
    } finally {
      try {
        prefs(app).edit().putLong(BUSY_UNTIL, 0L).apply()
      } catch (e: Throwable) {
        /* The mark expires on its own. */
      }
      sending.set(false)
    }
  }

  /** Cheap: preferences and a file's existence, no I/O beyond that. */
  private fun due(app: Context): Boolean =
    try {
      val p = prefs(app)
      val now = System.currentTimeMillis()
      !sending.get() &&
        now - p.getLong(APP_SYNC_AT, 0L) >= APP_IDLE_MS &&
        now >= p.getLong(NEXT_AT, 0L) &&
        File(app.filesDir, FILE).exists()
    } catch (e: Throwable) {
      false
    }

  /* --------------------------------------------------------------- the post */

  private fun attempt(app: Context) {
    val mirrorFile = File(app.filesDir, FILE)
    val mirror = JSONObject(mirrorFile.readText(Charsets.UTF_8))
    val items = mirror.optJSONArray("items") ?: JSONArray()
    if (items.length() == 0) {
      later(app, failed = false, waitMs = EVERY_MS)
      return
    }

    val store = FixStore.of(app)
    if (store.authBlocked()) return later(app, failed = false, waitMs = CEILING_MS)
    val credentials = store.credentials() ?: return later(app, failed = false, waitMs = CEILING_MS)
    if (!online(app)) return later(app, failed = true, waitMs = null)

    prefs(app).edit().putLong(BUSY_UNTIL, System.currentTimeMillis() + BUSY_MS).apply()

    val body = JSONObject()
    body.put("cursor", "")
    body.put("items", items)
    body.put("deviceId", credentials.deviceId)
    /* No book: there is nowhere to put it, and with no cursor it is the whole book. */
    body.put("pull", false)
    body.put("courier", true)
    /* The count the app made, aged to now. */
    val unsent = mirror.optInt("outboxUnsent", items.length())
    body.put("outboxUnsent", unsent)
    body.put("outboxStuck", mirror.optInt("outboxStuck", 0))
    val oldestAt = mirror.optLong("oldestAt", 0L)
    val now = System.currentTimeMillis()
    body.put("outboxOldestAgoSeconds", if (oldestAt in 1..now) (now - oldestAt) / 1000L else JSONObject.NULL)
    val text = body.toString()

    var answer = post(credentials.baseUrl.trimEnd('/') + SYNC_PATH, credentials.deviceId, credentials.accessToken, text)
    if (answer.status == 401) {
      if (refresh(store, credentials)) {
        val fresh = store.credentials()
        if (fresh != null) answer = post(fresh.baseUrl.trimEnd('/') + SYNC_PATH, fresh.deviceId, fresh.accessToken, text)
      }
      if (answer.status == 401) {
        store.blockAuth()
        return later(app, failed = false, waitMs = CEILING_MS)
      }
    }

    /* BUSY: the server said when to come back, and that is not a failure. */
    if (answer.status == 503 || answer.status == 429) {
      val asked =
        try {
          JSONObject(answer.body ?: "{}").optLong("retryInSeconds", 60L)
        } catch (e: Throwable) {
          60L
        }
      val wait = asked.coerceIn(5L, 900L) * 1000L
      return later(app, failed = false, waitMs = wait + (Math.random() * wait / 2).toLong())
    }

    val reply = answer.body
    if (answer.status !in 200..299 || reply == null) return later(app, failed = true, waitMs = null)

    /* What landed comes off the mirror, so the next ask sends only the rest.
       The app rewrites the mirror from its own outbox on its next pass anyway. */
    val landed = HashSet<String>()
    val results = JSONObject(reply).optJSONArray("results") ?: JSONArray()
    for (i in 0 until results.length()) {
      val r = results.optJSONObject(i) ?: continue
      val status = r.optString("status", "")
      if (status == "accepted" || status == "conflict") landed.add(r.optString("queueId", ""))
    }
    val left = JSONArray()
    for (i in 0 until items.length()) {
      val item = items.optJSONObject(i) ?: continue
      if (!landed.contains(item.optString("queueId", ""))) left.put(item)
    }
    mirror.put("items", left)
    mirror.put("outboxUnsent", (unsent - landed.size).coerceAtLeast(0))
    setMirrorQuietly(app, mirror.toString())
    if (landed.isNotEmpty()) prefs(app).edit().putLong(LAST_SENT_AT, System.currentTimeMillis()).apply()

    /* Progress resets the doubling; a batch that moved nothing is a failure. */
    later(app, failed = landed.isEmpty() && left.length() > 0, waitMs = if (landed.isEmpty()) null else EVERY_MS)
  }

  /** Rewrites the mirror WITHOUT stamping the app as alive — it is not. */
  private fun setMirrorQuietly(app: Context, json: String) {
    try {
      val tmp = File(app.filesDir, "$FILE.tmp")
      tmp.writeText(json, Charsets.UTF_8)
      val target = File(app.filesDir, FILE)
      if (!tmp.renameTo(target)) {
        target.delete()
        tmp.renameTo(target)
      }
    } catch (e: Throwable) {
      /* The app's next pass rewrites it. */
    }
  }

  /**
   * When to ask next. A failure doubles the wait from two minutes to fifteen —
   * the shape of the app's own outbox — and anything else resets it.
   */
  private fun later(app: Context, failed: Boolean, waitMs: Long?) {
    try {
      val p = prefs(app)
      val failures = if (failed) p.getInt(FAILURES, 0) + 1 else 0
      val wait =
        waitMs ?: minOf(CEILING_MS, EVERY_MS shl (failures - 1).coerceIn(0, 10))
      p.edit()
        .putInt(FAILURES, failures)
        .putLong(NEXT_AT, System.currentTimeMillis() + wait)
        .apply()
    } catch (e: Throwable) {
      /* Asked again on the next tick. */
    }
  }

  /* ---------------------------------------------------------------- the wire */

  private class Answer(val status: Int, val body: String?)

  private fun post(url: String, deviceId: String, accessToken: String, body: String): Answer {
    var connection: HttpURLConnection? = null
    return try {
      connection = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 20_000
        readTimeout = TIMEOUT_MS
        doOutput = true
        setRequestProperty("content-type", "application/json")
        setRequestProperty("authorization", "Bearer $accessToken")
        setRequestProperty("x-mbos-device", deviceId)
      }
      connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      val status = connection.responseCode
      Answer(status, read(connection, status))
    } catch (e: Throwable) {
      Log.w(TAG, "post failed: ${e.javaClass.simpleName}")
      Answer(0, null)
    } finally {
      connection?.errorStream?.close()
    }
  }

  private fun read(connection: HttpURLConnection, status: Int): String? =
    try {
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      stream?.use { raw -> BufferedReader(raw.reader(Charsets.UTF_8)).use { it.readText() } }
    } catch (e: Throwable) {
      null
    }

  /** The same refresh `Uploader` spends — see the reasoning there and on `FixStore.setTokens`. */
  private fun refresh(store: FixStore, credentials: FixStore.Credentials): Boolean {
    var connection: HttpURLConnection? = null
    return try {
      connection = (URL(credentials.baseUrl.trimEnd('/') + REFRESH_PATH).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 20_000
        readTimeout = 20_000
        doOutput = true
        setRequestProperty("content-type", "application/json")
      }
      val payload = JSONObject().put("refreshToken", credentials.refreshToken).toString()
      connection.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
      val status = connection.responseCode
      if (status !in 200..299) return false
      val json = JSONObject(read(connection, status) ?: return false)
      val access = json.optString("accessToken", "")
      val next = json.optString("refreshToken", "")
      if (access.isEmpty() || next.isEmpty()) return false
      store.setTokens(access, next)
      true
    } catch (e: Throwable) {
      false
    } finally {
      connection?.errorStream?.close()
    }
  }

  private fun online(app: Context): Boolean =
    try {
      val manager = app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      val caps = manager?.activeNetwork?.let { manager.getNetworkCapabilities(it) }
      caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    } catch (e: Throwable) {
      true
    }

  private fun prefs(context: Context) =
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
