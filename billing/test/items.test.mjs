import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig } from "../src/index.js";
import { exampleConfig, startApp } from "../test-support/setup.mjs";

/** One price, bought again for each thing: a product with `perItem`. */

const COMPLETED = "checkout.session.completed";
const LICENSE = { product: "report", price: "once" };

function configWithItems() {
  const config = exampleConfig();
  config.products.push({
    key: "report",
    name: "Demo App report",
    taxCode: "txcd_10103001",
    managed: false,
    perItem: true,
    prices: [{ key: "once", amount: 1900, currency: "nok", taxBehavior: "inclusive" }],
  });
  return config;
}

async function startShop(t) {
  const app = await startApp(t, { config: configWithItems() });
  const access = (item, customerRef = "buyer-1") =>
    app.billing.hasAccess({ customerRef, product: "report", item });
  const buy = async (item) => {
    const { sessionId } = await app.checkout({ ...LICENSE, item });
    const { session, intent } = app.fake.pay(sessionId);
    const delivery = await app.fake.delivery(COMPLETED, session);
    return { delivery, intent, sessionId, answer: await app.deliver(delivery) };
  };
  return { ...app, access, buy };
}

test("one buyer buys the same product twice and gets each item", async (t) => {
  const { access, buy, purchases } = await startShop(t);
  assert.equal((await buy("report-1")).answer.body.outcome, "active");
  assert.deepEqual([await access("report-1"), await access("report-2")], [true, false]);
  assert.equal((await buy("report-2")).answer.body.outcome, "active");
  assert.deepEqual([await access("report-1"), await access("report-2")], [true, true]);
  assert.equal(await access("report-1", "buyer-2"), false);
  assert.equal((await purchases()).length, 2);
});

test("one purchase of an item still gives access once", async (t) => {
  const { access, billing, buy, checkout, deliver, purchases } = await startShop(t);
  const { delivery, sessionId } = await buy("report-1");
  assert.equal((await deliver(delivery)).body.outcome, "duplicate");
  await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" });
  assert.equal((await purchases()).length, 1);
  assert.equal(await access("report-1"), true);
  await assert.rejects(checkout({ ...LICENSE, item: "report-1" }), { code: "already-has-access" });
});

test("a refund of one item leaves the other", async (t) => {
  const { access, buy, deliver, fake } = await startShop(t);
  const first = await buy("report-1");
  await buy("report-2");
  await deliver(await fake.delivery("charge.refunded", fake.refund(first.intent.id)));
  assert.deepEqual([await access("report-1"), await access("report-2")], [false, true]);
  assert.equal((await buy("report-1")).answer.body.outcome, "active", "it may be bought again");
});

test("the thank-you page is told which item was paid for", async (t) => {
  const { billing, checkout, fake } = await startShop(t);
  const { sessionId } = await checkout({ ...LICENSE, item: "report-7" });
  fake.pay(sessionId);
  assert.deepEqual(await billing.confirmCheckout({ sessionId, customerRef: "buyer-1" }), {
    access: true,
    outcome: "active",
    item: "report-7",
  });
});

test("the item is named exactly when the product is sold per item", async (t) => {
  const { access, billing, checkout, fake } = await startShop(t);
  for (const item of [undefined, "", "a b", "x".repeat(201), 7]) {
    await assert.rejects(checkout({ ...LICENSE, item }), { code: "invalid-item" });
    await assert.rejects(access(item), { code: "invalid-item" });
  }
  await assert.rejects(checkout({ item: "report-1" }), { code: "invalid-item" });
  await assert.rejects(
    billing.hasAccess({ customerRef: "buyer-1", product: "full-access", item: "report-1" }),
    { code: "invalid-item" },
  );
  assert.deepEqual(fake.requests, []);
});

test("perItem is true, false, or left out", () => {
  const config = configWithItems();
  assert.equal(parseConfig(config).products.at(-1).perItem, true);
  config.products.at(-1).perItem = "yes";
  assert.throws(() => parseConfig(config), { code: "invalid-config", message: /\.perItem: / });
});

const purchaseCheck = async (billing) =>
  (await billing.doctor()).find(({ id }) => id === "purchases");

test("two items are not a double purchase, the same item twice is", async (t) => {
  const { billing, buy, checkout, deliver, fake } = await startShop(t);
  await buy("report-1");
  const tabs = [
    await checkout({ ...LICENSE, item: "report-2" }),
    await checkout({ ...LICENSE, item: "report-2" }),
  ];
  const [first, second] = tabs.map(({ sessionId }) => fake.pay(sessionId));
  await deliver(await fake.delivery(COMPLETED, first.session));
  assert.equal((await purchaseCheck(billing)).status, "ok");

  await deliver(await fake.delivery(COMPLETED, second.session));
  const { status, text } = await purchaseCheck(billing);
  assert.equal(status, "missing");
  assert.ok(text.includes(first.intent.id) && text.includes(second.intent.id), text);
});
