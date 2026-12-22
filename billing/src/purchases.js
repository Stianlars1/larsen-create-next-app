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

/** The money of such a refund is back with the seller. */
const FAILED_REFUND = ["failed", "canceled"];

/**
 * A purchase that a second one would come on top of. A membership whose period
 * was refunded or disputed is still running, and is charged again.
 */
export const STANDING = `(status IN ('pending', 'active')
  OR (kind = 'subscription' AND status IN ('refunded', 'disputed')))`;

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

  // A rejection is written before Stripe is asked to undo anything, in the same
  // statement that makes the row. No other event can find the purchase without it.
  const status = !managed && country !== HOME_COUNTRY ? "rejected" : "pending";
  const { rows } = await context.db.query(
    `INSERT INTO billing_purchases AS p
       (id, app, product, price, item, customer_ref, kind, livemode, status, refund_owed)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text,
       CASE WHEN $9::text = 'rejected' THEN ARRAY[$1::text] ELSE '{}' END)
     ON CONFLICT (id) DO UPDATE SET
       ticket = p.ticket + 1,
       status = CASE WHEN $9::text = 'rejected' THEN 'rejected' ELSE p.status END,
       refund_owed = CASE WHEN $9::text = 'rejected' AND p.status <> 'rejected'
         THEN ARRAY[p.id] ELSE p.refund_owed END
     RETURNING id, kind, status, ticket, refund_settled`,
    [
      id,
      context.config.app,
      marks[MARK.product],
      marks[MARK.price],
      marks[MARK.item] ?? "",
      marks[MARK.customerRef],
      kind,
      context.mode === "live",
      status,
    ],
  );
  return readAndStore(context, rows[0]);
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
     RETURNING id, kind, status, ticket, refund_settled`,
    [id, context.config.app],
  );
  return rows.length === 0 ? "unknown-purchase" : readAndStore(context, rows[0]);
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
    if (invoiceId) return refreshPurchaseOfInvoice(context, invoiceId);
  }
  return "unknown-purchase";
}

/**
 * @param {Context} context
 * @param {string} invoiceId
 * @returns {Promise<Outcome>}
 */
export async function refreshPurchaseOfInvoice(context, invoiceId) {
  const { parent } = await context.stripe.v1.invoices.retrieve(invoiceId);
  const subscriptionId = idOf(parent?.subscription_details?.subscription);
  return subscriptionId ? refreshPurchase(context, subscriptionId) : "unknown-purchase";
}

/**
 * Whether a buyer has a purchase that stands in the way of another one, and
 * what it is worth. An active one is returned before any other.
 *
 * @param {Pick<Context, "config" | "db" | "mode">} context
 * @param {{ customerRef: string, product: string, item: string }} question
 * @returns {Promise<Status | null>}
 */
export async function findStandingPurchase({ config, db, mode }, { customerRef, product, item }) {
  const { rows } = await db.query(
    `SELECT status FROM billing_purchases
     WHERE app = $1 AND livemode = $2 AND customer_ref = $3 AND product = $4 AND item = $5
       AND ${STANDING}
     ORDER BY status = 'active' DESC
     LIMIT 1`,
    [config.app, mode === "live", customerRef, product, item],
  );
  return rows[0]?.status ?? null;
}

/** @param {Parameters<typeof findStandingPurchase>} question */
export const hasActivePurchase = async (...question) =>
  (await findStandingPurchase(...question)) === "active";

/**
 * @param {Context} context
 * @param {{ id: string, kind: Kind, status: Status, ticket: number, refund_settled: string[] }} purchase
 *   as it is stored
 * @returns {Promise<Status | "superseded">}
 */
async function readAndStore(context, { id, kind, status, ticket, refund_settled: settled }) {
  if (status !== "rejected") {
    return store(context, id, ticket, await readStatus(context, kind, id), []);
  }
  const owed = await undoSale(context, kind, id, settled);
  for (const payment of owed) {
    console.error(
      `[billing] the refund of ${payment} failed. The buyer must get the money another way.`,
    );
  }
  return store(context, id, ticket, "rejected", owed);
}

/**
 * A rejected purchase stays rejected, whatever happens to its refund. A
 * reading that began before the rejection is dropped.
 *
 * @param {Context} context
 * @param {string} id
 * @param {number} ticket
 * @param {Status} status
 * @param {string[]} owed payments the seller still has to give back
 * @returns {Promise<Status | "superseded">}
 */
async function store({ db }, id, ticket, status, owed) {
  const { rows } = await db.query(
    `UPDATE billing_purchases
     SET status = $3, refund_owed = $4::text[], applied_ticket = $2, updated_at = now()
     WHERE id = $1 AND applied_ticket < $2 AND (status <> 'rejected' OR $3 = 'rejected')
     RETURNING status`,
    [id, ticket, status, owed],
  );
  return rows[0]?.status ?? "superseded";
}

/**
 * A membership is worth what its last paid period is worth. An invoice that is
 * not paid yet says nothing: Stripe makes it about an hour before it charges.
 * A dispute counts for every period, because it often comes after the next one.
 *
 * @param {Context} context
 * @param {Kind} kind
 * @param {string} id
 * @returns {Promise<Status>}
 */
async function readStatus(context, kind, id) {
  if (kind === "payment") return readPayment(context, id);
  const subscription = await context.stripe.v1.subscriptions.retrieve(id);
  if (!RUNNING_SUBSCRIPTION.includes(subscription.status)) return "ended";
  const periods = await Promise.all(
    (await paidPeriods(context, id)).map((payments) =>
      Promise.all(payments.map((payment) => readPayment(context, payment))),
    ),
  );
  if (periods.length === 0) return "pending";
  if (periods.flat().includes("disputed")) return "disputed";
  return periods[0].includes("refunded") ? "refunded" : "active";
}

/** @param {Context} context @param {string} id @returns {Promise<Status>} */
async function readPayment({ stripe }, id) {
  const intent = await stripe.v1.paymentIntents.retrieve(id, { expand: ["latest_charge"] });
  const charge = intent.latest_charge;
  if (intent.status !== "succeeded" || !charge || typeof charge === "string") return "pending";
  if (charge.disputed) {
    const disputes = await stripe.v1.disputes.list({ payment_intent: id, limit: 100 });
    if (disputes.data.some(({ status }) => !HARMLESS_DISPUTE.includes(status))) return "disputed";
  }
  if (charge.refunded && (await isRefundKept(stripe, id, charge.amount))) return "refunded";
  return "active";
}

/**
 * Stripe does not say whether a charge still counts as refunded after the
 * refund has failed, so the refunds are asked.
 *
 * @param {StripeClient} stripe
 * @param {string} payment
 * @param {number} amount
 */
async function isRefundKept(stripe, payment, amount) {
  const { data } = await stripe.v1.refunds.list({ payment_intent: payment, limit: 100 });
  const kept = data.filter(({ status }) => !FAILED_REFUND.includes(status ?? ""));
  if (kept.length === data.length) return true;
  return kept.reduce((sum, refund) => sum + refund.amount, 0) >= amount;
}

/**
 * The payments of every paid invoice, the newest invoice first. An invoice of
 * zero is paid too, and has no payment.
 *
 * @param {Context} context
 * @param {string} subscription
 * @returns {Promise<string[][]>}
 */
async function paidPeriods({ stripe }, subscription) {
  const periods = [];
  for await (const { payments } of stripe.v1.invoices.list({
    subscription,
    status: "paid",
    limit: 100,
    expand: ["data.payments"],
  })) {
    periods.push(
      (payments?.data ?? [])
        .filter(({ status }) => status === "paid")
        .flatMap(({ payment }) => idOf(payment.payment_intent) ?? []),
    );
  }
  return periods;
}

/**
 * Undoes a sale that should not have happened. Every step can be repeated, and
 * every later event about the purchase does repeat it. Only a refund that has
 * failed is left to a person: Stripe then asks the seller to pay another way,
 * and a new attempt could pay the buyer twice. For the same reason a payment
 * the seller has settled another way is never touched again.
 *
 * @param {Context} context
 * @param {Kind} kind
 * @param {string} id
 * @param {string[]} settled
 * @returns {Promise<string[]>} the payments the seller still has to give back
 */
async function undoSale(context, kind, id, settled) {
  const { stripe } = context;
  if (kind === "subscription") await cancelSubscription(stripe, id);
  const payments = kind === "subscription" ? (await paidPeriods(context, id)).flat() : [id];
  const owed = [];
  for (const payment of payments) {
    if (settled.includes(payment)) continue;
    // Refunded already, or taken back by the bank in a dispute.
    if ((await readPayment(context, payment)) !== "active") continue;
    const { data } = await stripe.v1.refunds.list({ payment_intent: payment, limit: 100 });
    if (data.some(({ status }) => FAILED_REFUND.includes(status ?? ""))) {
      owed.push(payment);
      continue;
    }
    try {
      const { status } = await stripe.v1.refunds.create({
        payment_intent: payment,
        metadata: { [MARK.app]: context.config.app, billing_reason: "country-not-supported" },
      });
      if (FAILED_REFUND.includes(status ?? "")) owed.push(payment);
    } catch (error) {
      if (!isStripeError(error, "charge_already_refunded")) throw error;
    }
  }
  return owed;
}

/**
 * The thank-you page and the webhook can get here at the same moment. The one
 * that comes last is refused, and that is fine as long as it is canceled.
 *
 * @param {StripeClient} stripe
 * @param {string} id
 */
async function cancelSubscription(stripe, id) {
  const isCanceled = async () =>
    (await stripe.v1.subscriptions.retrieve(id)).status === "canceled";
  if (await isCanceled()) return;
  try {
    await stripe.v1.subscriptions.cancel(id);
  } catch (error) {
    if (!(await isCanceled())) throw error;
  }
}
