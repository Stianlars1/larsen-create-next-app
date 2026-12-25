import assert from "node:assert/strict";
import test from "node:test";
import { applyCatalog } from "../src/catalog.js";
import { createBilling, parseConfig } from "../src/index.js";
import { MANAGED_PAYMENTS_FORBIDDEN } from "../test-support/fake-stripe.mjs";
import { exampleConfig, startApp } from "../test-support/setup.mjs";

const at = (object, path) => path.split(".").reduce((node, part) => node?.[part], object);
const sessionRequest = (fake) =>
  fake.requests.find(({ method, path }) => method === "POST" && path === "/v1/checkout/sessions")?.params;

const MARKS = {
  billing_app: "demo-app",
  billing_product: "full-access",
  billing_price: "once",
  billing_ref: "buyer-1",
};

test("a one-time checkout carries the app's look and marks both the session and the payment", async (t) => {
  const { checkout, fake } = await startApp(t);
  const { url, sessionId } = await checkout();
  assert.equal(url, fake.tables.sessions.get(sessionId).url);

  const params = sessionRequest(fake);
  assert.equal(params.mode, "payment");
  assert.deepEqual(params.metadata, MARKS);
  assert.deepEqual(params.payment_intent_data.metadata, MARKS);
  assert.deepEqual(params.branding_settings, { display_name: "Demo App", button_color: "#1F6FEB" });
  assert.equal(params.billing_address_collection, "required");
  assert.equal(params.managed_payments, undefined);
});

test("a membership checkout marks the subscription", async (t) => {
  const { checkout, fake } = await startApp(t);
  await checkout({ product: "membership", price: "yearly" });
  const params = sessionRequest(fake);
  assert.equal(params.mode, "subscription");
  assert.equal(params.payment_intent_data, undefined);
  assert.equal(params.subscription_data.metadata.billing_product, "membership");
});

test("Managed Payments is switched on per product, without the parameters Stripe controls", async (t) => {
  const { checkout, fake } = await startApp(t);
  for (const price of ["once", "monthly"]) {
    fake.requests.length = 0;
    await checkout({ product: "worldwide", price, country: undefined });
    const params = sessionRequest(fake);
    assert.deepEqual(params.managed_payments, { enabled: "true" });
    const sent = MANAGED_PAYMENTS_FORBIDDEN.filter((path) => at(params, path) !== undefined);
    assert.deepEqual(sent, []);
  }
});

test("without Managed Payments the checkout does not open for a buyer abroad", async (t) => {
  const { checkout, fake } = await startApp(t);
  for (const country of ["SE", "US", "SJ"]) {
    await assert.rejects(checkout({ country }), { code: "country-not-supported" });
  }
  for (const country of [undefined, "", "Norway", "no"]) {
    await assert.rejects(checkout({ country }), { code: "country-required" });
  }
  assert.deepEqual(fake.writes(), []);
});

test("the return address gets the session id in the form Stripe fills in", async (t) => {
  const { checkout, fake } = await startApp(t);
  await checkout({ successUrl: "https://demo-app.test/thanks?from=pricing#top" });
  assert.equal(
    sessionRequest(fake).success_url,
    "https://demo-app.test/thanks?from=pricing&session_id={CHECKOUT_SESSION_ID}#top",
  );
});

test("a return address must be https, or this machine", async (t) => {
  const { checkout } = await startApp(t);
  await checkout({ successUrl: "http://localhost:3000/thanks" });
  for (const successUrl of ["http://demo-app.test/thanks", "javascript:alert(1)", "/thanks"]) {
    await assert.rejects(checkout({ successUrl }), { code: "invalid-url" });
  }
  await assert.rejects(checkout({ cancelUrl: "/pricing" }), { code: "invalid-url" });
});

test("the buyer is never charged another price than the file says", async (t) => {
  const { db, env, fake } = await startApp(t);
  const changed = exampleConfig();
  changed.products[0].prices[0].amount = 14900;
  const ahead = createBilling({ config: changed, db, env, stripeOptions: fake.stripeOptions });
  const order = {
    product: "full-access",
    price: "once",
    customerRef: "buyer-1",
    country: "NO",
    successUrl: "https://demo-app.test/thanks",
    cancelUrl: "https://demo-app.test/pricing",
  };
  await assert.rejects(ahead.createCheckout(order), { code: "catalog-out-of-date" });
  assert.equal(sessionRequest(fake), undefined);

  await applyCatalog({ stripe: fake.stripe, config: parseConfig(changed), mode: "test" });
  assert.ok((await ahead.createCheckout(order)).url);
});

test("a price that is not at Stripe yet is named", async (t) => {
  const { checkout } = await startApp(t, { catalog: false });
  await assert.rejects(checkout(), {
    code: "catalog-out-of-date",
    message: /demo-app\.full-access\.once/,
  });
});

test("somebody who already has access is not charged again", async (t) => {
  const { checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery("checkout.session.completed", session));
  await assert.rejects(checkout(), { code: "already-has-access" });

  await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
  assert.ok((await checkout()).url, "a refunded buyer may buy again");
});

test("unknown products, prices, and unsafe references are refused", async (t) => {
  const { checkout, fake } = await startApp(t);
  await assert.rejects(checkout({ product: "nothing" }), { code: "unknown-product" });
  await assert.rejects(checkout({ price: "weekly" }), { code: "unknown-price" });
  for (const customerRef of [undefined, "", "a b", "x".repeat(201), "buyer@example.com"]) {
    await assert.rejects(checkout({ customerRef }), { code: "invalid-customer-ref" });
  }
  assert.deepEqual(fake.requests, []);
});
