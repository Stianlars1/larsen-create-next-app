// @ts-check

/**
 * An in-memory Stripe, reached over HTTP by the real SDK.
 *
 * It keeps only the behaviour the package depends on, and it refuses what the
 * Stripe documentation says Stripe refuses: Managed Payments sessions with
 * parameters Stripe controls, edits to a price amount, a lookup key that is
 * already in use, a refund of a payment in dispute, and more than ten lookup
 * keys per request. It is not proof that Stripe behaves this way. Only a run
 * against a sandbox is.
 */

import { createServer } from "node:http";
import Stripe from "stripe";

/** From docs.stripe.com/payments/managed-payments/update-checkout, 2026-12-22. */
export const MANAGED_PAYMENTS_FORBIDDEN = Object.freeze([
  "adaptive_pricing",
  "automatic_tax",
  "tax_id_collection",
  "subscription_data.default_tax_rates",
  "payment_method_configuration",
  "payment_method_types",
  "excluded_payment_method_types",
  "customer_update.name",
  "customer_update.address",
  "shipping_address_collection",
  "shipping_options",
  "payment_intent_data.shipping",
  "payment_intent_data.application_fee_amount",
  "payment_intent_data.on_behalf_of",
  "payment_intent_data.transfer_data",
  "payment_intent_data.transfer_group",
  "subscription_data.application_fee_percent",
  "subscription_data.on_behalf_of",
  "subscription_data.transfer_data",
  "custom_text.submit",
  "subscription_data.invoice_settings",
  "invoice_creation",
  "payment_intent_data.statement_descriptor",
  "payment_intent_data.statement_descriptor_suffix",
  "payment_intent_data.receipt_email",
]);

export const WEBHOOK_SECRET = "whsec_fake_signing_secret";
export const KEYS = Object.freeze({
  test: "sk_test_fake_key_for_tests",
  live: "sk_live_fake_key_for_tests",
});

/** @param {string} encoded */
function parseForm(encoded) {
  /** @type {any} */
  const root = {};
  for (const [name, value] of new URLSearchParams(encoded)) {
    const path = name.replaceAll("]", "").split("[");
    let node = root;
    path.slice(0, -1).forEach((part) => {
      node[part] ??= {};
      node = node[part];
    });
    node[path[path.length - 1]] = value;
  }
  /** @param {any} node @returns {any} */
  const arrays = (node) => {
    if (typeof node !== "object") return node;
    const keys = Object.keys(node);
    const values = keys.map((key) => arrays(node[key]));
    return keys.length > 0 && keys.every((key) => /^\d+$/.test(key))
      ? values
      : Object.fromEntries(keys.map((key, index) => [key, values[index]]));
  };
  return arrays(root);
}

/** @param {any} object @param {string} path */
const at = (object, path) => path.split(".").reduce((node, part) => node?.[part], object);

class Refusal extends Error {
  /** @param {string} message @param {{ status?: number, code?: string }} [details] */
  constructor(message, { status = 400, code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {{ mode?: "test" | "live" }} [options] */
export async function startFakeStripe({ mode = "test" } = {}) {
  const livemode = mode === "live";
  let sequence = 0;
  /** @param {string} prefix */
  const newId = (prefix) => `${prefix}_${String(++sequence).padStart(6, "0")}`;

  /** @type {Record<string, Map<string, any>>} */
  const tables = Object.fromEntries(
    [
      "products",
      "prices",
      "sessions",
      "intents",
      "charges",
      "refunds",
      "disputes",
      "subscriptions",
      "invoices",
      "invoicePayments",
      "endpoints",
    ].map((name) => [name, new Map()]),
  );
  const account = {
    id: "acct_fake",
    object: "account",
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    settings: { dashboard: { display_name: "Fake account" } },
  };

  /** @type {{ method: string, path: string, params: any }[]} */
  const requests = [];
  /** @type {{ match: string, reached: () => void, released: Promise<void> }[]} */
  const holds = [];
  /** @type {{ match: string, refusal: Refusal }[]} */
  const failures = [];
  let refuseRefund = false;

  /** @param {Map<string, any>} table @param {string} id @param {string} what */
  const find = (table, id, what) => {
    const row = table.get(id);
    if (!row) {
      throw new Refusal(`No such ${what}: '${id}'`, { status: 404, code: "resource_missing" });
    }
    return row;
  };

  /** @param {any[]} rows @param {any} params */
  const page = (rows, params) => {
    const start = params.starting_after
      ? rows.findIndex((row) => row.id === params.starting_after) + 1
      : 0;
    const limit = Number(params.limit ?? 10);
    if (limit > 100) throw new Refusal("limit must be 100 or less");
    return {
      object: "list",
      data: rows.slice(start, start + limit),
      has_more: rows.length > start + limit,
    };
  };

  /** @param {string} invoice */
  const paymentsOf = (invoice) =>
    page(
      [...tables.invoicePayments.values()].filter((payment) => payment.invoice === invoice),
      {},
    );

  /** @param {any} params */
  const createPrice = (params) => {
    if (params.lookup_key) {
      const holder = [...tables.prices.values()].find(
        (price) => price.lookup_key === params.lookup_key,
      );
      if (holder && params.transfer_lookup_key !== "true") {
        throw new Refusal(`A price (${holder.id}) already uses that lookup key.`);
      }
      if (holder) holder.lookup_key = null;
    }
    find(tables.products, params.product, "product");
    const price = {
      id: newId("price"),
      object: "price",
      active: true,
      currency: params.currency,
      livemode,
      lookup_key: params.lookup_key ?? null,
      metadata: params.metadata ?? {},
      product: params.product,
      recurring: params.recurring
        ? { interval: params.recurring.interval, interval_count: 1 }
        : null,
      tax_behavior: params.tax_behavior ?? "unspecified",
      unit_amount: Number(params.unit_amount),
    };
    tables.prices.set(price.id, price);
    return price;
  };

  /** @param {any} params */
  const createSession = (params) => {
    const managed = params.managed_payments?.enabled === "true";
    if (managed) {
      const refused = MANAGED_PAYMENTS_FORBIDDEN.filter((path) => at(params, path) !== undefined);
      if (refused.length > 0) {
        throw new Refusal(`Not available with Managed Payments: ${refused.join(", ")}`);
      }
    }
    if (params.mode === "payment" && params.subscription_data) {
      throw new Refusal("You can not pass `subscription_data` in `payment` mode.");
    }
    if (params.mode === "subscription" && params.payment_intent_data) {
      throw new Refusal("You can not pass `payment_intent_data` in `subscription` mode.");
    }
    const price = find(tables.prices, params.line_items[0].price, "price");
    if (!price.active) throw new Refusal("The price specified is inactive.");
    const id = `cs_${mode}_${String(++sequence).padStart(6, "0")}`;
    const session = {
      id,
      object: "checkout.session",
      customer_details: null,
      livemode,
      managed_payments: managed ? { enabled: true } : null,
      metadata: params.metadata ?? {},
      mode: params.mode,
      payment_intent: null,
      payment_status: "unpaid",
      status: "open",
      subscription: null,
      url: `https://checkout.stripe.test/${id}`,
      _params: params,
      _price: price.id,
    };
    tables.sessions.set(id, session);
    return session;
  };

  /** @param {any} params */
  const createRefund = (params) => {
    const intent = find(tables.intents, params.payment_intent, "payment_intent");
    const charge = tables.charges.get(intent.latest_charge);
    if (charge.refunded) {
      throw new Refusal("Charge has already been refunded.", { code: "charge_already_refunded" });
    }
    const inDispute = [...tables.disputes.values()].some(
      ({ payment_intent, status }) =>
        payment_intent === intent.id && ["needs_response", "under_review", "lost"].includes(status),
    );
    if (inDispute) throw new Refusal("The charge is disputed.", { code: "charge_disputed" });
    const amount = Number(params.amount ?? charge.amount - charge.amount_refunded);
    const status = refuseRefund ? "failed" : "succeeded";
    refuseRefund = false;
    if (status === "succeeded") charge.amount_refunded += amount;
    charge.refunded = charge.amount_refunded >= charge.amount;
    const refund = {
      id: newId("re"),
      object: "refund",
      amount,
      payment_intent: intent.id,
      status,
    };
    tables.refunds.set(refund.id, refund);
    return refund;
  };

  /**
   * @param {string} method
   * @param {string} path
   * @param {any} params
   * @returns {any}
   */
  const route = (method, path, params) => {
    const [, , resource, a, b] = path.split("/");
    const key = `${method} ${resource}`;
    switch (key) {
      case "GET account":
        return account;
      case "GET products":
        if (a) return find(tables.products, a, "product");
        return page(
          [...tables.products.values()].filter(
            (product) => params.active === undefined || String(product.active) === params.active,
          ),
          params,
        );
      case "POST products": {
        if (a) {
          const product = find(tables.products, a, "product");
          const { metadata, active, description, ...rest } = params;
          Object.assign(product, rest);
          if (metadata) Object.assign(product.metadata, metadata);
          if (active !== undefined) product.active = active === "true";
          if (description !== undefined) product.description = description || null;
          return product;
        }
        const id = params.id ?? newId("prod");
        if (tables.products.has(id)) {
          throw new Refusal(`Product already exists: ${id}`, { code: "resource_already_exists" });
        }
        const product = {
          object: "product",
          active: true,
          description: null,
          livemode,
          metadata: {},
          tax_code: null,
          ...params,
          id,
        };
        tables.products.set(id, product);
        return product;
      }
      case "GET prices": {
        const keys = params.lookup_keys;
        if (keys && keys.length > 10) throw new Refusal("You may only specify up to 10 lookup_keys.");
        return page(
          [...tables.prices.values()].filter(
            (price) =>
              (!keys || keys.includes(price.lookup_key)) &&
              (params.active === undefined || String(price.active) === params.active) &&
              (!params.product || price.product === params.product),
          ),
          params,
        );
      }
      case "POST prices": {
        if (!a) return createPrice(params);
        const price = find(tables.prices, a, "price");
        for (const field of ["unit_amount", "currency", "recurring", "product"]) {
          if (field in params) throw new Refusal(`Received unknown parameter: ${field}`);
        }
        if (params.active !== undefined) price.active = params.active === "true";
        return price;
      }
      case "POST checkout":
        return createSession(params);
      case "GET checkout":
        return find(tables.sessions, b, "checkout.session");
      case "GET payment_intents": {
        const intent = find(tables.intents, a, "payment_intent");
        return params.expand?.includes("latest_charge")
          ? { ...intent, latest_charge: tables.charges.get(intent.latest_charge) ?? null }
          : intent;
      }
      case "POST refunds":
        return createRefund(params);
      case "GET refunds":
        return page(
          [...tables.refunds.values()]
            .filter((refund) => refund.payment_intent === params.payment_intent)
            .reverse(),
          params,
        );
      case "GET disputes":
        return page(
          [...tables.disputes.values()].filter(
            (dispute) => dispute.payment_intent === params.payment_intent,
          ),
          params,
        );
      case "GET subscriptions":
        return find(tables.subscriptions, a, "subscription");
      case "DELETE subscriptions": {
        const subscription = find(tables.subscriptions, a, "subscription");
        if (subscription.status === "canceled") {
          throw new Refusal(`No such subscription: '${a}'`, {
            status: 404,
            code: "resource_missing",
          });
        }
        subscription.status = "canceled";
        return subscription;
      }
      case "GET invoice_payments":
        return page(
          [...tables.invoicePayments.values()].filter(
            (payment) =>
              (!params.invoice || payment.invoice === params.invoice) &&
              (!params.status || payment.status === params.status) &&
              (!params.payment?.payment_intent ||
                payment.payment.payment_intent === params.payment.payment_intent),
          ),
          params,
        );
      case "GET invoices": {
        if (a) return find(tables.invoices, a, "invoice");
        const withPayments = params.expand?.includes("data.payments");
        return page(
          [...tables.invoices.values()]
            .filter(
              ({ parent, status }) =>
                parent.subscription_details.subscription === params.subscription &&
                (!params.status || status === params.status),
            )
            .reverse() // the newest comes first
            .map((invoice) =>
              withPayments ? { ...invoice, payments: paymentsOf(invoice.id) } : invoice,
            ),
          params,
        );
      }
      case "GET webhook_endpoints":
        return page(
          [...tables.endpoints.values()].map(({ secret: _hidden, ...endpoint }) => endpoint),
          params,
        );
      case "POST webhook_endpoints": {
        if (a) {
          const endpoint = find(tables.endpoints, a, "webhook endpoint");
          if (params.enabled_events) endpoint.enabled_events = params.enabled_events;
          if (params.metadata) Object.assign(endpoint.metadata, params.metadata);
          if (params.disabled !== undefined) {
            endpoint.status = params.disabled === "true" ? "disabled" : "enabled";
          }
          const { secret: _hidden, ...visible } = endpoint;
          return visible;
        }
        const endpoint = {
          id: newId("we"),
          object: "webhook_endpoint",
          api_version: params.api_version ?? null,
          enabled_events: params.enabled_events,
          livemode,
          metadata: params.metadata ?? {},
          secret: `whsec_created_${sequence}`,
          status: "enabled",
          url: params.url,
        };
        tables.endpoints.set(endpoint.id, endpoint);
        return endpoint;
      }
      case "DELETE webhook_endpoints":
        find(tables.endpoints, a, "webhook endpoint");
        tables.endpoints.delete(a);
        return { id: a, object: "webhook_endpoint", deleted: true };
      default:
        throw new Refusal(`The fake Stripe has no ${method} ${path}`, { status: 404 });
    }
  };

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url ?? "/", "http://fake");
    const method = request.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    const params = parseForm(method === "GET" ? url.search.slice(1) : body);
    requests.push({ method, path, params });

    let status = 200;
    /** @type {any} */
    let answer;
    try {
      const failure = failures.findIndex(({ match }) => `${method} ${path}`.startsWith(match));
      if (failure !== -1) throw failures.splice(failure, 1)[0].refusal;
      answer = JSON.stringify(route(method, path, params));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      status = error.status;
      answer = JSON.stringify({
        error: { type: "invalid_request_error", code: error.code, message: error.message },
      });
    }

    // The answer is already fixed here, so a held request returns a stale read.
    const hold = holds.findIndex(({ match }) => `${method} ${path}`.startsWith(match));
    if (hold !== -1) {
      const [held] = holds.splice(hold, 1);
      held.reached();
      await held.released;
    }
    response.writeHead(status, {
      "content-type": "application/json",
      "stripe-should-retry": "false",
    });
    response.end(answer);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());

  /** @type {{ host: string, port: number, protocol: "http", maxNetworkRetries: number }} */
  const stripeOptions = { host: "127.0.0.1", port, protocol: "http", maxNetworkRetries: 0 };

  /** @param {any} metadata @param {number} amount @param {boolean} settled */
  const createIntent = (metadata, amount, settled) => {
    const intent = {
      id: newId("pi"),
      object: "payment_intent",
      latest_charge: newId("ch"),
      metadata,
      status: settled ? "succeeded" : "processing",
    };
    tables.intents.set(intent.id, intent);
    tables.charges.set(intent.latest_charge, {
      id: intent.latest_charge,
      object: "charge",
      amount,
      amount_refunded: 0,
      disputed: false,
      payment_intent: intent.id,
      refunded: false,
    });
    return intent;
  };

  /** @param {any} subscription @param {number} amount @param {boolean} settled */
  const createInvoice = (subscription, amount, settled) => {
    const invoice = {
      id: newId("in"),
      object: "invoice",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: subscription.id },
      },
      status: settled ? "paid" : "open",
    };
    tables.invoices.set(invoice.id, invoice);
    subscription.latest_invoice = invoice.id;
    if (amount === 0) return null; // nothing to pay, so there is no payment
    const intent = createIntent({}, amount, settled);
    const payment = {
      id: newId("inpay"),
      object: "invoice_payment",
      invoice: invoice.id,
      payment: { type: "payment_intent", payment_intent: intent.id },
      status: settled ? "paid" : "open",
    };
    tables.invoicePayments.set(payment.id, payment);
    return intent;
  };

  const fake = {
    account,
    requests,
    stripeOptions,
    stripe: new Stripe(KEYS[mode], stripeOptions),
    tables,

    /** Requests that changed something at Stripe. */
    writes: () => requests.filter(({ method }) => method !== "GET"),

    /**
     * Completes a session the way a buyer would.
     *
     * @param {string} sessionId
     * @param {{ country?: string | null, settled?: boolean }} [options]
     */
    pay(sessionId, { country = "NO", settled = true } = {}) {
      const session = tables.sessions.get(sessionId);
      const amount = tables.prices.get(session._price).unit_amount;
      session.status = "complete";
      session.payment_status = settled ? "paid" : "unpaid";
      session.customer_details = { address: country === null ? null : { country } };
      if (session.mode === "subscription") {
        const subscription = {
          id: newId("sub"),
          object: "subscription",
          latest_invoice: null,
          metadata: session._params.subscription_data?.metadata ?? {},
          status: "active",
          _price: session._price,
        };
        tables.subscriptions.set(subscription.id, subscription);
        session.subscription = subscription.id;
        const intent = createInvoice(subscription, amount, settled);
        return { session, intent, subscription };
      }
      const intent = createIntent(
        session._params.payment_intent_data?.metadata ?? {},
        amount,
        settled,
      );
      session.payment_intent = intent.id;
      return { session, intent, subscription: null };
    },

    /** @param {string} sessionId */
    settle(sessionId) {
      const session = tables.sessions.get(sessionId);
      session.payment_status = "paid";
      tables.intents.get(session.payment_intent).status = "succeeded";
      return session;
    },

    /**
     * A new period. Stripe makes the invoice about an hour before it charges it.
     *
     * @param {any} subscription
     * @param {{ amount?: number, settled?: boolean }} [options]
     */
    renew: (subscription, { amount = 100, settled = true } = {}) =>
      createInvoice(subscription, amount, settled),

    /** The latest invoice is paid after all. @param {any} subscription */
    payInvoice(subscription) {
      const invoice = tables.invoices.get(subscription.latest_invoice);
      invoice.status = "paid";
      for (const payment of tables.invoicePayments.values()) {
        if (payment.invoice !== invoice.id) continue;
        payment.status = "paid";
        tables.intents.get(payment.payment.payment_intent).status = "succeeded";
      }
      return invoice;
    },

    /** @param {string} intentId @param {number} [amount] */
    refund(intentId, amount) {
      createRefund({ payment_intent: intentId, amount });
      return tables.charges.get(tables.intents.get(intentId).latest_charge);
    },

    /** The next refund is made, and has failed already in the answer. */
    refuseNextRefund() {
      refuseRefund = true;
    },

    /**
     * The bank turned the refund down, so the money is back with the seller.
     * Stripe does not say whether the charge still counts as refunded.
     *
     * @param {string} intentId
     * @param {{ chargeStaysRefunded?: boolean }} [options]
     */
    failRefund(intentId, { chargeStaysRefunded = false } = {}) {
      const refund = [...tables.refunds.values()].findLast(
        ({ payment_intent }) => payment_intent === intentId,
      );
      refund.status = "failed";
      if (!chargeStaysRefunded) {
        const charge = tables.charges.get(tables.intents.get(intentId).latest_charge);
        charge.amount_refunded -= refund.amount;
        charge.refunded = false;
      }
      return refund;
    },

    /** @param {string} intentId @param {string} [status] */
    dispute(intentId, status = "needs_response") {
      tables.charges.get(tables.intents.get(intentId).latest_charge).disputed = true;
      const dispute = {
        id: newId("dp"),
        object: "dispute",
        payment_intent: intentId,
        status,
      };
      tables.disputes.set(dispute.id, dispute);
      return dispute;
    },

    /**
     * Makes the next matching request fail once.
     *
     * @param {string} match
     * @param {string} message
     * @param {{ status?: number, code?: string }} [details]
     */
    failNext(match, message, details) {
      failures.push({ match, refusal: new Refusal(message, details) });
    },

    /**
     * Answers the next matching request late, with what was true when it arrived.
     *
     * @param {string} match
     */
    holdNext(match) {
      /** @type {() => void} */
      let release = () => {};
      /** @type {() => void} */
      let markReached = () => {};
      const reached = new Promise((resolve) => {
        markReached = () => resolve(undefined);
      });
      const released = new Promise((resolve) => {
        release = () => resolve(undefined);
      });
      holds.push({ match, reached: markReached, released: /** @type {Promise<void>} */ (released) });
      return { reached, release };
    },

    /**
     * A signed webhook delivery.
     *
     * @param {string} type
     * @param {any} object
     * @param {{ id?: string, livemode?: boolean, secret?: string }} [options]
     */
    async delivery(type, object, options = {}) {
      const payload = JSON.stringify({
        id: options.id ?? newId("evt"),
        object: "event",
        api_version: "2020-08-27",
        created: Math.floor(Date.now() / 1000),
        data: { object },
        livemode: options.livemode ?? livemode,
        type,
      });
      const signature = await fake.stripe.webhooks.generateTestHeaderStringAsync({
        payload,
        secret: options.secret ?? WEBHOOK_SECRET,
      });
      return () =>
        new Request("https://demo-app.test/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": signature },
          body: payload,
        });
    },

    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
  return fake;
}

/** @typedef {Awaited<ReturnType<typeof startFakeStripe>>} FakeStripe */
