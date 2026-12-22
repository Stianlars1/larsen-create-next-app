// @ts-check

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import Stripe from "stripe";
import { applyCatalog, planCatalog } from "./catalog.js";
import { parseConfig } from "./config.js";
import { runDoctor } from "./doctor.js";
import { applyEndpoint, planEndpoint, vercelSecrets } from "./endpoint.js";
import { BillingError } from "./errors.js";
import { SCHEMA_STATEMENTS } from "./schema.js";
import { createStripeClient } from "./stripe.js";

const HELP = `billing - payment setup for one app, from one file

  billing catalog [plan]        show what would change at Stripe
  billing catalog apply         make the products and prices match the file
  billing webhook [plan]        show whether the webhook endpoint is set up
  billing webhook apply         set it up, and give its secret to Vercel
  billing doctor                list what is missing, and who can do it
  billing schema                print the SQL for the two tables

  --config <file>               default: app.config.json
  --env-file <file>             read STRIPE_SECRET_KEY from a file
  --url <address>               the webhook's https address
  --vercel-env <name>           production or preview
                                default: production with --live, or preview
  --live                        the live account, default is test
  --confirm <app>               needed to write to live
  --help, --version
`;

/**
 * @param {object} options
 * @param {string[]} options.argv
 * @param {string} options.cwd
 * @param {Record<string, string | undefined>} options.env
 * @param {(text: string) => void} options.write
 * @param {ConstructorParameters<typeof Stripe>[1]} [options.stripeOptions]
 * @returns {Promise<number>} exit code
 */
export async function runCli({ argv, cwd, env, write, stripeOptions }) {
  try {
    return await run({ argv, cwd, env, write, stripeOptions });
  } catch (error) {
    if (error instanceof BillingError) write(`${error.message}\n`);
    else if (error instanceof Stripe.errors.StripeError) write(`Stripe: ${error.message}\n`);
    else throw error;
    return 1;
  }
}

/** @type {typeof runCli} */
async function run({ argv, cwd, env, write, stripeOptions }) {
  const { command, action, flags } = parseCommand(argv);
  /** @param {string} text */
  const finish = (text) => {
    write(text);
    return 0;
  };
  if (flags.help) return finish(HELP);
  if (flags.version) {
    const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    return finish(`${JSON.parse(manifest).version}\n`);
  }
  if (command === "schema") return finish(`${SCHEMA_STATEMENTS.join(";\n\n")};\n`);

  const mode = flags.live ? "live" : "test";
  const { confirm } = flags;
  const config = parseConfig(readJson(cwd, flags.config));
  const settings = flags["env-file"]
    ? { ...parseEnv(readText(cwd, flags["env-file"])), ...env }
    : env;
  const stripe = createStripeClient(settings.STRIPE_SECRET_KEY, mode, stripeOptions);

  if (command === "doctor") {
    const checks = await runDoctor({ config, mode, stripe });
    for (const { id, status, who, text } of checks) {
      write(`${status.replace("-", " ").padEnd(9)}${who.padEnd(7)}${id}: ${text}\n`);
    }
    return checks.some(({ status }) => status === "missing") ? 1 : 0;
  }

  write(`${config.app}, ${mode}, ${await accountName(stripe)}\n`);
  if (command === "catalog") {
    const { changes, extras, otherApps } =
      action === "apply"
        ? await applyCatalog({ stripe, config, mode, confirm })
        : await planCatalog({ stripe, config });
    if (otherApps.length > 0) write(`This account also holds: ${otherApps.join(", ")}\n`);
    if (extras.length > 0) write(`Not in the file, and left as it is: ${extras.join(", ")}\n`);
    if (changes.length === 0) {
      return finish(
        extras.length > 0
          ? "Everything in the file is at Stripe.\n"
          : "Stripe already matches the file.\n",
      );
    }
    for (const change of changes) write(`${change.action} ${change.key}: ${change.detail}\n`);
    return finish(action === "apply" ? `${changes.length} changes made.\n` : NOTHING_WRITTEN);
  }

  const { url } = flags;
  if (!url) throw new BillingError("invalid-command", "billing webhook needs --url <address>.");
  const environment = flags["vercel-env"] ?? (mode === "live" ? "production" : "preview");
  if (environment !== "production" && environment !== "preview") {
    throw new BillingError("invalid-command", "--vercel-env must be production or preview.");
  }
  if (mode === "live" && environment === "preview") {
    throw new BillingError("invalid-command", "Live payment belongs in production only.");
  }
  const secrets = vercelSecrets({ environment, cwd, env });
  const { action: needed, others } =
    action === "apply"
      ? await applyEndpoint({ stripe, config, mode, url, confirm, secrets })
      : await planEndpoint({ stripe, config, url });
  if (needed === "none") return finish(`${url} is already set up.\n`);
  if (needed === "create") {
    for (const other of others) {
      write(
        `${other} also belongs to ${config.app}. If it is served from Vercel (${environment}), ` +
          "its secret is replaced and its deliveries will fail. Then delete it at Stripe.\n",
      );
    }
  }
  write(
    needed === "create"
      ? `create ${url}, and store its secret in Vercel (${environment})\n`
      : `repair ${url}: enable it, with every event this package handles, marked ${config.app}\n`,
  );
  return finish(action === "apply" ? "Done.\n" : NOTHING_WRITTEN);
}

const NOTHING_WRITTEN = "Nothing was written. Use apply to make the changes.\n";

/** @param {string[]} argv */
function parseCommand(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string", default: "app.config.json" },
        confirm: { type: "string" },
        "env-file": { type: "string" },
        help: { type: "boolean" },
        live: { type: "boolean" },
        url: { type: "string" },
        "vercel-env": { type: "string" },
        version: { type: "boolean" },
      },
    });
  } catch (error) {
    throw new BillingError("invalid-command", `${/** @type {Error} */ (error).message}\n\n${HELP}`);
  }
  const { positionals, values: flags } = parsed;
  const [command = "", action = "plan", ...rest] = positionals;
  const known =
    ["catalog", "webhook"].includes(command) && ["plan", "apply"].includes(action)
      ? rest.length === 0
      : ["doctor", "schema"].includes(command) && positionals.length === 1;
  if (!known && !flags.help && !flags.version) throw new BillingError("invalid-command", HELP);
  return { command, action, flags };
}

/** @param {string} cwd @param {string} file */
function readText(cwd, file) {
  try {
    return readFileSync(resolve(cwd, file), "utf8");
  } catch {
    throw new BillingError("file-not-found", `${file} can not be read.`);
  }
}

/** @param {string} cwd @param {string} file */
function readJson(cwd, file) {
  try {
    return JSON.parse(readText(cwd, file));
  } catch (error) {
    if (error instanceof BillingError) throw error;
    throw new BillingError("invalid-config", `${file} is not valid JSON.`);
  }
}

/** @param {import("./stripe.js").StripeClient} stripe */
async function accountName(stripe) {
  try {
    const account = await stripe.v1.accounts.retrieveCurrent();
    return `${account.settings?.dashboard?.display_name ?? "account"} (${account.id})`;
  } catch (error) {
    if (error instanceof Stripe.errors.StripePermissionError) return "account name not readable";
    throw error;
  }
}
