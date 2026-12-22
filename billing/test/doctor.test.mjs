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
