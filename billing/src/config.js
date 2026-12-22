// @ts-check

import { BillingError } from "./errors.js";

/**
 * The one file that describes an app. This package reads the parts that
 * concern payment and checks the rest, so a misspelled field is found here
 * and not at Stripe. No key and no Stripe id belongs in it.
 *
 * @typedef {object} PriceDefinition
 * @property {string} key
 * @property {number} amount In the smallest unit of the currency.
 * @property {string} currency Three lowercase letters.
 * @property {"inclusive" | "exclusive"} taxBehavior
 * @property {"month" | "year"} [interval] Left out for a one-time price.
 *
 * @typedef {object} ProductDefinition
 * @property {string} key
 * @property {string} name
 * @property {string} [description]
 * @property {string} taxCode
 * @property {boolean} managed Sold through Stripe Managed Payments.
 * @property {boolean} [perItem] Bought again for each thing it unlocks. The app
 *   names the thing with `item`. Left out, one purchase covers the product.
 * @property {readonly PriceDefinition[]} prices
 *
 * @typedef {object} AppConfig
 * @property {string} app
 * @property {string} name
 * @property {string} hex
 * @property {string} [seller]
 * @property {string} [logo]
 * @property {string} [locale]
 * @property {readonly string[]} [platforms]
 * @property {"waitlist" | "reserve" | "sell"} [landing] Read by the template, not by this package.
 * @property {readonly ProductDefinition[]} products
 */

/**
 * Without Managed Payments the seller owes tax where the buyer lives, so those
 * products are sold here only.
 */
export const HOME_COUNTRY = "NO";

const KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const APP_FIELDS = [
  "app",
  "name",
  "hex",
  "seller",
  "logo",
  "locale",
  "platforms",
  "landing",
  "products",
];
const PRODUCT_FIELDS = ["key", "name", "description", "taxCode", "managed", "perItem", "prices"];
const PRICE_FIELDS = ["key", "amount", "currency", "taxBehavior", "interval"];

/** @param {unknown} value */
const isText = (value) => typeof value === "string" && value.trim() !== "";
/** @param {unknown} value */
const isKey = (value) => typeof value === "string" && value.length <= 60 && KEY.test(value);
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {unknown} value */
const isHttpsUrl = (value) =>
  typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "https:";

/**
 * Checks the content of the file and reports every problem at once.
 *
 * @param {unknown} input
 * @returns {AppConfig} a frozen copy
 */
export function parseConfig(input) {
  /** @type {string[]} */
  const problems = [];
  /** @param {unknown} ok @param {string} place @param {string} expected */
  const expect = (ok, place, expected) => {
    if (!ok) problems.push(`${place}: ${expected}`);
  };
  /** @param {Record<string, unknown>} object @param {string[]} fields @param {string} prefix */
  const expectKnownFields = (object, fields, prefix) => {
    for (const field of Object.keys(object)) {
      expect(fields.includes(field), `${prefix}${field}`, "unknown field");
    }
  };
  /** @param {unknown} list @param {string} place @param {(item: Record<string, unknown>, place: string) => void} check */
  const expectList = (list, place, check) => {
    if (!Array.isArray(list) || list.length === 0) {
      expect(false, place, "a list with at least one entry");
      return;
    }
    const seen = new Set();
    list.forEach((item, index) => {
      const itemPlace = `${place}[${index}]`;
      if (!isObject(item)) {
        expect(false, itemPlace, "an object");
        return;
      }
      expect(isKey(item.key), `${itemPlace}.key`, "lowercase letters, digits, and single hyphens");
      expect(!seen.has(item.key), `${itemPlace}.key`, "used more than once");
      seen.add(item.key);
      check(item, itemPlace);
    });
  };

  if (!isObject(input)) {
    throw new BillingError("invalid-config", "The app configuration must be a JSON object.");
  }
  expectKnownFields(input, APP_FIELDS, "");
  expect(isKey(input.app), "app", "lowercase letters, digits, and single hyphens");
  expect(isText(input.name), "name", "the name buyers see");
  expect(
    typeof input.hex === "string" && /^#[0-9a-f]{6}$/i.test(input.hex),
    "hex",
    "a color such as #1F6FEB",
  );
  expect(input.seller === undefined || isText(input.seller), "seller", "text");
  expect(input.logo === undefined || isHttpsUrl(input.logo), "logo", "an https address");
  expect(input.locale === undefined || isText(input.locale), "locale", "a language such as en");
  expect(
    input.platforms === undefined ||
      (Array.isArray(input.platforms) && input.platforms.every(isText)),
    "platforms",
    "a list of names",
  );
  expect(
    input.landing === undefined ||
      ["waitlist", "reserve", "sell"].includes(/** @type {string} */ (input.landing)),
    "landing",
    "waitlist, reserve, or sell",
  );

  expectList(input.products, "products", (product, place) => {
    expectKnownFields(product, PRODUCT_FIELDS, `${place}.`);
    expect(isText(product.name), `${place}.name`, "the name buyers see");
    expect(
      product.description === undefined || isText(product.description),
      `${place}.description`,
      "text",
    );
    expect(
      typeof product.taxCode === "string" && /^txcd_\d{8}$/.test(product.taxCode),
      `${place}.taxCode`,
      "a Stripe tax code such as txcd_10103001",
    );
    expect(
      typeof product.managed === "boolean",
      `${place}.managed`,
      "true for Managed Payments, false for ordinary Stripe",
    );
    expect(
      product.perItem === undefined || typeof product.perItem === "boolean",
      `${place}.perItem`,
      "true when each purchase unlocks one item, or left out",
    );
    expectList(product.prices, `${place}.prices`, (price, pricePlace) => {
      expectKnownFields(price, PRICE_FIELDS, `${pricePlace}.`);
      expect(
        Number.isSafeInteger(price.amount) && /** @type {number} */ (price.amount) > 0,
        `${pricePlace}.amount`,
        "a whole number above zero, in the smallest unit of the currency",
      );
      expect(
        typeof price.currency === "string" && /^[a-z]{3}$/.test(price.currency),
        `${pricePlace}.currency`,
        "three lowercase letters",
      );
      expect(
        price.taxBehavior === "inclusive" || price.taxBehavior === "exclusive",
        `${pricePlace}.taxBehavior`,
        "inclusive or exclusive, because Stripe otherwise adds tax on top",
      );
      expect(
        price.interval === undefined || price.interval === "month" || price.interval === "year",
        `${pricePlace}.interval`,
        "month or year, or left out for a one-time price",
      );
    });
  });

  if (problems.length > 0) {
    throw new BillingError(
      "invalid-config",
      `The app configuration is not valid:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
  return /** @type {AppConfig} */ (deepFreeze(structuredClone(input)));
}

/** @template T @param {T} value @returns {T} */
function deepFreeze(value) {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/** @param {AppConfig} config @param {string} productKey */
export function findProduct(config, productKey) {
  const product = config.products.find(({ key }) => key === productKey);
  if (!product) {
    throw new BillingError("unknown-product", `${config.app} has no product "${productKey}".`);
  }
  return product;
}

/** @param {AppConfig} config @param {string} productKey @param {string} priceKey */
export function findPrice(config, productKey, priceKey) {
  const product = findProduct(config, productKey);
  const price = product.prices.find(({ key }) => key === priceKey);
  if (!price) {
    throw new BillingError("unknown-price", `${productKey} has no price "${priceKey}".`);
  }
  return { product, price };
}

/**
 * How a price is found at Stripe, the same in test and live. Keys can not
 * contain a dot, so two different prices never share a lookup key.
 *
 * @param {AppConfig} config
 * @param {ProductDefinition} product
 * @param {PriceDefinition} price
 */
export const lookupKey = (config, product, price) => `${config.app}.${product.key}.${price.key}`;

/**
 * A chosen product id makes a second product with the same meaning impossible,
 * also when two people apply the catalog at the same time.
 *
 * @param {AppConfig} config
 * @param {ProductDefinition} product
 */
export const productId = (config, product) => `${config.app}_${product.key}`;
