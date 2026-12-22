import assert from "node:assert/strict";
import test from "node:test";
import { startApp } from "../test-support/setup.mjs";

const byId = (checks) => Object.fromEntries(checks.map((check) => [check.id, check]));

test("inside the app doctor also looks at the database", async (t) => {
  t.mock.method(console, "error", () => {});
  const { billing, checkout, db, deliver, fake } = await startApp(t);
  assert.equal(byId(await billing.doctor()).database.status, "ok");

  const { session } = fake.pay((await checkout()).sessionId);
  fake.failNext("GET /v1/payment_intents", "Stripe is down", { status: 500 });
  await deliver(await fake.delivery("checkout.session.completed", session, { id: "evt_stuck" }));
  const { database } = byId(await billing.doctor());
  assert.equal(database.status, "missing");
  assert.match(database.text, /evt_stuck/);

  await db.query("DROP TABLE billing_events");
  const without = byId(await billing.doctor()).database;
  assert.equal(without.status, "missing");
  assert.match(without.text, /schema/);
});

test("a key without permission gives an unknown, not a false alarm", async (t) => {
  const { billing, fake } = await startApp(t);
  fake.failNext("GET /v1/webhook_endpoints", "The provided key does not have the required permissions", {
    status: 403,
  });
  const { webhook, catalog } = byId(await billing.doctor());
  assert.equal(webhook.status, "unknown");
  assert.equal(catalog.status, "ok");
});

test("an account with another app is reported in live", async (t) => {
  const { billing, fake } = await startApp(t, { mode: "live" });
  assert.equal(byId(await billing.doctor())["other-apps"].status, "ok");
  await fake.stripe.v1.products.create({ name: "Other", metadata: { billing_app: "second-app" } });
  const check = byId(await billing.doctor())["other-apps"];
  assert.deepEqual([check.status, check.who], ["missing", "owner"]);
  assert.match(check.text, /second-app/);
});

test("Managed Payments is only mentioned when a product uses it", async (t) => {
  const { exampleConfig } = await import("../test-support/setup.mjs");
  const config = exampleConfig();
  config.products = config.products.filter(({ managed }) => !managed);
  const { billing } = await startApp(t, { config });
  assert.equal(byId(await billing.doctor())["managed-payments"], undefined);
});

test("another app's endpoint does not count, and an unmarked one is named", async (t) => {
  const { billing, fake } = await startApp(t);
  const endpoint = { enabled_events: ["*"] };
  await fake.stripe.v1.webhookEndpoints.create({
    ...endpoint,
    url: "https://second-app.test/hook",
    metadata: { billing_app: "second-app" },
  });
  assert.equal(byId(await billing.doctor()).webhook.status, "missing");
  await fake.stripe.v1.webhookEndpoints.create({ ...endpoint, url: "https://by-hand.test/hook" });
  assert.equal(byId(await billing.doctor()).webhook.status, "missing");
  await fake.stripe.v1.webhookEndpoints.create({
    ...endpoint,
    url: "https://demo-app.test/hook",
    metadata: { billing_app: "demo-app" },
  });
  const { webhook } = byId(await billing.doctor());
  assert.deepEqual([webhook.status, webhook.text], ["ok", "https://demo-app.test/hook"]);
});

test("the webhook secret is only confirmed by an event that was accepted", async (t) => {
  const { billing, checkout, deliver, fake } = await startApp(t);
  assert.equal(byId(await billing.doctor())["webhook-secret"].status, "unknown");
  const { session } = fake.pay((await checkout()).sessionId);
  await deliver(await fake.delivery("checkout.session.completed", session, { secret: "whsec_old" }));
  assert.equal(byId(await billing.doctor())["webhook-secret"].status, "unknown");
  await deliver(await fake.delivery("checkout.session.completed", session));
  assert.equal(byId(await billing.doctor())["webhook-secret"].status, "ok");
});

test("a failed live event is not counted in test, even in a shared database", async (t) => {
  const { billing, db } = await startApp(t);
  await db.query(
    `INSERT INTO billing_events (app, event_id, event_type, livemode, status)
     VALUES ('demo-app', 'evt_live', 'charge.refunded', true, 'failed')`,
  );
  assert.equal(byId(await billing.doctor()).database.status, "ok");
});

test("what happens after the last failed charge is only asked about for memberships", async (t) => {
  const { exampleConfig } = await import("../test-support/setup.mjs");
  const { billing } = await startApp(t);
  const check = byId(await billing.doctor())["late-payments"];
  assert.deepEqual([check.status, check.who], ["by-hand", "owner"]);

  const config = exampleConfig();
  config.products = config.products.filter(({ key }) => key === "full-access");
  const { billing: oneTime } = await startApp(t, { config });
  assert.equal(byId(await oneTime.doctor())["late-payments"], undefined);
});

for (const [whose, app, livemode] of [["live", "demo-app", true], ["another app's", "second-app", false]]) {
  test(`${whose} purchases in a shared database are not this app's problem in test`, async (t) => {
    const { billing, db } = await startApp(t);
    for (const [id, kind, status, owed] of [
      ["pi_owed", "payment", "rejected", "{pi_owed}"],
      ["sub_running", "subscription", "rejected", "{sub_running}"],
      ["sub_refunded", "subscription", "refunded", "{}"],
    ]) {
      await db.query(
        `INSERT INTO billing_purchases
           (id, app, product, price, customer_ref, kind, livemode, status, refund_owed)
         VALUES ($1, $2, 'membership', 'monthly', 'buyer-1', $3, $4, $5, $6::text::text[])`,
        [id, app, kind, livemode, status, owed],
      );
    }
    const { purchases } = byId(await billing.doctor());
    assert.deepEqual([purchases.status, purchases.text], ["ok", "No purchase needs attention."]);
  });
}
