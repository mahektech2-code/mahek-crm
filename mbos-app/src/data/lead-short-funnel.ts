import { all, newId, run } from '../db';
import { enqueue } from '../sync/queue';

/**
 * A negotiation and a fast-order request from the phone. Both are queue rows
 * like every other write, so they work with no signal and go up on the next
 * sync; the office applies the rules (a negotiation needs a verified lead).
 */

export const NEGOTIATION_OUTCOMES = ['In discussion', 'Agreed', 'Needs better price', 'Wants a sample first'];

export async function recordNegotiation(a: {
  customerId: string;
  product: string;
  offeredPricePaise: number;
  requestedCredit?: string;
  deliveryDiscussion?: string;
  objections?: string;
  outcome: string;
  nextFollowUp?: string;
}): Promise<void> {
  const id = newId('lneg');
  await enqueue({
    entityType: 'lead_negotiation',
    entityId: id,
    op: 'create',
    payload: {
      customerId: a.customerId,
      product: a.product,
      offeredPricePaise: a.offeredPricePaise,
      requestedCredit: a.requestedCredit || undefined,
      deliveryDiscussion: a.deliveryDiscussion || undefined,
      objections: a.objections || undefined,
      outcome: a.outcome,
      nextFollowUp: a.nextFollowUp || undefined,
    },
  });
  await run(
    `INSERT INTO lead_events (id, leadId, kind, summary, detail, fromStage, toStage, actor, occurredAt)
     VALUES (?, ?, 'communication', ?, ?, NULL, NULL, 'You', ?)`,
    /* The negotiation's own id, so the history below can tell when the office has it. */
    [id, a.customerId, 'Negotiation: ' + a.product + ' at ₹' + a.offeredPricePaise / 100 + ' · ' + a.outcome, a.objections || null, Date.now()],
  );
}

export type NegotiationEntry = { id: string; summary: string; occurredAt: number; waiting: boolean };

/**
 * Every negotiation on this lead, newest first: the office's, which arrive on
 * the timeline whether they were typed in the CRM or on a phone, plus the ones
 * recorded here that have not come back from the office yet.
 */
export async function negotiationHistory(customerId: string): Promise<NegotiationEntry[]> {
  const office = await all<{ id: string; summary: string; occurredAt: number }>(
    `SELECT id, summary, occurredAt FROM timeline_events
      WHERE customerId = ? AND eventType = 'lead_negotiation'`,
    [customerId],
  );
  const waiting = await all<{ id: string; summary: string; occurredAt: number }>(
    `SELECT le.id, le.summary, le.occurredAt FROM lead_events le
      WHERE le.leadId = ? AND le.id LIKE 'lneg%'
        AND NOT EXISTS (SELECT 1 FROM timeline_events t
                         WHERE t.eventType = 'lead_negotiation' AND t.sourceRecordId = le.id)`,
    [customerId],
  );
  return [
    ...office.map((r) => ({ ...r, waiting: false })),
    ...waiting.map((r) => ({ ...r, waiting: true })),
  ].sort((x, y) => y.occurredAt - x.occurredAt);
}

export async function requestFastOrder(customerId: string): Promise<void> {
  await enqueue({
    entityType: 'lead_fast_order',
    entityId: newId('lfast'),
    op: 'create',
    payload: { customerId },
  });
  await run(
    `INSERT INTO lead_events (id, leadId, kind, summary, detail, fromStage, toStage, actor, occurredAt)
     VALUES (?, ?, 'communication', 'Direct order request (fast track)', NULL, NULL, NULL, 'You', ?)`,
    [newId('le'), customerId, Date.now()],
  );
}

/** What the lead screen counts for itself: the samples, the negotiations, an order not yet counted. */
export async function shortActivity(
  customerId: string,
): Promise<{ samples: number; negotiations: number; orderOpen: boolean }> {
  const count = async (sql: string) => (await all<{ n: number }>(sql, [customerId]))[0]?.n ?? 0;
  const [samples, negotiations, orders] = await Promise.all([
    count(`SELECT COUNT(*) AS n FROM samples WHERE customerId = ? AND state <> 'Cancelled'`),
    negotiationHistory(customerId).then((h) => h.length),
    count(`SELECT COUNT(*) AS n FROM orders WHERE customerId = ? AND status NOT IN ('cancelled','rejected','declined')`),
  ]);
  return { samples, negotiations, orderOpen: orders > 0 };
}
