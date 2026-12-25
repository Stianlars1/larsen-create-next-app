import assert from "node:assert/strict";
import test from "node:test";
import { claimEvent, completeEvent, failEvent } from "../src/claims.js";
import { ensureSchema } from "../src/index.js";
import { openDatabase } from "../test-support/setup.mjs";

const EVENT = { app: "demo-app", eventId: "evt_1", eventType: "charge.refunded", livemode: false };

async function database(t) {
  const { db, close } = await openDatabase();
  t.after(close);
  await ensureSchema(db);
  return db;
}

/** The function that held the event died, and its lease ran out. */
const expireLease = (db) =>
  db.query("UPDATE billing_events SET lease_expires_at = now() - interval '1 second'");

test("only one of many simultaneous workers gets the event", async (t) => {
  const db = await database(t);
  const claims = await Promise.all(Array.from({ length: 8 }, () => claimEvent(db, EVENT)));
  assert.equal(claims.filter(({ kind }) => kind === "claimed").length, 1);
  assert.equal(claims.filter(({ kind }) => kind === "busy").length, 7);
});

test("a completed event is told apart from one that is being worked on", async (t) => {
  const db = await database(t);
  const { claim } = await claimEvent(db, EVENT);
  assert.equal((await claimEvent(db, EVENT)).kind, "busy");
  assert.equal(await completeEvent(db, claim), true);
  assert.equal((await claimEvent(db, EVENT)).kind, "completed");
});

test("a failed event can be claimed again at once", async (t) => {
  const db = await database(t);
  const first = await claimEvent(db, EVENT);
  assert.equal(await failEvent(db, first.claim, new Error("x".repeat(5000))), true);
  const { rows } = await db.query("SELECT length(last_error) AS length FROM billing_events");
  assert.equal(rows[0].length, 500);

  const second = await claimEvent(db, EVENT);
  assert.equal(second.kind, "claimed");
  assert.equal(second.claim.attempt, 2);
});

test("a worker that lost its lease can neither complete nor fail the event", async (t) => {
  const db = await database(t);
  const stale = await claimEvent(db, EVENT);
  await expireLease(db);
  const winner = await claimEvent(db, EVENT);
  assert.equal(winner.kind, "claimed");

  assert.equal(await completeEvent(db, stale.claim), false);
  assert.equal(await failEvent(db, stale.claim, new Error("late")), false);
  assert.equal(await completeEvent(db, winner.claim), true);
});

test("two apps in one database do not take each other's events", async (t) => {
  const db = await database(t);
  await claimEvent(db, EVENT);
  assert.equal((await claimEvent(db, { ...EVENT, app: "second-app" })).kind, "claimed");
});

test("the schema can be applied twice without losing rows", async (t) => {
  const db = await database(t);
  await claimEvent(db, EVENT);
  await ensureSchema(db);
  assert.equal((await db.query("SELECT 1 FROM billing_events")).rows.length, 1);
});
