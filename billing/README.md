# @larsen-utvikling/billing

Stripe payment for small apps. One file describes what the app sells, the same
way in test and live. A webhook gives access once per purchase and takes it
away when the money goes back. `doctor` lists what is missing.

Not published to npm. It has not been run against Stripe yet, see
[What is not covered](#what-is-not-covered).

It needs Node.js 22.20 or newer, a Stripe account of the app's own, and
Postgres.

## 1. Describe the app

`app.config.json`. No key and no Stripe id belongs in it.

```json
{
  "app": "demo-app",
  "name": "Demo App",
  "hex": "#1F6FEB",
  "products": [
    {
      "key": "membership",
      "name": "Demo App membership",
      "taxCode": "txcd_10103001",
      "managed": true,
      "prices": [
        { "key": "monthly", "amount": 300, "currency": "usd", "taxBehavior": "inclusive", "interval": "month" }
      ]
    },
    {
      "key": "report",
      "name": "Demo App report",
      "taxCode": "txcd_10103001",
      "managed": true,
      "perItem": true,
      "prices": [
        { "key": "once", "amount": 500, "currency": "usd", "taxBehavior": "inclusive" }
      ]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `amount` | In the smallest unit of the currency |
| `taxBehavior` | `inclusive` when the price on the page is what the buyer pays. With `exclusive`, tax is only added for a product with `managed` |
| `interval` | `month` or `year`. Left out for a one-time price |
| `managed` | `true` sells through Stripe Managed Payments, which handles tax abroad. `false` sells in Norway only |
| `perItem` | `true` when the same buyer buys the product again and again, once for each thing it unlocks |

## 2. Set the environment

| Variable | Value |
| --- | --- |
| `BILLING_MODE` | `test` or `live`. There is no default |
| `STRIPE_SECRET_KEY` | A secret or restricted key from the same mode |
| `STRIPE_WEBHOOK_SECRET` | `billing webhook apply` puts it in Vercel |

They are read on first use, so a build works without them.

## 3. Add it to the app

`db` is anything with the `query` of node-postgres. Run `ensureSchema(db)` once,
or put the output of `billing schema` in a migration.

```ts
// src/lib/billing.ts
import { createBilling } from "@larsen-utvikling/billing";
import { Pool } from "pg";
import config from "../../app.config.json";

const db = new Pool({ connectionString: process.env.DATABASE_URL });
export const billing = createBilling({ config, db });
```

```ts
// src/app/api/webhooks/stripe/route.ts
import { billing } from "@/lib/billing";

export const POST = billing.handleWebhook;
```

Open the checkout on the server, and send the buyer to `url`:

```ts
const { url } = await billing.createCheckout({
  product: "report",
  price: "once",
  item: reportId, // only for a product with perItem
  customerRef, // the signed-in user's id, or a random id in a cookie
  country, // required when managed is false, such as "NO"
  successUrl: "https://demo-app.example/thanks",
  cancelUrl: "https://demo-app.example/pricing",
});
```

`customerRef` decides who gets the access. Never take it from the browser as it
is, and never use an e-mail address.

On the thank-you page, where the buyer often arrives before the webhook does:

```ts
const { access, item } = await billing.confirmCheckout({ sessionId, customerRef });
```

Unlock the `item` in the answer, not one from the address bar. Everywhere else:

```ts
const paid = await billing.hasAccess({ customerRef, product: "report", item: reportId });
```

Errors the app can act on are `BillingError` with a stable `code`:

| Code from `createCheckout` | What happened |
| --- | --- |
| `already-has-access` | The buyer has paid for this already |
| `still-running` | A purchase is not settled, or a refunded or disputed membership is still charged. A second one would charge twice |
| `country-required`, `country-not-supported` | The product is sold in Norway only |
| `catalog-out-of-date` | The file has changed. Run `billing catalog apply` |

## 4. Set up Stripe

```bash
npx billing catalog                       # show what would change
npx billing catalog apply                 # make it so
npx billing webhook apply --url https://demo-app.example/api/webhooks/stripe
npx billing doctor                        # what is missing, and who can do it
```

`webhook apply` needs the Vercel CLI and a linked folder. The same commands with
`--live --confirm demo-app` and a live key set up the live account.

Call `billing.doctor()` inside the app too. Only the app can see its database,
and the check named `purchases` lists what a person must put right:

- a buyer abroad who was turned away, but whose refund failed. Stripe asks the
  seller to pay such a buyer another way. When that is done, run
  `UPDATE billing_purchases SET refund_due = false WHERE id = '...'`
- two purchases of the same thing by the same buyer, for example from two open
  tabs. Cancel and refund one of them
- a membership that was refunded or disputed and is still charged. Refunding a
  period does not end a membership at Stripe

## When access ends

| Event | Access |
| --- | --- |
| Full refund | Gone. For a membership, until the next period is paid |
| Partial refund | Kept |
| Open or lost dispute, about any period | Gone. Back if the dispute is won |
| Payment is late (`past_due`) | Kept while Stripe tries again |
| Membership ended or unpaid | Gone |

## What is not covered

- **A real run.** The tests use the real Stripe SDK against an imitation built
  from Stripe's documentation. A sandbox may show differences, most likely
  around Managed Payments.
- **A lost last event.** Stripe tries to deliver an event for three days. If the
  app is down for longer, a membership that ended keeps its access until another
  event about it arrives.
- **Two open tabs.** Two checkouts opened at the same time can both be paid. It
  is reported, not stopped. Stripe can also
  [limit a customer to one subscription](https://docs.stripe.com/payments/checkout/limit-subscriptions),
  by e-mail address.
- Sign-in, receipts by e-mail, a page where members manage their membership, and
  other providers than Stripe.

## Develop

```bash
npm ci
npm run typecheck
npm test
BILLING_TEST_DATABASE_URL=postgres://... npm test   # on a Postgres server
```
