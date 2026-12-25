// @ts-check

/**
 * Anything with node-postgres' `query`: a pg Pool or Client, the Neon Pool, or
 * PGlite. Every statement stands alone, so no transaction is needed and
 * drivers that speak HTTP work too.
 *
 * @typedef {object} Database
 * @property {(text: string, values?: any[]) => Promise<{ rows: any[] }>} query
 */

/**
 * Safe to run again. Copy it into a migration when the app has its own tool for that.
 *
 * `refund_owed` holds what a buyer who was turned away has not got back: the
 * payments, or the id of a membership that is not undone yet. The owner adds a
 * payment to `refund_settled` after paying the buyer another way.
 */
export const SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS billing_events (
  app text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  livemode boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 1,
  lease_expires_at timestamptz,
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (app, event_id)
)`,
  `CREATE TABLE IF NOT EXISTS billing_purchases (
  id text PRIMARY KEY,
  app text NOT NULL,
  product text NOT NULL,
  price text NOT NULL,
  item text NOT NULL DEFAULT '',
  customer_ref text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('payment', 'subscription')),
  livemode boolean NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'refunded', 'disputed', 'ended', 'rejected')),
  refund_owed text[] NOT NULL DEFAULT '{}',
  refund_settled text[] NOT NULL DEFAULT '{}',
  refund_due boolean NOT NULL GENERATED ALWAYS AS (NOT (refund_owed <@ refund_settled)) STORED,
  ticket integer NOT NULL DEFAULT 1,
  applied_ticket integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS billing_purchases_access
  ON billing_purchases (app, livemode, customer_ref, product, item)`,
]);

/** @param {Database} db */
export async function ensureSchema(db) {
  for (const statement of SCHEMA_STATEMENTS) await db.query(statement);
}
