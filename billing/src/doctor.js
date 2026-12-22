// @ts-check

import Stripe from "stripe";
import { planCatalog } from "./catalog.js";
import { isEndpointReady, listEndpoints } from "./endpoint.js";
import { STANDING } from "./purchases.js";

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
    const { changes, extras } = await plan;
    return {
      ok: changes.length === 0,
      text:
        changes.length === 0
          ? extras.length === 0
            ? "Products and prices match the file."
            : `Everything in the file is at Stripe, which also has ${extras.join(", ")}.`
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
    const ready = (await listEndpoints(stripe)).find((endpoint) =>
      isEndpointReady(endpoint, config),
    );
    return {
      ok: Boolean(ready),
      text: ready
        ? ready.url
        : `No enabled endpoint marked ${config.app} receives every event. Run billing webhook apply --url <address>${flags}.`,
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
  if (config.products.some(({ prices }) => prices.some(({ interval }) => interval))) {
    byHand(
      "late-payments",
      "Let Stripe cancel a membership, or mark it unpaid, when the last retry has failed. One that stays past due keeps its access: https://dashboard.stripe.com/settings/billing/subscriptions",
    );
  }
  if (live) byHand("first-purchase", "Make one real purchase, see the access, and refund it.");

  checks.push(
    ...(db
      ? await inspectDatabase(db, config.app, live)
      : /** @type {Check[]} */ ([
          { id: "database", who: "agent", status: "unknown", text: NOT_VISIBLE },
          { id: "purchases", who: "owner", status: "unknown", text: NOT_VISIBLE },
          { id: "webhook-secret", who: "agent", status: "unknown", text: NOT_VISIBLE },
        ])),
  );
  return checks;
}

const NOT_VISIBLE = "Not visible from the command line. Call billing.doctor() inside the app.";

/**
 * @param {import("./schema.js").Database} db
 * @param {string} app
 * @param {boolean} live
 * @returns {Promise<Check[]>}
 */
async function inspectDatabase(db, app, live) {
  const { rows: tables } = await db.query(
    "SELECT to_regclass('billing_events') IS NOT NULL AND to_regclass('billing_purchases') IS NOT NULL AS ready",
  );
  if (!tables[0].ready) {
    return [
      {
        id: "database",
        who: "agent",
        status: "missing",
        text: "The tables are not there. Run ensureSchema(db), or put billing schema in a migration.",
      },
    ];
  }
  const { rows: failed } = await db.query(
    "SELECT event_id, last_error FROM billing_events WHERE app = $1 AND livemode = $2 AND status = 'failed' ORDER BY received_at LIMIT 5",
    [app, live],
  );
  // An event is only stored after its signature has been checked.
  const { rows: accepted } = await db.query(
    "SELECT max(received_at) AS latest FROM billing_events WHERE app = $1 AND livemode = $2",
    [app, live],
  );
  const { latest } = accepted[0];
  const problems = await findPurchaseProblems(db, app, live);
  return [
    {
      id: "database",
      who: "agent",
      status: failed.length === 0 ? "ok" : "missing",
      text:
        failed.length === 0
          ? "The tables are there, and no event has failed."
          : `Failed events: ${failed.map((row) => `${row.event_id} (${row.last_error})`).join(", ")}`,
    },
    {
      id: "purchases",
      who: "owner",
      status: problems.length === 0 ? "ok" : "missing",
      text: problems.length === 0 ? "No purchase needs attention." : problems.join(" "),
    },
    {
      id: "webhook-secret",
      who: "agent",
      status: latest ? "ok" : "unknown",
      text: latest
        ? `It was right for the last event, ${new Date(latest).toISOString()}.`
        : "No event has been accepted yet, so nobody knows whether STRIPE_WEBHOOK_SECRET is right.",
    },
  ];
}

/**
 * What only a person can put right. The buyers are not named, only what to
 * look up at Stripe.
 *
 * @param {import("./schema.js").Database} db
 * @param {string} app
 * @param {boolean} live
 * @returns {Promise<string[]>}
 */
async function findPurchaseProblems(db, app, live) {
  /** @param {string} question @param {string} explanation */
  const find = async (question, explanation) => {
    const { rows } = await db.query(question, [app, live]);
    return rows.length === 0 ? [] : [`${explanation}: ${rows.map(({ ids }) => ids).join(", ")}.`];
  };
  return [
    ...(await find(
      `SELECT payment AS ids FROM billing_purchases, unnest(refund_owed) AS payment
       WHERE app = $1 AND livemode = $2 AND payment <> ALL (refund_settled)
         AND NOT (kind = 'subscription' AND payment = id)
       ORDER BY created_at, payment`,
      'Turned away, and the refund has not gone through. It may still do so. Do not pay before you have read "Paying a buyer another way" in the README',
    )),
    ...(await find(
      `SELECT id AS ids FROM billing_purchases
       WHERE app = $1 AND livemode = $2
         AND kind = 'subscription' AND id = ANY (refund_owed)
       ORDER BY created_at`,
      "Turned away, but the membership may still be charged. Cancel it at Stripe and refund every payment",
    )),
    ...(await find(
      `SELECT string_agg(id, ' and ' ORDER BY created_at, id) AS ids FROM billing_purchases
       WHERE app = $1 AND livemode = $2 AND ${STANDING}
       GROUP BY customer_ref, product, item HAVING count(*) > 1`,
      "Bought twice by the same buyer. Cancel and refund one",
    )),
    ...(await find(
      `SELECT id AS ids FROM billing_purchases
       WHERE app = $1 AND livemode = $2 AND kind = 'subscription'
         AND status IN ('refunded', 'disputed') ORDER BY created_at`,
      "Refunded or disputed memberships that Stripe still charges. Cancel them if they should end",
    )),
  ];
}
