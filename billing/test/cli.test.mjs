import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runCli } from "../src/cli.js";
import { WEBHOOK_EVENTS } from "../src/index.js";
import { KEYS, startFakeStripe } from "../test-support/fake-stripe.mjs";
import { exampleConfig } from "../test-support/setup.mjs";

const bin = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
const URL_FLAG = ["--url", "https://demo-app.test/api/webhooks/stripe"];

/** An app folder with a `vercel` command that only writes down what it was given. */
async function appFolder(t, { mode = "test", config = exampleConfig() } = {}) {
  const fake = await startFakeStripe({ mode });
  const cwd = mkdtempSync(join(tmpdir(), "lu-billing-cli-"));
  t.after(async () => {
    await fake.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(join(cwd, "app.config.json"), JSON.stringify(config));
  const vercel = join(cwd, "vercel");
  writeFileSync(
    vercel,
    `#!/bin/sh
echo "$@" >> "${cwd}/vercel-args"
if [ "$2" = "ls" ]; then [ ! -f "${cwd}/not-linked" ]; exit $?; fi
if [ -f "${cwd}/refuse" ]; then cat; exit 1; fi
cat > "${cwd}/vercel-stdin"
`,
  );
  chmodSync(vercel, 0o755);

  const run = async (...argv) => {
    let output = "";
    const code = await runCli({
      argv,
      cwd,
      env: { PATH: `${cwd}:${process.env.PATH}`, STRIPE_SECRET_KEY: KEYS[mode] },
      write: (text) => (output += text),
      stripeOptions: fake.stripeOptions,
    });
    return { code, output };
  };
  const read = (name) => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), "utf8") : null);
  return { cwd, fake, read, run, touch: (name) => writeFileSync(join(cwd, name), "") };
}

test("the catalog is only shown unless apply is written out", async (t) => {
  const { fake, run } = await appFolder(t);
  for (const argv of [["catalog"], ["catalog", "plan"]]) {
    const { code, output } = await run(...argv);
    assert.equal(code, 0);
    assert.match(output, /create-price demo-app\.full-access\.once: 9900 nok once, tax inclusive/);
    assert.match(output, /Fake account/);
    assert.match(output, /Nothing was written/);
  }
  assert.deepEqual(fake.writes(), []);

  assert.equal((await run("catalog", "apply")).code, 0);
  assert.match((await run("catalog", "apply")).output, /already matches/);
});

test("live needs --live, a live key, and the app's name", async (t) => {
  const { fake, run } = await appFolder(t, { mode: "live" });
  const forgotten = await run("catalog", "apply");
  assert.equal(forgotten.code, 1);
  assert.match(forgotten.output, /is a live key, and this is test/);

  const unconfirmed = await run("catalog", "apply", "--live");
  assert.equal(unconfirmed.code, 1);
  assert.match(unconfirmed.output, /--confirm demo-app/);
  assert.deepEqual(fake.writes(), []);

  assert.equal((await run("catalog", "apply", "--live", "--confirm", "demo-app")).code, 0);
  assert.equal(fake.tables.prices.size, 5);
});

test("the webhook secret goes to Vercel and is never printed", async (t) => {
  const { fake, read, run } = await appFolder(t, { mode: "live" });
  const plan = await run("webhook", "--live", ...URL_FLAG);
  assert.equal(plan.code, 0);
  assert.match(plan.output, /Nothing was written/);
  assert.deepEqual(fake.writes(), []);

  const { code, output } = await run("webhook", "apply", "--live", "--confirm", "demo-app", ...URL_FLAG);
  assert.equal(code, 0, output);
  const [endpoint] = fake.tables.endpoints.values();
  assert.deepEqual([...endpoint.enabled_events].sort(), [...WEBHOOK_EVENTS].sort());
  assert.equal(read("vercel-stdin"), endpoint.secret);
  assert.match(read("vercel-args"), /^env add STRIPE_WEBHOOK_SECRET production /m);
  assert.equal(output.includes(endpoint.secret), false);
  assert.equal(read("vercel-args").includes(endpoint.secret), false);
});

test("a test webhook goes to the preview environment", async (t) => {
  const { read, run } = await appFolder(t);
  assert.equal((await run("webhook", "apply", ...URL_FLAG)).code, 0);
  assert.match(read("vercel-args"), /^env add STRIPE_WEBHOOK_SECRET preview /m);
});

test("when Vercel refuses the secret, the endpoint is taken away again", async (t) => {
  const { fake, run, touch } = await appFolder(t);
  touch("refuse"); // this vercel prints what it was given, and fails
  const { code, output } = await run("webhook", "apply", ...URL_FLAG);
  assert.equal(code, 1);
  assert.equal(fake.tables.endpoints.size, 0);
  assert.doesNotMatch(output, /whsec_/);
});

test("no endpoint is made while the folder is not connected to Vercel", async (t) => {
  const { fake, run, touch } = await appFolder(t);
  touch("not-linked");
  const { code, output } = await run("webhook", "apply", ...URL_FLAG);
  assert.equal(code, 1);
  assert.match(output, /vercel link/);
  assert.deepEqual(fake.writes(), []);
});

test("an endpoint that exists is repaired, and its secret is left alone", async (t) => {
  const { fake, read, run } = await appFolder(t);
  await run("webhook", "apply", ...URL_FLAG);
  const [endpoint] = fake.tables.endpoints.values();
  const secret = read("vercel-stdin");
  assert.match((await run("webhook", "apply", ...URL_FLAG)).output, /already set up/);

  endpoint.enabled_events = ["charge.refunded"];
  endpoint.status = "disabled";
  assert.equal((await run("webhook", "apply", ...URL_FLAG)).code, 0);
  assert.deepEqual([...endpoint.enabled_events].sort(), [...WEBHOOK_EVENTS].sort());
  assert.equal(endpoint.status, "enabled");
  assert.equal(fake.tables.endpoints.size, 1);
  assert.equal(read("vercel-stdin"), secret);
});

test("the webhook needs a complete https address", async (t) => {
  const { run } = await appFolder(t);
  assert.match((await run("webhook")).output, /--url/);
  for (const url of ["http://demo-app.test/hook", "demo-app.test"]) {
    assert.equal((await run("webhook", "apply", "--url", url)).code, 1);
  }
});

test("doctor names what is missing, who does it, and fails until it is done", async (t) => {
  const { fake, run } = await appFolder(t, { mode: "live" });
  fake.account.payouts_enabled = false;
  const before = await run("doctor", "--live");
  assert.equal(before.code, 1);
  assert.match(before.output, /missing +owner +account/);
  assert.match(before.output, /missing +agent +catalog/);
  assert.match(before.output, /missing +agent +webhook/);
  assert.match(before.output, /by hand +owner +managed-payments/);
  assert.deepEqual(fake.writes(), []);

  fake.account.payouts_enabled = true;
  await run("catalog", "apply", "--live", "--confirm", "demo-app");
  await run("webhook", "apply", "--live", "--confirm", "demo-app", ...URL_FLAG);
  const after = await run("doctor", "--live");
  assert.equal(after.code, 0, after.output);
  assert.doesNotMatch(after.output, /missing/);
});

test("keys can come from a file, and the environment wins", async (t) => {
  const { cwd, fake, run } = await appFolder(t);
  writeFileSync(join(cwd, ".env.local"), `STRIPE_SECRET_KEY=${KEYS.test}\n`);
  const write = () => {};
  const base = { cwd, write, stripeOptions: fake.stripeOptions };
  const argv = ["catalog", "--env-file", ".env.local"];
  assert.equal(await runCli({ ...base, argv, env: {} }), 0);
  assert.equal(await runCli({ ...base, argv, env: { STRIPE_SECRET_KEY: KEYS.live } }), 1);
  assert.equal((await run("catalog", "--env-file", "missing.env")).code, 1);
});

test("a file that is not valid is explained, not thrown", async (t) => {
  const { cwd, run } = await appFolder(t, { config: { ...exampleConfig(), hex: "blue" } });
  const { code, output } = await run("catalog");
  assert.equal(code, 1);
  assert.match(output, /- hex: /);
  writeFileSync(join(cwd, "app.config.json"), "{");
  assert.match((await run("catalog")).output, /app\.config\.json is not valid JSON/);
  assert.match((await run("catalog", "--config", "other.json")).output, /other\.json/);
});

test("the installed command prints help and the database schema, and rejects typos", () => {
  const cli = (...argv) => spawnSync(process.execPath, [bin, ...argv], { encoding: "utf8", env: {} });
  assert.match(cli("--help").stdout, /billing catalog/);
  assert.match(cli("schema").stdout, /CREATE TABLE IF NOT EXISTS billing_purchases[\s\S]+;\n$/);
  assert.match(cli("--version").stdout, /^\d+\.\d+\.\d+\n$/);
  for (const argv of [["katalog"], ["catalog", "--lve"], ["catalog", "aply"], []]) {
    assert.equal(cli(...argv).status, 1, argv.join(" "));
  }
});

test("a second address says that the first one loses its secret", async (t) => {
  const { fake, run } = await appFolder(t);
  assert.doesNotMatch((await run("webhook", "apply", ...URL_FLAG)).output, /also/);
  const moved = ["--url", "https://www.demo-app.test/api/webhooks/stripe"];
  for (const argv of [["webhook"], ["webhook", "apply"]]) {
    const { code, output } = await run(...argv, ...moved);
    assert.equal(code, 0);
    assert.match(output, /https:\/\/demo-app\.test\/api\/webhooks\/stripe also belongs to demo-app/);
  }
  assert.equal(fake.tables.endpoints.size, 2, "the first one may serve another environment");
});

test("an endpoint made by hand is marked, and another app's is not taken over", async (t) => {
  const { fake, run } = await appFolder(t);
  const [, url] = URL_FLAG;
  const { id } = await fake.stripe.v1.webhookEndpoints.create({ url, enabled_events: ["*"] });
  const endpoint = fake.tables.endpoints.get(id);
  assert.equal((await run("webhook", "apply", ...URL_FLAG)).code, 0);
  assert.equal(endpoint.metadata.billing_app, "demo-app");

  endpoint.metadata.billing_app = "second-app";
  const { code, output } = await run("webhook", "apply", ...URL_FLAG);
  assert.equal(code, 1);
  assert.match(output, /second-app/);
  assert.equal(endpoint.metadata.billing_app, "second-app");
});

test("live secrets never go to the preview environment", async (t) => {
  const { fake, read, run } = await appFolder(t, { mode: "live" });
  const { code, output } = await run(
    ...["webhook", "apply", "--live", "--confirm", "demo-app", "--vercel-env", "preview"],
    ...URL_FLAG,
  );
  assert.equal(code, 1);
  assert.match(output, /production/);
  assert.deepEqual([fake.writes(), read("vercel-args")], [[], null]);
});

test("the catalog names what Stripe has and the file does not", async (t) => {
  const { cwd, fake, run } = await appFolder(t);
  await run("catalog", "apply");
  const smaller = exampleConfig();
  smaller.products.pop();
  smaller.products[1].prices.pop();
  writeFileSync(join(cwd, "app.config.json"), JSON.stringify(smaller));
  fake.requests.length = 0;
  for (const argv of [["catalog"], ["catalog", "apply"]]) {
    const { code, output } = await run(...argv);
    assert.equal(code, 0);
    assert.doesNotMatch(output, /already matches/);
    for (const key of ["demo-app_worldwide", "demo-app.worldwide.once", "demo-app.membership.yearly"]) {
      assert.ok(output.includes(key), output);
    }
  }
  assert.deepEqual(fake.writes(), [], "nothing is archived");
});
