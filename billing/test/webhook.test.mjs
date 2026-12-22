import assert from "node:assert/strict";
import test from "node:test";
import { startApp } from "../test-support/setup.mjs";

const COMPLETED = "checkout.session.completed";
const FULL_ACCESS = { customerRef: "buyer-1", product: "full-access" };
const MEMBERSHIP = { customerRef: "buyer-1", product: "membership" };

/** Console errors are expected in the failure tests, and noise in the output. */
const silenceErrors = (t) => t.mock.method(console, "error", () => {});

test("the same event delivered twice gives access once", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  const delivery = await fake.delivery(COMPLETED, session);

  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  assert.deepEqual(await deliver(delivery), { status: 200, body: { received: true, outcome: "active" } });
  const requestsAfterFirst = fake.requests.length;
  assert.deepEqual(await deliver(delivery), { status: 200, body: { received: true, outcome: "duplicate" } });

  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
  assert.equal((await purchases()).length, 1);
  assert.equal(fake.requests.length, requestsAfterFirst, "a duplicate must not reach Stripe again");
});

test("the same event delivered five times at once gives access once", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  const delivery = await fake.delivery(COMPLETED, session);

  const answers = await Promise.all(Array.from({ length: 5 }, () => deliver(delivery)));
  const processed = answers.filter(({ body }) => body.outcome === "active");
  assert.equal(processed.length, 1);
  for (const { status, body } of answers) {
    assert.ok(
      (status === 200 && ["active", "duplicate"].includes(body.outcome)) ||
        (status === 503 && body.outcome === "busy"),
      JSON.stringify({ status, body }),
    );
  }
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
  assert.equal((await purchases()).length, 1);
});

test("two different events about one purchase still make one row", async (t) => {
  const { checkout, deliver, fake, purchases } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  await deliver(await fake.delivery("checkout.session.async_payment_succeeded", session));
  assert.equal((await purchases()).length, 1);
});

test("a purchase marked with another app gives no access", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  session.metadata.billing_app = "another-app";

  const answer = await deliver(await fake.delivery(COMPLETED, session));
  assert.deepEqual(answer, { status: 200, body: { received: true, outcome: "other-app" } });
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  assert.deepEqual(await purchases(), []);
});

test("a purchase without any app mark gives no access", async (t) => {
  const { deliver, checkout, fake, purchases } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  session.metadata = {};
  const { body } = await deliver(await fake.delivery(COMPLETED, session));
  assert.equal(body.outcome, "other-app");
  assert.deepEqual(await purchases(), []);
});

for (const [mode, livemode] of [["live", false], ["test", true]]) {
  test(`a ${livemode ? "live" : "test"} event is refused when BILLING_MODE is ${mode}`, async (t) => {
    const { billing, checkout, deliver, fake, purchases } = await startApp(t, { mode });
    const { session } = fake.pay((await checkout()).sessionId);

    const answer = await deliver(await fake.delivery(COMPLETED, session, { livemode }));
    assert.deepEqual(answer, { status: 400, body: { received: false, outcome: "mode-mismatch" } });
    assert.equal(await billing.hasAccess(FULL_ACCESS), false);
    assert.deepEqual(await purchases(), []);
  });
}

test("NODE_ENV has no say in which events are accepted", async (t) => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production"; // what Vercel sets in a preview, too
  t.after(() => {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  });
  const { billing, checkout, deliver, fake } = await startApp(t, { mode: "test" });
  const { session } = fake.pay((await checkout()).sessionId);
  assert.equal((await deliver(await fake.delivery(COMPLETED, session))).status, 200);
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("a wrong signature is refused", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  const forged = await fake.delivery(COMPLETED, session, { secret: "whsec_someone_else" });
  assert.deepEqual(await deliver(forged), {
    status: 400,
    body: { received: false, outcome: "invalid-signature" },
  });

  const original = (await fake.delivery(COMPLETED, session))();
  const tampered = new Request(original.url, {
    method: "POST",
    headers: original.headers,
    body: (await original.text()).replace("demo-app", "demo-app "),
  });
  assert.equal((await billing.handleWebhook(tampered)).status, 400);

  const unsigned = new Request(original.url, { method: "POST", body: "{}" });
  assert.equal((await billing.handleWebhook(unsigned)).status, 400);

  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  assert.deepEqual(await purchases(), []);
});

test("a finished checkout that is not paid yet gives no access until the money arrives", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId, { settled: false });

  const first = await deliver(await fake.delivery(COMPLETED, session));
  assert.equal(first.body.outcome, "not-paid");
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);

  fake.settle(session.id);
  await deliver(await fake.delivery("checkout.session.async_payment_succeeded", session));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("the event body is not trusted about payment, only Stripe's answer is", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId, { settled: false });
  const { body } = await deliver(
    await fake.delivery(COMPLETED, { ...session, payment_status: "paid" }),
  );
  assert.equal(body.outcome, "not-paid");
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("a full refund removes access", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);

  const { body } = await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
  assert.equal(body.outcome, "refunded");
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  assert.equal((await purchases())[0].status, "refunded");
});

test("a partial refund keeps access", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id, 100)));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("a refund that fails at the bank gives the access back", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
  await deliver(await fake.delivery("refund.failed", fake.failRefund(intent.id)));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("a refund that arrives before the purchase still wins", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  const early = await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
  assert.equal(early.body.outcome, "unknown-purchase");
  await deliver(await fake.delivery(COMPLETED, session));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("an old answer from Stripe never overwrites a newer one", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);

  // The purchase is read while it is paid, and the answer is slow.
  const slow = fake.holdNext(`GET /v1/payment_intents/${intent.id}`);
  const purchase = deliver(await fake.delivery(COMPLETED, session));
  await slow.reached;
  // Meanwhile the refund is made, delivered, and processed.
  await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
  slow.release();
  const { body } = await purchase;

  assert.equal(body.outcome, "superseded");
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("a dispute removes access, and a won dispute gives it back", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));

  const dispute = fake.dispute(intent.id);
  await deliver(await fake.delivery("charge.dispute.created", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);

  dispute.status = "won";
  await deliver(await fake.delivery("charge.dispute.closed", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("a lost dispute keeps access away, and an inquiry does not remove it", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));

  const dispute = fake.dispute(intent.id, "warning_needs_response");
  await deliver(await fake.delivery("charge.dispute.created", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);

  dispute.status = "lost";
  await deliver(await fake.delivery("charge.dispute.closed", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("a membership gives access until it ends", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const order = await checkout({ product: "membership", price: "monthly" });
  const { session, subscription } = fake.pay(order.sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  assert.equal(await billing.hasAccess(MEMBERSHIP), true);

  subscription.status = "past_due"; // Stripe is still retrying the card
  await deliver(await fake.delivery("customer.subscription.updated", subscription));
  assert.equal(await billing.hasAccess(MEMBERSHIP), true);

  subscription.status = "canceled";
  await deliver(await fake.delivery("customer.subscription.deleted", subscription));
  assert.equal(await billing.hasAccess(MEMBERSHIP), false);
});

test("a refunded membership period removes access until the next one is paid", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const order = await checkout({ product: "membership", price: "monthly" });
  const { session, intent, subscription } = fake.pay(order.sessionId);
  await deliver(await fake.delivery(COMPLETED, session));

  const refund = await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
  assert.equal(refund.body.outcome, "refunded");
  assert.equal(await billing.hasAccess(MEMBERSHIP), false);

  fake.renew(subscription);
  await deliver(await fake.delivery("customer.subscription.updated", subscription));
  assert.equal(await billing.hasAccess(MEMBERSHIP), true);
});

test("without Managed Payments a buyer abroad gets no access and the money back", async (t) => {
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });

  const { status, body } = await deliver(await fake.delivery(COMPLETED, session));
  assert.deepEqual({ status, body }, { status: 200, body: { received: true, outcome: "rejected" } });
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  const charge = fake.tables.charges.get(intent.latest_charge);
  assert.equal(charge.refunded, true);

  // Neither the refund event nor a failed refund may turn it into access.
  await deliver(await fake.delivery("charge.refunded", charge));
  await deliver(await fake.delivery("refund.failed", fake.failRefund(intent.id)));
  assert.equal((await purchases())[0].status, "rejected");
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("without Managed Payments a membership abroad is canceled and refunded", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const order = await checkout({ product: "membership", price: "monthly" });
  const { session, intent, subscription } = fake.pay(order.sessionId, { country: "DE" });
  const { body } = await deliver(await fake.delivery(COMPLETED, session));

  assert.equal(body.outcome, "rejected");
  assert.equal(subscription.status, "canceled");
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, true);
  assert.equal(await billing.hasAccess(MEMBERSHIP), false);
});

test("a refund that fails is tried again on the next delivery", async (t) => {
  silenceErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  const delivery = await fake.delivery(COMPLETED, session);

  fake.failNext("POST /v1/refunds", "Insufficient funds", { code: "balance_insufficient" });
  assert.equal((await deliver(delivery)).status, 500);
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);

  assert.equal((await deliver(delivery)).body.outcome, "rejected");
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, true);
});

test("without a country nothing is granted and nothing is refunded", async (t) => {
  silenceErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: null });
  assert.equal((await deliver(await fake.delivery(COMPLETED, session))).status, 500);
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, false);
});

test("with Managed Payments a buyer abroad gets access", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  for (const price of ["once", "monthly"]) {
    const customerRef = `buyer-${price}`;
    const order = await checkout({ product: "worldwide", price, customerRef, country: "US" });
    const { session } = fake.pay(order.sessionId, { country: "US" });
    await deliver(await fake.delivery(COMPLETED, session));
    assert.equal(await billing.hasAccess({ customerRef, product: "worldwide" }), true);
  }
});

test("an event that fails is reported as failed and works on the next delivery", async (t) => {
  silenceErrors(t);
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  const delivery = await fake.delivery(COMPLETED, session, { id: "evt_retry" });

  fake.failNext("GET /v1/payment_intents", "Stripe is down", { status: 500 });
  assert.deepEqual(await deliver(delivery), {
    status: 500,
    body: { received: false, outcome: "failed" },
  });
  const { rows } = await db.query("SELECT status, attempts FROM billing_events");
  assert.deepEqual(rows, [{ status: "failed", attempts: 1 }]);

  assert.equal((await deliver(delivery)).body.outcome, "active");
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("an event type nobody asked for is accepted and ignored", async (t) => {
  const { db, deliver, fake } = await startApp(t);
  const answer = await deliver(await fake.delivery("customer.created", { id: "cus_1" }));
  assert.deepEqual(answer, { status: 200, body: { received: true, outcome: "ignored" } });
  assert.deepEqual((await db.query("SELECT 1 FROM billing_events")).rows, []);
});

test("a missing webhook secret is a server error, not an open door", async (t) => {
  silenceErrors(t);
  const { createBilling } = await import("../src/index.js");
  const { billing, checkout, db, env, fake } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  const { STRIPE_WEBHOOK_SECRET: _removed, ...incomplete } = env;
  const broken = createBilling({
    config: billing.config,
    db,
    env: incomplete,
    stripeOptions: fake.stripeOptions,
  });
  const response = await broken.handleWebhook((await fake.delivery(COMPLETED, session))());
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /SECRET/);
});

for (const type of ["charge.dispute.updated", "charge.dispute.funds_withdrawn"]) {
  test(`an inquiry that becomes a dispute removes access (${type})`, async (t) => {
    const { billing, checkout, deliver, fake } = await startApp(t);
    const { session, intent } = fake.pay((await checkout()).sessionId);
    await deliver(await fake.delivery(COMPLETED, session));
    const dispute = fake.dispute(intent.id, "warning_needs_response");
    await deliver(await fake.delivery("charge.dispute.created", dispute));
    assert.equal(await billing.hasAccess(FULL_ACCESS), true);

    dispute.status = "needs_response";
    assert.equal((await deliver(await fake.delivery(type, dispute))).body.outcome, "disputed");
    assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  });
}

for (const chargeStaysRefunded of [false, true]) {
  test(`a refund that is canceled gives the access back (charge.refunded stays ${chargeStaysRefunded})`, async (t) => {
    const { billing, checkout, deliver, fake } = await startApp(t);
    const { session, intent } = fake.pay((await checkout()).sessionId);
    await deliver(await fake.delivery(COMPLETED, session));
    await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
    assert.equal(await billing.hasAccess(FULL_ACCESS), false);

    const refund = fake.failRefund(intent.id, { chargeStaysRefunded });
    refund.status = "canceled";
    const { body } = await deliver(await fake.delivery("refund.updated", refund));
    assert.equal(body.outcome, "active");
    assert.equal(await billing.hasAccess(FULL_ACCESS), true);
  });
}

test("a lost dispute that is won late gives the access back", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  const dispute = fake.dispute(intent.id, "lost");
  await deliver(await fake.delivery("charge.dispute.closed", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);

  dispute.status = "won";
  await deliver(await fake.delivery("charge.dispute.funds_reinstated", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), true);
});

test("a dispute under review keeps the access away", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  const dispute = fake.dispute(intent.id, "under_review");
  await deliver(await fake.delivery("charge.dispute.updated", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});
