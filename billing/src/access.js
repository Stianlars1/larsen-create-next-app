// @ts-check

import { assertCustomerRef, readItem } from "./checkout.js";
import { findProduct } from "./config.js";
import { hasActivePurchase, recordCheckout } from "./purchases.js";
import { MARK, isStripeError } from "./stripe.js";

/**
 * Has this buyer paid for this product, or this item of it, and not got the
 * money back?
 *
 * @param {Pick<import("./purchases.js").Context, "config" | "db" | "mode">} context
 * @param {{ customerRef: string, product: string, item?: string }} question
 */
export async function hasAccess(context, { customerRef, product: key, item }) {
  assertCustomerRef(customerRef);
  const product = findProduct(context.config, key);
  return hasActivePurchase(context, { customerRef, product: key, item: readItem(product, item) });
}

/**
 * Gives access on the thank-you page, where the buyer often arrives before the
 * webhook does. The session id stands in the address bar, so it is not enough
 * by itself: the visitor must also be the one who opened the checkout.
 *
 * `access` is about the product and the item of that session. For a product
 * sold per item, unlock the `item` in the answer, never one from the address.
 *
 * @param {import("./purchases.js").Context} context
 * @param {{ sessionId: string, customerRef: string }} visit
 * @returns {Promise<{ access: boolean, outcome: string, item?: string }>}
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
  const { [MARK.product]: product, [MARK.item]: item = "" } = session.metadata;
  const access = await hasActivePurchase(context, { customerRef, product, item });
  return { access, outcome, ...(item ? { item } : {}) };
}
