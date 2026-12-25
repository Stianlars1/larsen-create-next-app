// @ts-check

import { resolvePrice } from "./catalog.js";
import { HOME_COUNTRY, findPrice } from "./config.js";
import { BillingError } from "./errors.js";
import { findStandingPurchase } from "./purchases.js";
import { MARK } from "./stripe.js";

/**
 * @typedef {import("stripe").Stripe.Checkout.SessionCreateParams} SessionCreateParams
 *
 * @typedef {object} CheckoutOrder
 * @property {string} product Product key from the file.
 * @property {string} price Price key from the file.
 * @property {string} customerRef Who gets the access: the signed-in user's id,
 *   or a random id the app keeps in a cookie. Never an e-mail address, and
 *   never something the buyer can choose.
 * @property {string} [item] The app's own id for the thing this purchase
 *   unlocks. Required for a product with `perItem`, and refused for others.
 * @property {string} successUrl Stripe adds `session_id` to it.
 * @property {string} cancelUrl
 * @property {string} [country] Where the buyer lives, as two capital letters.
 *   Required for products that are not sold through Managed Payments.
 * @property {string} [email] Fills in the e-mail field.
 */

/** Stripe's limit for metadata is 500, for a client reference 200. */
const REFERENCE = /^[A-Za-z0-9_-]{1,200}$/;

/** @param {unknown} value */
export function assertCustomerRef(value) {
  if (typeof value !== "string" || !REFERENCE.test(value)) {
    throw new BillingError(
      "invalid-customer-ref",
      "customerRef must be 1 to 200 letters, digits, underscores, or hyphens.",
    );
  }
}

/**
 * Which thing a purchase or a question is about. A forgotten item is an error
 * and not a "no", because the buyer has paid and the app asks the wrong way.
 *
 * @param {import("./config.js").ProductDefinition} product
 * @param {unknown} item
 * @returns {string} empty when the purchase covers the whole product
 */
export function readItem(product, item) {
  if (!product.perItem && item === undefined) return "";
  if (product.perItem && typeof item === "string" && REFERENCE.test(item)) return item;
  throw new BillingError(
    "invalid-item",
    product.perItem
      ? `${product.key} is sold per item. item must be 1 to 200 letters, digits, underscores, or hyphens.`
      : `${product.key} is not sold per item. Leave item out, or set perItem in the file.`,
  );
}

/**
 * Opens Stripe Checkout for one product.
 *
 * @param {import("./purchases.js").Context} context
 * @param {CheckoutOrder} order
 * @returns {Promise<{ url: string, sessionId: string }>}
 */
export async function createCheckout(context, order) {
  const { config, stripe } = context;
  const { product, price } = findPrice(config, order.product, order.price);
  assertCustomerRef(order.customerRef);
  const item = readItem(product, order.item);
  const successUrl = returnUrl(order.successUrl, { withSessionId: true });
  const cancelUrl = returnUrl(order.cancelUrl);
  if (!product.managed) assertSoldHere(order.country);
  const standing = await findStandingPurchase(context, {
    customerRef: order.customerRef,
    product: product.key,
    item,
  });
  if (standing === "active") {
    throw new BillingError("already-has-access", `This buyer already has ${product.key}.`);
  }
  if (standing) {
    throw new BillingError(
      "still-running",
      `This buyer has a purchase of ${product.key} that is ${standing}. A second one would charge twice.`,
    );
  }

  // Stripe does not copy metadata from the session to what the buyer pays, so
  // the payment or the subscription gets its own.
  const metadata = {
    [MARK.app]: config.app,
    [MARK.product]: product.key,
    [MARK.price]: price.key,
    [MARK.customerRef]: order.customerRef,
    ...(item ? { [MARK.item]: item } : {}),
  };
  /** @type {SessionCreateParams} */
  const params = {
    line_items: [{ price: await resolvePrice(stripe, config, product, price), quantity: 1 }],
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata,
    branding_settings: {
      display_name: config.name,
      button_color: config.hex,
      ...(config.logo ? { logo: { type: "url", url: config.logo } } : {}),
    },
    ...(order.email ? { customer_email: order.email } : {}),
    ...(price.interval
      ? { mode: "subscription", subscription_data: { metadata } }
      : { mode: "payment", payment_intent_data: { metadata } }),
    // Managed Payments decides tax, address, and payment methods itself and
    // refuses parameters about them.
    ...(product.managed
      ? { managed_payments: { enabled: true } }
      : { billing_address_collection: "required" }),
  };
  const session = await stripe.v1.checkout.sessions.create(params);
  if (!session.url) throw new BillingError("unexpected-session", `${session.id} has no address.`);
  return { url: session.url, sessionId: session.id };
}

/**
 * Checkout has no setting for which countries may buy a digital product. The
 * app asks before it opens, and the address the buyer enters is checked again
 * when the purchase is recorded.
 *
 * @param {string | undefined} country
 */
function assertSoldHere(country) {
  if (!country || !/^[A-Z]{2}$/.test(country)) {
    throw new BillingError(
      "country-required",
      "country must be two capital letters for a product without Managed Payments.",
    );
  }
  if (country !== HOME_COUNTRY) {
    throw new BillingError("country-not-supported", `This product is not sold in ${country}.`);
  }
}

/** @param {string} value @param {{ withSessionId?: boolean }} [options] */
function returnUrl(value, { withSessionId = false } = {}) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.hostname === "localhost" || url?.hostname === "127.0.0.1";
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local))) {
    throw new BillingError("invalid-url", "Return addresses must be complete https addresses.");
  }
  if (!withSessionId) return url.href;
  // Stripe replaces the placeholder only when its braces are not encoded.
  url.searchParams.set("session_id", "CHECKOUT_SESSION_ID");
  return url.href.replace("session_id=CHECKOUT_SESSION_ID", "session_id={CHECKOUT_SESSION_ID}");
}
