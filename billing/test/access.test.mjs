import assert from "node:assert/strict";
import test from "node:test";
import { createBilling } from "../src/index.js";
import { KEYS } from "../test-support/fake-stripe.mjs";
import { exampleConfig, startApp } from "../test-support/setup.mjs";

const FULL_ACCESS = { customerRef: "buyer-1", product: "full-access" };

test("the thank-you page gives access before the webhook has arrived", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { sessionId } = await checkout();
  const { session } = fake.pay(sessionId);

  assert.deepEqual(await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" }), {
    access: true,
    outcome: "active",
  });
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);

  await deliver(await fake.delivery("checkout.session.completed", session));
  assert.equal((await purchases()).length, 1);
});

test("a session id in the wrong hands gives nothing", async (t) => {
  const { billing, checkout, fake, purchases } = await startApp(t);
  const { sessionId } = await checkout();
  fake.pay(sessionId);
  assert.deepEqual(await billing.confirmCheckout({ sessionId, customerRef: "somebody-else" }), {
    access: false,
    outcome: "other-buyer",
  });
  assert.equal(await billing.hasAccess({ ...FULL_ACCESS, customerRef: "somebody-else" }), false);
  assert.deepEqual(await purchases(), []);
});

test("an unpaid, unknown, or malformed session gives no access", async (t) => {
  const { billing, checkout, fake } = await startApp(t);
  const { sessionId } = await checkout();
  const confirm = (id) => billing.confirmCheckout({ sessionId: id, customerRef: "buyer-1" });
  assert.deepEqual(await confirm(sessionId), { access: false, outcome: "not-paid" });
  assert.deepEqual(await confirm("cs_test_missing"), { access: false, outcome: "not-found" });

  fake.requests.length = 0;
  for (const id of ["cs_live_123", "../refunds", "", undefined]) {
    assert.deepEqual(await confirm(id), { access: false, outcome: "not-found" });
  }
  assert.deepEqual(fake.requests, [], "a malformed id must not reach Stripe");
});

test("the thank-you page also turns a buyer abroad away", async (t) => {
  const { billing, checkout, fake } = await startApp(t);
  const { sessionId } = await checkout();
  const { intent } = fake.pay(sessionId, { country: "DK" });
  assert.deepEqual(await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" }), {
    access: false,
    outcome: "rejected",
  });
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, true);
});

test("access belongs to one buyer and one product", async (t) => {
  const { billing, checkout, fake } = await startApp(t);
  const { sessionId } = await checkout();
  fake.pay(sessionId);
  await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" });
  assert.equal(await billing.hasAccess({ customerRef: "buyer-2", product: "full-access" }), false);
  assert.equal(await billing.hasAccess({ customerRef: "buyer-1", product: "membership" }), false);
  await assert.rejects(billing.hasAccess({ customerRef: "buyer-1", product: "ful-access" }), {
    code: "unknown-product",
  });
});

test("a purchase with a test card gives no access in live, even in a shared database", async (t) => {
  const { billing, checkout, db, env, fake } = await startApp(t);
  const { sessionId } = await checkout();
  fake.pay(sessionId);
  await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" });
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);

  const live = createBilling({
    config: exampleConfig(),
    db,
    env: { ...env, BILLING_MODE: "live", STRIPE_SECRET_KEY: KEYS.live },
  });
  assert.equal(await live.hasAccess(FULL_ACCESS), false);
});

test("a key from the other mode is refused, and never shown", async (t) => {
  const { checkout: _unused, db, env, fake } = await startApp(t);
  const order = {
    product: "full-access",
    price: "once",
    customerRef: "buyer-1",
    country: "NO",
    successUrl: "https://demo-app.test/thanks",
    cancelUrl: "https://demo-app.test/pricing",
  };
  for (const [mode, key] of [
    ["test", KEYS.live],
    ["live", KEYS.test],
    ["test", "pk_test_publishable"],
    ["live", "sk_org_live_organization"],
    ["test", ""],
  ]) {
    const billing = createBilling({
      config: exampleConfig(),
      db,
      env: { ...env, BILLING_MODE: mode, STRIPE_SECRET_KEY: key },
      stripeOptions: fake.stripeOptions,
    });
    await assert.rejects(billing.createCheckout(order), (error) => {
      assert.equal(error.code, "invalid-key");
      if (key) assert.equal(error.message.includes(key), false);
      return true;
    });
  }
  assert.deepEqual(fake.requests, []);
});

test("BILLING_MODE has no default, and a build without it does not fail", async (t) => {
  const { db, env } = await startApp(t);
  for (const mode of [undefined, "", "production", "LIVE"]) {
    const billing = createBilling({ config: exampleConfig(), db, env: { ...env, BILLING_MODE: mode } });
    await assert.rejects(billing.hasAccess(FULL_ACCESS), { code: "invalid-mode" });
  }
});
