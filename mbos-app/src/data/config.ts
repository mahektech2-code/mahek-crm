import { all, one } from '../db';
import { LEAD_SOURCES, type LeadSource } from '../engines/leads';
import {
  HOLD_REASONS,
  LOST_REASONS,
  ORDER_BLOCKERS,
  OVERRIDE_REASONS,
  PROSPECT_REASONS,
  SAMPLE_CANCEL_REASONS,
  SAMPLE_REASONS,
} from '../engines/funnel/lead-labels';

/**
 * Configuration, read from the local cache of what MahekOne's Admin Console
 * holds.
 *
 * The rule from the brief is absolute: **every business threshold reads from
 * configuration**, and nothing is configured inside this app. A number a
 * manager might one day want to change belongs in the Admin Console, arrives
 * on a pull, and is read through here.
 *
 * The defaults below are NOT policy. They are what the app uses on a handset
 * that has never completed a bootstrap — a salesman signing in for the first
 * time on a bad connection still has to be able to work. Every one of them is
 * replaced the moment real configuration arrives.
 */

const DEFAULTS: Record<string, unknown> = {
  /* asking him to update — `engines/update-moment.ts`. Six hours is Mahek's. */
  'mbos.update.remindAfterHours': 6,
  'mbos.update.movingKmh': 10,
  'mbos.update.forVersion': '',
  'mbos.update.notes': '',
  'mbos.update.announceAt': '',
  'mbos.update.rolloutPct': 100,
  /* location and journey */
  'mbos.attendance.geofenceRadiusM': 200,
  /* Where that radius is drawn around. Null until the office says — with no
     base there is nothing to be outside of, and a check-in is never refused
     for want of one. */
  'mbos.attendance.baseLocation': null,
  /*
   * BOTH OF THESE WERE WIDER THAN THE OFFICE'S OWN NUMBERS, and the second
   * decides whether a salesman is let through the door.
   *
   * `getConfig` returns `DEFAULTS[key]` whenever the key is present, so a
   * caller's own fallback argument never fires — these two values ARE what the
   * app runs on until the first pull lands, and they said 100 and 150 where
   * `lib/config/registry.ts` says 50 and 100. The accuracy one is the worse
   * half: a fix the office would call untrustworthy was being trusted, and the
   * check-in gate is measured against it, so on a handset signing in for the
   * first time a man standing in the right shop could be refused on a reading
   * nobody should have believed.
   */
  'mbos.location.gpsAccuracyThresholdM': 50,
  'mbos.location.visitMismatchM': 100,
  'mbos.location.routeDeviationM': 2000,
  'mbos.location.unplannedVisitsPerDay': 3,
  /* Following the route while the day is open. The office decides; this is
     what a handset does before it has ever heard from the office. */
  'mbos.location.trackWhileWorking': true,
  'mbos.location.trackEverySeconds': 3,
  /* The floor on what is KEPT, as opposed to what is asked for above. It was
     read here and published nowhere for the life of the module, so every
     handset in the field has run the trail at this compiled number whatever
     the office wanted — the silent fallback `getConfig` is built to make safe,
     and invisible precisely because the number it fell back to was the number
     everybody assumed was in force.

     It was five MINUTES, which is the other half of the same story: once the
     key was finally published the unit was the thing that made it useless.
     The ask above runs at three seconds, so a floor stated in minutes could
     never be set nearer than sixty — and five minutes of a working day drew
     as a handful of points joined by straight lines. Seconds now, and it
     matches the ask above exactly: every fix the handset pays the battery to
     take is one it keeps, which is what makes the trail road-by-road rather
     than a line between the places somebody stopped. Discarding four fixes in
     five saved upload and storage and saved no battery at all, because the
     cost is paid at the ask. */
  'mbos.location.trailKeepEverySeconds': 3,
  /* How long the OS may claim to be tracking while delivering nothing before
     the handset stops believing it — in multiples of its own cadence. See
     `engines/trail-watchdog.ts`; the number matches the registry's default,
     because a handset on the floor for want of a bootstrap must behave as the
     office would have told it to. */
  'mbos.location.trailStalledAfterMisses': 4,
  /* The FLOOR under the misses above. Four misses of a three-second cadence is
     twelve seconds, and concluding "stopped" switches background tracking off
     for the rest of the run — so the dense cadence had the watchdog demoting
     healthy handsets a minute after check-in. See `engines/trail-watchdog.ts`. */
  /* How long an unsent fix survives on the phone. Configuration now, because
     it decides how durable somebody's working day is — see `retentionMs`. */
  'mbos.location.queueRetentionDays': 7,
  /*
   * MBOS's own location service. The three numbers it runs on, and the window
   * they stand in is longer here than anywhere else in this file: the service
   * can be started next by a boot receiver with no JavaScript runtime at all,
   * so these are also mirrored into its preferences file the first time
   * `start()` reaches it. A handset that has never pulled still records a day.
   */
  'mbos.location.serviceWatchdogMinutes': 15,
  'mbos.location.serviceBufferCap': 50_000,
  'mbos.location.serviceMaxDayHours': 16,
  /* On an approved tour the day may stay open this long instead — a night bus
     boarded at ten is still the day he punched in on. `engines/tour.ts`. */
  'mbos.attendance.tourMaxDayHours': 30,
  /*
   * HOW OFTEN THE RECORDER SENDS, which is a different number from how often
   * it takes — see the registry's own description. Six seconds rather than the
   * three capture runs at: every captured fix still goes, so the trail is
   * identical either way, and what the extra three seconds buys is half the
   * radio wakes over an eight-hour day.
   *
   * Zero here would mean the recorder never sends and the fixes wait for the
   * app, which is the behaviour that made this module only half a fix — so the
   * default a handset runs on before it has ever pulled is the working one.
   */
  'mbos.location.serviceUploadEverySeconds': 6,
  /* How far behind a handset has to be before the team list mentions it. A
     queue is the design working, not a fault, so the panel stays quiet until
     there is something worth a manager's attention. */
  'mbos.location.queuedPositionsWorthSaying': 200,
  'mbos.location.trailStalledMinSilenceSeconds': 300,
  /* Whether a day may open on a phone that cannot show it will record one.
     `block` matches the registry's default, because a handset that has never
     bootstrapped must behave as the office would have told it to — and because
     the failure this exists to stop is silent at both ends: a salesman walks a
     full day and the office sees him standing at his check-in point. A
     fallback of `off` would put exactly the untested, never-configured
     handsets through the gap the gate was built for. */
  'mbos.location.startOfDayGate': 'block',

  /* maps kept for no signal — see `engines/tiles.ts` for what each one costs */
  'mbos.maps.offlineEnabled': true,
  'mbos.maps.minZoom': 9,
  'mbos.maps.maxZoom': 16,
  'mbos.maps.areaSeparationKm': 25,
  'mbos.maps.paddingMetres': 2000,
  'mbos.maps.bytesPerTileEstimate': 45_000,
  'mbos.maps.maxPackMegabytes': 500,
  'mbos.maps.tileCountLimit': 250_000,
  'mbos.maps.downloadOnWifiOnly': true,
  'mbos.maps.refreshAfterDays': 120,

  /* visits */
  'mbos.visits.minimumDwellSeconds': 120,

  /* route optimisation — the honest average speed differs by a factor of three
     between a city beat on a two-wheeler and a district tour in a car, which
     is exactly why the engine takes it as an argument. All four are published
     under `mbos-route` in the registry and these four numbers are its
     defaults, deliberately: they are what every handset in the field has
     actually been running on, so a fallback that disagreed would change a
     day's route on the phones that had not bootstrapped and nowhere else. */
  'mbos.route.averageSpeedKmph': 22,
  'mbos.route.maxTwoOptPasses': 4,
  'mbos.route.maxStopsForTwoOpt': 40,
  'mbos.route.minutesPerStop': 20,

  /* orders and credit */
  'mbos.orders.approvalThresholdPaise': 20_000_000,
  'mbos.orders.secondTierThresholdPaise': 50_000_000,
  /* THE OFFICE'S THREE REFUSALS, so the order screen says them in the shop
     (`engines/order-gates.ts`). Each is the registry's own default: this key
     said 90 here while the office shipped 0 (off), so a phone that had never
     pulled would have stopped orders the office would take. */
  'mbos.credit.overdueDaysBlockOrders': 0,
  'mbos.credit.blockOnLimitExceeded': true,
  'mbos.orders.minimumQuantityCans': 0,
  /* Empty until the office sets one: no number, no "Call accounts" button. */
  'mbos.credit.accountsPhone': '',

  /* payments */
  'mbos.payments.cashDepositSlaHours': 36,
  'mbos.payments.managerNotifyThresholdPaise': 5_000_000,

  /* expenses */
  'mbos.expenses.billPhotoThresholdPaise': 0,
  /* How far back a claim may be dated, and the ONE key that asks it. The
     screen used to read `mbos.expenses.maxClaimAgeDays` — same question, a
     different spelling, published nowhere — so the date picker greyed out days
     on a compiled 30 while the sync refused them on this one. A phantom key is
     indistinguishable from a working one until somebody changes the real
     setting and nothing moves.

     `mbos.expenses.categoryCapsPaise` was here too and is retired. What a
     claim is worth is the POLICY's answer, `engines/claim-preview.ts` asks it
     the same way the office does, and this fallback was a third reading of a
     key two others already disagreed about — with category names
     (Fuel, Hospitality, Parking) that matched neither the server's nor the
     ones a salesman can pick. */
  'mbos.expenses.backdatedDaysAllowed': 30,

  /* attendance and leave */
  'mbos.attendance.halfDayHours': 4,
  'mbos.attendance.fullDayHours': 8,
  /*
   * `mbos.attendance.selfieRetentionHours` is DELIBERATELY ABSENT, and it is
   * the one key here that should stay absent.
   *
   * Every default above is a number the app falls back to so a salesman on a
   * handset that has never bootstrapped can still work. That reasoning does
   * not carry to this one: it is not used to decide anything, it is PRINTED —
   * the selfie camera tells the person being photographed how long his own
   * face is kept. A default would make the screen promise 72 hours on a phone
   * that has never heard from an office which may have set 24, and a wrong
   * promise about that is worse than no promise. Absent, the sentence is left
   * out until the real figure arrives, which is one sync away.
   */

  /* health — the two thresholds the pill colours by, and the two words it
     must not confuse. `atRiskBelow` is a SCORE threshold and says a customer
     is worth a look; "at risk" itself is the retention BAND, which the server
     computes from the customer's own cycles and sends on the wire. Two
     settings using one phrase for two questions is what B3-16 was raised
     about. */
  'mbos.health.atRiskBelow': 40,
  'mbos.health.strongAtOrAbove': 70,

  /* health score — weights, normalised at use */
  'mbos.health.componentWeights': {
    orderRecency: 25,
    orderConsistency: 10,
    valueTrend: 15,
    paymentBehaviour: 20,
    outstandingPressure: 15,
    visitCoverage: 10,
    openIssues: 5,
  },

  /* sync */
  'mbos.sync.imageMaxDimensionPx': 1600,
  'mbos.sync.imageQualityPercent': 70,
  'mbos.sync.mediaWifiOnly': false,
  'mbos.sync.offlineLoginValidityDays': 7,
  'mbos.sync.handoverIgnoreDays': 14,

  /* ai */
  'mbos.ai.retainAudioAfterTranscription': false,
  /*
   * NO MICROPHONE UNTIL THE OFFICE SAYS THERE IS ONE.
   *
   * Unlike every other default here, this one is not "what the app uses before
   * real configuration arrives" so much as the only honest answer to a
   * question the handset cannot settle by itself. Whether dictation works
   * depends on a provider key that lives on the server and never comes down
   * this wire, so a handset that has never completed a bootstrap has no way to
   * know — and drawing the mic on a guess is drawing a button that fails when
   * pressed, which is the one thing this feature is not allowed to do.
   */
  'mbos.ai.dictation': { available: false },
  /* The visit assistant, for the same reason: it needs a model key the phone
     never holds, so it is off until the office says otherwise. */
  'mbos.ai.visitAssistant': { available: false },
  /* Reading a visiting card on the New lead form: OpenAI's key, never the
     phone's, so off until the office says otherwise. */
  'mbos.ai.leadScan': { available: false },
  /* Filling the same form from what he says: a model key the phone never
     holds, so off until the office says otherwise. */
  'mbos.ai.leadVoice': { available: false },

  /* leads */
  'mbos.leads.staleDays': 30,
  'mbos.leads.archiveDays': 90,
  'mbos.leads.escalateAfterDays': 7,
  /*
   * §B's two, and their absence printed the database on a lead card.
   *
   * `visitCapThresholds()` reads both and returns an object either way, so the
   * `capCfg &&` guard on the Leads list passed with `maxSuspectVisits`
   * undefined and `visitCapLabel` concatenated it: "Visit 2 / undefined", on a
   * salesman's first day. Worse quietly: `visitCapState` compares against
   * undefined, every comparison is false, and the answer is always `ok` — so
   * nobody was ever asked to decide. Both are copied from the registry, which
   * warns at two and demands an answer at three.
   */
  'mbos.leads.visitsBeforeDecision': 2,
  'mbos.leads.maxSuspectVisits': 3,

  /*
   * The funnel's own thresholds and its four coded lists.
   *
   * These are `leads.*` rather than `mbos.leads.*` because they are the SAME
   * settings the CRM, the console and the server action read — a suspect
   * window of three on a phone and two in the office would be two rules
   * wearing one name, and the salesman would be the one who found out.
   *
   * They ARRIVE now, which they did not when this block was written:
   * `mbosConfigPayload()` in `src/lib/services/mbos-service.ts` sends every
   * key beginning `mbos.` or `leads.`, so an office that rewords a list
   * rewords it on the phone on the next pull. What is below is still what the
   * app runs on before the first bootstrap lands, copied from
   * `lib/config/registry.ts`, which takes its own from the same
   * `lead-labels.ts` this app compiles — so the words on the screen are the
   * office's words either way.
   *
   * WHICH IS WHY A MISSING ENTRY HERE IS INVISIBLE RATHER THAN LOUD.
   * `getConfig` falls back to `DEFAULTS[key]` and then to the caller's own
   * argument, so a list nobody remembered to name reads as `undefined`, the
   * picker draws no chips, and the sheet becomes a title and a button that can
   * only ever answer "Pick one". `leads.holdReasons` and
   * `leads.sampleCancelReasons` were exactly that: the office has published
   * both since the funnel shipped, the CRM has picked from both, and the
   * handset asked for neither — so the two lists that exist to make a park and
   * a called-off trial COUNTABLE were the two the phone could not offer.
   */
  'leads.suspectMaxVisits': 3,
  'leads.requireNextAction': true,
  'leads.allowManagerOverride': true,
  'leads.prospectReasons': PROSPECT_REASONS.map((r) => ({ ...r })),
  'leads.sampleReasons': SAMPLE_REASONS.map((r) => ({ ...r })),
  'leads.lostReasons': LOST_REASONS.map((r) => ({ ...r })),
  /* §— WHY A LEAD STOPPED, and why a trial was called off. Six and eight, and
     both of them are what makes "how many did we park on budget this quarter"
     a question somebody can ask of a column rather than a grep over sentences
     people never typed the same way twice. */
  'leads.holdReasons': HOLD_REASONS.map((r) => ({ ...r })),
  'leads.sampleCancelReasons': SAMPLE_CANCEL_REASONS.map((r) => ({ ...r })),
  /* §5.5 — WHAT IS STOPPING THE FIRST ORDER, and it was the third list read on
     a phone and named nowhere here. `funnelConfig()` spelled the fallback out
     at its own call site, which is the arrangement this table exists to
     replace: without either, `getConfig` answers `undefined`, the picker draws
     no chips, and the commitment sheet becomes a title and a button that can
     only ever say "Pick one" — on a deployment that has published the list and
     paid for the feature. Five codes, four of which are four different desks;
     copied from `lib/config/registry.ts` like everything else here. */
  'leads.orderBlockers': ORDER_BLOCKERS.map((r) => ({ ...r })),
  'leads.overrideReasons': OVERRIDE_REASONS.map((r) => ({ ...r })),
  'leads.sampleReviewChaseDays': [2, 4, 6],
  'leads.verificationDueDays': 2,
  /*
   * §5.3 — WHEN THE FOUR CONVERSION FIGURES STOP COUNTING AS CURRENT.
   *
   * The key was read in `data/lead-funnel.ts` and had no entry here, so the
   * only thing standing between a handset that has never bootstrapped and a
   * freshness check that does not run was a fallback argument spelled out at
   * one call site. That is the arrangement this table exists to replace: a
   * number a caller happens to remember is a number the next caller gets
   * wrong, and `getConfig` reaching `DEFAULTS` is what makes the answer the
   * same wherever it is asked from.
   *
   * 60 is `lib/config/registry.ts`'s own default, copied like everything else
   * here — not policy, just what a phone runs on until the office tells it.
   */
  'leads.figuresFreshDays': 60,
  /* WHERE A LEAD CAME FROM — the ten codes, and the third list that was read
     on a phone and published nowhere. The handset had five LABELS of its own
     compiled into `engines/leads.ts` and translated them down to four codes,
     three of which this list has never contained; so every lead a salesman
     raised was filed under a channel the office cannot count. The fallback is
     copied from `lib/config/registry.ts`, like everything else here, and it is
     what a handset offers before its first bootstrap rather than policy. */
  'leads.sources': LEAD_SOURCES.map((s) => ({ ...s })),

  /* tasks */
  'mbos.tasks.escalationHours': 24,

  /* products — inherited from MahekOne, not an MBOS decision */
  'products.priceSource': 'unset',
};

/**
 * A single setting.
 *
 * Reads go through here rather than through the table directly, so a key that
 * has not arrived yet falls back rather than reading as `undefined` halfway
 * down an arithmetic expression.
 */
export async function getConfig<T>(key: string, fallback?: T): Promise<T> {
  const row = await one<{ value: string }>('SELECT value FROM config WHERE key = ?', [key]);
  if (row) {
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return row.value as unknown as T;
    }
  }
  if (key in DEFAULTS) return DEFAULTS[key] as T;
  return fallback as T;
}

/** Everything at once, for the screens that need several thresholds to render. */
export async function getAllConfig(): Promise<Record<string, unknown>> {
  const rows = await all<{ key: string; value: string }>('SELECT key, value FROM config');
  const out: Record<string, unknown> = { ...DEFAULTS };
  for (const r of rows) {
    try {
      out[r.key] = JSON.parse(r.value);
    } catch {
      out[r.key] = r.value;
    }
  }
  return out;
}

/**
 * When the configuration this handset is working from was last refreshed.
 *
 * Shown wherever a decision hangs on a cached figure. A credit limit read from
 * a four-hour-old cache and one read a minute ago are different things to bet
 * an order on, and the salesman is entitled to know which he has.
 */
export async function configAge(): Promise<number | null> {
  const row = await one<{ at: number }>('SELECT MAX(lastSyncedAt) AS at FROM config');
  return row?.at || null;
}

/**
 * The ten channels, as the office currently words them.
 *
 * Read through here rather than by each screen calling `getConfig` with its
 * own fallback: the failure this list keeps having is the SILENT one —
 * `getConfig` answers `undefined` for a key nobody published, the picker draws
 * no chips, and the form becomes a title and a button that can only ever say
 * "Pick one", on a deployment that configured the feature perfectly. One
 * reader, one fallback, and a list that is never empty.
 */
export async function leadSources(): Promise<LeadSource[]> {
  const list = await getConfig<LeadSource[]>('leads.sources');
  return Array.isArray(list) && list.length ? list : LEAD_SOURCES.map((s) => ({ ...s }));
}
