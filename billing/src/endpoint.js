// @ts-check

import { spawn } from "node:child_process";
import Stripe from "stripe";
import { assertLiveConfirmed } from "./catalog.js";
import { BillingError } from "./errors.js";
import { MARK } from "./stripe.js";
import { WEBHOOK_EVENTS } from "./webhook.js";

/**
 * Sets up the webhook endpoint. Stripe shows its signing secret once, in the
 * answer that creates it. The secret goes from there into Vercel's standard
 * input: it is never printed, and never part of a command line.
 *
 * @typedef {import("stripe").Stripe.WebhookEndpoint} WebhookEndpoint
 * @typedef {import("./config.js").AppConfig} AppConfig
 * @typedef {"production" | "preview"} VercelEnvironment
 */

export const SECRET_NAME = "STRIPE_WEBHOOK_SECRET";

/**
 * @param {import("./stripe.js").StripeClient} stripe
 * @returns {Promise<WebhookEndpoint[]>}
 */
export async function listEndpoints(stripe) {
  const endpoints = [];
  for await (const endpoint of stripe.v1.webhookEndpoints.list({ limit: 100 })) {
    endpoints.push(endpoint);
  }
  return endpoints;
}

/** @param {WebhookEndpoint} endpoint @param {AppConfig} config */
export function isEndpointReady({ enabled_events: events, metadata, status }, config) {
  return (
    status === "enabled" &&
    metadata[MARK.app] === config.app &&
    (events.includes("*") || WEBHOOK_EVENTS.every((event) => events.includes(event)))
  );
}

/**
 * `others` are the app's enabled endpoints on other addresses. Each has its own
 * secret, and one Vercel environment holds only one.
 *
 * @param {{ stripe: import("./stripe.js").StripeClient, config: AppConfig, url: string }} options
 * @returns {Promise<{ action: "create" | "repair" | "none", existing?: WebhookEndpoint, others: string[] }>}
 */
export async function planEndpoint({ stripe, config, url }) {
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") {
    throw new BillingError("invalid-url", "--url must be the complete https address of the webhook.");
  }
  const endpoints = await listEndpoints(stripe);
  const others = endpoints
    .filter(({ metadata, status }) => status === "enabled" && metadata[MARK.app] === config.app)
    .flatMap((endpoint) => (endpoint.url === url ? [] : endpoint.url));
  const existing = endpoints.find((endpoint) => endpoint.url === url);
  if (!existing) return { action: "create", others };
  const owner = existing.metadata[MARK.app];
  if (owner && owner !== config.app) {
    throw new BillingError("other-app-endpoint", `${url} belongs to ${owner}, not ${config.app}.`);
  }
  return { action: isEndpointReady(existing, config) ? "none" : "repair", existing, others };
}

/**
 * @param {object} options
 * @param {import("./stripe.js").StripeClient} options.stripe
 * @param {AppConfig} options.config
 * @param {import("./stripe.js").Mode} options.mode
 * @param {string} options.url
 * @param {string} [options.confirm]
 * @param {ReturnType<typeof vercelSecrets>} options.secrets
 */
export async function applyEndpoint({ stripe, config, mode, url, confirm, secrets }) {
  assertLiveConfirmed({ config, mode, confirm });
  const plan = await planEndpoint({ stripe, config, url });
  if (plan.action === "repair" && plan.existing) {
    await stripe.v1.webhookEndpoints.update(plan.existing.id, {
      enabled_events: [...WEBHOOK_EVENTS],
      disabled: false,
      metadata: { [MARK.app]: config.app },
    });
  }
  if (plan.action === "create") {
    await secrets.assertReachable();
    const endpoint = await stripe.v1.webhookEndpoints.create({
      url,
      enabled_events: [...WEBHOOK_EVENTS],
      api_version: Stripe.API_VERSION,
      metadata: { [MARK.app]: config.app },
    });
    try {
      await secrets.store(endpoint.secret ?? "");
    } catch (error) {
      // Without its secret the endpoint is useless, and it can not be read again.
      await stripe.v1.webhookEndpoints.del(endpoint.id);
      throw error;
    }
  }
  return plan;
}

/**
 * @param {{ environment: VercelEnvironment, cwd: string, env: Record<string, string | undefined> }} options
 */
export function vercelSecrets({ environment, cwd, env }) {
  /** @param {string[]} args @param {string} [input] @returns {Promise<boolean>} */
  const vercel = (args, input = "") =>
    new Promise((resolve) => {
      // Output is dropped on purpose. It could repeat the secret.
      const child = spawn("vercel", args, { cwd, env, stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
      child.stdin.on("error", () => {}); // it may exit without reading
      child.stdin.end(input);
    });

  return {
    async assertReachable() {
      if (!(await vercel(["env", "ls", environment]))) {
        throw new BillingError(
          "vercel-unreachable",
          "The Vercel project can not be reached from this folder. Run vercel login and vercel link.",
        );
      }
    },
    /** @param {string} secret */
    async store(secret) {
      const args = ["env", "add", SECRET_NAME, environment, "--sensitive", "--force", "--yes"];
      if (!secret || !(await vercel(args, secret))) {
        throw new BillingError(
          "vercel-refused",
          `Vercel did not take ${SECRET_NAME}. The endpoint was removed again, so nothing is half done.`,
        );
      }
    },
  };
}
