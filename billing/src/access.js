// @ts-check

import { assertCustomerRef } from "./checkout.js";
import { findProduct } from "./config.js";
import { hasActivePurchase, recordCheckout } from "./purchases.js";
import { MARK, isStripeError } from "./stripe.js";

/**
 * Has this buyer paid for this product, and not got the money back?
 *
 * @param {Pick<import("./purchases.js").Context, "config" | "db" | "mode">} context
 * @param {{ customerRef: string, product: string }} question
 */
export async function hasAccess(context, { customerRef, product }) {
  assertCustomerRef(customerRef);
  return hasActivePurchase(context, { customerRef, product: findProduct(context.config, product).key });
}

/**
 * Gives access on the thank-you page, where the buyer often arrives before the
 * webhook does. The session id stands in the address bar, so it is not enough
 * by itself: the visitor must also be the one who opened the checkout.
 *
 * @param {import("./purchases.js").Context} context
 * @param {{ sessionId: string, customerRef: string }} visit
 * @returns {Promise<{ access: boolean, outcome: string }>}
 */
export async function confirmCheckout(context, { sessionId, customerRef }) {
  assertCustomerRef(customerRef);
  if (!new RegExp(`^cs_${context.mode}_[A-Za-z0-9_]+$`).test(sessionId ?? "")) {
    return { access: false, outcome: "not-found" };
  }
  let session;
  try {
    session = await context.stripe.v1.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    if (isStripeError(error, "resource_missing")) return { access: false, outcome: "not-found" };
    throw error;
  }
  if (session.metadata?.[MARK.customerRef] !== customerRef) {
    return { access: false, outcome: "other-buyer" };
  }
  const outcome = await recordCheckout(context, session);
  const product = session.metadata[MARK.product];
  return { access: await hasActivePurchase(context, { customerRef, product }), outcome };
}
