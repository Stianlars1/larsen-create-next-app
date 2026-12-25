import assert from "node:assert/strict";
import test from "node:test";
import { startApp } from "../test-support/setup.mjs";

/** Access to a membership follows the last period that was paid. */

const MEMBERSHIP = { customerRef: "buyer-1", product: "membership" };

async function startMember(t) {
  const app = await startApp(t);
  const { sessionId } = await app.checkout({ product: "membership", price: "monthly" });
  const { session, intent, subscription } = app.fake.pay(sessionId);
  const send = async (type, object) => (await app.deliver(await app.fake.delivery(type, object))).body.outcome;
  await send("checkout.session.completed", session);
  return { ...app, intent, send, subscription, access: () => app.billing.hasAccess(MEMBERSHIP) };
}

test("a refunded member gets access again when the next period is paid, not when it starts", async (t) => {
  const { access, fake, intent, send, subscription } = await startMember(t);
  await send("charge.refunded", fake.refund(intent.id));
  assert.equal(await access(), false);

  fake.renew(subscription, { settled: false });
  await send("customer.subscription.updated", subscription);
  assert.equal(await access(), false, "the new period is not paid yet");
  subscription.status = "past_due";
  await send("customer.subscription.updated", subscription);
  assert.equal(await access(), false, "the card was refused");

  subscription.status = "active";
  assert.equal(await send("invoice.paid", fake.payInvoice(subscription)), "active");
  assert.equal(await access(), true);
});

test("a member who has paid keeps access while the next payment is on its way", async (t) => {
  const { access, fake, send, subscription } = await startMember(t);
  fake.renew(subscription, { settled: false });
  await send("customer.subscription.updated", subscription);
  assert.equal(await access(), true);
});

test("a period that costs nothing counts as paid", async (t) => {
  const { access, fake, send, subscription } = await startMember(t);
  fake.renew(subscription, { amount: 0 });
  await send("customer.subscription.updated", subscription);
  assert.equal(await access(), true);
});

test("a subscription without a paid invoice gives no access", async (t) => {
  const { access, fake, send, subscription } = await startMember(t);
  fake.tables.invoices.get(subscription.latest_invoice).status = "void";
  assert.equal(await send("customer.subscription.updated", subscription), "pending");
  assert.equal(await access(), false);
});

test("a dispute about an earlier period removes access, and a won one gives it back", async (t) => {
  const { access, billing, fake, intent, send, subscription } = await startMember(t);
  fake.renew(subscription);
  await send("invoice.paid", fake.tables.invoices.get(subscription.latest_invoice));
  assert.equal(await access(), true);

  const dispute = fake.dispute(intent.id);
  assert.equal(await send("charge.dispute.created", dispute), "disputed");
  assert.equal(await access(), false);
  dispute.status = "lost";
  await send("charge.dispute.closed", dispute);
  fake.renew(subscription);
  await send("invoice.paid", fake.tables.invoices.get(subscription.latest_invoice));
  assert.equal(await access(), false, "a lost dispute is not forgotten by the next payment");

  const check = (await billing.doctor()).find(({ id }) => id === "purchases");
  assert.equal(check.status, "missing", "it is still charged, without giving access");
  assert.match(check.text, new RegExp(subscription.id));

  dispute.status = "won";
  await send("charge.dispute.closed", dispute);
  assert.equal(await access(), true);
});

test("a refund of an earlier period does not touch the current one", async (t) => {
  const { access, fake, intent, send, subscription } = await startMember(t);
  fake.renew(subscription);
  await send("charge.refunded", fake.refund(intent.id));
  assert.equal(await access(), true);
});

test("a failed refund gives access back, also when the charge still counts as refunded", async (t) => {
  const { access, fake, intent, send } = await startMember(t);
  await send("charge.refunded", fake.refund(intent.id));
  assert.equal(await access(), false);
  await send("refund.failed", fake.failRefund(intent.id, { chargeStaysRefunded: true }));
  assert.equal(await access(), true);
});

test("an invoice that belongs to no purchase is left alone", async (t) => {
  const { fake, send } = await startMember(t);
  const stranger = { id: "sub_other", latest_invoice: null };
  fake.renew(stranger);
  assert.equal(
    await send("invoice.paid", fake.tables.invoices.get(stranger.latest_invoice)),
    "unknown-purchase",
  );
});

test("a lost dispute counts, also about a period that was refunded", async (t) => {
  const { access, fake, intent, send, subscription } = await startMember(t);
  await send("charge.refunded", fake.refund(intent.id));
  fake.renew(subscription);
  await send("charge.dispute.closed", fake.dispute(intent.id, "lost"));
  assert.equal(await access(), false);
});
