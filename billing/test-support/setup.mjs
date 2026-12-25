// @ts-check

import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { createBilling, ensureSchema } from "../src/index.js";
import { KEYS, WEBHOOK_SECRET, startFakeStripe } from "./fake-stripe.mjs";

/** A neutral example. It is not a real product. */
export const EXAMPLE_CONFIG = Object.freeze({
  app: "demo-app",
  name: "Demo App",
  seller: "Example Seller",
  hex: "#1F6FEB",
  locale: "en",
  platforms: ["web"],
  products: [
    {
      key: "full-access",
      name: "Demo App full access",
      description: "Everything in Demo App, paid once.",
      taxCode: "txcd_10103001",
      managed: false,
      prices: [{ key: "once", amount: 9900, currency: "nok", taxBehavior: "inclusive" }],
    },
    {
      key: "membership",
      name: "Demo App membership",
      taxCode: "txcd_10103001",
      managed: false,
      prices: [
        { key: "monthly", amount: 4900, currency: "nok", taxBehavior: "inclusive", interval: "month" },
        { key: "yearly", amount: 49000, currency: "nok", taxBehavior: "inclusive", interval: "year" },
      ],
    },
    {
      key: "worldwide",
      name: "Demo App worldwide",
      taxCode: "txcd_10103001",
      managed: true,
      prices: [
        { key: "once", amount: 900, currency: "usd", taxBehavior: "inclusive" },
        { key: "monthly", amount: 300, currency: "usd", taxBehavior: "inclusive", interval: "month" },
      ],
    },
  ],
});

/** @returns {any} a copy that a test may change */
export const exampleConfig = () => structuredClone(EXAMPLE_CONFIG);

/**
 * PGlite is Postgres in WebAssembly with one connection. Set
 * BILLING_TEST_DATABASE_URL to run the same tests against a server, where
 * statements from several connections really do compete.
 *
 * @returns {Promise<{ db: import("../src/index.js").Database, close: () => Promise<void> }>}
 */
export async function openDatabase() {
  const url = process.env.BILLING_TEST_DATABASE_URL;
  if (!url) {
    const db = new PGlite();
    return { db, close: () => db.close() };
  }
  const schema = `billing_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 10 });
  return {
    db,
    close: async () => {
      await db.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/**
 * An app with a catalog in place, an empty database, and a buyer's tools.
 *
 * @param {import("node:test").TestContext} t
 * @param {{ mode?: "test" | "live", config?: any, catalog?: boolean }} [options]
 */
export async function startApp(t, { mode = "test", config = exampleConfig(), catalog = true } = {}) {
  const fake = await startFakeStripe({ mode });
  const { db, close } = await openDatabase();
  t.after(async () => {
    await fake.close();
    await close();
  });
  await ensureSchema(db);
  const env = {
    BILLING_MODE: mode,
    STRIPE_SECRET_KEY: KEYS[mode],
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  const billing = createBilling({ config, db, env, stripeOptions: fake.stripeOptions });
  if (catalog) {
    const { applyCatalog } = await import("../src/catalog.js");
    await applyCatalog({ stripe: fake.stripe, config: billing.config, mode, confirm: config.app });
  }
  fake.requests.length = 0;

  /** @param {{ product?: string, price?: string, customerRef?: string, country?: string }} [order] */
  const checkout = (order = {}) =>
    billing.createCheckout({
      product: "full-access",
      price: "once",
      customerRef: "buyer-1",
      country: "NO",
      successUrl: "https://demo-app.test/thanks",
      cancelUrl: "https://demo-app.test/pricing",
      ...order,
    });

  /** @param {() => Request} delivery */
  const deliver = async (delivery) => {
    const response = await billing.handleWebhook(delivery());
    return { status: response.status, body: await response.json() };
  };

  const purchases = async () =>
    (await db.query("SELECT * FROM billing_purchases ORDER BY id")).rows;

  return { billing, checkout, db, deliver, env, fake, purchases };
}
