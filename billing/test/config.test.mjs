import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig } from "../src/index.js";
import { exampleConfig } from "../test-support/setup.mjs";

/** @param {(config: any) => void} change */
function problems(change) {
  const config = exampleConfig();
  change(config);
  try {
    parseConfig(config);
  } catch (error) {
    assert.equal(error.code, "invalid-config");
    return error.message;
  }
  return "";
}

test("the example is valid, and the result can not be changed", () => {
  const config = parseConfig(exampleConfig());
  assert.equal(config.app, "demo-app");
  assert.throws(() => {
    config.products[0].prices[0].amount = 1;
  }, TypeError);
});

test("the landing page setting has a place in the file already", () => {
  for (const landing of ["waitlist", "reserve", "sell"]) {
    assert.equal(parseConfig({ ...exampleConfig(), landing }).landing, landing);
  }
  assert.match(problems((config) => (config.landing = "preorder")), /landing/);
});

test("the tax behavior and Managed Payments must be chosen, never assumed", () => {
  assert.match(
    problems((config) => delete config.products[0].prices[0].taxBehavior),
    /products\[0\]\.prices\[0\]\.taxBehavior/,
  );
  assert.match(
    problems((config) => (config.products[0].prices[0].taxBehavior = "unspecified")),
    /taxBehavior/,
  );
  assert.match(problems((config) => delete config.products[0].managed), /products\[0\]\.managed/);
});

test("every problem is reported at once, with its place", () => {
  const message = problems((config) => {
    config.app = "Demo App";
    config.hex = "blue";
    config.products[0].taxCode = "software";
    config.products[1].prices[0].amount = 49.5;
    config.products[1].prices[1].currency = "NOK";
    config.products[2].prices[1].interval = "week";
  });
  for (const place of [
    "app",
    "hex",
    "products[0].taxCode",
    "products[1].prices[0].amount",
    "products[1].prices[1].currency",
    "products[2].prices[1].interval",
  ]) {
    assert.ok(message.includes(`\n- ${place}: `), `${place} is missing in:\n${message}`);
  }
});

test("a misspelled field is an error, not something to overlook", () => {
  assert.match(problems((config) => (config.prodcts = [])), /prodcts/);
  assert.match(problems((config) => (config.products[0].prices[0].amout = 1)), /amout/);
});

test("Stripe ids and keys do not belong in the file", () => {
  assert.match(problems((config) => (config.products[0].prices[0].id = "price_123")), /prices\[0\]\.id/);
  assert.match(problems((config) => (config.stripeKey = "sk_test_x")), /stripeKey/);
  assert.doesNotMatch(problems((config) => (config.stripeKey = "sk_test_x")), /sk_test_x/);
});

test("a key can only be used once", () => {
  assert.match(problems((config) => (config.products[1].key = "full-access")), /products\[1\]\.key/);
  assert.match(
    problems((config) => (config.products[1].prices[1].key = "monthly")),
    /products\[1\]\.prices\[1\]\.key/,
  );
});

test("input that is not an object, or has no products, is refused", () => {
  for (const input of [null, "demo", [], 3]) {
    assert.throws(() => parseConfig(input), { code: "invalid-config" });
  }
  assert.match(problems((config) => (config.products = [])), /products/);
  assert.match(problems((config) => (config.products[0].prices = [])), /products\[0\]\.prices/);
  assert.match(problems((config) => (config.products[0] = null)), /products\[0\]/);
});
