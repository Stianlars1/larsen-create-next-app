// @ts-check

import Stripe from "stripe";
import { planCatalog } from "./catalog.js";
import { isEndpointReady, listEndpoints } from "./endpoint.js";

/**
 * Lists what stands between an app and its first payment, and who can do it.
 * It only reads.
 *
 * `by-hand` is for what no API can answer. It is never counted as done.
 *
 * @typedef {object} Check
 * @property {string} id
 * @property {"ok" | "missing" | "by-hand" | "unknown"} status
 * @property {"owner" | "agent"} who
 * @property {string} text
 */

/**
 * @param {object} options
 * @param {import("./config.js").AppConfig} options.config
 * @param {import("./stripe.js").Mode} options.mode
 * @param {import("./stripe.js").StripeClient} options.stripe
 * @param {import("./schema.js").Database} [options.db]
 * @returns {Promise<Check[]>}
 */
export async function runDoctor({ config, mode, stripe, db }) {
  const live = mode === "live";
  const flags = live ? ` --live --confirm ${config.app}` : "";
  /** @type {Check[]} */
  const checks = [];
  /**
   * @param {string} id
   * @param {Check["who"]} who
   * @param {() => Promise<{ ok: boolean, text: string }>} look
   */
  const check = async (id, who, look) => {
    try {
      const { ok, text } = await look();
      checks.push({ id, who, status: ok ? "ok" : "missing", text });
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripePermissionError)) throw error;
      checks.push({ id, who, status: "unknown", text: "The Stripe key may not read this." });
    }
  };
  /** @param {string} id @param {string} text */
  const byHand = (id, text) => checks.push({ id, who: "owner", status: "by-hand", text });

  await check("account", "owner", async () => {
    const account = await stripe.v1.accounts.retrieveCurrent();
    const name = account.settings?.dashboard?.display_name ?? account.id;
    const ready = !live || (account.charges_enabled && account.payouts_enabled);
    return {
      ok: ready,
      text: ready
        ? `${name} (${account.id})`
        : `Finish the activation of ${name}: Stripe does not allow both payments and payouts yet.`,
    };
  });

  const plan = planCatalog({ stripe, config });
  await check("catalog", "agent", async () => {
    const { changes } = await plan;
    return {
      ok: changes.length === 0,
      text:
        changes.length === 0
          ? "Products and prices match the file."
          : `${changes.length} changes are waiting. Run billing catalog apply${flags}.`,
    };
  });
  if (live) {
    await check("other-apps", "owner", async () => {
      const { otherApps } = await plan;
      return {
        ok: otherApps.length === 0,
        text:
          otherApps.length === 0
            ? "The account holds this app only."
            : `The account also holds ${otherApps.join(", ")}. Check that the key is the right one.`,
      };
    });
  }

  await check("webhook", "agent", async () => {
    const ready = (await listEndpoints(stripe)).find(isEndpointReady);
    return {
      ok: Boolean(ready),
      text: ready
        ? ready.url
        : `No enabled endpoint receives every event. Run billing webhook apply --url <address>${flags}.`,
    };
  });

  if (config.products.some(({ managed }) => managed)) {
    byHand(
      "managed-payments",
      "Switch on Managed Payments: https://dashboard.stripe.com/settings/managed-payments",
    );
  }
  byHand(
    "business-details",
    "Support e-mail, terms, and privacy addresses: https://dashboard.stripe.com/settings/public",
  );
  if (live) byHand("first-purchase", "Make one real purchase, see the access, and refund it.");

  checks.push(
    db
      ? await inspectDatabase(db, config.app)
      : {
          id: "database",
          who: "agent",
          status: "unknown",
          text: "Not visible from the command line. Call billing.doctor() inside the app.",
        },
  );
  return checks;
}

/**
 * @param {import("./schema.js").Database} db
 * @param {string} app
 * @returns {Promise<Check>}
 */
async function inspectDatabase(db, app) {
  const { rows: tables } = await db.query(
    "SELECT to_regclass('billing_events') IS NOT NULL AND to_regclass('billing_purchases') IS NOT NULL AS ready",
  );
  if (!tables[0].ready) {
    return {
      id: "database",
      who: "agent",
      status: "missing",
      text: "The tables are not there. Run ensureSchema(db), or put billing schema in a migration.",
    };
  }
  const { rows: failed } = await db.query(
    "SELECT event_id, last_error FROM billing_events WHERE app = $1 AND status = 'failed' ORDER BY received_at LIMIT 5",
    [app],
  );
  return {
    id: "database",
    who: "agent",
    status: failed.length === 0 ? "ok" : "missing",
    text:
      failed.length === 0
        ? "The tables are there, and no event has failed."
        : `Failed events: ${failed.map((row) => `${row.event_id} (${row.last_error})`).join(", ")}`,
  };
}
