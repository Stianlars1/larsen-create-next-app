import assert from "node:assert/strict";
import test from "node:test";
import { startApp } from "../test-support/setup.mjs";

/**
 * A buyer abroad is turned away without Managed Payments. No other event may
 * turn that into access, and the money must come back or be asked for.
 */

const COMPLETED = "checkout.session.completed";
const FULL_ACCESS = { customerRef: "buyer-1", product: "full-access" };
const MEMBERSHIP = { customerRef: "buyer-1", product: "membership" };
const MONTHLY = { product: "membership", price: "monthly" };

const watchErrors = (t) => t.mock.method(console, "error", () => {});
const purchaseCheck = async (billing) =>
  (await billing.doctor()).find(({ id }) => id === "purchases");

test("a membership abroad gives no access when canceling it fails first", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const order = await checkout(MONTHLY);
  const { session, intent, subscription } = fake.pay(order.sessionId, { country: "DE" });
  fake.failNext("DELETE /v1/subscriptions", "The key may not do this", { status: 403 });
  assert.equal((await deliver(await fake.delivery(COMPLETED, session))).status, 500);
  assert.equal((await purchaseCheck(billing)).status, "missing");

  const next = await deliver(await fake.delivery("customer.subscription.updated", subscription));
  assert.equal(next.body.outcome, "rejected");
  assert.equal(await billing.hasAccess(MEMBERSHIP), false);
  assert.equal(subscription.status, "canceled", "every later event tries again");
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, true);
  assert.equal((await purchaseCheck(billing)).status, "ok");
});

test("a won dispute does not give a rejected buyer access, it lets the refund through", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  fake.failNext("POST /v1/refunds", "Stripe is down", { status: 500 });
  assert.equal((await deliver(await fake.delivery(COMPLETED, session))).status, 500);

  const dispute = fake.dispute(intent.id);
  await deliver(await fake.delivery("charge.dispute.created", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  dispute.status = "won";
  await deliver(await fake.delivery("charge.dispute.closed", dispute));
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, true);
});

test("an event that overtakes the refund can not undo the rejection", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake, purchases } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  const slow = fake.holdNext("POST /v1/refunds");
  const purchase = deliver(await fake.delivery(COMPLETED, session));
  await slow.reached;
  const charge = fake.tables.charges.get(intent.latest_charge);
  await deliver(await fake.delivery("charge.refunded", charge));
  slow.release();
  await purchase;

  await deliver(await fake.delivery("refund.failed", fake.failRefund(intent.id)));
  assert.equal((await purchases())[0].status, "rejected");
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("a reading from before the rejection does not hide that money is owed", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, db, fake, purchases } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  // The row exists and is not rejected yet, as it is for a purchase from an older version.
  await db.query(
    `INSERT INTO billing_purchases (id, app, product, price, customer_ref, kind, livemode)
     VALUES ($1, 'demo-app', 'full-access', 'once', 'buyer-1', 'payment', false)`,
    [intent.id],
  );
  const slow = fake.holdNext(`GET /v1/payment_intents/${intent.id}`);
  const early = deliver(
    await fake.delivery("charge.refunded", fake.tables.charges.get(intent.latest_charge)),
  );
  await slow.reached;
  fake.failNext("POST /v1/refunds", "Stripe is down", { status: 500 });
  await deliver(await fake.delivery(COMPLETED, session));
  slow.release();
  assert.equal((await early).body.outcome, "superseded");
  assert.deepEqual(
    (await purchases()).map(({ status, refund_due }) => [status, refund_due]),
    [["rejected", true]],
  );
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

for (const chargeStaysRefunded of [false, true]) {
  test(`a refund to a rejected buyer that fails is not lost (charge.refunded stays ${chargeStaysRefunded})`, async (t) => {
    const errors = watchErrors(t);
    const { billing, checkout, deliver, fake } = await startApp(t);
    const { sessionId } = await checkout();
    const { session, intent } = fake.pay(sessionId, { country: "SE" });
    await deliver(await fake.delivery(COMPLETED, session));
    assert.equal((await purchaseCheck(billing)).status, "ok");
    assert.equal(errors.mock.callCount(), 0);

    const failed = fake.failRefund(intent.id, { chargeStaysRefunded });
    const { body } = await deliver(await fake.delivery("refund.failed", failed));
    assert.equal(body.outcome, "rejected");
    assert.match(errors.mock.calls[0].arguments[0], new RegExp(intent.id));
    const check = await purchaseCheck(billing);
    assert.deepEqual([check.status, check.who], ["missing", "owner"]);
    assert.match(check.text, new RegExp(intent.id));

    // Stripe says the seller must now pay another way. Trying again by itself
    // could pay the buyer twice.
    fake.requests.length = 0;
    await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" });
    assert.deepEqual(fake.writes(), []);
  });
}

test("a refund that is refused at once is reported too", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  fake.refuseNextRefund();
  await deliver(await fake.delivery(COMPLETED, session));
  assert.match((await purchaseCheck(billing)).text, new RegExp(intent.id));
});

test("every paid period of a rejected membership is refunded", async (t) => {
  watchErrors(t);
  const { checkout, deliver, fake } = await startApp(t);
  const { session, intent, subscription } = fake.pay((await checkout(MONTHLY)).sessionId, {
    country: "DE",
  });
  fake.failNext("DELETE /v1/subscriptions", "The key may not do this", { status: 403 });
  const delivery = await fake.delivery(COMPLETED, session);
  await deliver(delivery);
  const second = fake.renew(subscription);
  await deliver(delivery);
  for (const { latest_charge } of [intent, second]) {
    assert.equal(fake.tables.charges.get(latest_charge).refunded, true);
  }
});

test("the thank-you page and the webhook may reject the same membership at once", async (t) => {
  const errors = watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { sessionId } = await checkout(MONTHLY);
  const { session, intent } = fake.pay(sessionId, { country: "DE" });
  const slow = fake.holdNext("GET /v1/subscriptions/");
  const webhook = deliver(await fake.delivery(COMPLETED, session));
  await slow.reached;
  const visit = await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" });
  slow.release();
  assert.deepEqual(visit, { access: false, outcome: "rejected" });
  assert.equal((await webhook).status, 200);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, true);
});

/** What the README tells the owner to run after paying a buyer another way. */
const settle = (db, payment) =>
  db.query(
    `UPDATE billing_purchases SET refund_settled = array_append(refund_settled, $1)
     WHERE $1 = ANY (refund_owed)`,
    [payment],
  );

test("a failed refund that was paid another way is not asked for again", async (t) => {
  const errors = watchErrors(t);
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { sessionId } = await checkout();
  const { session, intent } = fake.pay(sessionId, { country: "SE" });
  await deliver(await fake.delivery(COMPLETED, session));
  const failed = fake.failRefund(intent.id);
  await deliver(await fake.delivery("refund.failed", failed));
  assert.match((await purchaseCheck(billing)).text, new RegExp(intent.id));

  await settle(db, intent.id);
  assert.equal((await purchaseCheck(billing)).status, "ok");
  errors.mock.resetCalls();
  await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" });
  await deliver(await fake.delivery("refund.failed", failed));
  assert.equal((await purchaseCheck(billing)).status, "ok");
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(await billing.hasAccess(FULL_ACCESS), false);
});

test("a buyer who was paid another way is not refunded on top of it", async (t) => {
  watchErrors(t);
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  const delivery = await fake.delivery(COMPLETED, session);
  fake.failNext("POST /v1/refunds", "Insufficient funds", { code: "balance_insufficient" });
  assert.equal((await deliver(delivery)).status, 500);

  await settle(db, intent.id);
  assert.equal((await purchaseCheck(billing)).status, "ok");
  assert.equal((await deliver(delivery)).body.outcome, "rejected");
  assert.equal(fake.tables.charges.get(intent.latest_charge).refunded, false);
});

test("settling one period of a rejected membership does not hide another", async (t) => {
  const errors = watchErrors(t);
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { session, intent, subscription } = fake.pay((await checkout(MONTHLY)).sessionId, {
    country: "DE",
  });
  const second = fake.renew(subscription);
  await deliver(await fake.delivery(COMPLETED, session));
  for (const { id } of [intent, second]) {
    await deliver(await fake.delivery("refund.failed", fake.failRefund(id)));
  }
  const { text } = await purchaseCheck(billing);
  assert.ok(text.includes(intent.id) && text.includes(second.id), text);
  const logged = errors.mock.calls.map((call) => call.arguments[0]).join("\n");
  assert.ok(logged.includes(second.id), logged);

  await settle(db, intent.id);
  const seen = async () => {
    const check = await purchaseCheck(billing);
    return [check.status, check.text.includes(intent.id), check.text.includes(second.id)];
  };
  assert.deepEqual(await seen(), ["missing", false, true]);
  await deliver(await fake.delivery("customer.subscription.deleted", subscription));
  assert.deepEqual(await seen(), ["missing", false, true]);
  await settle(db, second.id);
  assert.equal((await purchaseCheck(billing)).status, "ok");
});

test("a refund settled while Stripe is being read stays settled", async (t) => {
  watchErrors(t);
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  await deliver(await fake.delivery(COMPLETED, session));
  const failed = fake.failRefund(intent.id);
  await deliver(await fake.delivery("refund.failed", failed));

  const slow = fake.holdNext(`GET /v1/payment_intents/${intent.id}`);
  const reading = deliver(await fake.delivery("refund.failed", failed));
  await slow.reached;
  await settle(db, intent.id);
  slow.release();
  await reading;
  assert.equal((await purchaseCheck(billing)).status, "ok");
});

test("a rejected membership that could not be canceled is said to be running", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, subscription } = fake.pay((await checkout(MONTHLY)).sessionId, {
    country: "DE",
  });
  fake.failNext("DELETE /v1/subscriptions", "The key may not do this", { status: 403 });
  await deliver(await fake.delivery(COMPLETED, session));
  const { text } = await purchaseCheck(billing);
  assert.match(text, new RegExp(`may still be charged.*${subscription.id}`));
});

test("the owner is told not to pay while a refund may still go through", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent } = fake.pay((await checkout()).sessionId, { country: "SE" });
  fake.failNext("POST /v1/refunds", "Stripe is down", { status: 500 });
  await deliver(await fake.delivery(COMPLETED, session));
  assert.match((await purchaseCheck(billing)).text, new RegExp(`Do not pay before.*${intent.id}`));
});

test("a rejected membership that still runs can not be settled away", async (t) => {
  watchErrors(t);
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { session, subscription } = fake.pay((await checkout(MONTHLY)).sessionId, {
    country: "DE",
  });
  fake.failNext("DELETE /v1/subscriptions", "The key may not do this", { status: 403 });
  await deliver(await fake.delivery(COMPLETED, session));
  await settle(db, subscription.id);
  const { status, text } = await purchaseCheck(billing);
  assert.equal(status, "missing");
  assert.match(text, new RegExp(`may still be charged.*${subscription.id}`));
});

test("a membership that is not undone yet is not named as a payment", async (t) => {
  watchErrors(t);
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, subscription } = fake.pay((await checkout(MONTHLY)).sessionId, {
    country: "DE",
  });
  fake.failNext("DELETE /v1/subscriptions", "The key may not do this", { status: 403 });
  await deliver(await fake.delivery(COMPLETED, session));
  assert.equal((await purchaseCheck(billing)).text.split(subscription.id).length, 2);
});

test("refund_due is true until every payment owed is settled", async (t) => {
  const { db } = await startApp(t);
  await db.query(
    `INSERT INTO billing_purchases
       (id, app, product, price, customer_ref, kind, livemode, status, refund_owed)
     VALUES ('sub_1', 'demo-app', 'membership', 'monthly', 'buyer-1', 'subscription', false,
       'rejected', '{pi_1,pi_2}')`,
  );
  const due = async () => (await db.query("SELECT refund_due FROM billing_purchases")).rows[0].refund_due;
  const seen = [await due()];
  for (const payment of ["pi_1", "pi_2"]) {
    await settle(db, payment);
    seen.push(await due());
  }
  assert.deepEqual(seen, [true, true, false]);
});
