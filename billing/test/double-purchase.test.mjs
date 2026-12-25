import assert from "node:assert/strict";
import test from "node:test";
import { startApp } from "../test-support/setup.mjs";

/** Nobody pays twice for the same thing without somebody seeing it. */

const COMPLETED = "checkout.session.completed";
const MONTHLY = { product: "membership", price: "monthly" };

const purchaseCheck = async (billing) =>
  (await billing.doctor()).find(({ id }) => id === "purchases");

for (const [what, order] of [["memberships", MONTHLY], ["one-time purchases", {}]]) {
  test(`two ${what} from two open tabs are reported until one is gone`, async (t) => {
    const { billing, checkout, deliver, fake, purchases } = await startApp(t);
    const tabs = [await checkout(order), await checkout(order)];
    const paid = tabs.map(({ sessionId }) => fake.pay(sessionId));
    await deliver(await fake.delivery(COMPLETED, paid[0].session));
    assert.equal((await purchaseCheck(billing)).status, "ok");
    await deliver(await fake.delivery(COMPLETED, paid[1].session));

    const check = await purchaseCheck(billing);
    assert.deepEqual([check.status, check.who], ["missing", "owner"]);
    for (const { id } of await purchases()) assert.ok(check.text.includes(id), check.text);
    assert.equal(check.text.includes("buyer-1"), false);

    const [{ intent, subscription }] = paid;
    if (subscription) {
      subscription.status = "canceled";
      await deliver(await fake.delivery("customer.subscription.deleted", subscription));
    } else {
      await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));
    }
    assert.equal((await purchaseCheck(billing)).status, "ok");
  });
}

test("a member who was refunded can not start a second membership beside the first", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  const { session, intent, subscription } = fake.pay((await checkout(MONTHLY)).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  await deliver(await fake.delivery("charge.refunded", fake.refund(intent.id)));

  await assert.rejects(checkout(MONTHLY), { code: "still-running" });
  assert.match((await purchaseCheck(billing)).text, new RegExp(subscription.id));

  subscription.status = "canceled";
  await deliver(await fake.delivery("customer.subscription.deleted", subscription));
  assert.equal((await purchaseCheck(billing)).status, "ok");
  assert.ok((await checkout(MONTHLY)).url);
});

test("a buyer whose payment could not be read yet is not charged again", async (t) => {
  t.mock.method(console, "error", () => {});
  const { checkout, deliver, fake } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  fake.failNext("GET /v1/payment_intents", "Stripe is down", { status: 500 });
  await deliver(await fake.delivery(COMPLETED, session));
  await assert.rejects(checkout(), { code: "still-running" });
});

test("two buyers of the same product are not a double purchase", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  for (const customerRef of ["buyer-1", "buyer-2"]) {
    const { session } = fake.pay((await checkout({ customerRef })).sessionId);
    await deliver(await fake.delivery(COMPLETED, session));
  }
  assert.equal((await purchaseCheck(billing)).status, "ok");
});

test("a test purchase and a live one in a shared database are not a double purchase", async (t) => {
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  const { session } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery(COMPLETED, session));
  await db.query(
    `INSERT INTO billing_purchases
       (id, app, product, price, customer_ref, kind, livemode, status)
     VALUES ('pi_live', 'demo-app', 'full-access', 'once', 'buyer-1', 'payment', true, 'active')`,
  );
  assert.equal((await purchaseCheck(billing)).status, "ok");
});
