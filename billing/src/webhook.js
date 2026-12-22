// @ts-check

import { claimEvent, completeEvent, failEvent } from "./claims.js";
import {
  recordCheckout,
  refreshPurchase,
  refreshPurchaseOfInvoice,
  refreshPurchaseOfPayment,
} from "./purchases.js";
import { idOf } from "./stripe.js";

/**
 * @typedef {import("./purchases.js").Context} Context
 * @typedef {import("./purchases.js").Outcome} Outcome
 * @typedef {(context: Context, object: any) => Promise<Outcome>} Handler
 */

/** @type {Handler} */
const checkout = async (context, { id }) =>
  recordCheckout(context, await context.stripe.v1.checkout.sessions.retrieve(id));

/** @type {Handler} */
const payment = async (context, { payment_intent }) => {
  const id = idOf(payment_intent);
  return id ? refreshPurchaseOfPayment(context, id) : "unknown-purchase";
};

/** @type {Handler} */
const subscription = (context, { id }) => refreshPurchase(context, id);

/** @type {Handler} */
const invoice = (context, { id }) => refreshPurchaseOfInvoice(context, id);

/** Only the id is taken from an event. Everything else is read from Stripe. */
const HANDLERS = Object.freeze({
  "checkout.session.completed": checkout,
  "checkout.session.async_payment_succeeded": checkout,
  "charge.refunded": payment,
  "refund.failed": payment,
  "refund.updated": payment, // canceled, for one
  "charge.dispute.created": payment,
  "charge.dispute.updated": payment, // an inquiry became a dispute, for one
  "charge.dispute.funds_withdrawn": payment,
  "charge.dispute.funds_reinstated": payment,
  "charge.dispute.closed": payment,
  "invoice.paid": invoice,
  "customer.subscription.updated": subscription,
  "customer.subscription.deleted": subscription,
});

/** The events a webhook endpoint has to be set up with. */
export const WEBHOOK_EVENTS = Object.freeze(
  /** @type {(keyof typeof HANDLERS)[]} */ (Object.keys(HANDLERS)),
);

/** @param {number} status @param {string} outcome */
const reply = (status, outcome) => Response.json({ received: status < 400, outcome }, { status });

/**
 * Answers one webhook delivery. Stripe tries again after anything but a 2xx.
 *
 * @param {Context} context
 * @param {string} webhookSecret
 * @param {Request} request
 * @returns {Promise<Response>}
 */
export async function handleWebhook(context, webhookSecret, request) {
  const { config, db, mode, stripe } = context;
  const signature = request.headers.get("stripe-signature");
  if (!signature) return reply(400, "invalid-signature");
  const body = await request.text();
  /** @type {import("stripe").Stripe.Event} */
  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);
  } catch {
    return reply(400, "invalid-signature");
  }
  // Refused rather than ignored: the endpoint has the wrong secret for this
  // deployment, and a failed delivery is what makes that visible at Stripe.
  if (event.livemode !== (mode === "live")) return reply(400, "mode-mismatch");

  const handler = /** @type {Record<string, Handler | undefined>} */ (HANDLERS)[event.type];
  if (!handler) return reply(200, "ignored");

  const result = await claimEvent(db, {
    app: config.app,
    eventId: event.id,
    eventType: event.type,
    livemode: event.livemode,
  });
  if (result.kind === "completed") return reply(200, "duplicate");
  if (result.kind === "busy") return reply(503, "busy");

  try {
    const outcome = await handler(context, event.data.object);
    return (await completeEvent(db, result.claim)) ? reply(200, outcome) : reply(503, "busy");
  } catch (error) {
    console.error(
      `[billing] ${event.type} ${event.id} failed: ${error instanceof Error ? error.message : error}`,
    );
    await failEvent(db, result.claim, error);
    return reply(500, "failed");
  }
}
