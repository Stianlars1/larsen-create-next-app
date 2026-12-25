// @ts-check

import Stripe from "stripe";
import { BillingError } from "./errors.js";

/** @typedef {"test" | "live"} Mode */
/** @typedef {import("stripe").Stripe} StripeClient */

/** `rkcs_` is what `stripe sandbox create` hands out. */
const SECRET_KEY = /^(?:sk|rk|rkcs)_(test|live)_./;

/**
 * Which money this deployment handles. It has its own variable because
 * NODE_ENV is "production" in a Vercel preview too, and it has no default
 * because both guesses are expensive.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Mode}
 */
export function readMode(env) {
  const mode = env.BILLING_MODE;
  if (mode !== "test" && mode !== "live") {
    throw new BillingError("invalid-mode", "BILLING_MODE must be set to test or live.");
  }
  return mode;
}

/**
 * @param {string | undefined} secretKey
 * @param {Mode} mode
 * @param {ConstructorParameters<typeof Stripe>[1]} [options]
 */
export function createStripeClient(secretKey, mode, options) {
  const keyMode = SECRET_KEY.exec(secretKey ?? "")?.[1];
  if (!secretKey || keyMode !== mode) {
    throw new BillingError(
      "invalid-key",
      keyMode
        ? `STRIPE_SECRET_KEY is a ${keyMode} key, and this is ${mode}.`
        : `STRIPE_SECRET_KEY must be a secret or restricted ${mode} key.`,
    );
  }
  return new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 20_000, ...options });
}

/**
 * Stripe returns an id or the object itself, depending on what was expanded.
 *
 * @param {string | { id: string } | null | undefined} reference
 * @returns {string | null}
 */
export const idOf = (reference) =>
  typeof reference === "string" ? reference : (reference?.id ?? null);

/** @param {unknown} error @param {string} code */
export const isStripeError = (error, code) =>
  error instanceof Stripe.errors.StripeError && error.code === code;

/** The marks that tie a Stripe object to an app, a product, an item, and a buyer. */
export const MARK = Object.freeze({
  app: "billing_app",
  product: "billing_product",
  price: "billing_price",
  item: "billing_item",
  customerRef: "billing_ref",
});
