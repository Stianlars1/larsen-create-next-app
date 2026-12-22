// @ts-check

import { HOME_COUNTRY } from "./config.js";
import { BillingError } from "./errors.js";
import { MARK, idOf, isStripeError } from "./stripe.js";

/**
 * What each purchase is worth right now.
 *
 * Events only say that something happened. The state is always read from
 * Stripe, so it does not matter in which order events arrive, or whether one
 * is lost before a later one.
 *
 * Two readings of the same purchase can overlap. Each takes a ticket before it
 * asks Stripe, and a reading is only stored when no later ticket has been
 * stored already. Every change at Stripe is followed by an event, and that
 * event takes its ticket after the change, so the highest ticket has always
 * seen the last change.
 *
 * @typedef {import("./config.js").AppConfig} AppConfig
 * @typedef {import("./schema.js").Database} Database
 * @typedef {import("./stripe.js").StripeClient} StripeClient
 * @typedef {import("./stripe.js").Mode} Mode
 * @typedef {{ config: AppConfig, db: Database, stripe: StripeClient, mode: Mode }} Context
 * @typedef {"payment" | "subscription"} Kind
 * @typedef {"pending" | "active" | "refunded" | "disputed" | "ended" | "rejected"} Status
 * @typedef {Status | "superseded" | "other-app" | "not-paid" | "unknown-purchase"} Outcome
 * @typedef {import("stripe").Stripe.Checkout.Session} Session
 */

/** The bank has not taken the money, or has given it back to the seller. */
const HARMLESS_DISPUTE = [
  "won",
  "warning_needs_response",
  "warning_under_review",
  "warning_closed",
];

/** Stripe is still trying to collect while a subscription is past due. */
const RUNNING_SUBSCRIPTION = ["active", "trialing", "past_due"];

/**
 * Records a checkout that a buyer has completed. This is the only place a
 * purchase comes into being.
 *
 * @param {Context} context
 * @param {Session} session read from Stripe, not from an event
 * @returns {Promise<Outcome>}
 */
export async function recordCheckout(context, session) {
  const marks = session.metadata ?? {};
  if (marks[MARK.app] !== context.config.app) return "other-app";
  if (session.payment_status !== "paid") return "not-paid";

  const kind = session.mode === "subscription" ? "subscription" : "payment";
  const id = idOf(kind === "subscription" ? session.subscription : session.payment_intent);
  if (!id) throw new BillingError("unexpected-session", `${session.id} is paid without a ${kind}.`);

  const managed = session.managed_payments?.enabled === true;
  const country = session.customer_details?.address?.country;
  if (!managed && !country) {
    throw new BillingError("country-missing", `${session.id} is paid without a billing country.`);
  }

  const { rows } = await context.db.query(
    `INSERT INTO billing_purchases AS p (id, app, product, price, customer_ref, kind, livemode)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE SET ticket = p.ticket + 1
     RETURNING ticket`,
    [
      id,
      context.config.app,
      marks[MARK.product],
      marks[MARK.price],
      marks[MARK.customerRef],
      kind,
      context.mode === "live",
    ],
  );
  const { ticket } = rows[0];

  if (!managed && country !== HOME_COUNTRY) {
    await returnMoney(context, kind, id);
    return store(context, id, ticket, "rejected");
  }
  return store(context, id, ticket, await readStatus(context, kind, id));
}

/**
 * Reads a known purchase again. A purchase that is not known yet is left
 * alone: its checkout event will read the same state when it comes.
 *
 * @param {Context} context
 * @param {string} id
 * @returns {Promise<Outcome>}
 */
export async function refreshPurchase(context, id) {
  const { rows } = await context.db.query(
    `UPDATE billing_purchases SET ticket = ticket + 1
     WHERE id = $1 AND app = $2
     RETURNING ticket, kind`,
    [id, context.config.app],
  );
  if (rows.length === 0) return "unknown-purchase";
  const { ticket, kind } = rows[0];
  return store(context, id, ticket, await readStatus(context, kind, id));
}

/**
 * Reads the purchase a payment belongs to: the payment itself, or the
 * subscription whose invoice it paid.
 *
 * @param {Context} context
 * @param {string} paymentIntentId
 * @returns {Promise<Outcome>}
 */
export async function refreshPurchaseOfPayment(context, paymentIntentId) {
  const outcome = await refreshPurchase(context, paymentIntentId);
  if (outcome !== "unknown-purchase") return outcome;

  const { data } = await context.stripe.v1.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: paymentIntentId },
  });
  for (const { invoice } of data) {
    const invoiceId = idOf(invoice);
    if (!invoiceId) continue;
    const { parent } = await context.stripe.v1.invoices.retrieve(invoiceId);
    const subscriptionId = idOf(parent?.subscription_details?.subscription);
    if (subscriptionId) return refreshPurchase(context, subscriptionId);
  }
  return "unknown-purchase";
}

/**
 * @param {Pick<Context, "config" | "db" | "mode">} context
 * @param {{ customerRef: string, product: string }} question
 */
export async function hasActivePurchase({ config, db, mode }, { customerRef, product }) {
  const { rows } = await db.query(
    `SELECT 1 FROM billing_purchases
     WHERE app = $1 AND livemode = $2 AND customer_ref = $3 AND product = $4 AND status = 'active'
     LIMIT 1`,
    [config.app, mode === "live", customerRef, product],
  );
  return rows.length === 1;
}

/**
 * A rejected purchase stays rejected, whatever happens to its refund.
 *
 * @param {Context} context
 * @param {string} id
 * @param {number} ticket
 * @param {Status} status
 * @returns {Promise<Status | "superseded">}
 */
async function store({ db }, id, ticket, status) {
  const { rows } = await db.query(
    `UPDATE billing_purchases
     SET status = CASE WHEN status = 'rejected' THEN status ELSE $3 END,
         applied_ticket = $2,
         updated_at = now()
     WHERE id = $1 AND applied_ticket < $2
     RETURNING status`,
    [id, ticket, status],
  );
  return rows[0]?.status ?? "superseded";
}

/** @param {Context} context @param {Kind} kind @param {string} id @returns {Promise<Status>} */
async function readStatus(context, kind, id) {
  if (kind === "payment") return readPayment(context, id);
  const subscription = await context.stripe.v1.subscriptions.retrieve(id);
  if (!RUNNING_SUBSCRIPTION.includes(subscription.status)) return "ended";
  for (const paymentIntentId of await paymentsOfInvoice(context, idOf(subscription.latest_invoice))) {
    const status = await readPayment(context, paymentIntentId);
    if (status === "refunded" || status === "disputed") return status;
  }
  return "active";
}

/** @param {Context} context @param {string} id @returns {Promise<Status>} */
async function readPayment({ stripe }, id) {
  const intent = await stripe.v1.paymentIntents.retrieve(id, { expand: ["latest_charge"] });
  const charge = intent.latest_charge;
  if (intent.status !== "succeeded" || !charge || typeof charge === "string") return "pending";
  if (charge.refunded) return "refunded";
  if (charge.disputed) {
    const disputes = await stripe.v1.disputes.list({ payment_intent: id, limit: 100 });
    if (disputes.data.some(({ status }) => !HARMLESS_DISPUTE.includes(status))) return "disputed";
  }
  return "active";
}

/** @param {Context} context @param {string | null} invoice @returns {Promise<string[]>} */
async function paymentsOfInvoice({ stripe }, invoice) {
  if (!invoice) return [];
  const { data } = await stripe.v1.invoicePayments.list({ invoice, status: "paid", limit: 100 });
  return data.flatMap(({ payment }) => idOf(payment.payment_intent) ?? []);
}

/**
 * Undoes a sale that should not have happened. Every step can be repeated: a
 * delivery that failed half way starts again from the top.
 *
 * @param {Context} context
 * @param {Kind} kind
 * @param {string} id
 */
async function returnMoney(context, kind, id) {
  const { stripe } = context;
  /** @type {string[]} */
  let payments = [id];
  if (kind === "subscription") {
    const subscription = await stripe.v1.subscriptions.retrieve(id);
    if (subscription.status !== "canceled") await stripe.v1.subscriptions.cancel(id);
    payments = await paymentsOfInvoice(context, idOf(subscription.latest_invoice));
  }
  for (const payment of payments) {
    try {
      await stripe.v1.refunds.create({
        payment_intent: payment,
        metadata: { [MARK.app]: context.config.app, billing_reason: "country-not-supported" },
      });
    } catch (error) {
      if (!isStripeError(error, "charge_already_refunded")) throw error;
    }
  }
}
