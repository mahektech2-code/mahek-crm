import { all, newId, one, run, tx } from '../db';
import { enqueue } from '../sync/queue';
import { insertLocal, stamp } from './write';
import { notify } from './notifications';
import type { Fix } from '../native/location';
import { isoDate } from '../lib/format';
import { wireOutcome } from '../lib/wire';
import { foldStage, nextStage } from '../engines/funnel/lead-ladder';
import type { LeadStage } from '../engines/funnel/lead-labels';
import { FOLLOW_UP_MODES, type FollowUpMode } from './fixtures';
import { PIN_UNPINNED_SHOP_SQL } from './day-shape';

function followUpVerb(mode: FollowUpMode | undefined): string {
  return FOLLOW_UP_MODES.find((m) => m.k === (mode ?? 'visit'))?.task ?? 'Visit';
}

/**
 * Saving a visit.
 *
 * This is one transaction across every side effect it causes, and that is
 * deliberate: the visit, the order punched inside it, the payment collected
 * against that order, the follow-up task, the timeline event and all of their
 * queue items either all land or none do. A half-saved visit describes
 * something that never happened, and nobody can reconstruct which half was
 * real afterwards.
 */

/** GPS accuracy comes back fractional; the column it lands in is an integer. */
function round(value: number | null | undefined): number | undefined {
  return value == null ? undefined : Math.round(value);
}

export type SaveVisitArgs = {
  /**
   * The id minted at the door — see `Arrival.visitId`. Everything punched
   * inside the visit already names it, so the visit has to be saved under it.
   * Absent only for an arrival written before ids were minted there.
   */
  id?: string | null;
  customerId: string;
  customerName: string;
  userId: string;
  /**
   * WHERE he was, and nothing about WHEN.
   *
   * These carry the coordinates and their accuracy. The instants below are what
   * the row is stamped with, because a fix is evidence and the clock is not
   * evidence of anything — reading the times off `Fix.at` meant a visit made in
   * a godown with no signal had a NULL `checkInAt`, a NULL duration and
   * `openEnded = 1`: invisible to `visitsToday`, unreachable by
   * `closeOpenVisits` (a NULL compares false), and enough to make the next
   * visit's "Last time" card print 1 Jan 1970. That is the one case this whole
   * app is built around.
   */
  checkIn: Fix | null;
  checkOut: Fix | null;
  /** The dwell clock's start — the instant he said he had arrived. */
  checkInAt: number;
  /** The instant he saved. Null only where no arrival was ever recorded, which
      leaves the visit open for the day-boundary sweep rather than claiming a
      duration nobody measured. */
  checkOutAt: number | null;
  outcome: string;
  notes: string | null;
  transcript: string | null;
  transcriptIsAi: boolean;
  shopPhotoId: string | null;
  custPhotoId: string | null;
  voiceNoteId: string | null;
  nextFollowUpDate: string | null;
  /** How the follow-up happens; it names the task. Absent reads as a visit. */
  nextFollowUpMode?: FollowUpMode;
  journeyStopId: string | null;
  wasPlanned: boolean;
  deviationReason: string | null;
  locationMismatch: boolean;
  metresFromShop: number | null;
  verified: boolean;
  unverifiedReason: string | null;
  /**
   * HIS OWN WORDS for "save as not checked", and only those.
   *
   * `unverifiedReason` above is what this phone files the visit under, which
   * may be a sentence composed here. This is the sentence he typed, and it was
   * never sent: the office wrote its own reason over the visit — "…and no
   * reason was given for it" — on a visit where he had given one, which is the
   * opposite of what happened and the thing his manager reads.
   */
  savedAnywayReason?: string | null;
  /*
   * PAST THE CHECK-IN GATE, in his own words.
   *
   * Null on every visit that was never refused, which is nearly all of them.
   * It rides on the visit rather than going up as its own record for the same
   * reason the Suspect decision does: the refusal, the sentence and the visit
   * it let through are one act, and sending them apart is how a visit lands
   * with the answer lost to a failed second request.
   */
  checkInOverrideReason?: string | null;
  /** "The shop's pin is wrong — move it here." A request for his manager. */
  pinCorrectionRequested?: boolean;
  /** Records already created from inside this visit, to be linked to it. */
  linkedOrderIds?: string[];
  linkedPaymentIds?: string[];
  linkedComplaintId?: string | null;
  linkedSampleId?: string | null;
  /*
   * §B — the Suspect decision, answered on the visit that demanded it.
   *
   * It rides on the visit rather than on a separate lead update because the
   * answer and the visit that prompted it are one act: sending them apart is
   * how a visit lands with the decision lost to a failed second request. The
   * server writes both in one transaction for the same reason.
   */
  suspectDecision?: string | null;
  suspectReason?: string | null;
  /*
   * §G — the requirement visit's own three answers.
   *
   * They overwrite the lead's columns on the server, unlike the validation
   * call's `confirmed*` answers: this is the same person asking the same
   * question better informed, not a second party's account of it.
   */
  requirement?: string | null;
  monthlyVolumeLitres?: number | null;
  quantityCans?: number | null;
  /*
   * The visit assistant's reading this visit was filled from, if he used it.
   * The office writes what the visit was SAVED as beside what was proposed,
   * which is how anybody learns whether the assistant is right.
   */
  aiDraftId?: string | null;
  /**
   * The fix the check-in gate accepted on a shop with NO pin — the one the
   * office will pin it from. Null everywhere else, an overridden check-in
   * included (an override exists because a pin is there and wrong). Written
   * onto the phone's copy of the shop in the same transaction as the visit.
   */
  pinShopAt?: { lat: number; lng: number; accuracyM: number | null } | null;
  /** His answer to a "you left" reading he says is wrong — see `Arrival`. */
  leftShopDispute?: { reason: string; seenAt: number; metres: number | null } | null;
};

export async function saveVisit(args: SaveVisitArgs): Promise<{ visitId: string; closedFollowUps: number }> {
  const stamped = await stamp('visit');
  const base = args.id ? { ...stamped, id: args.id } : stamped;
  const orderIds = args.linkedOrderIds ?? [];
  const paymentIds = args.linkedPaymentIds ?? [];

  const durationSeconds =
    args.checkOutAt != null ? Math.max(0, Math.round((args.checkOutAt - args.checkInAt) / 1000)) : null;

  await tx(async () => {
    await run(
      `INSERT INTO visits (
         id, customerId, userId,
         checkInLat, checkInLng, checkInAccuracyM, checkInAt,
         checkOutLat, checkOutLng, checkOutAccuracyM, checkOutAt,
         durationSeconds, outcome, notes, transcript, transcriptIsAi,
         shopPhotoId, custPhotoId, voiceNoteId,
         linkedOrderId, linkedPaymentId, linkedComplaintId, linkedSampleId,
         nextFollowUpDate, journeyStopId, wasPlanned, deviationReason,
         locationMismatch, metresFromShop, verified, unverifiedReason, openEnded,
         checkInOverrideReason, pinCorrectionRequested,
         clientCreatedAt, deviceId, syncState
       ) VALUES (?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?, ?,?,?)`,
      [
        base.id, args.customerId, args.userId,
        args.checkIn?.lat ?? null, args.checkIn?.lng ?? null, args.checkIn?.accuracyM ?? null, args.checkInAt,
        args.checkOut?.lat ?? null, args.checkOut?.lng ?? null, args.checkOut?.accuracyM ?? null, args.checkOutAt,
        durationSeconds, args.outcome, args.notes, args.transcript, args.transcriptIsAi ? 1 : 0,
        args.shopPhotoId, args.custPhotoId, args.voiceNoteId,
        orderIds[orderIds.length - 1] ?? null, paymentIds[paymentIds.length - 1] ?? null,
        args.linkedComplaintId ?? null, args.linkedSampleId ?? null,
        args.nextFollowUpDate, args.journeyStopId, args.wasPlanned ? 1 : 0, args.deviationReason,
        args.locationMismatch ? 1 : 0, args.metresFromShop, args.verified ? 1 : 0, args.unverifiedReason,
        args.checkOutAt == null ? 1 : 0,
        args.checkInOverrideReason ?? null, args.pinCorrectionRequested ? 1 : 0,
        base.clientCreatedAt, base.deviceId, 'queued',
      ],
    );

    /* Bind the media that was captured before the visit existed. A photograph
       is taken when the shop is in front of you, not when the form saves.
       Where the arrival minted the visit's id, the photograph already names it
       and this changes nothing; where it did not, the file began life as
       `pending` and is claimed here — for as long as it is still in the queue.
       One that already went up as `pending` is the office's to bind, from the
       ids on this visit's payload: the local copy may already be deleted, so
       re-sending it from here is not an option. */
    for (const mediaId of [args.shopPhotoId, args.custPhotoId, args.voiceNoteId]) {
      if (mediaId) {
        await run(`UPDATE media_queue SET parentId = ? WHERE id = ? AND state <> 'synced'`, [base.id, mediaId]);
      }
    }

    /* The records punched from inside the visit now depend on it.
     *
     * This stays a LOCAL update and is no longer the whole of the link. The
     * office's copy is filled by `carryVisitId` below, which writes the same
     * id into the queued payload — without it the phone knew which visit
     * produced an order, a payment, a complaint or a sample and the office
     * never did, because every one of these records is raised BEFORE the visit
     * is saved and therefore before the visit has an id to name. The local
     * write is what the record screens read the moment the sheet closes, so
     * removing it would leave the link invisible on the phone until the next
     * pull — on a handset that may not sync for a day. */
    const local: (readonly [string, string | null | undefined])[] = [
      ...orderIds.map((id) => ['orders', id] as const),
      ...paymentIds.map((id) => ['payments', id] as const),
      ['complaints', args.linkedComplaintId],
      ['samples', args.linkedSampleId],
    ];
    for (const [table, id] of local) {
      if (id) await run(`UPDATE ${table} SET visitId = ? WHERE id = ?`, [base.id, id]);
    }

    /* A follow-up date the salesman set becomes a task he will actually see —
       and one the office sees too. It was written locally and never queued,
       so a follow-up promised in a shop existed on one handset only. */
    if (args.nextFollowUpDate) {
      const { createTask } = await import('./tasks');
      await createTask({
        title: `${followUpVerb(args.nextFollowUpMode)} ${args.customerName}`,
        sourceType: (args.nextFollowUpMode ?? 'visit') === 'visit' ? 'visit_follow_up' : 'call_follow_up',
        customerId: args.customerId,
        priority: 'Normal',
        dueDate: args.nextFollowUpDate,
        /* This save's transaction is open; `tx()` does not nest. */
        inTransaction: true,
      });
    }

    /* The stop on today's route is marked visited. */
    if (args.journeyStopId) {
      await run(`UPDATE journey_stops SET status = 'visited', actualAt = ?, visitId = ? WHERE id = ?`, [Date.now(), base.id, args.journeyStopId]);
    }

    /* Written locally so the customer's record reads correctly straight away;
       the server writes its own copy on ingest and the pull reconciles. */
    await insertLocal('timeline_events', {
      id: newId('tl'),
      customerId: args.customerId,
      eventType: 'visit',
      sourceApp: 'mbos',
      sourceRecordId: base.id,
      occurredAt: args.checkInAt,
      actor: 'You',
      summary: args.notes || args.transcript || 'Visited',
    });

    await run('UPDATE customers SET lastVisitDate = ? WHERE id = ?', [isoDate(new Date()), args.customerId]);

    /* The shop's first pin, where the gate let him in on a fix that may
       become one — see `PIN_UNPINNED_SHOP_SQL`. */
    if (args.pinShopAt) {
      await run(PIN_UNPINNED_SHOP_SQL, [
        args.pinShopAt.lat,
        args.pinShopAt.lng,
        args.pinShopAt.accuracyM == null ? null : Math.round(args.pinShopAt.accuracyM),
        args.customerId,
      ]);
    }

    /* The decision, mirrored locally so the lead card is right the moment the
       visit closes rather than after the next pull. `visitsHere` counts the
       unsynced visit itself, so the counter moves on its own. */
    if (args.suspectDecision) {
      const stays = args.suspectDecision === 'still_suspect';
      const { legacyStageFor, wireFunnelStage } = await import('../lib/wire');
      if (!stays) {
        /*
         * BOTH COLUMNS, because the funnel reads the one this never wrote.
         *
         * `funnelStage` is where a lead actually stands and `stage` is the six
         * words the list draws and the chips filter on — the pair is kept in
         * step in `lead-funnel.ts` and nowhere else, and this door wrote the
         * second alone. So a Suspect answered on the visit that demanded the
         * answer moved on the chips and moved nowhere on the ladder: the rung
         * was unchanged, the gates went on asking for what the decision had
         * just settled, and nothing on any funnel screen showed that a
         * decision had been taken at all.
         *
         * The four decisions are four rungs MahekOne already holds, which is
         * why the rung is worked out below exactly as `suspectDecisionRung`
         * works it out in the office, on the same ladder engine. `wireFunnelStage` is asked rather than trusted, so a word
         * this build does not recognise leaves the rung where it was rather
         * than writing a stage no screen has a branch for.
         *
         * `still_suspect` moves neither column. It is the one answer that is
         * not a move — it records why the lead is staying where it is, which
         * is the reason written below.
         */
        const decided = wireFunnelStage(args.suspectDecision);
        const lead = decided
          ? await one<{ salesType: string | null; funnelStage: string | null }>(
              'SELECT salesType, funnelStage FROM leads WHERE id = ?',
              [args.customerId],
            )
          : null;
        const salesType =
          lead?.salesType === 'direct' || lead?.salesType === 'distributor' || lead?.salesType === 'third_party'
            ? lead.salesType
            : null;
        /* The rung the office will write (`suspectDecisionRung` on the server):
           "A prospect" moves the lead one rung up its ladder, "Keep trying"
           leaves it where it is, a park or a loss is itself. Writing the
           decision's own word put a funnel lead on a stage its ladder does not
           have until the next pull. */
        const current = foldStage(((lead?.funnelStage as LeadStage | null) ?? 'suspect') as LeadStage);
        const funnel: LeadStage | null = !decided
          ? null
          : decided === 'on_hold' || decided === 'lost'
            ? decided
            : decided === 'contacted'
              ? null
              : (nextStage(current, salesType) ?? current);
        if (funnel) {
          /*
           * `legacyStageFor` alone, which it has not always been.
           *
           * A park used to fall through that function's band switch to `New`,
           * because `bandOf('on_hold')` is null on purpose — a parked lead
           * belongs in no funnel band, the rung it was parked FROM living in
           * the transition history. So this call site carried a ternary that
           * sent `on_hold` to `localStage` instead, to keep a lead parked in a
           * shop and a lead parked at a desk on one chip rather than two.
           *
           * `legacyStageFor` answers `On hold` from `isParked` now, above the
           * band switch and in the same spelling, so the two agree on all four
           * decisions and the fork it was written for no longer exists. A
           * comment describing a fork that is gone is worse than none: this
           * file is read while somebody is chasing a stage that landed wrong,
           * and it would send them looking for a difference to blame.
           */
          const day = isoDate(new Date());
          await run('UPDATE leads SET funnelStage = ?, stage = ?, stageSince = ?, lastActivityDate = ? WHERE id = ?', [
            funnel,
            legacyStageFor(funnel, salesType),
            day,
            day,
            args.customerId,
          ]);
          /* A shop Prospect waits for Submit for Verification. */
          if (funnel === 'prospect' && (salesType === 'direct' || salesType === 'third_party')) {
            await run('UPDATE leads SET submitHeld = 1, submittedAt = NULL, returnedAt = NULL WHERE id = ?', [args.customerId]);
          }
        }
      }
      if (args.suspectReason?.trim()) {
        const column = args.suspectDecision === 'lost' ? 'lostReason' : 'holdReason';
        await run(`UPDATE leads SET ${column} = ? WHERE id = ?`, [
          args.suspectReason.trim(),
          args.customerId,
        ]);
      }
    }

    /*
     * QUEUED IN THE SAME TRANSACTION AS THE ROW, which it was not.
     *
     * The enqueue ran after the commit, so a reap between the two — and this
     * app is reaped on the road all day — left a visit on the phone that the
     * outbox had never heard of. It drew on every screen as saved, and it
     * never went. `insertAndQueue` keeps the pair together for every other
     * record for exactly this reason.
     */
    await enqueue({
      entityType: 'visit',
      entityId: base.id,
      op: 'create',
      /* BEHIND ITS SHOP, where the shop is still on its way up. A lead (or a
         shop) added on this phone and visited at once would otherwise reach
         the office before the shop it is a visit to, and be refused for an
         unknown customer. A shop the office already has has nothing in the
         outbox, and a dependency with nothing waiting counts as landed — so
         for every ordinary visit this changes nothing. A shop the office
         REFUSED blocks the visit rather than sending it to be refused too. */
      dependsOn: [args.customerId],
      /* Spelled out rather than spread — see PROTOCOL.md §4.1. Spreading `args`
         sent the handset's own shapes, so a `checkIn: { lat, lng, at }` reached
         a server reading `checkInLat`, `checkInLng`, `checkInAt` and every fix,
         photograph and duration was quietly dropped on the way in: the visit
         landed with a customer and nothing else, and nothing on either end
         reported a loss, because an unknown field is not an invalid one. */
      payload: {
        id: base.id,
        customerId: args.customerId,
        customerName: args.customerName,
        checkInAt: args.checkInAt,
        checkInLat: args.checkIn?.lat ?? undefined,
        checkInLng: args.checkIn?.lng ?? undefined,
        checkInAccuracyM: round(args.checkIn?.accuracyM),
        checkOutAt: args.checkOutAt ?? undefined,
        checkOutLat: args.checkOut?.lat ?? undefined,
        checkOutLng: args.checkOut?.lng ?? undefined,
        checkOutAccuracyM: round(args.checkOut?.accuracyM),
        durationSeconds: durationSeconds ?? undefined,
        outcome: wireOutcome(args.outcome),
        notes: args.notes ?? undefined,
        transcript: args.transcript ?? undefined,
        transcriptIsAi: args.transcriptIsAi,
        shopPhotoId: args.shopPhotoId ?? undefined,
        custPhotoId: args.custPhotoId ?? undefined,
        voiceNoteId: args.voiceNoteId ?? undefined,
        journeyPlanStopId: args.journeyStopId ?? undefined,
        wasPlanned: args.wasPlanned,
        deviationReason: args.deviationReason ?? undefined,
        nextFollowUpDate: args.nextFollowUpDate ?? undefined,
        checkInOverrideReason: args.checkInOverrideReason ?? undefined,
        pinCorrectionRequested: args.pinCorrectionRequested ?? undefined,
        suspectDecision: args.suspectDecision ?? undefined,
        suspectReason: args.suspectReason ?? undefined,
        holdForSubmit: args.suspectDecision === 'qualified' ? true : undefined,
        requirement: args.requirement ?? undefined,
        monthlyVolumeLitres: args.monthlyVolumeLitres ?? undefined,
        quantityCans: args.quantityCans ?? undefined,
        aiDraftId: args.aiDraftId ?? undefined,
        /* His own sentence for saving it as not checked — see the type. */
        fieldUnverifiedReason: args.savedAnywayReason?.trim() || undefined,
        /* "I did not leave", against the reading that said he had — see
           `Arrival.leftShopDispute`. */
        leftShopDispute: args.leftShopDispute ?? undefined,
        clientCreatedAt: base.clientCreatedAt,
        deviceId: base.deviceId,
      },
    });
  });

  /* Anything punched inside the visit tells the office which visit it came
     from, where it has not gone yet. Orders and payments taken since the
     arrival minted the visit's id already carry it; this is for the ones
     raised before that existed.

     NOT a dependency. A hard `dependsOn` held the order behind a visit that
     might be refused — or never saved at all, if the trip was called off — and
     blocked it for ever. An order is the customer's yes and goes the moment
     it is taken; the office joins the two from the id they share. */
  for (const [type, id] of [
    ...orderIds.map((id) => ['order', id] as const),
    ...paymentIds.map((id) => ['payment', id] as const),
    ['complaint', args.linkedComplaintId] as const,
    ['sample', args.linkedSampleId] as const,
  ]) {
    if (id) await carryVisitId(type, id, base.id);
  }

  if (!args.verified) {
    await notify({
      title: 'Visit saved, not checked',
      body: `${args.customerName} · your manager will see the reason you gave.`,
      kind: 'amber',
      href: '/sync',
    });
  }

  const { closeFollowUps } = await import('./tasks');
  const closedFollowUps = await closeFollowUps('visit', args.customerId, base.clientCreatedAt);

  return { visitId: base.id, closedFollowUps };
}

/**
 * Tell the office which visit a record was punched from.
 *
 * Every handler that takes one of these four — `handleOrder`, `handlePayment`,
 * `handleComplaint`, `handleSample` — reads `visitId` off the payload and
 * points the visit at the record it produced. Nothing was ever putting one
 * there: the order, the payment, the complaint and the sample are all raised
 * from inside a visit that has not been saved yet, so at the moment they were
 * enqueued there was no visit id in existence to send. The phone learned the
 * link a few minutes later, in the local update above, and the office never
 * did — so a sample requested on a visit arrived at the desk as a sample
 * somebody asked for from nowhere in particular.
 *
 * The payload is amended rather than a second item enqueued, because a second
 * item is a second record as far as the create branch is concerned. It is safe
 * to amend precisely because the item has not gone: `idempotencyKey` was hashed
 * at enqueue time and is left alone, so the key the server remembers is the key
 * it is offered. An item already sent is left alone for the same reason it
 * cannot be corrected here at all — the link it is missing has to come from a
 * later update, and the local column above is what the phone reads meanwhile.
 */
async function carryVisitId(entityType: string, entityId: string, visitId: string): Promise<void> {
  const row = await one<{ id: string; payload: string }>(
    `SELECT id, payload FROM sync_queue
       WHERE entityType = ? AND entityId = ? AND state NOT IN ('syncing', 'synced')
       ORDER BY createdAt DESC LIMIT 1`,
    [entityType, entityId],
  );
  if (!row) return;
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  if (payload.visitId) return;
  payload.visitId = visitId;
  await run('UPDATE sync_queue SET payload = ? WHERE id = ?', [JSON.stringify(payload), row.id]);
}

/* ----------------------------------------------------------------- reads */

/*
 * `COALESCE(checkInAt, clientCreatedAt)` in the three reads below is for the
 * rows this bug already wrote. Until the save above stamped the dwell clock,
 * every visit made without a GPS fix landed with a NULL `checkInAt` — and an
 * APK cannot be recalled, so those rows are sitting on handsets in the field.
 * A NULL compares false, so they were missing from the day's count, could never
 * be closed, and sorted to the top of "last time" as 1 Jan 1970. The row's own
 * creation instant is the nearest true thing about when the visit happened.
 */

export async function visitsToday(userId: string): Promise<number> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const row = await one<{ n: number }>(
    'SELECT COUNT(*) AS n FROM visits WHERE userId = ? AND COALESCE(checkInAt, clientCreatedAt) >= ?',
    [userId, startOfDay.getTime()],
  );
  return row?.n ?? 0;
}

/**
 * Follow-ups the salesman promised on a visit, and how many are for today.
 *
 * A date he set standing in the shop is a promise to the customer, so it is
 * counted from the visit itself rather than from whether the task it created
 * has survived somebody's tidying.
 */
export async function followUpCounts(userId: string, today: string): Promise<{ open: number; dueToday: number }> {
  const row = await one<{ open: number; dueToday: number }>(
    `SELECT COUNT(*) AS open, SUM(CASE WHEN nextFollowUpDate = ? THEN 1 ELSE 0 END) AS dueToday
       FROM visits WHERE userId = ? AND nextFollowUpDate IS NOT NULL AND nextFollowUpDate >= ?`,
    [today, userId, today],
  );
  return { open: row?.open ?? 0, dueToday: row?.dueToday ?? 0 };
}

export async function recentVisits(customerId: string) {
  return all('SELECT * FROM visits WHERE customerId = ? ORDER BY checkInAt DESC LIMIT 20', [customerId]);
}

export type PreviousNote = { checkInAt: number; note: string; outcome: string | null };

/**
 * What was said last time, read back BEFORE the next call rather than found
 * afterwards by scrolling the timeline.
 *
 * "Will pay" typed in a hurry three weeks ago reads exactly like a sentence
 * that never named a date — which is the whole reason the note exists at
 * all. A salesman about to walk into the same shop should not have to
 * remember to go and look for it.
 */
export async function previousVisitNote(customerId: string): Promise<PreviousNote | null> {
  return one<PreviousNote>(
    `SELECT COALESCE(checkInAt, clientCreatedAt) AS checkInAt, notes AS note, outcome FROM visits
      WHERE customerId = ? AND notes IS NOT NULL AND trim(notes) <> ''
      ORDER BY COALESCE(checkInAt, clientCreatedAt) DESC LIMIT 1`,
    [customerId],
  );
}

/**
 * A visit saved without a check-out is left open and closed at the day
 * boundary, flagged. Guessing an end time would put a duration on the record
 * that nobody measured.
 */
export async function closeOpenVisits(dayBoundaryMs: number): Promise<number> {
  const open = await all<{ id: string; checkInAt: number }>(
    'SELECT id, COALESCE(checkInAt, clientCreatedAt) AS checkInAt FROM visits WHERE openEnded = 1 AND COALESCE(checkInAt, clientCreatedAt) < ?',
    [dayBoundaryMs],
  );
  for (const v of open) {
    await run(`UPDATE visits SET openEnded = 0, verified = 0, unverifiedReason = COALESCE(unverifiedReason, 'Closed automatically at the end of the day — no check-out was recorded') WHERE id = ?`, [v.id]);
  }
  return open.length;
}

/**
 * Whether the office has this visit yet — for the screen that says so.
 *
 * Its own outbox row, not the whole outbox: "your manager is told" was drawn
 * green the moment the queue was empty and amber while anything at all was
 * waiting, so a visit that went perfectly read as unsent behind somebody's
 * photograph, and one refused by the office read as told the moment the
 * queue cleared.
 */
export async function visitSendState(visitId: string): Promise<'sent' | 'waiting' | 'refused'> {
  const row = await one<{ state: string }>(
    `SELECT state FROM sync_queue WHERE entityType = 'visit' AND entityId = ? ORDER BY createdAt DESC LIMIT 1`,
    [visitId],
  );
  if (!row) return 'waiting';
  if (row.state === 'synced') return 'sent';
  if (row.state === 'rejected' || row.state === 'failed' || row.state === 'blocked') return 'refused';
  return 'waiting';
}

/**
 * When his last customer visit of a day ended — what the attendance fix shows
 * his manager beside the finish time he asks for. Null when he checked out of
 * no visit that day. `day` is an IST calendar date.
 */
export async function lastVisitEndedAt(userId: string, day: string): Promise<number | null> {
  const start = Date.parse(day + 'T00:00:00+05:30');
  const row = await one<{ at: number | null }>(
    'SELECT MAX(checkOutAt) AS at FROM visits WHERE userId = ? AND checkOutAt >= ? AND checkOutAt < ?',
    [userId, start, start + 86_400_000],
  );
  return row?.at ?? null;
}
