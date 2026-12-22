// @ts-check

import { lookupKey, productId } from "./config.js";
import { BillingError } from "./errors.js";
import { MARK, idOf, isStripeError } from "./stripe.js";

/**
 * Makes the products and prices at Stripe match the file, the same way in test
 * and live.
 *
 * @typedef {import("./config.js").AppConfig} AppConfig
 * @typedef {import("./config.js").ProductDefinition} ProductDefinition
 * @typedef {import("./config.js").PriceDefinition} PriceDefinition
 * @typedef {import("./stripe.js").StripeClient} StripeClient
 * @typedef {import("stripe").Stripe.Price} Price
 * @typedef {import("stripe").Stripe.Product} Product
 *
 * @typedef {object} Change
 * @property {"create-product" | "update-product" | "create-price" | "replace-price" | "activate-price"} action
 * @property {string} key
 * @property {string} detail
 * @property {() => Promise<unknown>} run
 *
 * @typedef {{ changes: Change[], extras: string[], otherApps: string[] }} Plan
 */

/** Stripe's limit for one lookup. */
const LOOKUP_KEYS_PER_REQUEST = 10;

/**
 * Reads the account and lists what has to change. It writes nothing.
 *
 * @param {{ stripe: StripeClient, config: AppConfig }} options
 * @returns {Promise<Plan>}
 */
export async function planCatalog({ stripe, config }) {
  const prices = await findPrices(stripe, config);
  /** @type {Change[]} */
  const changes = [];
  for (const product of config.products) {
    changes.push(...(await planProduct(stripe, config, product)));
    for (const price of product.prices) {
      const key = lookupKey(config, product, price);
      changes.push(...planPrice(stripe, config, product, price, prices.get(key)));
    }
  }
  return { changes, ...(await findUnlisted(stripe, config)) };
}

/**
 * Makes the planned changes, then reads everything again to see that nothing
 * is left.
 *
 * @param {{ stripe: StripeClient, config: AppConfig, mode: import("./stripe.js").Mode, confirm?: string }} options
 * @returns {Promise<Plan>} the changes that were made
 */
export async function applyCatalog({ stripe, config, mode, confirm }) {
  assertLiveConfirmed({ config, mode, confirm });
  const plan = await planCatalog({ stripe, config });
  if (mode === "live") assertOnlyThisApp(config, plan.otherApps);
  for (const change of plan.changes) await change.run();
  if (plan.changes.length > 0) {
    const left = (await planCatalog({ stripe, config })).changes;
    if (left.length > 0) {
      throw new BillingError(
        "catalog-not-settled",
        `Stripe still differs from the file: ${left.map(({ key }) => key).join(", ")}.`,
      );
    }
  }
  return plan;
}

/**
 * Writing to live takes the app's own name, so a command copied from another
 * app stops here.
 *
 * @param {{ config: AppConfig, mode: import("./stripe.js").Mode, confirm?: string }} options
 */
export function assertLiveConfirmed({ config, mode, confirm }) {
  if (mode === "live" && confirm !== config.app) {
    throw new BillingError(
      "confirmation-required",
      `This writes to the live account. Repeat it with --confirm ${config.app}.`,
    );
  }
}

/**
 * Every app has its own live account. Products from another app mean that the
 * key belongs to the wrong one.
 *
 * @param {AppConfig} config
 * @param {string[]} otherApps
 */
export function assertOnlyThisApp(config, otherApps) {
  if (otherApps.length > 0) {
    throw new BillingError(
      "other-app-in-account",
      `This live account belongs to ${otherApps.join(", ")}, not ${config.app}. Check the key.`,
    );
  }
}

/**
 * Finds the price a buyer will be charged, and refuses when it is not the one
 * in the file. The app shows the price from the file.
 *
 * @param {StripeClient} stripe
 * @param {AppConfig} config
 * @param {ProductDefinition} product
 * @param {PriceDefinition} price
 */
export async function resolvePrice(stripe, config, product, price) {
  const key = lookupKey(config, product, price);
  const { data } = await stripe.v1.prices.list({ lookup_keys: [key], active: true });
  if (!data[0] || !hasSameTerms(data[0], config, product, price)) {
    throw new BillingError(
      "catalog-out-of-date",
      `${key} at Stripe is missing or differs from the file. Apply the catalog.`,
    );
  }
  return data[0].id;
}

/** @param {StripeClient} stripe @param {AppConfig} config */
async function findPrices(stripe, config) {
  const keys = config.products.flatMap((product) =>
    product.prices.map((price) => lookupKey(config, product, price)),
  );
  /** @type {Map<string, Price>} */
  const found = new Map();
  for (let start = 0; start < keys.length; start += LOOKUP_KEYS_PER_REQUEST) {
    const { data } = await stripe.v1.prices.list({
      lookup_keys: keys.slice(start, start + LOOKUP_KEYS_PER_REQUEST),
      limit: 100,
    });
    for (const price of data) found.set(/** @type {string} */ (price.lookup_key), price);
  }
  return found;
}

/**
 * What the account has and the file does not: other apps, and this app's own
 * products and prices that were taken out of the file. A price that was
 * replaced has no lookup key any more, and is meant to stay.
 *
 * @param {StripeClient} stripe
 * @param {AppConfig} config
 * @returns {Promise<{ extras: string[], otherApps: string[] }>}
 */
async function findUnlisted(stripe, config) {
  const listed = new Set(
    config.products.flatMap((product) => [
      productId(config, product),
      ...product.prices.map((price) => lookupKey(config, product, price)),
    ]),
  );
  /** @type {Set<string>} */
  const apps = new Set();
  /** @type {string[]} */
  const extras = [];
  for await (const { id, metadata } of stripe.v1.products.list({ active: true, limit: 100 })) {
    const app = metadata[MARK.app];
    if (app && app !== config.app) apps.add(app);
    if (app === config.app && !listed.has(id)) extras.push(id);
  }
  for await (const { lookup_key: key, metadata } of stripe.v1.prices.list({
    active: true,
    limit: 100,
  })) {
    if (metadata[MARK.app] === config.app && key && !listed.has(key)) extras.push(key);
  }
  return { extras, otherApps: [...apps].sort() };
}

/** @param {StripeClient} stripe @param {string} id @returns {Promise<Product | null>} */
async function findStripeProduct(stripe, id) {
  try {
    const product = await stripe.v1.products.retrieve(id);
    return product.deleted ? null : product;
  } catch (error) {
    if (isStripeError(error, "resource_missing")) return null;
    throw error;
  }
}

/**
 * @param {StripeClient} stripe
 * @param {AppConfig} config
 * @param {ProductDefinition} product
 * @returns {Promise<Change[]>}
 */
async function planProduct(stripe, config, product) {
  const id = productId(config, product);
  const wanted = {
    name: product.name,
    tax_code: product.taxCode,
    metadata: { [MARK.app]: config.app, [MARK.product]: product.key },
  };
  const existing = await findStripeProduct(stripe, id);
  if (!existing) {
    const { description } = product;
    return [
      {
        action: "create-product",
        key: id,
        detail: product.name,
        run: () =>
          stripe.v1.products.create({ id, ...wanted, ...(description ? { description } : {}) }),
      },
    ];
  }
  const different = [
    existing.name !== product.name && "name",
    (existing.description ?? "") !== (product.description ?? "") && "description",
    idOf(existing.tax_code) !== product.taxCode && "tax code",
    !existing.active && "archived",
    Object.entries(wanted.metadata).some(([key, value]) => existing.metadata[key] !== value) &&
      "marks",
  ].filter(Boolean);
  if (different.length === 0) return [];
  return [
    {
      action: "update-product",
      key: id,
      detail: different.join(", "),
      run: () =>
        stripe.v1.products.update(id, {
          ...wanted,
          active: true,
          description: product.description ?? "",
        }),
    },
  ];
}

/**
 * The terms of a price can not be edited at Stripe. New terms make a new price
 * that takes over the lookup key. The old price is left as it is, because
 * members who bought it are still charged through it.
 *
 * @param {StripeClient} stripe
 * @param {AppConfig} config
 * @param {ProductDefinition} product
 * @param {PriceDefinition} price
 * @param {Price | undefined} existing
 * @returns {Change[]}
 */
function planPrice(stripe, config, product, price, existing) {
  const key = lookupKey(config, product, price);
  if (existing && hasSameTerms(existing, config, product, price)) {
    if (existing.active) return [];
    return [
      {
        action: "activate-price",
        key,
        detail: describe(price),
        run: () => stripe.v1.prices.update(existing.id, { active: true }),
      },
    ];
  }
  return [
    {
      action: existing ? "replace-price" : "create-price",
      key,
      detail: describe(price),
      run: () =>
        stripe.v1.prices.create({
          product: productId(config, product),
          currency: price.currency,
          unit_amount: price.amount,
          tax_behavior: price.taxBehavior,
          lookup_key: key,
          transfer_lookup_key: true,
          metadata: {
            [MARK.app]: config.app,
            [MARK.product]: product.key,
            [MARK.price]: price.key,
          },
          ...(price.interval ? { recurring: { interval: price.interval } } : {}),
        }),
    },
  ];
}

/**
 * @param {Price} existing
 * @param {AppConfig} config
 * @param {ProductDefinition} product
 * @param {PriceDefinition} price
 */
function hasSameTerms(existing, config, product, price) {
  return (
    idOf(existing.product) === productId(config, product) &&
    existing.unit_amount === price.amount &&
    existing.currency === price.currency &&
    existing.tax_behavior === price.taxBehavior &&
    (existing.recurring?.interval ?? undefined) === price.interval &&
    (existing.recurring?.interval_count ?? 1) === 1
  );
}

/** @param {PriceDefinition} price */
const describe = ({ amount, currency, interval, taxBehavior }) =>
  `${amount} ${currency}${interval ? ` per ${interval}` : " once"}, tax ${taxBehavior}`;
