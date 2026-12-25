import assert from "node:assert/strict";
import test from "node:test";
import { applyCatalog, planCatalog } from "../src/catalog.js";
import { parseConfig } from "../src/index.js";
import { startFakeStripe } from "../test-support/fake-stripe.mjs";
import { exampleConfig, startApp } from "../test-support/setup.mjs";

async function emptyAccount(t, mode = "test") {
  const fake = await startFakeStripe({ mode });
  t.after(() => fake.close());
  return fake;
}

/** What a buyer meets, without the ids that differ between accounts. */
const visibleCatalog = (fake) =>
  [...fake.tables.prices.values()].map((price) => ({
    lookup_key: price.lookup_key,
    amount: price.unit_amount,
    currency: price.currency,
    interval: price.recurring?.interval ?? null,
    tax_behavior: price.tax_behavior,
    product: fake.tables.products.get(price.product).name,
    tax_code: fake.tables.products.get(price.product).tax_code,
  }));

test("applying twice in a row makes no changes the second time", async (t) => {
  const fake = await emptyAccount(t);
  const config = parseConfig(exampleConfig());
  const first = await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  assert.equal(first.changes.length, 8); // three products and five prices
  assert.equal(fake.writes().length, 8);

  fake.requests.length = 0;
  const second = await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  assert.deepEqual(second.changes, []);
  assert.deepEqual(fake.writes(), []);
});

test("a plan changes nothing at Stripe", async (t) => {
  const fake = await emptyAccount(t);
  const plan = await planCatalog({ stripe: fake.stripe, config: parseConfig(exampleConfig()) });
  assert.equal(plan.changes.length, 8);
  assert.deepEqual(fake.writes(), []);
});

test("test and live get the same catalog from the same file", async (t) => {
  const config = parseConfig(exampleConfig());
  const sandbox = await emptyAccount(t, "test");
  const live = await emptyAccount(t, "live");
  await applyCatalog({ stripe: sandbox.stripe, config, mode: "test" });
  await applyCatalog({ stripe: live.stripe, config, mode: "live", confirm: "demo-app" });
  assert.deepEqual(visibleCatalog(live), visibleCatalog(sandbox));
  assert.equal(visibleCatalog(live)[0].lookup_key, "demo-app.full-access.once");
});

test("a new amount makes a new price and moves the lookup key, and members keep theirs", async (t) => {
  const { billing, checkout, fake } = await startApp(t);
  const order = await checkout({ product: "membership", price: "monthly" });
  const { subscription } = fake.pay(order.sessionId);
  const oldPrice = fake.tables.prices.get(subscription._price);
  assert.equal(oldPrice.lookup_key, "demo-app.membership.monthly");

  const raised = exampleConfig();
  raised.products[1].prices[0].amount = 5900;
  const { changes } = await applyCatalog({
    stripe: fake.stripe,
    config: parseConfig(raised),
    mode: "test",
  });
  assert.deepEqual(changes.map(({ action, key }) => [action, key]), [
    ["replace-price", "demo-app.membership.monthly"],
  ]);

  const { data } = await fake.stripe.v1.prices.list({ lookup_keys: ["demo-app.membership.monthly"] });
  assert.equal(data.length, 1);
  assert.equal(data[0].unit_amount, 5900);
  assert.notEqual(data[0].id, oldPrice.id);

  assert.equal(subscription._price, oldPrice.id, "the member still pays the old price");
  assert.deepEqual([oldPrice.unit_amount, oldPrice.active], [4900, true]);
  assert.equal(billing.config.products[1].prices[0].amount, 4900);
});

for (const [field, value] of [["taxBehavior", "exclusive"], ["currency", "eur"], ["interval", "year"]]) {
  test(`a changed ${field} also makes a new price`, async (t) => {
    const fake = await emptyAccount(t);
    await applyCatalog({ stripe: fake.stripe, config: parseConfig(exampleConfig()), mode: "test" });
    const changed = exampleConfig();
    changed.products[1].prices[0][field] = value;
    const { changes } = await applyCatalog({
      stripe: fake.stripe,
      config: parseConfig(changed),
      mode: "test",
    });
    assert.deepEqual(changes.map(({ action }) => action), ["replace-price"]);
  });
}

test("a changed product text updates the product and leaves the prices alone", async (t) => {
  const fake = await emptyAccount(t);
  await applyCatalog({ stripe: fake.stripe, config: parseConfig(exampleConfig()), mode: "test" });
  const changed = exampleConfig();
  changed.products[0].name = "Demo App, all of it";
  delete changed.products[0].description;
  const config = parseConfig(changed);
  const { changes } = await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  assert.deepEqual(changes.map(({ action }) => action), ["update-product"]);
  const product = fake.tables.products.get("demo-app_full-access");
  assert.deepEqual([product.name, product.description], ["Demo App, all of it", null]);
  assert.deepEqual((await planCatalog({ stripe: fake.stripe, config })).changes, []);
});

test("an archived product or price is brought back, not duplicated", async (t) => {
  const fake = await emptyAccount(t);
  const config = parseConfig(exampleConfig());
  await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  fake.tables.products.get("demo-app_full-access").active = false;
  [...fake.tables.prices.values()][0].active = false;

  const { changes } = await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  assert.deepEqual(changes.map(({ action }) => action), ["update-product", "activate-price"]);
  assert.equal(fake.tables.prices.size, 5);
});

test("a catalog with more prices than one Stripe request can look up", async (t) => {
  const fake = await emptyAccount(t);
  const large = exampleConfig();
  large.products = Array.from({ length: 12 }, (_, index) => ({
    ...large.products[0],
    key: `part-${index}`,
  }));
  const config = parseConfig(large);
  await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  assert.deepEqual((await planCatalog({ stripe: fake.stripe, config })).changes, []);
  assert.equal(fake.tables.prices.size, 12);
});

test("live needs the app's name as confirmation", async (t) => {
  const fake = await emptyAccount(t, "live");
  const config = parseConfig(exampleConfig());
  for (const confirm of [undefined, "", "another-app", true]) {
    await assert.rejects(applyCatalog({ stripe: fake.stripe, config, mode: "live", confirm }), {
      code: "confirmation-required",
    });
  }
  assert.deepEqual(fake.requests, [], "nothing may reach Stripe before the confirmation");
});

test("live refuses an account that already holds another app", async (t) => {
  const fake = await emptyAccount(t, "live");
  const other = parseConfig({ ...exampleConfig(), app: "second-app" });
  await applyCatalog({ stripe: fake.stripe, config: other, mode: "live", confirm: "second-app" });
  fake.requests.length = 0;

  const config = parseConfig(exampleConfig());
  await assert.rejects(
    applyCatalog({ stripe: fake.stripe, config, mode: "live", confirm: "demo-app" }),
    { code: "other-app-in-account", message: /second-app/ },
  );
  assert.deepEqual(fake.writes(), []);
});

test("a sandbox may hold several apps, and the plan says so", async (t) => {
  const fake = await emptyAccount(t);
  const other = parseConfig({ ...exampleConfig(), app: "second-app" });
  await applyCatalog({ stripe: fake.stripe, config: other, mode: "test" });
  const config = parseConfig(exampleConfig());
  const { otherApps } = await applyCatalog({ stripe: fake.stripe, config, mode: "test" });
  assert.deepEqual(otherApps, ["second-app"]);
  assert.deepEqual((await planCatalog({ stripe: fake.stripe, config })).changes, []);
});
