// @ts-check

import { confirmCheckout, hasAccess } from "./access.js";
import { createCheckout } from "./checkout.js";
import { parseConfig } from "./config.js";
import { runDoctor } from "./doctor.js";
import { BillingError } from "./errors.js";
import { createStripeClient, readMode } from "./stripe.js";
import { handleWebhook } from "./webhook.js";

export { parseConfig } from "./config.js";
export { BillingError } from "./errors.js";
export { SCHEMA_STATEMENTS, ensureSchema } from "./schema.js";
export { WEBHOOK_EVENTS } from "./webhook.js";

/**
 * @typedef {import("./config.js").AppConfig} AppConfig
 * @typedef {import("./checkout.js").CheckoutOrder} CheckoutOrder
 * @typedef {import("./schema.js").Database} Database
 */

/**
 * Payment for one app. Reads BILLING_MODE, STRIPE_SECRET_KEY, and
 * STRIPE_WEBHOOK_SECRET.
 *
 * The file is checked at once. The environment is read on first use, because
 * Next.js loads route modules while it builds, and a build has no keys.
 *
 * @param {object} options
 * @param {unknown} options.config The content of the app's configuration file.
 * @param {Database} options.db
 * @param {Record<string, string | undefined>} [options.env]
 * @param {ConstructorParameters<typeof import("stripe").Stripe>[1]} [options.stripeOptions]
 */
export function createBilling({ config: input, db, env = process.env, stripeOptions }) {
  const config = parseConfig(input);
  /** @type {import("./purchases.js").Context | undefined} */
  let cached;
  const context = () => {
    if (!cached) {
      const mode = readMode(env);
      const stripe = createStripeClient(env.STRIPE_SECRET_KEY, mode, stripeOptions);
      cached = { config, db, mode, stripe };
    }
    return cached;
  };

  return {
    config,

    /** @param {CheckoutOrder} order */
    createCheckout: async (order) => createCheckout(context(), order),

    /** @param {{ sessionId: string, customerRef: string }} visit */
    confirmCheckout: async (visit) => confirmCheckout(context(), visit),

    /** @param {{ customerRef: string, product: string, item?: string }} question */
    hasAccess: async (question) => hasAccess({ config, db, mode: readMode(env) }, question),

    /** What is missing, and who can do it. The command line can not see the database. */
    doctor: async () => runDoctor(context()),

    /**
     * The webhook route: `export const POST = billing.handleWebhook`.
     *
     * @param {Request} request
     * @returns {Promise<Response>}
     */
    handleWebhook: async (request) => {
      try {
        const secret = env.STRIPE_WEBHOOK_SECRET;
        if (!secret?.startsWith("whsec_")) {
          throw new BillingError("invalid-key", "STRIPE_WEBHOOK_SECRET must start with whsec_.");
        }
        return await handleWebhook(context(), secret, request);
      } catch (error) {
        console.error(`[billing] webhook failed: ${error instanceof Error ? error.message : error}`);
        return Response.json({ received: false, outcome: "failed" }, { status: 500 });
      }
    },
  };
}
