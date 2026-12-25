// @ts-check

/**
 * One worker per webhook event. Stripe delivers an event at least once, and
 * sometimes twice at the same moment. A worker claims the event for a limited
 * time. If it dies, the claim runs out and the next delivery takes over. The
 * attempt number shows whose claim it is, so a worker that was only slow can
 * not finish an event somebody else has taken.
 *
 * @typedef {import("./schema.js").Database} Database
 * @typedef {{ app: string, eventId: string, attempt: number }} Claim
 * @typedef {{ kind: "claimed", claim: Claim } | { kind: "completed" } | { kind: "busy" }} ClaimResult
 */

/**
 * @param {Database} db
 * @param {{ app: string, eventId: string, eventType: string, livemode: boolean }} event
 * @returns {Promise<ClaimResult>}
 */
export async function claimEvent(db, { app, eventId, eventType, livemode }) {
  const claimed = await db.query(
    `INSERT INTO billing_events AS e
       (app, event_id, event_type, livemode, status, lease_expires_at)
     VALUES ($1, $2, $3, $4, 'processing', now() + interval '5 minutes')
     ON CONFLICT (app, event_id) DO UPDATE SET
       status = 'processing',
       attempts = e.attempts + 1,
       lease_expires_at = now() + interval '5 minutes',
       last_error = NULL
     WHERE e.status = 'failed'
        OR (e.status = 'processing' AND e.lease_expires_at < now())
     RETURNING attempts`,
    [app, eventId, eventType, livemode],
  );
  if (claimed.rows.length === 1) {
    return { kind: "claimed", claim: { app, eventId, attempt: claimed.rows[0].attempts } };
  }
  const existing = await db.query(
    "SELECT status FROM billing_events WHERE app = $1 AND event_id = $2",
    [app, eventId],
  );
  return { kind: existing.rows[0]?.status === "completed" ? "completed" : "busy" };
}

/**
 * @param {Database} db
 * @param {Claim} claim
 * @returns {Promise<boolean>} false when the claim has been taken over
 */
export async function completeEvent(db, claim) {
  const { rows } = await db.query(
    `UPDATE billing_events
     SET status = 'completed', completed_at = now(), lease_expires_at = NULL
     WHERE app = $1 AND event_id = $2 AND attempts = $3 AND status = 'processing'
     RETURNING event_id`,
    [claim.app, claim.eventId, claim.attempt],
  );
  return rows.length === 1;
}

/**
 * @param {Database} db
 * @param {Claim} claim
 * @param {unknown} error
 * @returns {Promise<boolean>} false when the claim has been taken over
 */
export async function failEvent(db, claim, error) {
  const message = error instanceof Error ? error.message : String(error);
  const { rows } = await db.query(
    `UPDATE billing_events
     SET status = 'failed', last_error = $4, lease_expires_at = NULL
     WHERE app = $1 AND event_id = $2 AND attempts = $3 AND status = 'processing'
     RETURNING event_id`,
    [claim.app, claim.eventId, claim.attempt, message.slice(0, 500)],
  );
  return rows.length === 1;
}
